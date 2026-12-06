import os
import stat
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from ubuntuproot import config
from ubuntuproot.output import Fatal


def write_env(test: unittest.TestCase, content: str) -> Path:
    folder = tempfile.TemporaryDirectory()
    test.addCleanup(folder.cleanup)
    path = Path(folder.name, ".env")
    path.write_bytes(content.encode("utf-8"))
    return path


class ReadEnvFileTest(unittest.TestCase):
    def test_quotes_comments_export_bom_and_crlf(self):
        path = write_env(self, '﻿export PASSWORD="pa ss # word"  # note\r\n'
                               "DNS=1.1.1.1 # note\nHOSTNAME='my#host'\nOS=a#b\n\n# comment\n")
        self.assertEqual(config.read_env_file(path),
                         {"PASSWORD": "pa ss # word", "DNS": "1.1.1.1", "HOSTNAME": "my#host", "OS": "a#b"})

    def test_other_encodings_are_reported(self):
        path = write_env(self, "")
        path.write_bytes("PASSWORD=パスワード\n".encode("cp932"))
        with self.assertRaises(Fatal) as caught:
            config.read_env_file(path)
        self.assertIn("UTF-8", str(caught.exception))

    def test_malformed_line_is_reported_without_its_content(self):
        with self.assertRaises(Fatal) as caught:
            config.read_env_file(write_env(self, "OS=ubuntu\nPASSWORD secret\n"))
        self.assertIn("line 2", str(caught.exception))
        self.assertNotIn("secret", str(caught.exception))


class ConfigLoadTest(unittest.TestCase):
    def load(self, content: str, server_port: str = None, quiet: bool = False):
        path = write_env(self, content)
        with mock.patch.dict(os.environ), mock.patch.object(config, "warn") as warn:
            os.environ.pop("SERVER_PORT", None)
            if server_port:
                os.environ["SERVER_PORT"] = server_port
            loaded = config.Config.load(path, quiet=quiet)
        return loaded, [args[0] for args, _ in warn.call_args_list]

    def test_valid(self):
        loaded, warnings = self.load("OS=ubuntu:24.04\nHOSTNAME=my.box\nPASSWORD=longpassword\nPORT=2222\n"
                                     "DNS=1.1.1.1, 8.8.8.8\n")
        self.assertEqual(loaded, config.Config("ubuntu:24.04", "my.box", "longpassword", 2222, ("1.1.1.1", "8.8.8.8")))
        self.assertEqual(warnings, [])

    def test_port_comes_from_pterodactyl(self):
        loaded, _ = self.load("OS=alpine\nHOSTNAME=box\nPASSWORD=longpassword\n", server_port="25565")
        self.assertEqual(loaded.port, 25565)
        self.assertEqual(loaded.dns, ())

    def test_every_problem_is_reported_at_once(self):
        with self.assertRaises(Fatal) as caught:
            self.load("OS=\nHOSTNAME=bad_name\nPASSWORD=\nPORT=70000\nDNS=1.1.1.1,nope\n")
        message = str(caught.exception)
        for expected in ("OS is empty", "HOSTNAME must be", "PASSWORD is empty", "PORT=70000", "DNS: nope"):
            self.assertIn(expected, message)

    def test_port_takes_only_ascii_digits(self):
        for port in ("²", "２２２２"):
            with self.assertRaises(Fatal) as caught:
                self.load(f"OS=alpine\nHOSTNAME=box\nPASSWORD=longpassword\nPORT={port}\n")
            self.assertIn(f"PORT={port} is not a valid port", str(caught.exception))

    def test_missing_port_outside_pterodactyl(self):
        with self.assertRaises(Fatal) as caught:
            self.load("OS=alpine\nHOSTNAME=box\nPASSWORD=longpassword\n")
        self.assertIn("SERVER_PORT", str(caught.exception))

    def test_typos_and_short_passwords_are_warned_about(self):
        _, warnings = self.load("OS=alpine\nHOSTNAME=box\nHOSTNAM=x\nPASSWORD=short\nPORT=1\n")
        self.assertIn(".env: unknown setting HOSTNAM. Did you mean HOSTNAME?", warnings)
        self.assertTrue(any("shorter than 8" in warning for warning in warnings))

    def test_warnings_are_not_repeated_after_a_restart(self):
        _, warnings = self.load("OS=alpine\nHOSTNAME=box\nHOSTNAM=x\nPASSWORD=short\nPORT=1\n", quiet=True)
        self.assertEqual(warnings, [])

    def test_a_missing_file_is_created_with_every_setting(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        path = Path(folder.name, ".env")
        with mock.patch.object(config, "say") as say, self.assertRaises(Fatal) as caught:
            config.Config.load(path)
        self.assertIn("PASSWORD is empty", str(caught.exception))
        self.assertEqual(sorted(config.read_env_file(path)), sorted(config.KEYS))
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        say.assert_called_once_with("Created .env with every setting.")


if __name__ == "__main__":
    unittest.main()
