from __future__ import annotations

import contextlib
import functools
import os
import posixpath

import paramiko

from .guest import GUEST_HOME
from .unpack import resolve_in_root, resolve_parts


class SFTPSubsystem(paramiko.SFTPServer):
    def finish_subsystem(self):
        # scp treats a missing exit status as failure
        with contextlib.suppress(Exception):
            self.sock.send_exit_status(0)
        super().finish_subsystem()


def _sftp_errors(method):
    @functools.wraps(method)
    def wrapper(*args):
        try:
            return method(*args)
        except OSError as exc:
            return paramiko.SFTPServer.convert_errno(exc.errno)
    return wrapper


class GuestSFTP(paramiko.SFTPServerInterface):
    def __init__(self, server, root: str):
        super().__init__(server)
        self.root = root

    def _host(self, path: str, follow: bool = True) -> str:
        return resolve_in_root(self.root, posixpath.join(GUEST_HOME, path), follow_last=follow)

    def canonicalize(self, path):
        return "/" + "/".join(resolve_parts(self.root, posixpath.join(GUEST_HOME, path)))

    @_sftp_errors
    def list_folder(self, path):
        folder = self._host(path)
        entries = []
        for name in os.listdir(folder):
            with contextlib.suppress(OSError):  # removed meanwhile
                entries.append(_attributes(os.lstat(os.path.join(folder, name)), name))
        return entries

    @_sftp_errors
    def stat(self, path):
        return _attributes(os.stat(self._host(path)))

    @_sftp_errors
    def lstat(self, path):
        return _attributes(os.lstat(self._host(path, follow=False)))

    @_sftp_errors
    def open(self, path, flags, attr):
        mode = attr.st_mode & 0o7777 if attr is not None and attr.st_mode is not None else 0o644
        fd = os.open(self._host(path), flags | os.O_CLOEXEC, mode)
        append = flags & os.O_APPEND
        handle = GuestFile(flags)
        if flags & os.O_WRONLY:
            handle.writefile = os.fdopen(fd, "ab" if append else "wb")
        elif flags & os.O_RDWR:
            handle.readfile = handle.writefile = os.fdopen(fd, "a+b" if append else "r+b")
        else:
            handle.readfile = os.fdopen(fd, "rb")
        return handle

    @_sftp_errors
    def remove(self, path):
        os.remove(self._host(path, follow=False))
        return paramiko.SFTP_OK

    @_sftp_errors
    def rename(self, oldpath, newpath):
        os.rename(self._host(oldpath, follow=False), self._host(newpath, follow=False))
        return paramiko.SFTP_OK

    posix_rename = rename

    @_sftp_errors
    def mkdir(self, path, attr):
        mode = attr.st_mode & 0o7777 if attr is not None and attr.st_mode is not None else 0o755
        os.mkdir(self._host(path, follow=False), mode)
        return paramiko.SFTP_OK

    @_sftp_errors
    def rmdir(self, path):
        os.rmdir(self._host(path, follow=False))
        return paramiko.SFTP_OK

    @_sftp_errors
    def chattr(self, path, attr):
        _set_attributes(self._host(path), attr)
        return paramiko.SFTP_OK

    @_sftp_errors
    def symlink(self, target_path, path):
        os.symlink(target_path, self._host(path, follow=False))
        return paramiko.SFTP_OK

    @_sftp_errors
    def readlink(self, path):
        return os.readlink(self._host(path, follow=False))


class GuestFile(paramiko.SFTPHandle):
    def _fd(self) -> int:
        return (getattr(self, "readfile", None) or self.writefile).fileno()

    @_sftp_errors
    def stat(self):
        return _attributes(os.fstat(self._fd()))

    @_sftp_errors
    def chattr(self, attr):
        _set_attributes(self._fd(), attr)
        return paramiko.SFTP_OK


def _attributes(stat_result, filename: str | None = None):
    attributes = paramiko.SFTPAttributes.from_stat(stat_result, filename)
    # files belong to the host user, which is root inside the VPS
    if attributes.st_uid == os.getuid():
        attributes.st_uid = 0
    if attributes.st_gid == os.getgid():
        attributes.st_gid = 0
    return attributes


def _set_attributes(target, attributes) -> None:
    if attributes.st_mode is not None:
        os.chmod(target, attributes.st_mode & 0o7777)
    if attributes.st_atime is not None and attributes.st_mtime is not None:
        os.utime(target, (attributes.st_atime, attributes.st_mtime))
    if attributes.st_size is not None:
        os.truncate(target, attributes.st_size)
