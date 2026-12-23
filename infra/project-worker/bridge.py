"""Relay a bounded number of VM-socket connections to the guest worker."""

import socket
import threading

PORT = 9466
SLOTS = threading.BoundedSemaphore(8)


def copy(source, destination):
    try:
        while data := source.recv(65536):
            destination.sendall(data)
    except OSError:
        pass
    finally:
        try:
            destination.shutdown(socket.SHUT_WR)
        except OSError:
            pass


def relay(client):
    try:
        with client, socket.create_connection(("127.0.0.1", PORT), timeout=2) as backend:
            client.settimeout(40)
            backend.settimeout(40)
            sender = threading.Thread(target=copy, args=(client, backend))
            sender.start()
            copy(backend, client)
            sender.join()
    except OSError:
        pass
    finally:
        SLOTS.release()


def main():
    with socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM) as listener:
        listener.bind((socket.VMADDR_CID_ANY, PORT))
        listener.listen(8)
        while True:
            client, address = listener.accept()
            if address[0] != socket.VMADDR_CID_HOST or not SLOTS.acquire(blocking=False):
                client.close()
                continue
            threading.Thread(target=relay, args=(client,), daemon=True).start()


if __name__ == "__main__":
    main()
