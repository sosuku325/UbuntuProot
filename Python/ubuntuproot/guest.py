from __future__ import annotations

import base64
import contextlib
import hmac
import os
import pkgutil
import posixpath
import re
import shutil
import subprocess
from pathlib import Path
from typing import TYPE_CHECKING

from .config import Config
from .output import Fatal, say, warn
from .paths import ROOTFS_DIR, RUN_DIR
from .unpack import remove, resolve_in_root

if TYPE_CHECKING:
    from .process import Processes
    from .resources import ResourceView

GUEST_HOME = "/root"
GUEST_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
BASHRC = "/etc/ubuntuproot/bashrc"
SHRC = "/etc/ubuntuproot/shrc"
RC_LOCAL_LOG = "/var/log/rc.local.log"
RC_LOCAL_BOILERPLATE = ("exit 0", "touch /var/lock/subsys/local")


class Guest:
    def __init__(self, proot: Path, config: Config, root: Path = ROOTFS_DIR, view: ResourceView | None = None):
        self.proot = proot
        self.root = root
        self.config = config
        self.view = view
        self.no_seccomp = False
        self.shell = self._root_shell()

    def path(self, guest_path: str, follow: bool = True) -> Path:
        return Path(resolve_in_root(str(self.root), guest_path, follow_last=follow))

    def command(self, argv: list) -> list:
        return [str(self.proot), "--root-id", "--verbose=-1", f"--rootfs={self.root}", f"--cwd={GUEST_HOME}",
                "--bind=/dev", "--bind=/proc", "--bind=/sys", *(self.view.binds() if self.view else ()), *argv]

    def environment(self, term: str = "dumb") -> dict:
        env = {"HOME": GUEST_HOME, "USER": "root", "LOGNAME": "root", "SHELL": self.shell, "TERM": term,
               "LANG": "C.UTF-8", "PATH": GUEST_PATH, "HOSTNAME": self.config.hostname,
               "PROOT_TMP_DIR": str(RUN_DIR)}
        if self.no_seccomp:
            env["PROOT_NO_SECCOMP"] = "1"
        if self.view:
            env.update(self.view.environment())
        return env

    def interactive_shell(self, line_mode: bool = False) -> list:
        name = posixpath.basename(self.shell)
        if name == "bash":
            return [self.shell, *(["--noediting"] if line_mode else []), "--rcfile", BASHRC, "-i"]
        if name in ("sh", "ash", "dash", "ksh", "mksh", "busybox"):
            return ["/usr/bin/env", f"ENV={SHRC}", self.shell, "-l"]  # sh reads $ENV, which unsets itself
        return [self.shell, "-l"]

    def probe(self) -> None:
        failure = ""
        for no_seccomp in (False, True):
            self.no_seccomp = no_seccomp
            try:
                result = subprocess.run(self.command([self.shell, "-c", "echo ok"]), env=self.environment(),
                                        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                        timeout=60)
            except subprocess.TimeoutExpired:
                failure = "PRoot did not respond within 60 seconds"
                continue
            if result.stdout.strip() == b"ok":
                if no_seccomp:
                    warn("seccomp is unavailable here, so PRoot runs in a slower compatibility mode.")
                return
            output = (result.stderr or result.stdout).decode(errors="replace").strip()
            failure = output[-400:] or f"exit status {result.returncode}"
        raise Fatal(f"PRoot could not start the system: {failure}\n"
                    "  Very old distributions may not run on this kernel; try a newer OS= version.")

    def pretty_name(self) -> str:
        for candidate in ("/etc/os-release", "/usr/lib/os-release"):
            with contextlib.suppress(OSError):
                text = self.path(candidate).read_text(encoding="utf-8", errors="replace")
                match = re.search(r'^PRETTY_NAME="?([^"\n]*)"?', text, re.M)
                if match:
                    return match.group(1)
        return self.config.os

    def authorizes(self, key) -> bool:
        try:
            lines = self.path("/root/.ssh/authorized_keys").read_text(errors="replace").splitlines()
        except OSError:
            return False
        wanted = key.asbytes()
        for line in lines:
            fields = line.split()
            if not fields or fields[0].startswith("#"):
                continue
            for index, field in enumerate(fields[:-1]):
                if field.startswith(("ssh-", "ecdsa-", "sk-")):
                    with contextlib.suppress(ValueError):
                        if hmac.compare_digest(base64.b64decode(fields[index + 1]), wanted):
                            return True
                    break
        return False

    def start_rc_local(self, processes: Processes) -> None:
        script = self.path("/etc/rc.local")
        try:
            lines = script.read_text(errors="replace").splitlines()
        except OSError:
            return
        if all(not line.strip() or line.lstrip().startswith("#") or line.strip() in RC_LOCAL_BOILERPLATE
               for line in lines):
            return  # the empty rc.local several distributions ship
        if not os.access(script, os.X_OK):
            warn("Skipped /etc/rc.local: it is not executable. Fix: chmod +x /etc/rc.local")
            return
        processes.spawn(self.command(["/bin/sh", "-c", f"exec /etc/rc.local >>{RC_LOCAL_LOG} 2>&1"]),
                        env=self.environment(), stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        say(f"Started /etc/rc.local; its output goes to {RC_LOCAL_LOG}.")

    def provision(self) -> None:
        full = self.config.hostname
        short = full.split(".")[0]

        def fill(template: str) -> str:
            return _template(template).replace("@FULL@", full).replace("@SHORT@", short)

        self.write_file("/etc/hostname", full + "\n")
        self._write_hosts(full, short)
        self._write_resolv_conf()
        self.write_file(BASHRC, fill("bashrc"))
        self.write_file(SHRC, fill("shrc"))
        self.write_file("/usr/local/bin/hostname", fill("hostname"), mode=0o755)
        self._add_host_groups()
        self.path("/var/log").mkdir(parents=True, exist_ok=True)
        if self.path("/etc/apt").is_dir():
            # apt 2.3.2+'s default; read first, so any other setting wins
            self.write_file("/etc/apt/apt.conf.d/00ubuntuproot", _template("apt-defaults.conf"))
            self.write_file("/etc/apt/apt.conf.d/99ubuntuproot", _template("apt.conf"))
        self._configure_pacman()
        self._clean_up_v2()

    def write_file(self, guest_path: str, text: str, mode: int = 0o644) -> None:
        target = self.path(guest_path, follow=False)
        with contextlib.suppress(OSError, UnicodeDecodeError):
            if not target.is_symlink() and target.read_text(encoding="utf-8") == text:
                return
        target.parent.mkdir(parents=True, exist_ok=True)
        temporary = target.with_name(target.name + ".ubuntuproot-new")
        remove(str(temporary))  # a leftover could be a link
        temporary.write_text(text, encoding="utf-8")
        temporary.chmod(mode)
        os.replace(temporary, target)  # never write through a symlink

    def _root_shell(self) -> str:
        with contextlib.suppress(OSError):
            for line in self.path("/etc/passwd").read_text(errors="replace").splitlines():
                fields = line.split(":")
                if (len(fields) >= 7 and fields[0] == "root" and fields[6]
                        and posixpath.basename(fields[6]) not in ("nologin", "false")
                        and os.path.lexists(self.path(fields[6]))):
                    return fields[6]
        return "/bin/sh"

    def _write_hosts(self, full: str, short: str) -> None:
        marker = "# added by UbuntuProot"
        try:
            lines = self.path("/etc/hosts").read_text(errors="replace").splitlines()
        except OSError:
            lines = []
        lines = [line for line in lines if not line.endswith(marker)]
        if not any(line.split()[:1] == ["127.0.0.1"] for line in lines):
            lines.insert(0, "127.0.0.1\tlocalhost")
        if not any(line.split()[:1] == ["::1"] for line in lines):
            lines.append("::1\tlocalhost ip6-localhost ip6-loopback")
        names = full if full == short else f"{full} {short}"
        lines.append(f"127.0.1.1\t{names}\t{marker}")
        self.write_file("/etc/hosts", "\n".join(lines) + "\n")

    def _write_resolv_conf(self) -> None:
        if self.config.dns:
            self.write_file("/etc/resolv.conf", "".join(f"nameserver {address}\n" for address in self.config.dns))
            return
        with contextlib.suppress(OSError):
            self.write_file("/etc/resolv.conf", Path("/etc/resolv.conf").read_text(encoding="utf-8"))

    def _add_host_groups(self) -> None:
        # avoids "groups: cannot find name for group ID" at every login
        group_file = self.path("/etc/group")
        try:
            text = group_file.read_text(errors="replace")
        except OSError:
            return
        known = {fields[2] for fields in (line.split(":") for line in text.splitlines()) if len(fields) > 2}
        missing = sorted({os.getgid(), *os.getgroups()} - {int(gid) for gid in known if gid.isdigit()})
        if missing:
            text = text if text.endswith("\n") or not text else text + "\n"
            self.write_file("/etc/group", text + "".join(f"host{gid}:x:{gid}:\n" for gid in missing))

    def _configure_pacman(self) -> None:
        # pacman's free-space check and download sandbox don't work under PRoot
        config = self.path("/etc/pacman.conf")
        if not config.is_file():
            return
        text = config.read_text(errors="replace")
        updated = re.sub(r"^CheckSpace", "#CheckSpace", text, flags=re.M)
        if self._pacman_major_version() >= 7 and not re.search(r"^DisableSandbox", updated, re.M):
            updated = re.sub(r"^\[options\][^\n]*$", "[options]\nDisableSandbox", updated, count=1, flags=re.M)
        if updated != text:
            self.write_file("/etc/pacman.conf", updated)

    def _pacman_major_version(self) -> int:
        with contextlib.suppress(OSError):
            for entry in os.listdir(self.path("/var/lib/pacman/local")):
                match = re.fullmatch(r"pacman-(\d+)\..*", entry)
                if match:
                    return int(match.group(1))
        return 0

    def _clean_up_v2(self) -> None:
        with contextlib.suppress(OSError):
            self.path("/etc/apt/apt.conf.d/99proot-settings", follow=False).unlink()  # v2 disabled signature checks
        old_rc = self.path("/.custom_rc", follow=False)
        if not old_rc.exists():
            return
        bashrc = self.path("/root/.bashrc", follow=False)
        with contextlib.suppress(OSError):
            if bashrc.read_text().strip() == "source /.custom_rc":
                skeleton = self.path("/etc/skel/.bashrc")
                if skeleton.is_file():
                    shutil.copyfile(skeleton, bashrc)
                else:
                    bashrc.unlink()
        for leftover in ("/.custom_rc", "/.setup_done"):
            with contextlib.suppress(OSError):
                self.path(leftover, follow=False).unlink()


def _template(name: str) -> str:
    return pkgutil.get_data(__package__, "templates/" + name).decode("utf-8")
