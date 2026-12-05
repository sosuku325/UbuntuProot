import socket
import threading
import time
import unittest
from unittest import mock

from ubuntuproot import gateway


class SniffTest(unittest.TestCase):
    def sniff(self, *chunks, delay=0.0, close=False):
        ours, theirs = socket.socketpair()
        self.addCleanup(ours.close)
        self.addCleanup(theirs.close)

        def send():
            for number, chunk in enumerate(chunks):
                if number:
                    time.sleep(delay)
                theirs.sendall(chunk)
            if close:
                theirs.shutdown(socket.SHUT_WR)

        threading.Thread(target=send, daemon=True).start()
        return gateway.sniff(ours, timeout=0.5)

    def test_protocols(self):
        self.assertEqual(self.sniff(b"SSH-2.0-OpenSSH_9.6\r\n"), "ssh")
        self.assertEqual(self.sniff(b"GET / HTTP/1.1\r\n"), "http")
        self.assertEqual(self.sniff(b"\x16\x03\x01\x02\x00"), "unknown")
        self.assertEqual(self.sniff(b"GE", b"T / HTTP/1.1\r\n", delay=0.1), "http")

    def test_silent_and_closed_clients(self):
        self.assertEqual(self.sniff(), "ssh")
        self.assertEqual(self.sniff(close=True), "closed")


class SlotsTest(unittest.TestCase):
    def test_limits_connections_in_all_and_per_address(self):
        slots = gateway.Slots()
        self.assertTrue(all(slots.take("192.0.2.1") for _ in range(gateway.MAX_PER_ADDRESS)))
        self.assertFalse(slots.take("192.0.2.1"))
        slots.release("192.0.2.1")
        self.assertTrue(slots.take("192.0.2.1"))
        others = [f"198.51.100.{number}" for number in range(gateway.MAX_CONNECTIONS - gateway.MAX_PER_ADDRESS)]
        self.assertTrue(all(slots.take(ip) for ip in others))
        self.assertFalse(slots.take("203.0.113.1"))


class LoginGuardTest(unittest.TestCase):
    def test_bans_after_repeated_failures(self):
        guard = gateway.LoginGuard()
        with mock.patch.object(gateway, "warn") as warn:
            for _ in range(gateway.LOGIN_FAILURES - 1):
                guard.failed("192.0.2.1")
            self.assertFalse(guard.is_banned("192.0.2.1"))
            guard.failed("192.0.2.1")
        self.assertTrue(guard.is_banned("192.0.2.1"))
        self.assertFalse(guard.is_banned("192.0.2.2"))
        warn.assert_called_once()

    def test_success_forgets_earlier_failures(self):
        guard = gateway.LoginGuard()
        for _ in range(gateway.LOGIN_FAILURES - 1):
            guard.failed("192.0.2.1")
        guard.succeeded("192.0.2.1")
        guard.failed("192.0.2.1")
        self.assertFalse(guard.is_banned("192.0.2.1"))


if __name__ == "__main__":
    unittest.main()
