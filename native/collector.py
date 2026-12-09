"""Read-only macOS Edge process accounting; no page data or caller-selected PID."""
import ctypes
import os
import subprocess
import sys
import time


class Usage(ctypes.Structure):
    _fields_ = [("uuid", ctypes.c_uint8 * 16)] + [(name, ctypes.c_uint64) for name in
        ("user", "system", "idle", "interrupt", "pageins", "wired", "resident", "footprint", "start", "exit",
         "child_user", "child_system", "child_idle", "child_interrupt", "child_pageins", "child_elapsed", "read", "write")]


def process_table():
    output = subprocess.run(["ps", "-axo", "pid=,ppid=,comm="], capture_output=True, text=True,
                            check=True, timeout=1).stdout
    result = {}
    for row in output.splitlines():
        parts = row.strip().split(None, 2)
        if len(parts) == 3:
            try:
                result[int(parts[0])] = (int(parts[1]), parts[2])
            except ValueError:
                continue
    return result


BROWSER_EXECUTABLES = (
    "/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Google Chrome.app/Contents/MacOS/Google Chrome",
)


def is_browser(path):
    return any(path.endswith(executable) for executable in BROWSER_EXECUTABLES)


def browser_bundle(path):
    marker = ".app/Contents/MacOS/"
    index = path.find(marker)
    return path[:index + len(".app/")] if index >= 0 else ""


def caller_browser(table, pid):
    seen = set()
    while pid in table and pid not in seen:
        seen.add(pid)
        parent, command = table[pid]
        if is_browser(command):
            return pid
        pid = parent
    return None


def browser_descendants(table, roots):
    prefixes = {browser_bundle(table[pid][1]) for pid in roots if pid in table}
    prefixes.discard("")
    selected = set(roots)
    while True:
        children = {pid for pid, (parent, _) in table.items() if parent in selected}
        if children <= selected:
            break
        selected |= children
    return {pid for pid in selected if pid in table and any(table[pid][1].startswith(prefix) for prefix in prefixes)}


def read_usage(pids):
    library = ctypes.CDLL("/usr/lib/libproc.dylib")
    library.proc_pid_rusage.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_void_p]
    result = {}
    for pid in pids:
        usage = Usage()
        if library.proc_pid_rusage(pid, 2, ctypes.byref(usage)) == 0:
            result[pid] = (usage.start, usage.user + usage.system, usage.footprint)
    return result


def sample(caller=None, diagnostic=False):
    if sys.platform != "darwin":
        return {"ok": False, "code": "unsupported_platform"}
    table = process_table()
    root = caller_browser(table, caller or os.getpid())
    roots = [pid for pid, (_, command) in table.items() if is_browser(command)] if diagnostic else [root] if root else []
    if not roots:
        return {"ok": False, "code": "browser_not_found"}
    first = read_usage(browser_descendants(table, roots))
    started = time.monotonic_ns()
    time.sleep(0.25)
    second_table = process_table()
    if not diagnostic and caller_browser(second_table, caller or os.getpid()) != root:
        return {"ok": False, "code": "browser_changed"}
    pids = browser_descendants(second_table, roots)
    second = read_usage(pids)
    elapsed = time.monotonic_ns() - started
    if any(pid in first and pid in second and first[pid][0] != second[pid][0] for pid in roots):
        return {"ok": False, "code": "browser_changed"}
    common = {pid for pid in first.keys() & second.keys() if first[pid][0] == second[pid][0] and second[pid][1] >= first[pid][1]}
    cpu = sum(max(0, second[pid][1] - first[pid][1]) for pid in common) / elapsed * 100 if common else None
    return {"ok": True, "schemaVersion": 1, "browserPid": roots[0], "processCount": len(pids),
            "sampledProcessCount": len(second), "cpuProcessCount": len(common), "logicalCpus": os.cpu_count() or 1,
            "cpuPercent": round(cpu, 2) if cpu is not None else None,
            "memoryFootprintBytes": sum(value[2] for value in second.values()) if second else None,
            "sampleWindowMs": round(elapsed / 1000000), "measuredAt": round(time.time() * 1000)}
