from __future__ import annotations

import contextlib
import fcntl
import functools
import os
import pty
import selectors
import signal
import struct
import subprocess
import sys
import termios
import threading
import time
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .guest import Guest

# Status pipe on fd 3: sh only handles single-digit descriptors. TIOCSCTTY: job control and Ctrl+C.
_LAUNCHER = (
    "import fcntl, os, signal, sys, termios\n"
    "for number in (signal.SIGPIPE, signal.SIGXFSZ): signal.signal(number, signal.SIG_DFL)\n"
    "status = int(sys.argv[1])\n"
    "if status != 3: os.dup2(status, 3); os.close(status)\n"
    "if os.isatty(0): fcntl.ioctl(0, termios.TIOCSCTTY, 0)\n"
    "os.execv(sys.argv[2], sys.argv[2:])\n"
)


class Processes:
    def __init__(self, proot: Path):
        self._proot = str(proot)
        self._running: set = set()
        self._lock = threading.Lock()

    def spawn(self, argv: list, **options) -> subprocess.Popen:
        # own session: the panel's stop signal to our process group must not reach them
        process = subprocess.Popen(argv, start_new_session=True, **options)
        with self._lock:
            self._running.add(process)
        return process

    def reap(self) -> None:
        with self._lock:
            self._running = {process for process in self._running if process.poll() is None}

    def stop_all(self, grace: float = 3.0) -> None:  # PRoot ignores SIGTERM: signal what it traces
        # also when vps/bin/proot was deleted meanwhile, to be updated
        tracers = {pid for pid in _pids() if _executable(pid) in (self._proot, self._proot + " (deleted)")}
        for number in (signal.SIGTERM, signal.SIGKILL):
            victims = [pid for pid in _pids() if _tracer(pid) in tracers]
            for pid in victims:
                with contextlib.suppress(OSError):
                    os.kill(pid, number)
            deadline = time.monotonic() + grace
            while number == signal.SIGTERM and time.monotonic() < deadline and any(map(_alive, victims)):
                time.sleep(0.1)
        for pid in tracers:
            with contextlib.suppress(OSError):
                os.kill(pid, signal.SIGKILL)
        with self._lock:
            for process in self._running:
                with contextlib.suppress(subprocess.TimeoutExpired):
                    process.wait(timeout=2)


