import base64
import unittest
from unittest import mock

from ubuntuproot import gateway
from ubuntuproot.web import BAD_REQUEST, TOO_LARGE, UNAUTHORIZED, PasswordCheck, Refused

TOKEN = base64.b64encode(b"root:ttyds-own")
UPGRADE = b"GET /ws HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"


def basic(password: str) -> bytes:
    return b"Authorization: Basic " + base64.b64encode(b"root:" + password.encode()) + b"\r\n"


class PasswordCheckTest(unittest.TestCase):
    def setUp(self):
        self.guard = gateway.LoginGuard()
        patcher = mock.patch.object(gateway, "warn")
        patcher.start()
        self.addCleanup(patcher.stop)

    def check(self, password: str = "secret") -> PasswordCheck:
        return PasswordCheck(password, TOKEN, self.guard, "192.0.2.1")

    def test_passes_requests_without_a_password(self):
        request = b"GET / HTTP/1.1\r\nHost: box\r\n\r\n"
        self.assertEqual(self.check().feed(request), request)

    def test_swaps_the_right_password_for_ttyds_own(self):
        passed = self.check().feed(b"GET / HTTP/1.1\r\n" + basic("secret") + b"Host: box\r\n\r\n")
        self.assertEqual(passed, b"GET / HTTP/1.1\r\nHost: box\r\nAuthorization: Basic " + TOKEN + b"\r\n\r\n")

    def test_counts_wrong_passwords_and_blocks_the_address(self):
        check = self.check()
        for _ in range(gateway.LOGIN_FAILURES - 1):
            self.assertEqual(check.feed(b"GET / HTTP/1.1\r\n" + basic("guess") + b"\r\n"), b"GET / HTTP/1.1\r\n\r\n")
        with self.assertRaises(Refused):
            check.feed(b"GET / HTTP/1.1\r\n" + basic("guess") + b"\r\n")
        self.assertTrue(self.guard.is_banned("192.0.2.1"))
        with self.assertRaises(Refused):
            self.check().feed(b"GET / HTTP/1.1\r\n" + basic("secret") + b"\r\n")

    def test_websocket_needs_the_password_and_then_passes_as_it_is(self):
        with self.assertRaises(Refused) as caught:
            self.check().feed(UPGRADE + b"\r\n")
        self.assertEqual(caught.exception.answer, UNAUTHORIZED)
        check = self.check()
        passed = check.feed(UPGRADE + basic("secret") + b"\r\n\x81\x05frame")
        self.assertTrue(passed.endswith(b"Authorization: Basic " + TOKEN + b"\r\n\r\n\x81\x05frame"))
        self.assertEqual(check.feed(b"\x81\x02\r\n\r\n"), b"\x81\x02\r\n\r\n")

    def test_waits_for_whole_requests_and_takes_several_at_once(self):
        check = self.check()
        self.assertEqual(check.feed(b"GET / HTTP/1.1\r\n" + basic("secret")[:10]), b"")
        passed = check.feed(basic("secret")[10:] + b"\r\nGET /token HTTP/1.1\r\n\r\nGET /x")
        self.assertEqual(passed.count(b"HTTP/1.1\r\n"), 2)
        self.assertEqual(passed.count(TOKEN), 1)

    def test_refuses_what_could_carry_a_hidden_request(self):
        for request in (b"GET / HTTP/1.1\r\nContent-Length: 5\r\n\r\n",
                        b"POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n",
                        b"GET / HTTP/1.1\r\n folded: x\r\n\r\n",
                        b"GET / HTTP/1.1\r\nX: a\nAuthorization: Basic eA==\r\n\r\n",
                        b"PRI * HTTP/2.0\r\n\r\n",
                        b"GET / HTTP/1.1\r\nUpgrade: h2c\r\n\r\n"):
            with self.subTest(request=request), self.assertRaises(Refused) as caught:
                self.check().feed(request)
            self.assertEqual(caught.exception.answer, BAD_REQUEST)
        with self.assertRaises(Refused) as caught:
            self.check().feed(b"GET / HTTP/1.1\r\nX: " + b"x" * 20000)
        self.assertEqual(caught.exception.answer, TOO_LARGE)

    def test_long_passwords_work(self):
        password = "p" * 300
        self.assertIn(TOKEN, self.check(password).feed(b"GET / HTTP/1.1\r\n" + basic(password) + b"\r\n"))


if __name__ == "__main__":
    unittest.main()
