from __future__ import annotations

import contextlib
import os
import re
import urllib.error
import urllib.parse
from typing import TYPE_CHECKING

from . import net
from .output import say

if TYPE_CHECKING:
    from .guest import Guest

APT_RELEASES = {
    "debian": ("http://deb.debian.org/debian", "http://archive.debian.org/debian"),
    "ubuntu": ("http://archive.ubuntu.com/ubuntu", "http://old-releases.ubuntu.com/ubuntu"),
}
APT_ARCHIVES = {
    "deb.debian.org/debian": "http://archive.debian.org/debian",
    "ftp.debian.org/debian": "http://archive.debian.org/debian",
    "httpredir.debian.org/debian": "http://archive.debian.org/debian",
    "deb.debian.org/debian-security": "http://archive.debian.org/debian-security",
    "security.debian.org/debian-security": "http://archive.debian.org/debian-security",
    "security.debian.org": "http://archive.debian.org/debian-security",
    "archive.ubuntu.com/ubuntu": "http://old-releases.ubuntu.com/ubuntu",
    "security.ubuntu.com/ubuntu": "http://old-releases.ubuntu.com/ubuntu",
    "ports.ubuntu.com/ubuntu-ports": "http://old-releases.ubuntu.com/ubuntu",
}
_APT_LINE = re.compile(r"(?P<head>\s*deb(?:-src)?\s+(?:\[[^\]]*\]\s+)?)(?P<uri>\S+)(?P<gap>\s+)(?P<suite>\S+)(?P<tail>.*)")


def repair(guest: Guest) -> None:
    try:
        changed = _repair_apt(guest) + _repair_yum(guest)
    except Exception:  # never stop the server because of this
        return
    if changed:
        say("This release has reached its end of life; adjusted its package sources so installing still works.")


def _repair_apt(guest: Guest) -> int:
    files = [guest.path("/etc/apt/sources.list")]
    with contextlib.suppress(OSError):
        files += sorted(guest.path("/etc/apt/sources.list.d").iterdir())
    files = [path for path in files if path.is_file() and path.suffix in (".list", ".sources")]
    if not files:
        return 0
    decide = _apt_decider(_release_checker())
    changed = 0
    moved = False
    for path in files:
        text = path.read_text(errors="replace")
        if path.suffix == ".sources":
            updated = "\n\n".join(_repair_deb822(stanza, decide) for stanza in text.split("\n\n"))
        else:
            updated = "\n".join(_repair_one_line(line, decide) for line in text.split("\n"))
        if updated != text:
            guest.write_file("/" + os.path.relpath(path, guest.root), updated)
            changed += 1
            moved = moved or "archive.debian.org" in updated or "old-releases.ubuntu.com" in updated
    if moved:  # archived Release files are past their Valid-Until date
        guest.write_file("/etc/apt/apt.conf.d/99ubuntuproot-archive", 'Acquire::Check-Valid-Until "false";\n')
    return changed


def _release_checker():
    known: dict = {}

    def exists(base: str, suite: str) -> bool | None:
        url = f"{base.rstrip('/')}/dists/{suite}/Release"
        if url not in known:
            if None in known.values():
                return None  # offline: stop asking
            try:  # retried: a missed answer would leave an end-of-life release unrepaired
                net.retry(lambda: net.http_open(url, method="HEAD", timeout=10).close())
                known[url] = True
            except urllib.error.HTTPError as exc:
                known[url] = False if exc.code in (404, 410) else None
            except (OSError, ValueError):
                known[url] = None
        return known[url]

    return exists


def _apt_decider(exists):
    def decide(uri: str, suite: str) -> str | None:  # None: keep, "": disable, else: the archive to use
        if "esm.ubuntu.com" in uri:
            return ""  # needs an Ubuntu Pro subscription
        key = _mirror_key(uri)
        archive = APT_ARCHIVES.get(key)
        if not archive or suite.endswith("/"):
            return None
        supported, archived = APT_RELEASES["ubuntu" if "ubuntu" in key else "debian"]
        release = re.split(r"[-/]", suite)[0]
        if exists(supported, release) is not False or not exists(archived, release):
            return None
        return archive if exists(archive, suite) else ""

    return decide


def _repair_yum(guest: Guest) -> int:
    changed = 0
    with contextlib.suppress(OSError):
        for repo in sorted(guest.path("/etc/yum.repos.d").glob("*.repo")):
            text = repo.read_text(errors="replace")
            if "archive.kernel.org" in text or not re.search(r"mirror(list)?\.centos\.org", text):
                continue  # already repaired, or not a CentOS repository
            updated = re.sub(r"^mirrorlist=", "#mirrorlist=", text, flags=re.M)
            updated = re.sub(r"^#\s*baseurl=", "baseurl=", updated, flags=re.M)
            updated = updated.replace("mirror.centos.org", "vault.centos.org")
            # kernel.org's copy as a fallback: vault.centos.org answers 403 when busy
            updated = re.sub(r"^baseurl=(https?://vault\.centos\.org/(\S+))$",
                             r"baseurl=\1\n        https://archive.kernel.org/centos-vault/\2", updated, flags=re.M)
            if updated != text:
                guest.write_file("/" + os.path.relpath(repo, guest.root), updated)
                changed += 1
    return changed


def _mirror_key(uri: str) -> str:
    parsed = urllib.parse.urlparse(uri)
    host = re.sub(r"^[a-z]{2}\.(archive\.ubuntu\.com)$", r"\1", parsed.netloc.lower())
    return host + parsed.path.rstrip("/")


def _repair_one_line(line: str, decide) -> str:
    match = _APT_LINE.fullmatch(line)
    if not match:
        return line
    choice = decide(match["uri"], match["suite"])
    if choice is None:
        return line
    if choice == "":
        return f"# {line}  # disabled by UbuntuProot: no longer available"
    return f"{match['head']}{choice}{match['gap']}{match['suite']}{match['tail']}"


def _repair_deb822(stanza: str, decide) -> str:
    uris = re.search(r"^URIs:[ \t]*(\S+)[ \t]*$", stanza, re.M)
    suites = re.search(r"^Suites:[ \t]*(.+)$", stanza, re.M)
    if not uris or not suites or re.search(r"^Enabled:\s*no", stanza, re.M | re.I):
        return stanza
    choices = {suite: decide(uris.group(1), suite) for suite in suites.group(1).split()}
    if any(choice is None for choice in choices.values()):
        return stanza
    kept = [suite for suite, choice in choices.items() if choice]
    if not kept:
        return stanza + "\nEnabled: no"
    stanza = stanza.replace(uris.group(0), "URIs: " + choices[kept[0]])
    return stanza.replace(suites.group(0), "Suites: " + " ".join(kept))
