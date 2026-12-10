from __future__ import annotations

import base64
import contextlib
import hashlib
import hmac
import os
import re
import secrets
import socket
import stat
import subprocess
import threading
import time
from pathlib import Path
from typing import TYPE_CHECKING

from .net import relay
from .output import warn
from .paths import BASE_DIR, RUN_DIR

if TYPE_CHECKING:
    from .config import Config
    from .gateway import LoginGuard
    from .guest import Guest

UNAVAILABLE = (b"HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain; charset=utf-8\r\n"
               b"Connection: close\r\n\r\nThe web terminal is not running. Use SSH or the server console.\n")
MAX_HEAD = 16384
BAD_REQUEST = b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
UNAUTHORIZED = (b'HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="ttyd"\r\nContent-Length: 0\r\n'
                b"Connection: close\r\n\r\n")
TOO_LARGE = b"HTTP/1.1 431 Request Header Fields Too Large\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
_REQUEST_LINE = re.compile(rb"[!#$%&'*+.^_`|~0-9A-Za-z-]+ [\x21-\x7e\x80-\xff]+ HTTP/1\.[01]")
_FIELD_NAME = re.compile(rb"[!#$%&'*+.^_`|~0-9A-Za-z-]+")
_FIELD_VALUE = re.compile(rb"[\t\x20-\x7e\x80-\xff]*")


class WebTerminal:
    def __init__(self, ttyd: Path, guest: Guest, config: Config, guard: LoginGuard):
        self.ttyd = ttyd
        self.guest = guest
        self.config = config
        self.guard = guard
        self.credential = "root:" + secrets.token_hex(16)  # ttyd's own, so the process list never shows PASSWORD
        self.socket_path = str(RUN_DIR / "ttyd.sock")
        if len(self.socket_path.encode()) > 100:  # UNIX socket paths are limited to 108 bytes
            folder = f"/tmp/ubuntuproot-{os.getuid()}-{hashlib.sha1(bytes(BASE_DIR)).hexdigest()[:8]}"
            self.socket_path = folder + "/ttyd.sock"
        self._process = None
        self._stopping = threading.Event()

    def start(self) -> None:
        threading.Thread(target=self._supervise, daemon=True).start()

    def stop(self) -> None:
        self._stopping.set()
        process = self._process
        if process and process.poll() is None:
            process.terminate()
            with contextlib.suppress(subprocess.TimeoutExpired):
                process.wait(timeout=3)
            if process.poll() is None:
                process.kill()

    def handle(self, client: socket.socket, ip: str) -> None:
        upstream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            upstream.connect(self.socket_path)
        except OSError:
            upstream.close()
            with contextlib.suppress(OSError):
                client.sendall(UNAVAILABLE)
            return
        check = PasswordCheck(self.config.password, base64.b64encode(self.credential.encode()), self.guard, ip)

        def inspect(data: bytes) -> bytes:
            try:
                return check.feed(data)
            except Refused as refusal:
                with contextlib.suppress(OSError):
                    client.sendall(refusal.answer)
                raise

        relay(client, upstream, inspect)

    def _supervise(self) -> None:
        crashes = 0
        while not self._stopping.is_set():
            started = time.monotonic()
            try:
                self._process = self._launch()
            except OSError as exc:
                warn(f"Could not start the web terminal: {exc}")
                return
            self._process.wait()
            if self._stopping.is_set():
                return
            crashes = crashes + 1 if time.monotonic() - started < 60 else 1
            if crashes >= 5:
                warn(f"The web terminal keeps stopping; giving up. Details: {RUN_DIR / 'ttyd.log'}")
                return
            warn("The web terminal stopped; restarting it.")
            self._stopping.wait(2 * crashes)

    def _launch(self) -> subprocess.Popen:
        _private_folder(os.path.dirname(self.socket_path))  # ttyd trusts whoever reaches its socket
        with contextlib.suppress(OSError):
            os.unlink(self.socket_path)
        argv = [str(self.ttyd), "--interface", self.socket_path, "--writable", "--check-origin",
                "--credential", self.credential, "--terminal-type", "xterm-256color",
                "--client-option", f"titleFixed=root@{self.config.hostname}",
                "--",  # ttyd 1.7 crashes when the command ends with an option such as -i
                *self.guest.command(self.guest.interactive_shell())]
        RUN_DIR.mkdir(parents=True, exist_ok=True)
        with open(RUN_DIR / "ttyd.log", "wb") as log:
            return subprocess.Popen(argv, env=self.guest.environment("xterm-256color"), stdin=subprocess.DEVNULL,
                                    stdout=log, stderr=log, start_new_session=True)


