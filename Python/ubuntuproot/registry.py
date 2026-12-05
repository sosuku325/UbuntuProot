from __future__ import annotations

import hashlib
import json
import re
import tarfile
import urllib.error
import urllib.parse
from dataclasses import dataclass
from pathlib import Path

from . import net
from .arch import Arch
from .output import Fatal, say
from .paths import RUN_DIR
from .unpack import extract_tar, remove

MIRRORS = {"docker.io": ("registry-1.docker.io", "mirror.gcr.io")}
_TAG = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}")
_DIGEST = re.compile(r"[a-z0-9]+(?:[.+_-][a-z0-9]+)*:[A-Za-z0-9=_-]+")
_MANIFEST_TYPES = ", ".join((
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
    "application/vnd.docker.distribution.manifest.v1+prettyjws",
))


@dataclass(frozen=True)
class ImageRef:
    registry: str
    repository: str
    tag: str

    @classmethod
    def parse(cls, text: str) -> ImageRef:
        name, tag, valid = text.strip(), "latest", _TAG
        if "@" in name:
            name, tag = name.split("@", 1)
            valid = _DIGEST
            if ":" in name.rsplit("/", 1)[-1]:
                name = name.rsplit(":", 1)[0]  # name:tag@digest: the digest decides
        elif ":" in name.rsplit("/", 1)[-1]:
            name, tag = name.rsplit(":", 1)
        first, _, rest = name.partition("/")
        if rest and ("." in first or ":" in first or first == "localhost"):
            registry, repository = first.lower(), rest.lower()
        else:
            registry, repository = "docker.io", name.lower()
        if registry == "docker.io" and "/" not in repository:
            repository = "library/" + repository
        if not valid.fullmatch(tag) or not re.fullmatch(r"[a-z0-9][a-z0-9._/-]*", repository):
            raise Fatal(f"OS={text} is not a valid image name. Examples: ubuntu:24.04, debian:13, alpine")
        return cls(registry, repository, tag)

    def __str__(self) -> str:
        repository = self.repository
        if self.registry == "docker.io" and repository.startswith("library/"):
            repository = repository[len("library/"):]
        prefix = "" if self.registry == "docker.io" else self.registry + "/"
        separator = "@" if ":" in self.tag else ":"
        return f"{prefix}{repository}{separator}{self.tag}"


class Registry:
    def __init__(self, host: str, repository: str):
        self.base = f"https://{host}/v2/{repository}/"
        self.repository = repository
        self.auth = None
        self._challenge = ""

    def manifest(self, reference: str) -> tuple:
        with self._open("manifests/" + reference, _MANIFEST_TYPES) as response:
            body = response.read()
            digest = response.headers.get("Docker-Content-Digest") or "sha256:" + hashlib.sha256(body).hexdigest()
        try:
            return json.loads(body), digest
        except ValueError:
            raise ValueError("the registry sent an unexpected answer (not an image manifest)") from None

    def blob(self, digest: str) -> bytes:
        with self._open("blobs/" + digest) as response:
            return response.read()

    def download_blob(self, digest: str, dest: Path) -> None:
        algorithm, _, expected = digest.partition(":")
        checksum = expected if algorithm == "sha256" else None
        try:
            net.download(self.base + "blobs/" + digest, dest, checksum, self.auth)
        except urllib.error.HTTPError as exc:
            if exc.code != 401:
                raise
            self._login("")  # the token expired during a long download
            net.download(self.base + "blobs/" + digest, dest, checksum, self.auth)

    def _open(self, path: str, accept: str | None = None):
        headers = {"Accept": accept} if accept else None
        try:
            return net.retry(lambda: net.http_open(self.base + path, headers, self.auth))
        except urllib.error.HTTPError as exc:
            if exc.code != 401:
                raise
            self._login(exc.headers.get("WWW-Authenticate", ""))
            return net.retry(lambda: net.http_open(self.base + path, headers, self.auth))

    def _login(self, challenge: str) -> None:
        self._challenge = challenge or self._challenge
        fields = dict(re.findall(r'(\w+)="([^"]*)"', self._challenge))
        if "realm" not in fields:
            raise ValueError("the registry asked for an unsupported kind of login")
        query = urllib.parse.urlencode({"service": fields.get("service", ""),
                                        "scope": f"repository:{self.repository}:pull"})
        data = json.loads(net.fetch(f"{fields['realm']}?{query}"))
        self.auth = "Bearer " + (data.get("token") or data["access_token"])


def pull(ref: ImageRef, arch: Arch, root: Path) -> tuple:
    blob = RUN_DIR / "layer.download"
    problems = []
    for host in MIRRORS.get(ref.registry, (ref.registry,)):
        registry = Registry(host, ref.repository)
        try:
            manifest, digest = _platform_manifest(registry, ref, arch)
            layers = _layers(manifest)
            total = sum(size for _, size in layers)
            size = f", {total / 1e6:.0f} MB" if total else ""
            say(f"Downloading {ref} ({arch.docker}{size})…")
            skipped = 0
            for number, (layer, _) in enumerate(layers):
                registry.download_blob(layer, blob)
                skipped += extract_tar(blob, root, whiteouts=number > 0)
            return f"{host}/{ref.repository}@{digest}", skipped
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403, 404):
                raise Fatal(f"Image {ref} was not found or is private. Check OS= in .env.") from None
            problems.append(f"{host}: {net.reason(exc)}")
        except (OSError, ValueError, KeyError, tarfile.TarError) as exc:
            problems.append(f"{host}: {net.reason(exc)}")
        finally:
            remove(str(blob))
        for child in root.iterdir():
            remove(str(child))
    raise Fatal(f"Could not download {ref}:\n  " + "\n  ".join(problems))


def _platform_manifest(registry: Registry, ref: ImageRef, arch: Arch) -> tuple:
    manifest, digest = registry.manifest(ref.tag)
    if "manifests" in manifest:
        candidates = [entry for entry in manifest["manifests"]
                      if entry.get("platform", {}).get("os") == "linux"
                      and entry["platform"].get("architecture") == arch.docker]
        exact = [entry for entry in candidates if entry["platform"].get("variant", arch.variant) == arch.variant]
        if not candidates:
            available = sorted({entry.get("platform", {}).get("architecture", "?") for entry in manifest["manifests"]}
                               - {"unknown"})
            raise Fatal(f"{ref} has no build for this CPU, {arch.docker}; it has: {', '.join(available)}.")
        return registry.manifest((exact or candidates)[0]["digest"])
    if manifest.get("schemaVersion") == 1:
        built_for = manifest.get("architecture")
    else:
        built_for = json.loads(registry.blob(manifest["config"]["digest"])).get("architecture")
    if built_for and built_for != arch.docker:
        raise Fatal(f"{ref} is built for {built_for}, but this server is {arch.docker}.")
    return manifest, digest


def _layers(manifest: dict) -> list:
    if manifest.get("schemaVersion") == 1:
        return [(layer["blobSum"], 0) for layer in reversed(manifest["fsLayers"])]
    return [(layer["digest"], int(layer.get("size") or 0)) for layer in manifest["layers"]]
