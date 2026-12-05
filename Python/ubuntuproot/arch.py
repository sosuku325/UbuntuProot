import platform
from dataclasses import dataclass

from .output import Fatal


@dataclass(frozen=True)
class Arch:
    machine: str
    docker: str
    variant: str
    alpine: str
    ttyd: str


ARCHES = (
    Arch("x86_64", "amd64", "", "x86_64", "x86_64"),
    Arch("aarch64", "arm64", "v8", "aarch64", "aarch64"),
    Arch("armv7l", "arm", "v7", "armv7", "armhf"),
    Arch("armv6l", "arm", "v6", "armhf", "arm"),
    Arch("i686", "386", "", "x86", "i686"),
    Arch("riscv64", "riscv64", "", "riscv64", ""),
    Arch("loongarch64", "loong64", "", "loongarch64", ""),
)
_ALIASES = {"amd64": "x86_64", "arm64": "aarch64", "armv8l": "armv7l", "i386": "i686", "i586": "i686"}


def detect() -> Arch:
    machine = platform.machine().lower()
    machine = _ALIASES.get(machine, machine)
    for arch in ARCHES:
        if arch.machine == machine:
            return arch
    raise Fatal(f"This CPU ({machine}) is not supported: there is no PRoot build for it.")
