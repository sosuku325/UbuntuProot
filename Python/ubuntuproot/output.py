import sys
import threading

_COLOR = sys.stdout.isatty()
_lock = threading.Lock()


class Fatal(Exception):
    pass


def say(message: str) -> None:
    _print("1;36", message)


def warn(message: str) -> None:
    _print("1;33", message)


def error(message: str) -> None:
    _print("1;31", message)


def _print(color: str, message: str) -> None:
    tag = f"\033[{color}m[vps]\033[0m" if _COLOR else "[vps]"
    with _lock:
        print(f"{tag} {message}", flush=True)
