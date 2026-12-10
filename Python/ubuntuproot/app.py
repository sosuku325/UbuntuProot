from __future__ import annotations

import contextlib
import ipaddress
import os
import signal
import threading
import traceback

from . import PROJECT_URL, arch, binaries, repos, rootfs
from .config import Config
from .console import PanelConsole
from .gateway import Gateway, LoginGuard
from .guest import Guest
from .output import Fatal, error, say
from .paths import RUN_DIR
from .process import Processes
from .resources import ResourceView
from .ssh import SSHServer
from .web import WebTerminal


def main(config: Config) -> int:
    try:
        return run(config)
    except Fatal as exc:
        error(f"Error: {exc}")
    except KeyboardInterrupt:
        pass
    except Exception:
        error(f"Unexpected error. Please report it at {PROJECT_URL}/issues\n{traceback.format_exc().rstrip()}")
    return 1


def run(config: Config) -> int:
    RUN_DIR.mkdir(parents=True, exist_ok=True)
    for leftover in RUN_DIR.glob("prooted-*"):  # PRoot's loader copies, left behind if it was killed
        with contextlib.suppress(OSError):
            leftover.unlink()
    cpu = arch.detect()
    proot = binaries.ensure_proot(cpu)
    rootfs.ensure(config, cpu)
    view = ResourceView()
    view.start()
    guest = Guest(proot, config, view=view)
    guest.probe()
    guest.provision()
    repos.repair(guest)
    ttyd = binaries.ensure_ttyd(cpu)

    processes = Processes(proot)
    guard = LoginGuard()
    ssh = SSHServer(guest, processes, guard, config.password)
    web = WebTerminal(ttyd, guest, config, guard) if ttyd else None
    gateway = Gateway(config.port, ssh, web, guard)
    stop = threading.Event()
    for number in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(number, lambda *_: stop.set())
    if web:
        web.start()
    gateway.start()

    address = _display_address()
    if view.files:
        say(f"Inside the VPS, free, top and similar tools show its limits: {view.summary()}.")
    say(f"Ready: {guest.pretty_name()}. SSH/SFTP: ssh root@{address} -p {config.port}"
        + (f"  Web: http://{address}:{config.port}" if web else ""))
    guest.start_rc_local(processes)
    console = PanelConsole(guest, processes) if PanelConsole.available() else None
    if console:
        console.start()
        say("This console is a root shell of the VPS: type commands here.")

    while not stop.wait(5):
        processes.reap()

    say("Stopping…")
    gateway.stop()
    if console:
        console.stop()
    if web:
        web.stop()
    processes.stop_all()
    say("Stopped.")
    return 0


def _display_address() -> str:
    with contextlib.suppress(ValueError):
        address = ipaddress.ip_address(os.environ.get("SERVER_IP", ""))
        if address.is_global:
            return str(address) if address.version == 4 else f"[{address}]"
    return "<address>"
