from __future__ import annotations

import difflib
import ipaddress
import os
import pkgutil
import re
from dataclasses import dataclass
from pathlib import Path

from .output import Fatal, say, warn

KEYS = ("OS", "HOSTNAME", "PASSWORD", "PORT", "DNS")
_LINE = re.compile(r"(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)")
_HOSTNAME = re.compile(
    r"(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?"
    r"(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*"
)


@dataclass(frozen=True)
class Config:
    os: str
    hostname: str
    password: str
    port: int
    dns: tuple

    @classmethod
    def load(cls, path: Path, quiet: bool = False) -> Config:
        if not path.exists():
            with os.fdopen(os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as file:
                file.write(pkgutil.get_data(__package__, "templates/env"))
            say(f"Created {path.name} with every setting.")
        env = read_env_file(path)
        unknown = [] if quiet else sorted(set(env) - set(KEYS))
        for key in unknown:
            guess = difflib.get_close_matches(key, KEYS, n=1)
            warn(f".env: unknown setting {key}" + (f". Did you mean {guess[0]}?" if guess else ""))

        problems = []
        os_spec = env.get("OS", "")
        if not os_spec:
            problems.append("OS is empty. Example: OS=ubuntu:24.04")
        hostname = env.get("HOSTNAME", "")
        if not _HOSTNAME.fullmatch(hostname):
            problems.append("HOSTNAME must be a valid host name. Example: HOSTNAME=myvps")
        password = env.get("PASSWORD", "")
        if not password:
            problems.append("PASSWORD is empty")
        port_text = env.get("PORT") or os.environ.get("SERVER_PORT", "")  # set by panels such as Pterodactyl
        port = int(port_text) if re.fullmatch(r"[0-9]+", port_text) else 0
        if not 0 < port < 65536:
            problems.append(f"PORT={port_text} is not a valid port" if port_text else
                            "PORT is empty and the host does not provide SERVER_PORT")
        dns = tuple(filter(None, re.split(r"[\s,]+", env.get("DNS", ""))))
        for address in dns:
            try:
                ipaddress.ip_address(address)
            except ValueError:
                problems.append(f"DNS: {address} is not an IP address")
        if problems:
            raise Fatal("Please fix .env:\n  - " + "\n  - ".join(problems))
        if len(password) < 8 and not quiet:
            warn("PASSWORD is shorter than 8 characters; anyone who guesses it gets root.")
        return cls(os=os_spec, hostname=hostname, password=password, port=port, dns=dns)


def read_env_file(path: Path) -> dict:
    try:
        text = path.read_text(encoding="utf-8-sig")
    except UnicodeDecodeError:
        raise Fatal(f"{path.name} must be saved as UTF-8.") from None
    values = {}
    for number, line in enumerate(text.splitlines(), 1):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        match = _LINE.fullmatch(line)
        if not match:
            raise Fatal(f".env line {number} is not in the form KEY=VALUE")
        key, value = match.group(1), match.group(2).strip()
        closing = value.find(value[:1], 1) if value[:1] in ("'", '"') else -1
        values[key] = value[1:closing] if closing > 0 else re.split(r"\s+#", value, maxsplit=1)[0]
    return values
