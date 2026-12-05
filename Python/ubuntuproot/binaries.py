from __future__ import annotations

import contextlib
import io
import os
import shutil
import tarfile
from pathlib import Path

from . import net
from .arch import Arch
from .output import Fatal, say, warn
from .paths import BIN_DIR

PROOT_RELEASE = "https://github.com/proot-me/proot/releases/latest/download/"
PROOT_GITLAB = "https://proot.gitlab.io/proot/bin/proot"
ALPINE_REPO = "https://dl-cdn.alpinelinux.org/alpine/latest-stable/community/{}/"
TTYD_RELEASE = "https://github.com/tsl0922/ttyd/releases/latest/download/"


def ensure_proot(arch: Arch) -> Path:
    path = BIN_DIR / "proot"
    if not path.exists():
        say("Downloading PRoot…")
        sources = []
        if arch.machine == "x86_64":
            sources.append(("github.com/proot-me", lambda dest: _download_release(PROOT_RELEASE, "proot", dest)))
            sources.append(("proot.gitlab.io", lambda dest: net.download(PROOT_GITLAB, dest)))
        sources.append(("Alpine Linux", lambda dest: _download_alpine_file(
            arch, "proot-static", "usr/bin/proot.static", dest)))
        _install(path, sources)
    return path


def ensure_ttyd(arch: Arch) -> Path | None:
    path = BIN_DIR / "ttyd"
    if path.exists():
        return path
    if not arch.ttyd:
        warn("There is no web terminal build for this CPU; use SSH or the console.")
        return None
    say("Downloading ttyd (web terminal)…")
    asset = "ttyd." + arch.ttyd
    try:
        _install(path, [("github.com/tsl0922", lambda dest: _download_release(TTYD_RELEASE, asset, dest))])
    except Fatal as exc:
        warn(f"Web terminal disabled. {exc}")
        return None
    return path


def _install(path: Path, sources: list) -> None:
    staging = path.with_name(path.name + ".new")
    problems = []
    for name, fetch_into in sources:
        try:
            fetch_into(staging)
            with open(staging, "rb") as file:
                if file.read(4) != b"\x7fELF":
                    raise ValueError("not a Linux executable")
            staging.chmod(0o755)
            os.replace(staging, path)
            return
        except Exception as exc:
            problems.append(f"{name}: {net.reason(exc)}")
    with contextlib.suppress(OSError):
        staging.unlink()
    raise Fatal(f"Could not download {path.name}:\n  " + "\n  ".join(problems))


def _download_release(base_url: str, asset: str, dest: Path) -> None:
    try:
        sums = _parse_sha256sums(net.fetch(base_url + "SHA256SUMS").decode())
    except (OSError, ValueError):
        sums = {}
    net.download(base_url + asset, dest, sha256=sums.get(asset))


def _parse_sha256sums(text: str) -> dict:
    sums = {}
    for line in text.splitlines():
        parts = line.split()
        if len(parts) == 2 and len(parts[0]) == 64:
            sums[parts[1].lstrip("*")] = parts[0].lower()
    return sums


def _download_alpine_file(arch: Arch, package: str, member: str, dest: Path) -> None:
    repo = ALPINE_REPO.format(arch.alpine)
    with tarfile.open(fileobj=io.BytesIO(net.fetch(repo + "APKINDEX.tar.gz")), mode="r:gz") as index:
        text = index.extractfile("APKINDEX").read().decode("utf-8", "replace")
    for record in text.split("\n\n"):
        fields = dict(line.split(":", 1) for line in record.splitlines() if line[1:2] == ":")
        if fields.get("P") == package:
            version = fields["V"]
            break
    else:
        raise ValueError(f"{package} is not in the Alpine repository for {arch.alpine}")
    apk = dest.with_name(dest.name + ".apk")
    net.download(f"{repo}{package}-{version}.apk", apk)
    try:
        with tarfile.open(str(apk), mode="r:gz") as archive, open(dest, "wb") as out:
            shutil.copyfileobj(archive.extractfile(member), out)
    finally:
        apk.unlink()
