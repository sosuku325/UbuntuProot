from __future__ import annotations

import contextlib
import functools
import os
import shutil
import sys
import termios
import threading
import tty
from typing import TYPE_CHECKING

from .output import say, warn
from .process import GuestProcess, write_all

if TYPE_CHECKING:
    from .guest import Guest
    from .process import Processes


class PanelConsole:
    def __init__(self, guest: Guest, processes: Processes):
        self.guest = guest
        self.processes = processes
        self._session = None
        self._pending: list = []  # typed while the shell (re)starts
        self._lock = threading.Lock()
        self._saved_mode = None
        self._stopping = threading.Event()

    @staticmethod
    def available() -> bool:
        return os.isatty(0)

    def start(self) -> None:
        self._saved_mode = termios.tcgetattr(0)
        tty.setcbreak(0)  # the shell echoes input itself
        threading.Thread(target=self._shell_loop, daemon=True).start()
        threading.Thread(target=self._input_loop, daemon=True).start()

    def stop(self) -> None:
        self._stopping.set()
        session = self._session
        if session:
            session.stop_forwarding()
        if self._saved_mode:
            with contextlib.suppress(termios.error):
                termios.tcsetattr(0, termios.TCSADRAIN, self._saved_mode)

    def _shell_loop(self) -> None:
        while not self._stopping.is_set():
            columns, rows = shutil.get_terminal_size((80, 24))
            try:  # the panel sends whole lines and shows output line by line: no line editing, no pager
                session = GuestProcess(self.guest, self.processes, self.guest.interactive_shell(line_mode=True),
                                       size=(columns, rows), extra_env={"PAGER": "cat"})
            except OSError as exc:
                warn(f"Could not start the console shell: {exc}")
                return
            with self._lock:
                self._session = session
                with contextlib.suppress(OSError):
                    for data in self._pending:
                        write_all(session.stdin, data)
                self._pending.clear()
            session.copy_output(functools.partial(write_all, sys.stdout.fileno()))
            with self._lock:
                self._session = None
            session.close()
            if self._stopping.wait(1):
                return
            say("The console shell exited; starting a new one.")

    def _input_loop(self) -> None:
        while not self._stopping.is_set():
            try:
                data = os.read(0, 4096)
            except OSError:
                return
            if not data:
                return
            with self._lock:
                session = self._session
                if session is None:
                    self._pending.append(data)
                    continue
            with contextlib.suppress(OSError):
                write_all(session.stdin, data)
