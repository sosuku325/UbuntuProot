from __future__ import annotations

import contextlib
import os
import pty
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

import build
from ubuntuproot.unpack import remove, resolve_in_root

if not build.is_current(build.sources()):
    raise RuntimeError("UbuntuProot.pyz is older than the sources. Run: python build.py")

WORK_DIR = Path(os.environ.get("UBUNTUPROOT_TEST_DIR", tempfile.gettempdir())) / "ubuntuproot-tests"
HOSTNAME = "myvps.example"
PASSWORD = "correct-horse-battery"
SSH_OPTIONS = "-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR"
_TOOLS = ("ssh", "sftp", "scp", "ssh-keygen", "curl", "setsid")
_ANSI = re.compile(rb"\x1b\[[0-9;?]*[A-Za-z]")

requires_linux_tools = unittest.skipUnless(
    sys.platform == "linux" and all(map(shutil.which, _TOOLS)), "needs Linux with " + ", ".join(_TOOLS))

# refreshes the package lists and installs nano with whatever package manager the system has
PACKAGE_CHECK = r"""
if command -v apt-get >/dev/null; then update="apt-get update"
  install="env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends nano"
elif command -v apk >/dev/null; then update="apk update"; install="apk add nano"
elif command -v pacman >/dev/null; then update="pacman -Sy --noconfirm"; install="pacman -S --noconfirm --needed nano"
elif command -v dnf >/dev/null; then update="dnf -y makecache"; install="dnf -y install nano"
elif command -v microdnf >/dev/null; then update="microdnf makecache"; install="microdnf -y install nano"
elif command -v yum >/dev/null; then update="yum -y makecache"; install="yum -y install nano"
elif command -v zypper >/dev/null; then update="zypper -n refresh"; install="zypper -n install nano"
fi
$update >/tmp/update.log 2>&1 || { tail -5 /tmp/update.log; exit 1; }
grep '^W:' /tmp/update.log
$install >/tmp/install.log 2>&1 || { tail -5 /tmp/install.log; exit 2; }
command -v nano
"""


class Server:
    def __init__(self, name: str, os_spec: str):
        self.folder = WORK_DIR / name
        self.port = free_port()
        self.rootfs = self.folder / "vps" / "rootfs"
        self.process = None
        self._terminal = -1
        self._output = bytearray()
        self._lock = threading.Lock()
        remove(str(self.folder))
        self.folder.mkdir(parents=True)
        shutil.copy(str(build.TARGET), str(self.folder))
        (self.folder / ".env").write_text(f"OS={os_spec}\nHOSTNAME={HOSTNAME}\nPASSWORD={PASSWORD}\n"
                                          f"PORT={self.port}\n")

    def start(self, timeout: float = 1200) -> bool:
        terminal, child = pty.openpty()  # the panel console is a terminal too
        env = {key: value for key, value in os.environ.items() if key != "SERVER_PORT"}
        self.process = subprocess.Popen([sys.executable, build.TARGET.name], cwd=str(self.folder), env=env,
                                        stdin=child, stdout=child, stderr=child, start_new_session=True)
        os.close(child)
        since = self.mark()
        self._terminal = terminal
        threading.Thread(target=self._read, args=(terminal,), daemon=True).start()
        return self.wait_for("Ready:", timeout, since)

    def stop(self, timeout: float = 30) -> float | None:
        if self.process is None or self.process.poll() is not None:
            return 0.0
        started = time.monotonic()
        with contextlib.suppress(ProcessLookupError):
            os.killpg(self.process.pid, signal.SIGINT)  # the panel's stop signal, as tini -g forwards it
        try:
            self.process.wait(timeout)
        except subprocess.TimeoutExpired:
            self.process.kill()
            return None
        return time.monotonic() - started

    def delete(self) -> None:
        self.stop()
        for pid in running_from(self.folder):
            with contextlib.suppress(OSError):
                os.kill(pid, signal.SIGKILL)
        remove(str(self.folder))

    def authorize(self, key: Path) -> None:
        authorized = Path(resolve_in_root(str(self.rootfs), "/root/.ssh/authorized_keys"))
        authorized.parent.mkdir(parents=True, exist_ok=True)
        authorized.write_text("# ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAdisabled\n" + key.with_suffix(".pub").read_text())

    def ssh(self, key: Path) -> str:
        return f"ssh -i {key} -o BatchMode=yes -p {self.port} {SSH_OPTIONS} root@127.0.0.1"

    def console(self, line: str) -> None:
        os.write(self._terminal, line.encode() + b"\n")

    def output(self, since: int = 0) -> str:
        with self._lock:
            data = bytes(self._output[since:])
        return _ANSI.sub(b"", data).decode("utf-8", "replace").replace("\r", "")

    def mark(self) -> int:
        with self._lock:
            return len(self._output)

    def wait_for(self, text: str, timeout: float = 60, since: int = 0) -> bool:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if text in self.output(since):
                return True
            if self.process.poll() is not None:
                time.sleep(0.5)
                return text in self.output(since)
            time.sleep(0.2)
        return False

    def _read(self, terminal: int) -> None:
        try:
            while True:
                data = os.read(terminal, 65536)
                if not data:
                    break
                with self._lock:
                    self._output += data
        except OSError:  # EIO once the server has exited
            pass
        finally:
            os.close(terminal)


def ssh_key() -> Path:
    key = WORK_DIR / "id_ed25519"
    if not key.exists():
        WORK_DIR.mkdir(parents=True, exist_ok=True)
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(key)], check=True)
    return key


def run(command: str, data: str | None = None, timeout: float = 120, env: dict | None = None):
    return subprocess.run(command, shell=True, input=data, capture_output=True, text=True, timeout=timeout, env=env)


def memory_limit() -> int | None:
    try:
        path = Path("/proc/self/cgroup").read_text().split("::", 1)[1].strip().lstrip("/")
        text = Path("/sys/fs/cgroup", path, "memory.max").read_text().strip()
    except (OSError, IndexError):
        return None
    return int(text) if text.isdigit() else None


def cpu_limit() -> int | None:  # the CPUs taskset leaves us, when fewer than the machine has
    allowed = len(os.sched_getaffinity(0))
    total = len(re.findall(r"^processor\s*:", Path("/proc/cpuinfo").read_text(), re.M))
    return allowed if allowed < total else None


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def pids_of(*argv: str) -> list:
    wanted = ("\0".join(argv) + "\0").encode()  # the exact command line, so shells running it don't match
    return [pid for pid in _pids() if _read_proc(pid, "cmdline") == wanted]


def showing(text: str) -> list:  # processes whose command line contains text
    return [pid for pid in _pids() if text.encode() in _read_proc(pid, "cmdline")]


def running_from(folder: Path) -> list:
    found = []
    for pid in _pids():
        with contextlib.suppress(OSError):
            if os.readlink(f"/proc/{pid}/exe").startswith(f"{folder}/"):
                found.append(pid)
    return found


def traced(pid: int) -> bool:
    for line in _read_proc(pid, "status").decode().splitlines():
        if line.startswith("TracerPid:"):
            return line.split()[1] != "0"
    return False


def _pids() -> list:
    return [int(name) for name in os.listdir("/proc") if name.isdigit()]


def _read_proc(pid: int, name: str) -> bytes:
    try:
        return Path(f"/proc/{pid}/{name}").read_bytes()
    except OSError:
        return b""
