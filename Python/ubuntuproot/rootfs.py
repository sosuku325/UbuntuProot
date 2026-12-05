from __future__ import annotations

import json
import os
import re
import tarfile
from datetime import datetime, timezone
from pathlib import Path

from . import net, registry
from .arch import Arch
from .config import Config
from .output import Fatal, say, warn
from .paths import BASE_DIR, DATA_DIR, ROOTFS_DIR, RUN_DIR, STATE_FILE
from .unpack import extract_tar, remove

_TARBALL_SUFFIXES = (".tar", ".tar.gz", ".tgz", ".tar.xz", ".txz", ".tar.bz2", ".tbz2", ".tar.zst")


def ensure(config: Config, arch: Arch) -> None:
    if not ROOTFS_DIR.exists():
        if (BASE_DIR / "rootfs").is_dir():
            raise Fatal("Found ./rootfs from UbuntuProot v2. Move it to ./vps/rootfs to keep your files, "
                        "or delete it to install a fresh system.")
        _install(config.os, arch)
        return
    state = _read_state()
    installed = state.get("os")
    if installed and _normalize(installed) != _normalize(config.os):
        raise Fatal(f"This VPS was installed from {installed}, but .env now says OS={config.os}.\n"
                    f"  To switch, delete the folder vps/rootfs (this erases everything inside the VPS).\n"
                    f"  To keep the current system, set OS={installed} again.")
    if not installed:
        _write_state(dict(state, os=config.os))


def _install(os_spec: str, arch: Arch) -> None:
    staging = DATA_DIR / "rootfs.partial"
    download = RUN_DIR / "rootfs.download"
    remove(str(staging))
    staging.mkdir(parents=True)
    try:
        if re.match(r"https?://", os_spec):
            say(f"Downloading {os_spec}…")
            try:
                net.download(os_spec, download)
            except (OSError, ValueError) as exc:
                raise Fatal(f"Could not download OS={os_spec}: {net.reason(exc)}") from None
            origin, skipped = os_spec, _unpack(download, staging, os_spec)
        elif os_spec.startswith(("/", "./", "../", "~")) or os_spec.lower().endswith(_TARBALL_SUFFIXES):
            archive = BASE_DIR / Path(os_spec).expanduser()
            if not archive.is_file():
                raise Fatal(f"OS={os_spec}: {archive} not found.")
            say(f"Installing {archive.name}…")
            origin, skipped = str(archive), _unpack(archive, staging, os_spec)
        else:
            origin, skipped = registry.pull(registry.ImageRef.parse(os_spec), arch, staging)
        _flatten_single_directory(staging)
        if not any((staging / name).exists() for name in ("bin", "usr", "etc")):
            raise Fatal(f"OS={os_spec} does not contain a Linux system: no /bin, /usr or /etc.")
    except BaseException:
        remove(str(staging))
        raise
    finally:
        remove(str(download))
    os.rename(staging, ROOTFS_DIR)
    if skipped:
        warn(f"Skipped {skipped} file{'' if skipped == 1 else 's'} of the system image that could not be unpacked.")
    _write_state({"os": os_spec, "origin": origin, "arch": arch.docker,
                  "installed": datetime.now(timezone.utc).isoformat(timespec="seconds")})


def _unpack(archive: Path, staging: Path, os_spec: str) -> int:
    try:
        return extract_tar(archive, staging)
    except tarfile.TarError as exc:
        raise Fatal(f"OS={os_spec} could not be unpacked as a tar archive: {exc}") from None


def _normalize(spec: str) -> str:
    try:
        return str(registry.ImageRef.parse(spec))
    except Fatal:
        return spec.strip()


def _read_state() -> dict:
    try:
        return json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def _write_state(state: dict) -> None:
    temporary = STATE_FILE.with_suffix(".tmp")
    temporary.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")
    os.replace(temporary, STATE_FILE)


def _flatten_single_directory(root: Path) -> None:
    entries = list(root.iterdir())
    if len(entries) == 1 and entries[0].is_dir() and not entries[0].is_symlink():
        holder = root / ".ubuntuproot-flatten"
        os.rename(entries[0], holder)
        for child in list(holder.iterdir()):
            os.rename(child, root / child.name)
        holder.rmdir()
