import json
import unittest

from ubuntuproot.arch import ARCHES
from ubuntuproot.output import Fatal
from ubuntuproot.registry import ImageRef, _layers, _platform_manifest

AMD64, ARM64 = ARCHES[0], ARCHES[1]
RISCV64 = next(arch for arch in ARCHES if arch.machine == "riscv64")


class ImageRefTest(unittest.TestCase):
    def test_parse_and_display(self):
        cases = {
            "ubuntu": ("docker.io", "library/ubuntu", "latest", "ubuntu:latest"),
            "Ubuntu:24.04": ("docker.io", "library/ubuntu", "24.04", "ubuntu:24.04"),
            "kalilinux/kali-rolling": ("docker.io", "kalilinux/kali-rolling", "latest", "kalilinux/kali-rolling:latest"),
            "ghcr.io/owner/image:tag": ("ghcr.io", "owner/image", "tag", "ghcr.io/owner/image:tag"),
            "localhost:5000/x:y": ("localhost:5000", "x", "y", "localhost:5000/x:y"),
            "ubuntu@sha256:abc": ("docker.io", "library/ubuntu", "sha256:abc", "ubuntu@sha256:abc"),
            "ubuntu:24.04@sha256:abc": ("docker.io", "library/ubuntu", "sha256:abc", "ubuntu@sha256:abc"),
        }
        for text, (registry, repository, tag, shown) in cases.items():
            with self.subTest(text=text):
                ref = ImageRef.parse(text)
                self.assertEqual((ref.registry, ref.repository, ref.tag), (registry, repository, tag))
                self.assertEqual(str(ref), shown)

    def test_invalid_names(self):
        for text in ("bad name!", "ubuntu:", "/", "ubuntu:24 04", "ubuntu:-rc", "ubuntu@latest", "ubuntu:" + "x" * 129):
            with self.subTest(text=text), self.assertRaises(Fatal):
                ImageRef.parse(text)


class FakeRegistry:
    def __init__(self, manifests, configs=None):
        self.manifests = manifests
        self.configs = configs or {}

    def manifest(self, reference):
        return self.manifests[reference], "sha256:" + reference

    def blob(self, digest):
        return json.dumps(self.configs[digest]).encode()


INDEX = {"manifests": [
    {"digest": "amd64", "platform": {"os": "linux", "architecture": "amd64"}},
    {"digest": "arm64", "platform": {"os": "linux", "architecture": "arm64", "variant": "v8"}},
    {"digest": "attestation", "platform": {"os": "unknown", "architecture": "unknown"}},
]}
IMAGE = {"schemaVersion": 2, "config": {"digest": "config"}, "layers": [{"digest": "l1", "size": 10}]}


class PlatformTest(unittest.TestCase):
    def test_picks_the_build_for_this_cpu(self):
        registry = FakeRegistry({"latest": INDEX, "arm64": IMAGE, "amd64": IMAGE})
        manifest, digest = _platform_manifest(registry, ImageRef.parse("ubuntu"), ARM64)
        self.assertEqual(digest, "sha256:arm64")

    def test_missing_cpu_lists_what_exists(self):
        registry = FakeRegistry({"latest": INDEX})
        with self.assertRaises(Fatal) as caught:
            _platform_manifest(registry, ImageRef.parse("ubuntu"), RISCV64)
        self.assertIn("amd64, arm64", str(caught.exception))

    def test_single_platform_image_is_checked(self):
        registry = FakeRegistry({"latest": IMAGE}, {"config": {"architecture": "amd64"}})
        self.assertEqual(_platform_manifest(registry, ImageRef.parse("x"), AMD64)[0], IMAGE)
        with self.assertRaises(Fatal):
            _platform_manifest(registry, ImageRef.parse("x"), ARM64)

    def test_layers_of_both_manifest_versions(self):
        self.assertEqual(_layers(IMAGE), [("l1", 10)])
        old = {"schemaVersion": 1, "fsLayers": [{"blobSum": "top"}, {"blobSum": "bottom"}]}
        self.assertEqual(_layers(old), [("bottom", 0), ("top", 0)])


if __name__ == "__main__":
    unittest.main()