class Refused(EOFError):  # ends the connection after sending the answer
    def __init__(self, answer: bytes = b""):
        super().__init__()
        self.answer = answer


class PasswordCheck:
    # checks web terminal logins like SSH's; ttyd only sees its own password, on requests that had PASSWORD
    def __init__(self, password: str, token: bytes, guard: LoginGuard, ip: str):
        self.password = b"root:" + password.encode()
        self.token = token
        self.guard = guard
        self.ip = ip
        self._pending = b""
        self._upgraded = False

    def feed(self, data: bytes) -> bytes:
        if self._upgraded:
            return data
        self._pending += data
        passed = []
        while not self._upgraded:
            end = self._pending.find(b"\r\n\r\n")
            if end < 0:
                if len(self._pending) > MAX_HEAD:
                    raise Refused(TOO_LARGE)
                break
            head, self._pending = self._pending[:end], self._pending[end + 4:]
            passed.append(self._request(head))
        if self._upgraded:  # the rest is the terminal's WebSocket traffic
            passed.append(self._pending)
            self._pending = b""
        return b"".join(passed)

    def _request(self, head: bytes) -> bytes:
        if len(head) > MAX_HEAD:
            raise Refused(TOO_LARGE)
        if self.guard.is_banned(self.ip):
            raise Refused()
        lines = head.split(b"\r\n")
        if not _REQUEST_LINE.fullmatch(lines[0]):
            raise Refused(BAD_REQUEST)
        kept, given, upgrade = [lines[0]], [], False
        for line in lines[1:]:
            name, colon, value = line.partition(b":")
            key = name.lower()
            # a body, a folded line or a stray line break could carry a request past this check
            if (not colon or not _FIELD_NAME.fullmatch(name) or not _FIELD_VALUE.fullmatch(value)
                    or key == b"transfer-encoding" or key == b"content-length" and value.strip() != b"0"):
                raise Refused(BAD_REQUEST)
            if key == b"authorization":
                given.append(value.strip())
                continue
            if key == b"upgrade":
                if value.strip().lower() != b"websocket":
                    raise Refused(BAD_REQUEST)
                upgrade = True
            kept.append(line)
        accepted = len(given) == 1 and self._accepts(given[0])
        if given and not accepted:
            self.guard.failed(self.ip)
            if self.guard.is_banned(self.ip):
                raise Refused()
        if accepted:
            self.guard.succeeded(self.ip)
            kept.append(b"Authorization: Basic " + self.token)
        elif upgrade:
            raise Refused(UNAUTHORIZED)
        self._upgraded = upgrade
        return b"\r\n".join(kept) + b"\r\n\r\n"

    def _accepts(self, authorization: bytes) -> bool:
        scheme, _, encoded = authorization.partition(b" ")
        try:
            given = base64.b64decode(encoded.strip(), validate=True)
        except ValueError:
            return False
        return scheme.lower() == b"basic" and hmac.compare_digest(given, self.password)


def _private_folder(path: str) -> None:
    with contextlib.suppress(FileExistsError):
        os.makedirs(path, mode=0o700)
    info = os.lstat(path)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
        raise OSError(f"{path} is not a folder of this user")
    os.chmod(path, 0o700)
