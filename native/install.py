"""Install the owned, read-only host in user-level Edge native messaging paths."""
import argparse
import hashlib
import json
import os
import shlex
import shutil
import sys
from pathlib import Path

HOST = "dev.tabwise.resources"
DESCRIPTION = "TabWise read-only browser resource adapter"
LEGACY_DESCRIPTIONS = {"TabWise read-only Edge resource adapter"}


def extension_id(path):
    return "".join(chr(97 + (byte >> 4)) + chr(97 + (byte & 15))
                   for byte in hashlib.sha256(str(path).encode()).digest()[:16])


def install(home, ids, user_data=None):
    if not ids or any(len(value) != 32 or any(not "a" <= char <= "p" for char in value) for value in ids):
        raise ValueError("invalid_extension_id")
    owned = home / "Library/Application Support/TabWise/native"
    registry = (user_data or home / "Library/Application Support/Microsoft Edge") / "NativeMessagingHosts"
    manifest = registry / (HOST + ".json")
    launcher = owned / "host.sh"
    targets = [owned, registry, manifest, launcher, owned / "host_config.json", owned / "collector.py", owned / "host.py"]
    for target in [owned, registry]:
        targets.extend(parent for parent in target.parents if parent != home and home in parent.parents)
    if any(target.is_symlink() for target in targets):
        raise ValueError("symlink_destination")
    if owned.exists() and any(owned.iterdir()):
        # The shared host directory may already exist because another Chromium
        # browser was installed first; accept it only when it is ours.
        marker = owned / "host.py"
        if not marker.is_file() or marker.is_symlink() or "TabWise" not in marker.read_text():
            raise ValueError("unowned_native_directory")
    if manifest.exists():
        previous = json.loads(manifest.read_text())
        if previous.get("description") not in LEGACY_DESCRIPTIONS | {DESCRIPTION} or previous.get("path") != str(launcher):
            raise ValueError("foreign_host_registration")
    owned.mkdir(parents=True, exist_ok=True, mode=0o700)
    registry.mkdir(parents=True, exist_ok=True)
    os.chmod(owned, 0o700)
    source = Path(__file__).resolve().parent
    for name in ("collector.py", "host.py"):
        destination = owned / name
        if destination.is_symlink():
            raise ValueError("symlink_host_file")
        shutil.copyfile(source / name, destination)
        os.chmod(destination, 0o600)
    origins = sorted({"chrome-extension://" + value + "/" for value in ids})
    config = owned / "host_config.json"
    if config.is_symlink() or launcher.is_symlink():
        raise ValueError("symlink_host_file")
    config.write_text(json.dumps({"allowed_origins": origins}, indent=2) + "\n")
    os.chmod(config, 0o600)
    launcher.write_text("#!/bin/sh\nexec " + shlex.quote(sys.executable) + " " + shlex.quote(str(owned / "host.py")) + ' "$@"\n')
    os.chmod(launcher, 0o700)
    manifest.write_text(json.dumps({"name": HOST, "description": DESCRIPTION, "path": str(launcher),
                                   "type": "stdio", "allowed_origins": origins}, indent=2) + "\n")
    os.chmod(manifest, 0o600)
    return manifest


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--home", type=Path, default=Path.home())
    parser.add_argument("--user-data-dir", type=Path)
    parser.add_argument("--extension-id", action="append")
    args = parser.parse_args()
    ids = args.extension_id or [extension_id(Path(__file__).resolve().parents[1]),
                                extension_id(Path.home() / "code/github/tabwise")]
    print(install(args.home.resolve(), ids, args.user_data_dir.resolve() if args.user_data_dir else None))
