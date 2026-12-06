from __future__ import annotations

import contextlib
import hmac
import logging
import os
import socket
import threading
import time
from pathlib import Path

import paramiko

from .gateway import LoginGuard
from .guest import Guest
from .net import relay
from .paths import BASE_DIR, KEY_DIR
from .process import GuestProcess, Processes, write_all
from .sftp import GuestSFTP, SFTPSubsystem

# otherwise paramiko prints a traceback for every port scanner
logging.getLogger("paramiko").addHandler(logging.NullHandler())
LOGIN_GRACE_SECONDS = 120  # like OpenSSH's LoginGraceTime


class SSHServer:
    def __init__(self, guest: Guest, processes: Processes, guard: LoginGuard, password: str):
        self.guest = guest
        self.processes = processes
        self.guard = guard
        self.password = password.encode()
        self.host_keys = _load_host_keys()

    def handle(self, sock: socket.socket, ip: str) -> None:
        transport = paramiko.Transport(sock)
        started = time.monotonic()
        try:
            for key in self.host_keys:
                transport.add_server_key(key)
            transport.set_subsystem_handler("sftp", SFTPSubsystem, GuestSFTP, root=str(self.guest.root))
            connection = SSHConnection(self, ip)
            transport.start_server(server=connection)
            transport.set_keepalive(30)
            while transport.is_active():
                channel = transport.accept(1)
                if channel is not None:
                    connection.accepted(channel)
                elif not transport.is_authenticated() and time.monotonic() - started > LOGIN_GRACE_SECONDS:
                    break
        except (paramiko.SSHException, EOFError, OSError):
            pass
        finally:
            transport.close()


class SSHConnection(paramiko.ServerInterface):
    def __init__(self, server: SSHServer, ip: str):
        self.server = server
        self.ip = ip
        self.terminals: dict = {}  # channel id -> [term, columns, rows]
        self.sessions: dict = {}   # channel id -> GuestProcess
        self.forwards: dict = {}   # channel id -> (host, port)

    def get_allowed_auths(self, username):
        return "publickey,password"

    def check_auth_password(self, username, password):
        guard = self.server.guard
        if not guard.is_banned(self.ip) and username == "root" and \
                hmac.compare_digest(password.encode("utf-8", "replace"), self.server.password):
            guard.succeeded(self.ip)
            return paramiko.AUTH_SUCCESSFUL
        guard.failed(self.ip)
        return paramiko.AUTH_FAILED

    def check_auth_publickey(self, username, key):
        if username == "root" and self.server.guest.authorizes(key):
            return paramiko.AUTH_SUCCESSFUL
        return paramiko.AUTH_FAILED

    def check_channel_request(self, kind, chanid):
        if kind == "session":
            return paramiko.OPEN_SUCCEEDED
        return paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED

    def check_channel_direct_tcpip_request(self, chanid, origin, destination):
        self.forwards[chanid] = destination  # ssh -L, connected in accepted()
        return paramiko.OPEN_SUCCEEDED

    def check_channel_pty_request(self, channel, term, width, height, pixelwidth, pixelheight, modes):
        name = term.decode("ascii", "replace") if isinstance(term, bytes) else term
        self.terminals[channel.get_id()] = [name or "xterm-256color", width or 80, height or 24]
        return True

    def check_channel_window_change_request(self, channel, width, height, pixelwidth, pixelheight):
        terminal = self.terminals.get(channel.get_id())
        if terminal:
            terminal[1:] = [width or terminal[1], height or terminal[2]]
        session = self.sessions.get(channel.get_id())
        if session:
            session.resize(width, height)
        return True

    def check_channel_shell_request(self, channel):
        return self._start(channel, self.server.guest.interactive_shell())

    def check_channel_exec_request(self, channel, command):
        text = command.decode("utf-8", "replace") if isinstance(command, bytes) else command
        return self._start(channel, [self.server.guest.shell, "-c", text])

    def accepted(self, channel) -> None:
        destination = self.forwards.pop(channel.get_id(), None)
        if destination:
            threading.Thread(target=_forward, args=(channel, destination), daemon=True).start()

    def _start(self, channel, argv: list) -> bool:
        threading.Thread(target=self._run, args=(channel, argv), daemon=True).start()
        return True

    def _run(self, channel, argv: list) -> None:
        terminal = self.terminals.get(channel.get_id())
        try:
            session = GuestProcess(self.server.guest, self.server.processes, argv,
                                   term=terminal[0] if terminal else "dumb",
                                   size=(terminal[1], terminal[2]) if terminal else None)
        except OSError as exc:
            with contextlib.suppress(Exception):
                channel.sendall_stderr(f"Could not start: {exc}\r\n".encode())
                channel.send_exit_status(255)
                channel.close()
            return
        self.sessions[channel.get_id()] = session
        try:
            _attach(channel, session)
        finally:
            self.sessions.pop(channel.get_id(), None)


def _attach(channel, session: GuestProcess) -> None:
    finished = threading.Event()

    def client_to_process():
        try:
            while True:
                data = channel.recv(65536)
                if not data:
                    break
                write_all(session.stdin, data)
        except (OSError, EOFError):
            pass
        if not session.pty:
            session.close_stdin()
            return
        # a terminal has no end of input: wait for the client to disconnect
        transport = channel.get_transport()
        while not finished.wait(0.5) and not channel.closed and transport.is_active():
            pass
        if not finished.is_set():
            session.hang_up()

    threading.Thread(target=client_to_process, daemon=True).start()
    code = session.copy_output(channel.sendall, channel.sendall_stderr)
    finished.set()
    with contextlib.suppress(Exception):
        channel.send_exit_status(code)
        channel.close()
    session.close()


def _forward(channel, destination: tuple) -> None:
    try:
        target = socket.create_connection(destination, timeout=10)
    except OSError:
        channel.close()
        return
    target.settimeout(None)
    relay(channel, target)


def _load_host_keys(folder: Path = KEY_DIR, legacy: Path = BASE_DIR / "server.key") -> list:
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import ed25519, rsa

    def pem(key, key_format) -> bytes:
        return key.private_bytes(serialization.Encoding.PEM, key_format, serialization.NoEncryption())

    def new_rsa() -> bytes:
        if _load(paramiko.RSAKey, legacy):  # v2's key, so clients keep trusting this server
            return legacy.read_bytes()
        return pem(rsa.generate_private_key(public_exponent=65537, key_size=3072),
                   serialization.PrivateFormat.TraditionalOpenSSL)

    folder.mkdir(parents=True, exist_ok=True)
    keys = []
    for kind, name, make in (
            (paramiko.Ed25519Key, "ssh_host_ed25519_key",
             lambda: pem(ed25519.Ed25519PrivateKey.generate(), serialization.PrivateFormat.OpenSSH)),
            (paramiko.RSAKey, "ssh_host_rsa_key", new_rsa)):
        path = folder / name
        key = _load(kind, path)
        if key is None:  # missing, or unreadable
            temporary = path.with_name(name + ".new")
            fd = os.open(str(temporary), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, "wb") as file:
                file.write(make())
            os.replace(temporary, path)  # whole or not at all
            key = kind(filename=str(path))
        keys.append(key)
    return keys


def _load(kind, path: Path):
    try:
        return kind(filename=str(path))
    except (OSError, ValueError, paramiko.SSHException):
        return None
