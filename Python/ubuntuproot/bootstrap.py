from __future__ import annotations

import contextlib
import hashlib
import importlib
import os
import socket
import subprocess
import sys
import warnings
from pathlib import Path

from . import net
from .config import Config
from .output import Fatal, say, warn
from .paths import DATA_DIR, ENV_FILE, PY_LIB_DIR, RUN_DIR

PIP_ZIPAPP = "https://bootstrap.pypa.io/pip/pip.pyz"
_RESTARTED = "UBUNTUPROOT_RESTARTED"

_lock = None


def prepare() -> Config:
    warnings.simplefilter("ignore")
    restarted = os.environ.pop(_RESTARTED, None) is not None
    config = Config.load(ENV_FILE, quiet=restarted)  # its warnings were shown before the restart
    _lock_data_dir()
    _ensure_paramiko(restarted)
    return config


def _lock_data_dir() -> None:
    global _lock
    DATA_DIR.mkdir(exist_ok=True)
    # abstract socket shared with the Node.js version; freed when the process ends
    _lock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        _lock.bind("\0ubuntuproot-" + hashlib.sha1(str(DATA_DIR).encode()).hexdigest())
    except OSError:
        raise Fatal("UbuntuProot is already running from this folder.") from None


def _ensure_paramiko(restarted: bool) -> None:
    sys.path.insert(0, str(PY_LIB_DIR))
    try:
        importlib.import_module("paramiko")
        return
    except ImportError:
        if restarted:
            raise Fatal(f"paramiko was installed but cannot be loaded. Delete {PY_LIB_DIR} and start again.") from None
    say("Installing paramiko…")
    PY_LIB_DIR.mkdir(parents=True, exist_ok=True)
    output = ""
    try:
        for pip in _pip_commands():
            # --prefer-binary: an older wheel rather than a build that needs compilers the host may lack
            result = subprocess.run(pip + ["install", "--target", str(PY_LIB_DIR), "--upgrade", "--quiet",
                                           "--prefer-binary", "--no-cache-dir", "--disable-pip-version-check",
                                           "--no-warn-script-location", "paramiko"],
                                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                    env=dict(os.environ, PIP_NO_INPUT="1"))
            if result.returncode == 0:
                break
            output = result.stdout.decode(errors="replace").strip()
        else:
            raise Fatal("pip could not install paramiko:\n  " + "\n  ".join(output.splitlines()[-12:]))
    finally:
        with contextlib.suppress(OSError):
            (RUN_DIR / "pip.pyz").unlink()
    _restart()  # the new packages load cleanly in a fresh interpreter


def _pip_commands():
    yield [sys.executable, "-m", "pip"]
    if sys.version_info < (3, 9):
        return  # pip.pyz needs Python 3.9+
    zipapp = RUN_DIR / "pip.pyz"
    try:
        net.download(PIP_ZIPAPP, zipapp)
    except (OSError, ValueError) as exc:
        warn(f"Could not download pip.pyz: {net.reason(exc)}")
        return
    yield [sys.executable, str(zipapp)]


def _restart() -> None:
    os.environ[_RESTARTED] = "1"
    if Path(sys.argv[0]).name == "__main__.py":  # started from source with "python -m ubuntuproot"
        os.execv(sys.executable, [sys.executable, "-m", __package__, *sys.argv[1:]])
    os.execv(sys.executable, [sys.executable, *sys.argv])
