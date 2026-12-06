import base64
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from ubuntuproot import guest as guest_module
from ubuntuproot.config import Config
from ubuntuproot.guest import Guest


class GuestTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)

    def make(self, shell="/bin/bash", dns=()):
        self.put("etc/passwd", f"root:x:0:0:root:/root:{shell}\n")
        self.put(shell.lstrip("/"), "")
        return Guest(Path("/bin/true"), Config("ubuntu:24.04", "my.box", "password", 1, dns), root=self.root)

    def put(self, path, text, mode=0o644):
        target = self.root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text)
        target.chmod(mode)
        return target

    def read(self, path):
        return (self.root / path).read_text()

    def test_provision_applies_the_settings(self):
        self.put("etc/hosts", "127.0.0.1\tlocalhost\n10.0.0.5\tdb\n")
        self.put("etc/group", "root:x:0:\n")
        (self.root / "etc/apt").mkdir()
        guest = self.make(dns=("1.1.1.1",))
        guest.provision()
        guest.provision()

        self.assertEqual(self.read("etc/hostname"), "my.box\n")
        hosts = self.read("etc/hosts")
        self.assertIn("10.0.0.5\tdb", hosts)
        self.assertEqual(hosts.count("127.0.1.1\tmy.box my\t# added by UbuntuProot"), 1)
        self.assertEqual(self.read("etc/resolv.conf"), "nameserver 1.1.1.1\n")
        self.assertIn("PS1=${PS1//\\\\h/my}", self.read("etc/ubuntuproot/bashrc"))
        self.assertIn("name='my.box'", self.read("usr/local/bin/hostname"))
        self.assertTrue(os.access(self.root / "usr/local/bin/hostname", os.X_OK))
        self.assertIn('APT::Sandbox::User "root";', self.read("etc/apt/apt.conf.d/99ubuntuproot"))
        self.assertIn('Acquire::Retries "3";', self.read("etc/apt/apt.conf.d/00ubuntuproot"))
        self.assertIn(f":x:{os.getgid()}:", self.read("etc/group"))

    def test_write_file_replaces_a_symlink_instead_of_following_it(self):
        guest = self.make()
        outside = self.root.parent / f"{self.root.name}-outside"
        self.addCleanup(lambda: outside.unlink() if outside.exists() else None)
        (self.root / "etc/resolv.conf").symlink_to(outside)
        guest.write_file("/etc/resolv.conf", "nameserver 9.9.9.9\n")
        self.assertFalse(outside.exists())
        self.assertFalse((self.root / "etc/resolv.conf").is_symlink())
        (self.root / "etc/hostname.ubuntuproot-new").symlink_to(outside)
        guest.write_file("/etc/hostname", "box\n")
        self.assertFalse(outside.exists())
        self.assertEqual(self.read("etc/hostname"), "box\n")

    def test_interactive_shell_depends_on_the_shell(self):
        self.assertEqual(self.make("/bin/bash").interactive_shell(line_mode=True)[:2], ["/bin/bash", "--noediting"])
        self.assertEqual(self.make("/bin/sh").interactive_shell(), ["/usr/bin/env", "ENV=/etc/ubuntuproot/shrc",
                                                                   "/bin/sh", "-l"])
        self.assertEqual(self.make("/bin/zsh").interactive_shell(), ["/bin/zsh", "-l"])

    def test_rc_local(self):
        guest = self.make()
        processes = mock.Mock()
        with mock.patch.object(guest_module, "warn") as warn, mock.patch.object(guest_module, "say"):
            self.put("etc/rc.local", "#!/bin/sh\n# comment\nexit 0\n", mode=0o755)
            guest.start_rc_local(processes)
            self.put("etc/rc.local", "#!/bin/sh\nstart-my-bot\n", mode=0o644)
            guest.start_rc_local(processes)
            processes.spawn.assert_not_called()
            warn.assert_called_once()
            self.put("etc/rc.local", "#!/bin/sh\nstart-my-bot\n", mode=0o755)
            guest.start_rc_local(processes)
        processes.spawn.assert_called_once()

    def test_authorized_keys(self):
        key = mock.Mock(asbytes=lambda: b"key-bytes")
        encoded = base64.b64encode(b"key-bytes").decode()
        guest = self.make()
        self.put("root/.ssh/authorized_keys", f"# ssh-ed25519 {encoded} disabled\n")
        self.assertFalse(guest.authorizes(key))
        self.put("root/.ssh/authorized_keys", f'command="x" ssh-ed25519 {encoded} me@laptop\n')
        self.assertTrue(guest.authorizes(key))


if __name__ == "__main__":
    unittest.main()
