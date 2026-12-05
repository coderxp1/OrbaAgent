"""SSH forced-command relay for signed Orba worker requests."""

import http.client
import json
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
    signature = sys.stdin.buffer.readline(80).rstrip(b"\n")
    body = sys.stdin.buffer.read(MAX_BODY + 1)
    if not re.fullmatch(rb"[a-f0-9]{64}", signature) or not 0 < len(body) <= MAX_BODY:
        raise ValueError("Invalid relay request")

    guest = GuestConnection("orba-guest")
    try:
        guest.request("POST", "/v1/project-command", body, {
            "Authorization": "OrbaWorker " + signature.decode("ascii"),
            "Content-Type": "application/json",
        })
        response = guest.getresponse()
        payload = response.read(MAX_REPLY + 1)
        if len(payload) > MAX_REPLY:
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
