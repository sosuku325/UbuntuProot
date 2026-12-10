from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import socket
import subprocess
import sys
import time
import unittest
from pathlib import Path

from harness import (HOSTNAME, PACKAGE_CHECK, PASSWORD, SSH_OPTIONS, WORK_DIR, Server, cpu_limit, free_port,
                     memory_limit, pids_of, requires_linux_tools, run, running_from, showing, ssh_key, traced)
from ubuntuproot.unpack import remove, resolve_in_root

OS = os.environ.get("UBUNTUPROOT_TEST_OS", "ubuntu:24.04")
SHORT_NAME = HOSTNAME.split(".")[0]


@requires_linux_tools
class ServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.key = ssh_key()
        cls.server = Server("server", OS)
        if not cls.server.start():
            output = cls.server.output()
            cls.server.delete()
            raise AssertionError("the server did not start:\n" + output[-2000:])
        cls.server.authorize(cls.key)
        cls.ssh = cls.server.ssh(cls.key)
        sys.path.insert(0, str(cls.server.folder / "vps" / "python" / "py{}{}".format(*sys.version_info[:2])))

    @classmethod
    def tearDownClass(cls):
        cls.server.delete()

    def test_exec_with_public_key(self):
        result = run(f"{self.ssh} 'id -u; hostname; hostname -s; echo $HOSTNAME; pwd; cat /etc/hostname; "
                     f"echo to-stderr >&2; exit 7'")
        self.assertEqual(result.returncode, 7, result.stderr)
        self.assertEqual(result.stdout.split(), ["0", HOSTNAME, SHORT_NAME, HOSTNAME, "/root", HOSTNAME])
        self.assertIn("to-stderr", result.stderr)
        groups = run(f"{self.ssh} 'groups; id'")
        self.assertNotIn("cannot find", groups.stdout + groups.stderr)

        data = os.urandom(200000)
        upload = subprocess.run(f"{self.ssh} 'cat > /root/blob && sha256sum /root/blob'", shell=True, input=data,
                                capture_output=True, timeout=60)
        self.assertIn(hashlib.sha256(data).hexdigest(), upload.stdout.decode())

    def test_password_login(self):
        askpass = WORK_DIR / "askpass.sh"
        askpass.write_text('#!/bin/sh\necho "$TEST_PASSWORD"\n')
        askpass.chmod(0o755)

        def login(user: str, password: str) -> str:
            env = dict(os.environ, SSH_ASKPASS=str(askpass), SSH_ASKPASS_REQUIRE="force", DISPLAY=":0",
                       TEST_PASSWORD=password)
            return run(f"setsid -w ssh -o PubkeyAuthentication=no -o NumberOfPasswordPrompts=1 -p {self.server.port} "
                       f"{SSH_OPTIONS} {user}@127.0.0.1 'echo logged-in'", env=env, timeout=30).stdout.strip()

        self.assertEqual(login("root", PASSWORD), "logged-in")
        self.assertEqual(login("root", "wrong-password"), "")
        self.assertEqual(login("admin", PASSWORD), "")

    def test_interactive_shell(self):
        client = self._client()
        channel = client.invoke_shell(term="xterm-256color", width=80, height=24)
        banner = _read_until(channel, "# ")
        self.assertIn(SHORT_NAME, banner)
        self.assertNotIn("cannot", banner)
        self.assertNotIn("warning", banner.lower())
        channel.send("stty size\n")
        self.assertIn("24 80", _read_until(channel, "24 80"))
        channel.resize_pty(width=132, height=43)
        time.sleep(0.3)
        channel.send("stty size\n")
        self.assertIn("43 132", _read_until(channel, "43 132"))
        channel.send("sleep 100\n")
        time.sleep(1)
        channel.send("\x03")
        channel.send("echo after-$((40+2))\n")
        self.assertIn("after-42", _read_until(channel, "after-42"), "Ctrl+C did not interrupt")
        channel.send("sleep 444 &\n")
        time.sleep(0.5)
        channel.send("exit\n")
        self.assertEqual(_exit_status(channel), 0)
        time.sleep(1)
        self.assertTrue(pids_of("sleep", "444"), "a background job ended with the session")
        self.assertEqual(client.get_transport().get_remote_server_key().get_name(), "ssh-ed25519")
        client.close()

    def test_disconnect_hangs_up_the_foreground_job(self):
        client = self._client()
        channel = client.invoke_shell()
        _read_until(channel, "# ")
        channel.send("sleep 555\n")
        time.sleep(1)
        client.close()
        time.sleep(2)
        self.assertFalse(pids_of("sleep", "555"))

    def test_exec_returns_while_a_nohup_job_runs(self):
        result = run(f"{self.ssh} 'nohup sleep 333 >/dev/null 2>&1 & echo started'", timeout=20)
        self.assertEqual(result.stdout.strip(), "started")
        jobs = pids_of("sleep", "333")
        self.assertTrue(jobs)
        self.assertTrue(traced(jobs[0]), "the job escaped PRoot")

    def test_sftp_and_scp(self):
        local = WORK_DIR / "transfer"
        remove(str(local))
        local.mkdir()
        batch = local / "batch"
        batch.write_text("\n".join([
            "put /etc/hostname up.txt", f"get up.txt {local}/down.txt", "mkdir dir1",
            "rename up.txt dir1/moved.txt", "chmod 600 dir1/moved.txt", "symlink dir1/moved.txt link.txt", "ls -l",
            f"get /etc/os-release {local}/os-release", "ls /bin/sh",
            "rm link.txt", "rm dir1/moved.txt", "rmdir dir1", "pwd"]) + "\n")
        result = run(f"sftp -i {self.key} -b {batch} -P {self.server.port} {SSH_OPTIONS} root@127.0.0.1")
        self.assertEqual(result.returncode, 0, result.stdout[-500:] + result.stderr)
        self.assertIn("Remote working directory: /root", result.stdout)
        self.assertIn("/bin/sh", result.stdout)
        guest_os_release = Path(resolve_in_root(str(self.server.rootfs), "/etc/os-release"))
        self.assertEqual((local / "os-release").read_bytes(), guest_os_release.read_bytes())

        copied = run(f"scp -s -i {self.key} -P {self.server.port} {SSH_OPTIONS} /etc/hostname "
                     f"root@127.0.0.1:/root/scp.txt && {self.ssh} 'cat /root/scp.txt'")
        self.assertEqual(copied.stdout.strip(), Path("/etc/hostname").read_text().strip(), copied.stderr)

    def test_port_forwarding(self):
        www = WORK_DIR / "www"
        www.mkdir(parents=True, exist_ok=True)
        (www / "index.html").write_text("forwarded\n")
        target, local = free_port(), free_port()
        web_server = subprocess.Popen([sys.executable, "-m", "http.server", str(target), "--bind", "127.0.0.1"],
                                      cwd=str(www), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        tunnel = subprocess.Popen(f"exec {self.ssh} -N -L {local}:127.0.0.1:{target}", shell=True)
        try:
            time.sleep(2)
            self.assertEqual(run(f"curl -s --max-time 5 http://127.0.0.1:{local}/").stdout.strip(), "forwarded")
        finally:
            for process in (tunnel, web_server):
                process.terminate()
                process.wait()

    def test_web_terminal(self):
        address = f"127.0.0.1:{self.server.port}"
        status = "curl -s -o /dev/null -w '%{http_code}' --max-time 5"
        self.assertEqual(run(f"{status} http://{address}/").stdout, "401")
        page = run(f"curl -s -u root:{PASSWORD} http://{address}/").stdout.lower()
        self.assertTrue("<html" in page or "<!doctype" in page, page[:200])
        token = json.loads(run(f"curl -s -u root:{PASSWORD} http://{address}/token").stdout or "{}").get("token", "")

        with socket.create_connection(("127.0.0.1", self.server.port), timeout=10) as connection:
            credentials = base64.b64encode(f"root:{PASSWORD}".encode()).decode()
            connection.sendall(
                f"GET /ws HTTP/1.1\r\nHost: {address}\r\nOrigin: http://{address}\r\nUpgrade: websocket\r\n"
                f"Connection: Upgrade\r\nSec-WebSocket-Key: {base64.b64encode(os.urandom(16)).decode()}\r\n"
                f"Sec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: tty\r\n"
                f"Authorization: Basic {credentials}\r\n\r\n".encode())
            response = b""
            while b"\r\n\r\n" not in response:
                response += connection.recv(4096)
            self.assertIn(b" 101 ", response.split(b"\r\n")[0])
            connection.sendall(_ws_frame(json.dumps({"AuthToken": token, "columns": 100, "rows": 30}).encode()))
            self.assertIn(SHORT_NAME, _ws_read_until(connection, SHORT_NAME))
            connection.sendall(_ws_frame(b"0echo web-$((20+3))\r"))
            self.assertIn("web-23", _ws_read_until(connection, "web-23"))

        cross_site = run(f"{status} -u root:{PASSWORD} -H 'Origin: http://evil.example' -H 'Upgrade: websocket' "
                         f"-H 'Connection: Upgrade' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Protocol: tty' "
                         f"-H 'Sec-WebSocket-Key: {base64.b64encode(os.urandom(16)).decode()}' http://{address}/ws")
        self.assertNotEqual(cross_site.stdout, "101")
        self.assertEqual(showing(PASSWORD), [], "PASSWORD shows in the process list")

    def test_web_terminal_blocks_password_guessing(self):
        address = f"127.0.0.1:{self.server.port}"
        guess = "curl -s -o /dev/null -w '%{http_code}' --max-time 5 --interface 127.0.0.2"
        answers = [run(f"{guess} -u root:guess-{number} http://{address}/").stdout for number in range(10)]
        self.assertEqual(answers, ["401"] * 9 + ["000"])
        self.assertEqual(run(f"{guess} -u root:{PASSWORD} http://{address}/").stdout, "000")
        self.assertIn("Blocked 127.0.0.2", self.server.output())
        self.assertEqual(run(f"curl -s -o /dev/null -w '%{{http_code}}' -u root:{PASSWORD} http://{address}/").stdout, "200")

    def test_panel_console(self):
        since = self.server.mark()
        self.server.console("echo console-$((6*7))")
        self.assertTrue(self.server.wait_for("console-42", 10, since), self.server.output(since))
        time.sleep(0.5)
        self.assertEqual(self.server.output(since).count("echo console-$((6*7))"), 1, "input must be echoed once")
        self.server.console("exit")
        self.assertTrue(self.server.wait_for("starting a new one", 10, since))
        self.server.console("echo again-$((1+1))")
        self.assertTrue(self.server.wait_for("again-2", 10, since))

    def test_resource_view(self):
        limit, cpus = memory_limit(), cpu_limit()
        if limit is None and cpus is None:
            self.skipTest("no limits (run inside systemd-run -p MemoryMax=... taskset -c 0-1)")
        result = run(f"{self.ssh} 'cat /proc/meminfo; top -bn1 | head -5; "
                     "echo cpus $(nproc) $(getconf _NPROCESSORS_CONF) $(grep -c ^processor /proc/cpuinfo) "
                     "$(ls -d /sys/devices/system/cpu/cpu[0-9]* | wc -l) $(cat /sys/devices/system/cpu/online); "
                     "ls /sys/devices/system/cpu/cpu0/topology'")
        if limit is not None:
            total = int(re.search(r"^MemTotal:\s+(\d+) kB", result.stdout, re.M).group(1))
            self.assertEqual(total, limit // 1024)
            self.assertIn(f"{limit / 1048576:.1f} total", result.stdout)
        if cpus is not None:
            self.assertIn(f"cpus {cpus} {cpus} {cpus} {cpus} {'0' if cpus == 1 else f'0-{cpus - 1}'}\n", result.stdout)
            self.assertIn("core_id", result.stdout)  # the host's files behind the shown CPUs

    def test_package_manager(self):
        result = run(f"{self.ssh} sh -s", data=PACKAGE_CHECK, timeout=1200)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn("W:", result.stdout)

    def test_stop_restart_and_rc_local(self):
        rc_local = Path(resolve_in_root(str(self.server.rootfs), "/etc/rc.local", follow_last=False))
        remove(str(rc_local))
        rc_local.write_text("#!/bin/sh\necho ran > /root/rc-local.txt\nsleep 777 &\n")
        rc_local.chmod(0o755)
        try:
            run(f"{self.ssh} 'nohup sleep 888 >/dev/null 2>&1 &'", timeout=20)
            took = self.server.stop()
            self.assertIsNotNone(took, "did not stop within 30 seconds")
            self.assertLess(took, 10)
            self.assertEqual(pids_of("sleep", "888") + running_from(self.server.folder), [])
            self.assertNotIn("Hangup", self.server.output())

            since = self.server.mark()
            self.assertTrue(self.server.start(timeout=120), self.server.output(since))
            self.assertTrue(self.server.wait_for("Started /etc/rc.local", 10, since))
            time.sleep(1)
            self.assertTrue(Path(resolve_in_root(str(self.server.rootfs), "/root/rc-local.txt")).exists())
            self.assertTrue(pids_of("sleep", "777"))
            self.server.stop()
            self.assertEqual(pids_of("sleep", "777") + running_from(self.server.folder), [])
        finally:
            remove(str(rc_local))
            if self.server.process.poll() is not None:
                self.server.start(timeout=120)

    def _client(self):
        import paramiko  # installed by the server itself

        client = paramiko.SSHClient()
        client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
        client.connect("127.0.0.1", self.server.port, "root", PASSWORD, look_for_keys=False, allow_agent=False)
        return client


def _read_until(channel, text: str, timeout: float = 15) -> str:
    received = b""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline and text.encode() not in received:
        if channel.recv_ready():
            received += channel.recv(65536)
        else:
            time.sleep(0.05)
    return received.decode(errors="replace")


def _exit_status(channel, timeout: float = 10):
    deadline = time.monotonic() + timeout
    while not channel.exit_status_ready() and time.monotonic() < deadline:
        time.sleep(0.1)
    return channel.recv_exit_status() if channel.exit_status_ready() else None


def _ws_frame(payload: bytes) -> bytes:
    mask = os.urandom(4)
    length = bytes([0x80 | len(payload)]) if len(payload) < 126 else bytes([0x80 | 126]) + len(payload).to_bytes(2, "big")
    return bytes([0x82]) + length + mask + bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload))


def _ws_read_until(connection: socket.socket, text: str, timeout: float = 15) -> str:
    def exactly(count: int) -> bytes:
        data = b""
        while len(data) < count:
            chunk = connection.recv(count - len(data))
            if not chunk:
                raise EOFError
            data += chunk
        return data

    output = b""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline and text.encode() not in output:
        length = exactly(2)[1] & 0x7F
        if length >= 126:
            length = int.from_bytes(exactly(2 if length == 126 else 8), "big")
        payload = exactly(length)
        if payload[:1] == b"0":  # ttyd: terminal output
            output += payload[1:]
    return output.decode(errors="replace")


if __name__ == "__main__":
    unittest.main()
