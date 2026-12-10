from __future__ import annotations

import contextlib
import socket
import threading
import time
import traceback
from typing import TYPE_CHECKING

from .output import Fatal, warn
from .web import UNAVAILABLE

if TYPE_CHECKING:
    from .ssh import SSHServer
    from .web import WebTerminal

MAX_CONNECTIONS = 64
MAX_PER_ADDRESS = 16
SNIFF_SECONDS = 3.0
LOGIN_FAILURES = 10
LOGIN_WINDOW = 600
BAN_SECONDS = 900
_HTTP_METHODS = (b"GET ", b"HEAD ", b"POST ", b"PUT ", b"DELETE ", b"OPTIONS ", b"PATCH ", b"CONNECT ",
                 b"TRACE ", b"PRI ")


class LoginGuard:
    def __init__(self):
        self._failures: dict = {}
        self._banned_until: dict = {}
        self._lock = threading.Lock()

    def is_banned(self, ip: str) -> bool:
        with self._lock:
            return self._banned_until.get(ip, 0) > time.monotonic()

    def failed(self, ip: str) -> None:
        now = time.monotonic()
        with self._lock:
            if len(self._failures) > 10000:  # forget old entries from scanners
                self._failures = {key: times for key, times in self._failures.items() if now - times[-1] < LOGIN_WINDOW}
            recent = [moment for moment in self._failures.get(ip, []) if now - moment < LOGIN_WINDOW] + [now]
            banned = len(recent) >= LOGIN_FAILURES
            if banned:
                self._failures.pop(ip, None)
                self._banned_until[ip] = now + BAN_SECONDS
            else:
                self._failures[ip] = recent
        if banned:
            warn(f"Blocked {ip} for {BAN_SECONDS // 60} minutes after {LOGIN_FAILURES} failed logins.")

    def succeeded(self, ip: str) -> None:
        with self._lock:
            self._failures.pop(ip, None)


class Slots:  # open connections, in all and per address
    def __init__(self):
        self._open: dict = {}
        self._lock = threading.Lock()

    def take(self, ip: str) -> bool:
        with self._lock:
            if sum(self._open.values()) >= MAX_CONNECTIONS or self._open.get(ip, 0) >= MAX_PER_ADDRESS:
                return False
            self._open[ip] = self._open.get(ip, 0) + 1
            return True

    def release(self, ip: str) -> None:
        with self._lock:
            self._open[ip] -= 1
            if not self._open[ip]:
                del self._open[ip]


class Gateway:
    def __init__(self, port: int, ssh: SSHServer, web: WebTerminal | None, guard: LoginGuard):
        self.ssh = ssh
        self.web = web
        self.guard = guard
        self._slots = Slots()
        self._stopped = threading.Event()
        self._listener = _listen(port)

    def start(self) -> None:
        threading.Thread(target=self._accept_loop, daemon=True).start()

    def stop(self) -> None:
        self._stopped.set()
        with contextlib.suppress(OSError):
            self._listener.shutdown(socket.SHUT_RDWR)  # wakes up accept()
        with contextlib.suppress(OSError):
            self._listener.close()

    def _accept_loop(self) -> None:
        while True:
            try:
                connection, address = self._listener.accept()
            except OSError:
                if self._stopped.is_set():
                    return
                time.sleep(0.1)  # for example too many open files: try again
                continue
            ip = address[0][7:] if address[0].startswith("::ffff:") else address[0]
            if self.guard.is_banned(ip) or not self._slots.take(ip):
                connection.close()
                continue
            threading.Thread(target=self._serve, args=(connection, ip), daemon=True).start()

    def _serve(self, connection: socket.socket, ip: str) -> None:
        try:
            _tune(connection)
            kind = sniff(connection)
            if kind == "ssh":
                self.ssh.handle(connection, ip)
            elif kind == "http":
                if self.web:
                    self.web.handle(connection, ip)
                else:
                    connection.sendall(UNAVAILABLE)
        except (OSError, EOFError):
            pass
        except Exception:
            warn(f"Unexpected error while serving {ip}:\n{traceback.format_exc().rstrip()}")
        finally:
            with contextlib.suppress(OSError):
                connection.close()
            self._slots.release(ip)


def sniff(connection: socket.socket, timeout: float = SNIFF_SECONDS) -> str:
    deadline = time.monotonic() + timeout
    try:
        while True:
            connection.settimeout(max(deadline - time.monotonic(), 0.001))
            try:
                head = connection.recv(16, socket.MSG_PEEK)
            except socket.timeout:
                return "ssh"  # some SSH clients wait for the server to speak first
            if not head:
                return "closed"
            if head.startswith(b"SSH-"):
                return "ssh"
            if head.startswith(_HTTP_METHODS):
                return "http"
            if not any(known.startswith(head) for known in _HTTP_METHODS + (b"SSH-",)):
                return "unknown"
            time.sleep(0.05)
    finally:
        connection.settimeout(None)


def _listen(port: int) -> socket.socket:
    problem = None
    for family, address in ((socket.AF_INET6, "::"), (socket.AF_INET, "0.0.0.0")):
        try:
            listener = socket.socket(family, socket.SOCK_STREAM)
        except OSError as exc:
            problem = exc
            continue
        try:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            if family == socket.AF_INET6:
                listener.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
            listener.bind((address, port))
            listener.listen(64)
            return listener
        except OSError as exc:
            problem = exc
            listener.close()
    raise Fatal(f"Cannot listen on port {port}: {problem.strerror if problem else 'unknown error'}.")


def _tune(connection: socket.socket) -> None:
    connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)  # keystrokes go out at once
    connection.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
    for option, value in (("TCP_KEEPIDLE", 60), ("TCP_KEEPINTVL", 20), ("TCP_KEEPCNT", 3)):
        if hasattr(socket, option):
            with contextlib.suppress(OSError):
                connection.setsockopt(socket.IPPROTO_TCP, getattr(socket, option), value)
