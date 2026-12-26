"""SSH forced-command relay for signed Orba worker requests."""

import http.client
import json
import os
import re
import socket
import sys

MAX_BODY = 32 * 1024
MAX_REPLY = 512 * 1024


# Existing deployments retain CID 94. The engineering forced command
# explicitly pins a dedicated guest and never accepts a CID from stdin.
ENGINEERING = len(sys.argv) > 1 and sys.argv[1] == "--engineering"
GUEST_CID = 94
if ENGINEERING:
    if len(sys.argv) != 3 or not re.fullmatch(r"[1-9][0-9]{3,8}", sys.argv[2]):
        sys.exit("Dedicated engineering CID required")
    GUEST_CID = int(sys.argv[2])


def check_engineering_scope(operation, body):
    def unique(pairs):
        if len(dict(pairs)) != len(pairs):
            raise ValueError("Duplicate field")
        return dict(pairs)

    request = json.loads(body.decode("utf-8"), object_pairs_hook=unique)
    if not isinstance(request, dict) or request.get("tenantId") != "internal-orba":
        raise ValueError("Outside engineering tenant")
    task = request.get("taskId")
    if operation == "capabilities":
        if task != "capabilities":
            raise ValueError("Invalid probe")
    elif not isinstance(task, str) or not re.fullmatch(
        r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", task
    ):
        raise ValueError("Invalid engineering project")
    if "env" in request:
        raise ValueError("No environment forwarding")


class GuestConnection(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
        self.sock.settimeout(38)
        self.sock.connect((GUEST_CID, 9466))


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

    if ENGINEERING:
        check_engineering_scope(operation, body)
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
