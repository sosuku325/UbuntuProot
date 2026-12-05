import tempfile
import unittest
from pathlib import Path

from ubuntuproot import repos
from ubuntuproot.config import Config
from ubuntuproot.guest import Guest

DEBIAN = "http://deb.debian.org/debian"
ARCHIVE = "http://archive.debian.org/debian"


def fake_exists(available):
    return lambda base, suite: available.get(f"{base.rstrip('/')}/{suite}")


class DecideTest(unittest.TestCase):
    def test_retired_release_moves_to_the_archive(self):
        decide = repos._apt_decider(fake_exists({
            f"{DEBIAN}/stretch": False, f"{ARCHIVE}/stretch": True,
            f"{ARCHIVE}/stretch-updates": False}))
        self.assertEqual(decide(DEBIAN, "stretch"), ARCHIVE)
        self.assertEqual(decide(DEBIAN, "stretch-updates"), "")

    def test_supported_or_unknown_releases_are_left_alone(self):
        self.assertIsNone(repos._apt_decider(fake_exists({f"{DEBIAN}/trixie": True}))(DEBIAN, "trixie"))
        self.assertIsNone(repos._apt_decider(fake_exists({}))(DEBIAN, "trixie"))
        self.assertIsNone(repos._apt_decider(fake_exists({}))("http://example.com/debian", "stretch"))

    def test_ubuntu_pro_entries_are_disabled(self):
        self.assertEqual(repos._apt_decider(fake_exists({}))("https://esm.ubuntu.com/ubuntu", "trusty"), "")

    def test_country_mirrors_count_as_official(self):
        self.assertEqual(repos._mirror_key("http://jp.archive.ubuntu.com/ubuntu/"), "archive.ubuntu.com/ubuntu")


class RewriteTest(unittest.TestCase):
    decide = staticmethod(lambda uri, suite: {"a": None, "b": "", "c": "http://new/debian"}[suite])

    def test_one_line_format(self):
        self.assertEqual(repos._repair_one_line("deb http://old/debian a main", self.decide),
                         "deb http://old/debian a main")
        self.assertEqual(repos._repair_one_line("deb http://old/debian b main", self.decide),
                         "# deb http://old/debian b main  # disabled by UbuntuProot: no longer available")
        self.assertEqual(repos._repair_one_line("deb [arch=amd64] http://old/debian c main", self.decide),
                         "deb [arch=amd64] http://new/debian c main")

    def test_deb822_format(self):
        stanza = "Types: deb\nURIs: http://old/debian\nSuites: {}\nComponents: main"
        self.assertEqual(repos._repair_deb822(stanza.format("c b"), self.decide),
                         "Types: deb\nURIs: http://new/debian\nSuites: c\nComponents: main")
        self.assertEqual(repos._repair_deb822(stanza.format("b"), self.decide), stanza.format("b") + "\nEnabled: no")
        self.assertEqual(repos._repair_deb822(stanza.format("a c"), self.decide), stanza.format("a c"))

    def test_centos_repos_point_at_the_vault_and_its_mirror(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            repo = root / "etc/yum.repos.d/CentOS-Base.repo"
            repo.parent.mkdir(parents=True)
            repo.write_text("[base]\nmirrorlist=http://mirrorlist.centos.org/?release=7\n"
                            "#baseurl=http://mirror.centos.org/centos/$releasever/os/$basearch/\n")
            guest = Guest(Path("/bin/true"), Config("centos:7", "box", "password", 1, ()), root=root)
            self.assertEqual(repos._repair_yum(guest), 1)
            self.assertEqual(repo.read_text(),
                             "[base]\n#mirrorlist=http://mirrorlist.centos.org/?release=7\n"
                             "baseurl=http://vault.centos.org/centos/$releasever/os/$basearch/\n"
                             "        https://archive.kernel.org/centos-vault/centos/$releasever/os/$basearch/\n")
            self.assertEqual(repos._repair_yum(guest), 0)


if __name__ == "__main__":
    unittest.main()
