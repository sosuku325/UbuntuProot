import os
import unittest

from harness import HOSTNAME, PACKAGE_CHECK, Server, requires_linux_tools, run, ssh_key

DISTROS = os.environ.get("UBUNTUPROOT_TEST_DISTROS", " ".join([
    "ubuntu:22.04", "ubuntu:16.04", "debian:13", "debian:9", "alpine", "archlinux", "fedora", "rockylinux:9",
    "centos:7", "opensuse/tumbleweed", "kalilinux/kali-rolling",
])).split()


@requires_linux_tools
class DistroTest(unittest.TestCase):
    def test_install_login_and_packages(self):
        key = ssh_key()
        for os_spec in DISTROS:
            with self.subTest(os=os_spec):
                server = Server("distro", os_spec)
                try:
                    self.assertTrue(server.start(), server.output()[-2000:])
                    server.authorize(key)
                    login = run(f"{server.ssh(key)} hostname", timeout=60)
                    self.assertEqual(login.stdout.strip(), HOSTNAME, login.stderr)
                    packages = run(f"{server.ssh(key)} sh -s", data=PACKAGE_CHECK, timeout=1500)
                    self.assertEqual(packages.returncode, 0, packages.stdout + packages.stderr)
                finally:
                    server.delete()


if __name__ == "__main__":
    unittest.main()
