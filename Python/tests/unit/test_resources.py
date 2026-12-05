import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from ubuntuproot import resources
from ubuntuproot.resources import CGroup, ResourceView

MIB = 1048576
MEMINFO = """MemTotal:       16384000 kB
MemFree:         1000000 kB
MemAvailable:    8000000 kB
Buffers:          100000 kB
Cached:          5000000 kB
SwapTotal:       4194304 kB
SwapFree:        4194304 kB
SReclaimable:     200000 kB
HugePages_Total:       0
Hugepagesize:       2048 kB
"""
CPUINFO = "".join(f"processor\t: {cpu}\nmodel name\t: Test CPU\nsiblings\t: 16\ncpu cores\t: 8\n\n" for cpu in range(16))
STAT = ("cpu  900 0 900 90000 0 0 0 0 0 0\ncpu0 100 0 100 10000 0 0 0 0 0 0\n"
        "intr 12345 1 2 3\nctxt 999\nbtime 1700000000\nprocesses 500\nprocs_running 7\nprocs_blocked 2\n")
CGROUP_V2 = {
    "cgroup.controllers": "cpu memory pids",
    "memory.max": str(256 * MIB), "memory.current": str(100 * MIB),
    "memory.stat": "anon 50000000\nfile 40000000\nactive_anon 50000000\nactive_file 10000000\n"
                   "inactive_file 20000000\nslab_reclaimable 1000000\nslab_unreclaimable 500000\n",
    "memory.swap.max": "0", "memory.swap.current": "0",
    "cpu.max": "20000 100000",
    "cpu.stat": "usage_usec 3000000\nuser_usec 2000000\nsystem_usec 1000000\n",
}


def write(folder: Path, files: dict) -> None:
    for name, text in files.items():
        (folder / name).parent.mkdir(parents=True, exist_ok=True)
        (folder / name).write_text(text)


class ResourceViewTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        base = Path(temporary.name)
        self.cgroup, self.proc, self.out, self.cpus = base / "cgroup", base / "proc", base / "out", base / "cpu"
        self.out.mkdir()
        write(self.cpus, {"online": "0-15\n", "possible": "0-15\n", "kernel_max": "511\n",
                          "vulnerabilities/spectre_v2": "Mitigation\n",
                          **{f"cpu{cpu}/topology/core_id": f"{cpu}\n" for cpu in range(16)}})
        write(self.cgroup, CGROUP_V2)
        write(self.proc, {
            "self/cgroup": "0::/\n", "meminfo": MEMINFO, "cpuinfo": CPUINFO, "stat": STAT,
            "uptime": "1000.00 5000.00\n", "loadavg": "3.00 2.00 1.00 5/300 4321\n",
            "1/stat": "1 (init) S " + " ".join(["0"] * 18) + " 50000 0\n",  # starts 500 s after boot
            "10/task/10/stat": "10 (busy) R 1\n", "11/task/11/stat": "11 (idle) S 1\n",
        })
        patcher = mock.patch.dict(os.environ)
        patcher.start()
        self.addCleanup(patcher.stop)
        os.environ.pop("SERVER_MEMORY", None)

    def view(self) -> ResourceView:
        return ResourceView(CGroup(self.cgroup, self.proc), self.proc, self.out, self.cpus)

    def test_cgroup_v2(self):
        cgroup = CGroup(self.cgroup, self.proc)
        self.assertEqual(cgroup.memory_limit(), 256 * MIB)
        self.assertAlmostEqual(cgroup.cpu_quota(), 0.2)
        self.assertEqual(cgroup.cpu_time(), (2000000, 1000000))
        self.assertEqual(cgroup.swap(), (0, 0))

    def test_cgroup_v1(self):
        (self.proc / "self/cgroup").write_text("5:memory:/\n4:cpu,cpuacct:/\n")
        write(self.cgroup, {
            "memory/memory.limit_in_bytes": str(512 * MIB), "memory/memory.usage_in_bytes": str(10 * MIB),
            "memory/memory.stat": "total_cache 1000\ntotal_rss 2000\nhierarchical_memory_limit 9223372036854771712\n",
            "cpu,cpuacct/cpu.cfs_quota_us": "150000", "cpu,cpuacct/cpu.cfs_period_us": "100000",
            "cpu,cpuacct/cpuacct.stat": "user 300\nsystem 100\n",
        })
        (self.cgroup / "cgroup.controllers").unlink()
        cgroup = CGroup(self.cgroup, self.proc)
        self.assertEqual(cgroup.memory_limit(), 512 * MIB)
        self.assertEqual(cgroup.memory_stat(), {"file": 1000, "anon": 2000})
        self.assertAlmostEqual(cgroup.cpu_quota(), 1.5)
        self.assertEqual(cgroup.cpu_time(), (3000000, 1000000))

    def test_meminfo_shows_the_limit(self):
        lines = dict(line.split(":", 1) for line in self.view().meminfo().splitlines())
        kb = lambda key: int(lines[key].split()[0])  # noqa: E731
        self.assertEqual(kb("MemTotal"), 256 * 1024)
        self.assertEqual(kb("MemFree"), 156 * 1024)
        self.assertEqual(kb("MemAvailable"), (156 * MIB + 31000000) // 1024)
        self.assertEqual(kb("Cached"), 40000000 // 1024)
        self.assertEqual((kb("SwapTotal"), kb("SwapFree"), kb("Buffers")), (0, 0, 0))
        self.assertEqual(lines["HugePages_Total"].strip(), "0")
        self.assertIn("MemTotal:         262144 kB", self.view().meminfo())

    def test_pterodactyl_plan_is_shown_instead_of_its_headroom(self):
        os.environ["SERVER_MEMORY"] = "200"
        self.assertEqual(self.view().memory, 200 * MIB)

    def test_cpu_view(self):
        view = self.view()
        self.assertEqual((view.cpus, view.cpu_limited), (1, True))
        self.assertEqual(view.environment(), {"OMP_NUM_THREADS": "1"})
        cpuinfo = view.cpuinfo()
        self.assertEqual(cpuinfo.count("processor"), 1)
        self.assertIn("processor\t: 0\n", cpuinfo)
        self.assertIn("siblings\t: 1\n", cpuinfo)
        view._sample_load()
        stat = view.stat().splitlines()
        self.assertEqual(stat[0], f"cpu  200 0 100 {500 * 100 - 300} 0 0 0 0 0 0")
        self.assertEqual([line.split()[0] for line in stat if line.startswith("cpu")], ["cpu", "cpu0"])
        self.assertIn("intr 12345", stat)
        self.assertIn("procs_running 1", stat)
        self.assertEqual(view.summary(), "256 MiB memory, 1 CPU at 20%")

    def test_sys_shows_only_the_usable_cpus(self):
        write(self.cgroup, {"cpu.max": "150000 100000"})
        with mock.patch.object(resources.os, "sched_getaffinity", return_value=set(range(4, 16))):
            view = self.view()
        view.folder = self.out
        view._cpu_directory()
        shown = self.out / "cpu"
        self.assertEqual(sorted(os.listdir(str(shown))), ["cpu0", "cpu1", "kernel_max", "offline", "online", "possible",
                                                          "present", "vulnerabilities"])
        self.assertEqual([(shown / name).read_text() for name in ("online", "possible", "present", "offline")],
                         ["0-1\n", "0-1\n", "0-1\n", "\n"])
        self.assertTrue((shown / "vulnerabilities").is_dir())
        binds = view.binds()
        for host, guest in ((shown, ""), (self.cpus / "cpu4", "/cpu0"), (self.cpus / "cpu5", "/cpu1"),
                            (self.cpus / "kernel_max", "/kernel_max"), (self.cpus / "vulnerabilities", "/vulnerabilities")):
            self.assertIn(f"--bind={host}:/sys/devices/system/cpu{guest}", binds)
        self.assertFalse([bind for bind in binds if "/online:" in bind or "/cpu/cpu6:" in bind])

    def test_load_average_counts_only_this_container(self):
        view = self.view()
        view._sample_load()
        one, five, fifteen, tasks, last_pid = view.loadavg().split()
        self.assertEqual(tasks, "1/2")
        self.assertEqual(last_pid, "4321")
        self.assertGreater(float(one), float(fifteen))

    def test_files_are_rewritten_in_place(self):
        view = self.view()
        view.start()
        inode = os.stat(self.out / "meminfo").st_ino
        view._write("meminfo", "short\n")
        self.assertEqual(os.stat(self.out / "meminfo").st_ino, inode)
        self.assertEqual((self.out / "meminfo").read_text(), "short\n")
        self.assertIn(f"--bind={self.out / 'meminfo'}:/proc/meminfo", view.binds())

    def test_nothing_changes_without_limits(self):
        write(self.cgroup, {"memory.max": "max", "cpu.max": "max 100000"})
        with mock.patch.object(resources.os, "sched_getaffinity", return_value=set(range(16))):
            view = self.view()
        self.assertEqual((view.files, view.binds(), view.environment()), ({}, [], {}))


if __name__ == "__main__":
    unittest.main()