class GuestProcess:
    def __init__(self, guest: Guest, processes: Processes, argv: list,
                 term: str = "dumb", size: tuple | None = None, extra_env: dict | None = None):
        # the command's own exit status: PRoot runs on while background jobs do
        status_read, status_write = os.pipe()
        wrapper = ["/bin/sh", "-c", '"$@" 3>&-; s=$?; echo $s >&3; exit $s', "sh", *argv]
        launch = [sys.executable, "-I", "-S", "-c", _LAUNCHER, str(status_write), *guest.command(wrapper)]
        env = dict(guest.environment(term), **(extra_env or {}))
        self.pty = size is not None
        self.exit_code = 255
        self._closers = []
        try:
            if self.pty:
                master, slave = pty.openpty()
                self._closers.append(functools.partial(os.close, master))
                set_window_size(master, *size)
                try:
                    self.proc = processes.spawn(launch, env=env, stdin=slave, stdout=slave, stderr=slave,
                                                pass_fds=(status_write,))
                finally:
                    os.close(slave)
                self.stdin = self.stdout = master
                self.stderr = None
            else:
                self.proc = processes.spawn(launch, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                            stderr=subprocess.PIPE, pass_fds=(status_write,))
                self._closers += [self.proc.stdout.close, self.proc.stderr.close]
                self.stdin, self.stdout, self.stderr = (stream.fileno() for stream in
                                                        (self.proc.stdin, self.proc.stdout, self.proc.stderr))
        except BaseException:
            self.close()
            os.close(status_read)
            raise
        finally:
            os.close(status_write)
        self._status = status_read
        self._wake_read, self._wake_write = os.pipe()
        self._closers += [functools.partial(os.close, fd) for fd in (status_read, self._wake_read, self._wake_write)]

    def resize(self, columns: int, rows: int) -> None:
        if self.pty:
            set_window_size(self.stdout, columns, rows)

    def close_stdin(self) -> None:
        if not self.pty:
            with contextlib.suppress(OSError):
                self.proc.stdin.close()

    def hang_up(self) -> None:
        # PRoot ignores SIGHUP: hang up the shell and its foreground job directly
        if self.pty:
            with contextlib.suppress(OSError):
                os.killpg(os.tcgetpgrp(self.stdout), signal.SIGHUP)
            for wrapper in _children(self.proc.pid):
                for shell in _children(wrapper):
                    with contextlib.suppress(OSError):
                        os.kill(shell, signal.SIGHUP)
        self.stop_forwarding()

    def stop_forwarding(self) -> None:
        with contextlib.suppress(OSError):
            os.write(self._wake_write, b"x")

    def copy_output(self, write_out, write_err=None) -> int:
        streams = {self.stdout: write_out}
        if self.stderr is not None:
            streams[self.stderr] = write_err or write_out
        status = b""
        finished = False
        with selectors.DefaultSelector() as selector:
            for fd in (*streams, self._wake_read, self._status):
                selector.register(fd, selectors.EVENT_READ)
            while streams:
                ready = [key.fd for key, _ in selector.select(0.2 if finished else 1.0)]
                if not ready:
                    if finished:
                        break
                    finished = self.proc.poll() is not None
                    continue
                if self._wake_read in ready:
                    break
                for fd in ready:
                    if fd == self._status:
                        chunk = os.read(fd, 64)
                        status += chunk
                        if not chunk or b"\n" in status:
                            finished = True
                            selector.unregister(fd)
                        continue
                    try:
                        data = os.read(fd, 65536)
                    except OSError:  # EIO once the terminal is closed
                        data = b""
                    if not data:
                        del streams[fd]
                        selector.unregister(fd)
                        continue
                    try:
                        streams[fd](data)
                    except Exception:
                        return self.exit_code
        if status.strip().isdigit():
            self.exit_code = int(status)
        elif self.proc.poll() is not None and self.proc.returncode >= 0:
            self.exit_code = self.proc.returncode
        return self.exit_code

    def close(self) -> None:
        closers, self._closers = self._closers, []
        for close in closers:
            with contextlib.suppress(OSError):
                close()
        if not self.pty and hasattr(self, "proc"):
            self.close_stdin()


def set_window_size(fd: int, columns: int, rows: int) -> None:
    with contextlib.suppress(OSError):
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", max(rows, 1), max(columns, 1), 0, 0))


def write_all(fd: int, data: bytes) -> None:
    view = memoryview(data)
    while view:
        view = view[os.write(fd, view):]


def _pids() -> list:
    return [int(name) for name in os.listdir("/proc") if name.isdigit()]


def _executable(pid: int) -> str:
    try:
        return os.readlink(f"/proc/{pid}/exe")
    except OSError:
        return ""


def _tracer(pid: int) -> int:
    with contextlib.suppress(OSError, ValueError):
        with open(f"/proc/{pid}/status") as status:
            for line in status:
                if line.startswith("TracerPid:"):
                    return int(line.split()[1])
    return 0


def _stat_fields(pid: int) -> list:
    try:
        with open(f"/proc/{pid}/stat") as stat_file:
            return stat_file.read().rsplit(")", 1)[1].split()
    except (OSError, IndexError):
        return []


def _alive(pid: int) -> bool:
    fields = _stat_fields(pid)
    return bool(fields) and fields[0] != "Z"


def _children(pid: int) -> list:
    return [child for child in _pids() if _stat_fields(child)[1:2] == [str(pid)]]
