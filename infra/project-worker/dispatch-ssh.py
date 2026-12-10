"""SSH forced-command relay for signed Orba worker requests."""

import http.client
import json
import os
import re
import socket
import sys

MAX_BODY = 32 * 1024
MAX_REPLY = 512 * 1024


class GuestConnection(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
        self.sock.settimeout(38)
        self.sock.connect((94, 9466))


def main():
    operation = os.environ.get("SSH_ORIGINAL_COMMAND", "")
    if operation not in ("", "snapshot", "import", "capabilities", "checkpoint"):
        raise ValueError("Invalid relay operation")
    endpoint = "/v1/project-" + (operation or "command")
    max_body = 1450000 if operation == "import" else MAX_BODY
    # A snapshot reply carries the whole workspace as base64 JSON:
    # the platform's shared 128 MiB file budget (cycle 111,
    # projectSnapshotMaxBytes in the worker protocol) encodes to
    # ~171 MB, so the relay must pass at least that. At 24 MB, any
    # project past ~18 MB of files failed its delivery review with
    # an opaque transport error on the web tier (benchmark run 9,
    # 2026-12-09: 32 MB workspace, review unfixable until this cap
    # moved); the 96 MB step below this one would have stranded the
    # 128 MiB budget the same way.
    limit = 192 * 1024 * 1024 if operation == "snapshot" else MAX_REPLY
    signature = sys.stdin.buffer.readline(80).rstrip(b"\n")
    body = sys.stdin.buffer.read(max_body + 1)
    if not re.fullmatch(rb"[a-f0-9]{64}", signature) or not 0 < len(body) <= max_body:
        raise ValueError("Invalid relay request")

    guest = GuestConnection("orba-guest")
    try:
        guest.request("POST", endpoint, body, {
            "Authorization": "OrbaWorker " + signature.decode("ascii"),
            "Content-Type": "application/json",
        })
        response = guest.getresponse()
        payload = response.read(limit + 1)
        if len(payload) > limit:
            raise ValueError("Worker response too large")
        print(json.dumps({
            "status": response.status,
            "signature": response.getheader("x-orba-worker-result"),
            "body": payload.decode("utf-8"),
        }))
    finally:
        guest.close()


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, http.client.HTTPException):
        sys.exit("Worker relay unavailable")
