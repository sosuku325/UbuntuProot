import importlib.util
import os
import stat
import tempfile
import unittest
from pathlib import Path


@unittest.skipUnless(importlib.util.find_spec("paramiko"), "needs paramiko")
class HostKeyTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.base = Path(folder.name)

    def test_creates_host_keys_and_replaces_one_that_is_unreadable(self):
        from ubuntuproot import ssh

        keys = self.base / "keys"
        first = ssh._load_host_keys(keys, self.base / "server.key")
        self.assertEqual([key.get_name() for key in first], ["ssh-ed25519", "ssh-rsa"])
        self.assertEqual(stat.S_IMODE(os.stat(keys / "ssh_host_ed25519_key").st_mode), 0o600)
        cut = keys / "ssh_host_ed25519_key"
        cut.write_bytes(cut.read_bytes()[:100])  # cut short by a crash
        second = ssh._load_host_keys(keys, self.base / "server.key")
        self.assertNotEqual(second[0].asbytes(), first[0].asbytes())
        self.assertEqual(second[1].asbytes(), first[1].asbytes())

    def test_reuses_v2s_key(self):
        import paramiko

        from ubuntuproot import ssh

        legacy = self.base / "server.key"
        paramiko.RSAKey.generate(2048).write_private_key_file(str(legacy))
        keys = ssh._load_host_keys(self.base / "keys", legacy)
        self.assertEqual(keys[1].asbytes(), paramiko.RSAKey(filename=str(legacy)).asbytes())


if __name__ == "__main__":
    unittest.main()
