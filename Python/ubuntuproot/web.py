from __future__ import annotations

import contextlib
import hashlib
import os
import socket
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
    from .guest import Guest

UNAVAILABLE = (b"HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain; charset=utf-8\r\n"
               b"Connection: close\r\n\r\nThe web terminal is not running. Use SSH or the server console.\n")


class WebTerminal:
    def __init__(self, ttyd: Path, guest: Guest, config: Config):
        self.ttyd = ttyd
        self.guest = guest
        self.config = config
        self.socket_path = str(RUN_DIR / "ttyd.sock")
        if len(self.socket_path.encode()) > 100:  # UNIX socket paths are limited to 108 bytes
            self.socket_path = f"/tmp/ubuntuproot-{os.getuid()}-{hashlib.sha1(bytes(BASE_DIR)).hexdigest()[:8]}.sock"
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

    def handle(self, client: socket.socket) -> None:
        upstream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            upstream.connect(self.socket_path)
        except OSError:
            upstream.close()
            with contextlib.suppress(OSError):
                client.sendall(UNAVAILABLE)
            return
        relay(client, upstream)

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
                warn(f"The web terminal keeps stopping; giving up (details: {RUN_DIR / 'ttyd.log'}).")
                return
            warn("The web terminal stopped; restarting it.")
            self._stopping.wait(2 * crashes)

    def _launch(self) -> subprocess.Popen:
        with contextlib.suppress(OSError):
            os.unlink(self.socket_path)
        argv = [str(self.ttyd), "--interface", self.socket_path, "--writable", "--check-origin",
                "--credential", f"root:{self.config.password}", "--terminal-type", "xterm-256color",
                "--client-option", f"titleFixed=root@{self.config.hostname}",
                "--",  # ttyd 1.7 crashes when the command ends with an option such as -i
                *self.guest.command(self.guest.interactive_shell())]
        RUN_DIR.mkdir(parents=True, exist_ok=True)
        with open(RUN_DIR / "ttyd.log", "wb") as log:
            return subprocess.Popen(argv, env=self.guest.environment("xterm-256color"), stdin=subprocess.DEVNULL,
                                    stdout=log, stderr=log, start_new_session=True)
