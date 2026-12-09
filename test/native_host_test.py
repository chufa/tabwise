import io
import json
import struct
import sys
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "native"))
from host import allowed_origin, handle, read_message, write_message
from collector import browser_descendants, caller_browser
from install import install
import collector


class NativeHostTests(unittest.TestCase):
    def test_reused_child_pid_is_excluded_from_cpu_coverage(self):
        base = "/Applications/Microsoft Edge.app/"
        table = {10: (1, base + "Contents/MacOS/Microsoft Edge"), 11: (10, base + "Contents/Helpers/Renderer"), 12: (10, "/usr/bin/python3")}
        with patch.object(collector.sys, "platform", "darwin"), patch.object(collector, "process_table", return_value=table), \
                patch.object(collector, "read_usage", side_effect=[{10: (1, 100000000, 1024), 11: (1, 200000000, 2048)}, {10: (1, 120000000, 4096), 11: (2, 300000000, 2048)}]), \
                patch.object(collector.time, "sleep"), patch.object(collector.time, "monotonic_ns", side_effect=[0, 250000000]):
            result = collector.sample(caller=12)
        self.assertEqual(result["cpuProcessCount"], 1)
        self.assertEqual(result["cpuPercent"], 8)
        self.assertEqual(result["memoryFootprintBytes"], 6144)
    def test_framing_unicode_and_limits(self):
        stream = io.BytesIO()
        write_message(stream, {"text": "浏览器"})
        stream.seek(0)
        self.assertEqual(read_message(stream), {"text": "浏览器"})
        for raw in [b"x", struct.pack("<I", 65537), struct.pack("<I", 3) + b"{}"]:
            with self.assertRaises(ValueError):
                read_message(io.BytesIO(raw))

    def test_foreign_origin_and_commands_rejected(self):
        origin = "chrome-extension://" + "a" * 32 + "/"
        self.assertTrue(allowed_origin(origin, [origin]))
        for value in ["https://example.test/", origin + "page", origin + "?token=x", "chrome-extension://" + "b" * 32 + "/"]:
            self.assertFalse(allowed_origin(value, [origin]))
        calls = []
        sampler = lambda: calls.append(True) or {"ok": True}
        for message in [[], {"schemaVersion": 1, "type": "shell"}, {"schemaVersion": True, "type": "sample"},
                        {"schemaVersion": 1, "type": "sample", "pid": 1}]:
            self.assertEqual(handle(message, sampler)["code"], "invalid_request")
        self.assertEqual(calls, [])
        self.assertTrue(handle({"schemaVersion": 1, "type": "sample"}, sampler)["ok"])

    def test_browser_tree_excludes_other_apps_and_native_host(self):
        base = "/Applications/Microsoft Edge.app/"
        table = {1: (0, "launchd"), 10: (1, base + "Contents/MacOS/Microsoft Edge"),
                 11: (10, base + "Contents/Helpers/Renderer"), 12: (10, "/usr/bin/python3"),
                 20: (1, base + "Contents/MacOS/Microsoft Edge"), 21: (20, base + "Contents/Helpers/Renderer")}
        self.assertEqual(caller_browser(table, 12), 10)
        self.assertEqual(browser_descendants(table, [10]), {10, 11})

    def test_chrome_browser_tree_is_selected_by_calling_ancestry(self):
        base = "/Applications/Google Chrome.app/"
        table = {1: (0, "launchd"), 30: (1, base + "Contents/MacOS/Google Chrome"),
                 31: (30, base + "Contents/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper"),
                 32: (30, "/usr/bin/python3"),
                 40: (1, base + "Contents/MacOS/Google Chrome"),
                 41: (40, base + "Contents/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper")}
        self.assertEqual(caller_browser(table, 32), 30)
        self.assertEqual(browser_descendants(table, [30]), {30, 31})

    def test_install_preserves_foreign_registration(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory).resolve()
            manifest = home / "Library/Application Support/Microsoft Edge/NativeMessagingHosts/dev.tabwise.resources.json"
            manifest.parent.mkdir(parents=True)
            original = '{"description":"another app","path":"/different"}'
            manifest.write_text(original)
            with self.assertRaises(ValueError):
                install(home, ["a" * 32])
            self.assertEqual(manifest.read_text(), original)

    def test_install_origin_whitelist_and_executable(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory).resolve()
            manifest = install(home, ["a" * 32])
            data = json.loads(manifest.read_text())
            self.assertEqual(data["allowed_origins"], ["chrome-extension://" + "a" * 32 + "/"])
            self.assertTrue(Path(data["path"]).stat().st_mode & 0o100)

    def test_install_second_browser_reuses_owned_host(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory).resolve()
            edge = install(home, ["a" * 32])
            chrome = install(home, ["a" * 32], home / "Library/Application Support/Google/Chrome")
            self.assertTrue(edge.exists())
            self.assertTrue(chrome.exists())
            self.assertEqual(json.loads(chrome.read_text())["allowed_origins"], ["chrome-extension://" + "a" * 32 + "/"])
            self.assertTrue((home / "Library/Application Support/TabWise/native/host.py").exists())

    def test_install_rejects_unowned_shared_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory).resolve()
            owned = home / "Library/Application Support/TabWise/native"
            owned.mkdir(parents=True)
            (owned / "host.py").write_text("not ours")
            with self.assertRaises(ValueError):
                install(home, ["a" * 32])


if __name__ == "__main__":
    unittest.main()
