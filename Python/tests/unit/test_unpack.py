import errno
import io
import os
import stat
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

from ubuntuproot.output import Fatal
from ubuntuproot.unpack import extract_tar, resolve_in_root


def entry(name, kind=tarfile.REGTYPE, data=b"", mode=0o644, target=""):
    info = tarfile.TarInfo(name)
    info.type, info.mode, info.linkname, info.size = kind, mode, target, len(data)
    return info, data


def write_tar(path: Path, entries) -> Path:
    with tarfile.open(path, "w:gz") as archive:
        for info, data in entries:
            archive.addfile(info, io.BytesIO(data) if info.isreg() else None)
    return path


class ExtractTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.base = Path(folder.name)
        self.root = self.base / "root"
        self.root.mkdir()
        self.outside = self.base / "outside"
        self.outside.mkdir()

    def extract(self, entries, whiteouts=False, name="layer.tar.gz"):
        return extract_tar(write_tar(self.base / name, entries), self.root, whiteouts)

    def test_files_directories_and_absolute_symlinks(self):
        self.extract([entry("etc", tarfile.DIRTYPE, mode=0o755), entry("etc/hostname", data=b"box\n"),
                      entry("usr/bin/tool", data=b"#!/bin/sh\n", mode=0o755),
                      entry("etc/alternatives/awk", tarfile.SYMTYPE, target="/usr/bin/mawk")])
        self.assertEqual((self.root / "etc/hostname").read_bytes(), b"box\n")
        self.assertEqual(stat.S_IMODE(os.stat(self.root / "usr/bin/tool").st_mode), 0o755)
        self.assertEqual(os.readlink(self.root / "etc/alternatives/awk"), "/usr/bin/mawk")

    def test_names_cannot_leave_root(self):
        skipped = self.extract([entry("../escape", data=b"x"), entry("a/../../escape2", data=b"x"),
                                entry("/abs/file", data=b"x")])
        self.assertFalse((self.base / "escape").exists())
        self.assertFalse((self.base / "escape2").exists())
        self.assertTrue((self.root / "abs/file").exists())
        self.assertEqual(skipped, 0)

    def test_links_in_the_archive_cannot_redirect_writes(self):
        self.extract([entry("absolute", tarfile.SYMTYPE, target=str(self.outside)),
                      entry("absolute/owned", data=b"x"),
                      entry("relative", tarfile.SYMTYPE, target="../outside"),
                      entry("relative/owned2", data=b"x")])
        self.assertEqual(list(self.outside.iterdir()), [])
        self.assertTrue((self.root / str(self.outside).lstrip("/") / "owned").exists())
        self.assertTrue((self.root / "outside/owned2").exists())

    def test_hard_links(self):
        secret = self.outside / "secret"
        secret.write_bytes(b"secret")
        skipped = self.extract([entry("a", data=b"data"), entry("b", tarfile.LNKTYPE, target="a"),
                                entry("c", tarfile.LNKTYPE, target="../outside/secret"),
                                entry("s", tarfile.SYMTYPE, target=str(secret)),
                                entry("t", tarfile.LNKTYPE, target="s"),
                                entry("missing", tarfile.LNKTYPE, target="nothing"),
                                entry("after", data=b"still unpacked")])
        self.assertEqual(os.stat(self.root / "a").st_ino, os.stat(self.root / "b").st_ino)
        self.assertFalse(os.path.lexists(self.root / "c"))
        self.assertTrue((self.root / "t").is_symlink())
        self.assertEqual(os.stat(secret).st_nlink, 1)
        self.assertTrue((self.root / "after").exists())
        self.assertEqual(skipped, 2)

    def test_device_files_are_skipped(self):
        self.extract([entry("dev/null", tarfile.CHRTYPE), entry("dev/fifo", tarfile.FIFOTYPE)])
        self.assertFalse((self.root / "dev/null").exists())
        self.assertFalse((self.root / "dev/fifo").exists())

    def test_read_only_directories_are_filled_and_stay_usable(self):
        self.extract([entry("ro", tarfile.DIRTYPE, mode=0o555), entry("ro/inner", data=b"x")])
        self.assertTrue((self.root / "ro/inner").exists())
        self.assertEqual(stat.S_IMODE(os.stat(self.root / "ro").st_mode), 0o755)

    def test_whiteouts_remove_files_from_lower_layers(self):
        self.extract([entry("a/file1", data=b"1"), entry("b/file2", data=b"2"), entry("c/file3", data=b"3")],
                     name="lower.tar.gz")
        self.extract([entry("a/.wh.file1"), entry("b/.wh..wh..opq"), entry("b/new", data=b"n"), entry(".wh.c")],
                     whiteouts=True, name="upper.tar.gz")
        self.assertFalse((self.root / "a/file1").exists())
        self.assertFalse((self.root / "b/file2").exists())
        self.assertTrue((self.root / "b/new").exists())
        self.assertFalse((self.root / "c").exists())
        self.assertFalse((self.root / "a/.wh.file1").exists())

    @unittest.skipIf(sys.version_info >= (3, 14), "Python 3.14 reads zstd")
    def test_zstd_needs_a_newer_python(self):
        archive = self.base / "layer.zst"
        archive.write_bytes(b"\x28\xb5\x2f\xfd" + b"\0" * 16)
        with self.assertRaises(Fatal):
            extract_tar(archive, self.root)

    @unittest.skipIf(sys.version_info < (3, 14), "needs Python 3.14")
    def test_zstd_layers(self):
        archive = self.base / "layer.tar.zst"
        with tarfile.open(archive, "w:zst") as tar:
            info, data = entry("etc/hostname", data=b"box\n")
            tar.addfile(info, io.BytesIO(data))
        self.assertEqual(extract_tar(archive, self.root), 0)
        self.assertEqual((self.root / "etc/hostname").read_bytes(), b"box\n")

    def test_symlink_loops_are_detected(self):
        os.symlink("b", self.root / "a")
        os.symlink("a", self.root / "b")
        with self.assertRaises(OSError) as caught:
            resolve_in_root(str(self.root), "a/file")
        self.assertEqual(caught.exception.errno, errno.ELOOP)


if __name__ == "__main__":
    unittest.main()
