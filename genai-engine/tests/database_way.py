"""
The way to a Postgres, for tests of what the engine does while it is away. Not a test module.
"""
import socket
import threading
import time
from urllib.parse import urlsplit, urlunsplit


class Way:
    """A port of this computer that leads to `url`, whose `url` is the same database by that port. It is "open";
    "refuse" closes what is open and takes no connection; "hang" takes them and says nothing. Every answer comes
    `pause` seconds late."""

    def __init__(self, url: str):
        parts = urlsplit(url)
        self._to = (parts.hostname, parts.port or 5432)
        self._flows, self._open, self._listener, self.pause = threading.Event(), set(), None, 0.0
        self._port = 0
        self.set("open")
        login = parts.netloc.rpartition("@")[0]
        self.url = urlunsplit(parts._replace(netloc=f"{login}@127.0.0.1:{self._port}"))

    def set(self, state: str) -> None:
        (self._flows.clear if state == "hang" else self._flows.set)()
        if state == "refuse":
            for end in (self._listener, *self._open):
                _close(end)
            self._listener = None
            self._open.clear()
        elif self._listener is None:
            self._listener = socket.create_server(("127.0.0.1", self._port))
            self._port = self._listener.getsockname()[1]
            threading.Thread(target=self._accept, args=(self._listener,), daemon=True).start()

    def _accept(self, listener: socket.socket) -> None:
        while True:
            try:
                near, _ = listener.accept()
            except OSError:
                return
            far = socket.create_connection(self._to)
            self._open |= {near, far}
            for source, target, late in ((near, far, False), (far, near, True)):
                threading.Thread(target=self._pass_on, args=(source, target, late), daemon=True).start()

    def _pass_on(self, source: socket.socket, target: socket.socket, late: bool) -> None:
        try:
            while data := source.recv(65536):
                time.sleep(self.pause if late else 0)
                self._flows.wait()
                target.sendall(data)
        except OSError:
            pass
        _close(source)
        _close(target)


def _close(end: socket.socket) -> None:
    try:
        end.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass
    end.close()
