from __future__ import annotations

import contextlib
import errno
import os
import posixpath
import shutil
import sys
import tarfile
from collections import deque
from pathlib import Path

from .output import Fatal

_WHITEOUT = ".wh."  # image layers mark deleted files and directories with these
_OPAQUE = ".wh..wh..opq"


def extract_tar(archive: Path, root: Path, whiteouts: bool = False) -> int:
    with open(archive, "rb") as file:
        if file.read(4) == b"\x28\xb5\x2f\xfd" and sys.version_info < (3, 14):
            raise Fatal("This system image is compressed with zstd, which needs Python 3.14 or newer.")
    if whiteouts:
        _apply_whiteouts(archive, root)
    skipped = 0
    directories = []
    with tarfile.open(str(archive), mode="r|*") as tar:
        for member in _members(tar):
            name = _member_path(member.name)
            if name is None or member.isdev() or posixpath.basename(name).startswith(_WHITEOUT):
                continue
            try:
                target = resolve_in_root(str(root), name, follow_last=False)  # links can't lead outside root
                remove(target, keep_directory=member.isdir())
                if member.isdir():
                    os.makedirs(target, exist_ok=True)
                    directories.append((target, member.mode, member.mtime))
                else:
                    _unpack_entry(tar, member, root, target)
            except OSError as exc:
                if exc.errno in (errno.ENOSPC, errno.EDQUOT):
                    raise Fatal("Not enough disk space to unpack the system.") from None
                skipped += 1
    for path, mode, mtime in directories:  # last, so they stay writable while unpacking
        with contextlib.suppress(OSError):
            os.chmod(path, (mode & 0o7777) | 0o700)
            os.utime(path, (mtime, mtime))
    return skipped


# not TarFile.extract: it follows links, and a missing link target makes it skip the rest of a stream
def _unpack_entry(tar: tarfile.TarFile, member: tarfile.TarInfo, root: Path, target: str) -> None:
    os.makedirs(os.path.dirname(target), exist_ok=True)
    if member.issym():
        os.symlink(member.linkname, target)
    elif member.islnk():
        source = _member_path(member.linkname)
        if source is None:
            raise OSError(errno.EINVAL, "link target outside the archive", member.linkname)
        os.link(resolve_in_root(str(root), source, follow_last=False), target, follow_symlinks=False)
    else:
        with tar.extractfile(member) as data, open(target, "wb") as out:
            shutil.copyfileobj(data, out)
        os.chmod(target, member.mode & 0o7777)
        os.utime(target, (member.mtime, member.mtime))


def _apply_whiteouts(archive: Path, root: Path) -> None:
    with tarfile.open(str(archive), mode="r|*") as tar:
        for member in _members(tar):
            name = _member_path(member.name)
            if name is None:
                continue
            parent, base = posixpath.split(name)
            if base == _OPAQUE:
                directory = resolve_in_root(str(root), parent)
                if os.path.isdir(directory):
                    for child in os.listdir(directory):
                        remove(os.path.join(directory, child))
            elif base.startswith(_WHITEOUT):
                hidden = posixpath.join(parent, base[len(_WHITEOUT):])
                remove(resolve_in_root(str(root), hidden, follow_last=False))


def _members(tar: tarfile.TarFile):
    for member in iter(tar.next, None):
        tar.members = []  # don't keep every entry in memory
        yield member


def _member_path(name: str) -> str | None:
    parts = [part for part in name.split("/") if part not in ("", ".")]
    if not parts or ".." in parts:
        return None
    return "/".join(parts)


def resolve_parts(root: str, path: str, follow_last: bool = True) -> list:
    parts = []
    pending = deque(part for part in path.split("/") if part not in ("", "."))
    hops = 0
    while pending:
        name = pending.popleft()
        if name == "..":
            if parts:
                parts.pop()
            continue
        host_path = os.path.join(root, *parts, name)
        if (pending or follow_last) and os.path.islink(host_path):
            hops += 1
            if hops > 40:
                raise OSError(errno.ELOOP, os.strerror(errno.ELOOP), path)
            target = os.readlink(host_path)
            if target.startswith("/"):
                parts = []
            pending.extendleft(reversed([part for part in target.split("/") if part not in ("", ".")]))
            continue
        parts.append(name)
    return parts


def resolve_in_root(root: str, path: str, follow_last: bool = True) -> str:
    return os.path.join(root, *resolve_parts(root, path, follow_last))


def remove(path: str, keep_directory: bool = False) -> None:
    if os.path.isdir(path) and not os.path.islink(path):
        if not keep_directory:
            def retry(function, failed, _):
                os.chmod(os.path.dirname(failed), 0o700)
                function(failed)
            option = "onexc" if sys.version_info >= (3, 12) else "onerror"
            shutil.rmtree(path, **{option: retry})
    elif os.path.lexists(path):
        os.unlink(path)
