"""Strict native-messaging stdio host for TabWise's read-only browser totals."""
import json
import struct
import sys
from pathlib import Path
from urllib.parse import urlsplit

from collector import sample

MAX_INPUT = 65536


def allowed_origin(origin, allowed):
    try:
        url = urlsplit(origin)
        canonical = "chrome-extension://" + url.netloc + "/"
        return (url.scheme == "chrome-extension" and len(url.netloc) == 32
                and all("a" <= char <= "p" for char in url.netloc)
                and url.path in ("", "/") and not url.query and not url.fragment and canonical in allowed)
    except ValueError:
        return False


def handle(message, sampler=sample):
    if (not isinstance(message, dict) or set(message) != {"schemaVersion", "type"}
            or type(message["schemaVersion"]) is not int or message["schemaVersion"] != 1 or message["type"] != "sample"):
        return {"ok": False, "code": "invalid_request"}
    try:
        return sampler()
    except Exception:
        return {"ok": False, "code": "collector_unavailable"}


def read_message(stream):
    header = stream.read(4)
    if not header:
        return None
    if len(header) != 4:
        raise ValueError("truncated_header")
    length = struct.unpack("<I", header)[0]
    if not 0 < length <= MAX_INPUT:
        raise ValueError("invalid_length")
    payload = stream.read(length)
    if len(payload) != length:
        raise ValueError("truncated_message")
    return json.loads(payload.decode("utf-8"))


def write_message(stream, message):
    payload = json.dumps(message, separators=(",", ":"), allow_nan=False).encode("utf-8")
    if len(payload) > MAX_INPUT:
        raise ValueError("output_limit")
    stream.write(struct.pack("<I", len(payload)) + payload)
    stream.flush()


def main():
    if sys.argv[1:] == ["--sample"]:
        print(json.dumps(sample(diagnostic=True), allow_nan=False))
        return
    try:
        allowed = json.loads(Path(__file__).with_name("host_config.json").read_text())["allowed_origins"]
    except (OSError, ValueError, KeyError):
        return
    if len(sys.argv) < 2 or not allowed_origin(sys.argv[1], allowed):
        return
    while True:
        try:
            message = read_message(sys.stdin.buffer)
            if message is None:
                return
            write_message(sys.stdout.buffer, handle(message))
        except (ValueError, UnicodeError, OSError):
            return


if __name__ == "__main__":
    main()
