from __future__ import annotations

import contextlib
import hashlib
import os
import selectors
import time
import urllib.error
import urllib.request
from pathlib import Path

from . import PROJECT_URL, __version__

USER_AGENT = f"UbuntuProot/{__version__} (+{PROJECT_URL})"


def http_open(url: str, headers: dict | None = None, auth: str | None = None,
              method: str = "GET", timeout: float = 30):
    request = urllib.request.Request(url, method=method, headers={"User-Agent": USER_AGENT, **(headers or {})})
    if auth:
        request.add_unredirected_header("Authorization", auth)  # registries redirect downloads to CDNs
    return urllib.request.urlopen(request, timeout=timeout)


def retry(action):
    for attempt in range(3):
        try:
            return action()
        except urllib.error.HTTPError as exc:
            if attempt == 2 or (exc.code < 500 and exc.code != 429):
                raise
        except (OSError, ValueError):
            if attempt == 2:
                raise
        time.sleep(2 + 3 * attempt)


def fetch(url: str, headers: dict | None = None, auth: str | None = None) -> bytes:
    def action():
        with http_open(url, headers, auth) as response:
            return response.read()
    return retry(action)


def download(url: str, dest: Path, sha256: str | None = None, auth: str | None = None) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    partial = dest.with_name(dest.name + ".part")

    def action():
        digest = hashlib.sha256()
        with http_open(url, auth=auth, timeout=60) as response, open(partial, "wb") as out:
            for chunk in iter(lambda: response.read(1 << 16), b""):
                digest.update(chunk)
                out.write(chunk)
        if sha256 and digest.hexdigest() != sha256.lower():
            raise ValueError(f"checksum mismatch for {url}")
        os.replace(partial, dest)

    try:
        retry(action)
    finally:
        with contextlib.suppress(OSError):
            partial.unlink()


def reason(exc: BaseException) -> str:
    if isinstance(exc, urllib.error.HTTPError):
        return f"HTTP {exc.code}"
    if isinstance(exc, urllib.error.URLError):
        return str(exc.reason)
    return str(exc) or type(exc).__name__


def relay(first, second, inspect=None) -> None:  # inspect sees what first sends and returns what to pass on
    peers = {first: second, second: first}
    try:
        with selectors.DefaultSelector() as selector:  # epoll: no limit of 1024 descriptors, unlike select()
            for end in peers:
                selector.register(end, selectors.EVENT_READ)
            while True:
                for key, _ in selector.select():
                    data = key.fileobj.recv(65536)
                    if not data:
                        return
                    if inspect and key.fileobj is first:
                        data = inspect(data)
                    peers[key.fileobj].sendall(data)
    except (OSError, EOFError, ValueError):
        pass
    finally:
        for end in (first, second):
            with contextlib.suppress(Exception):
                end.close()
