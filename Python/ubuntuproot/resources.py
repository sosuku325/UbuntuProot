from __future__ import annotations

import contextlib
import hashlib
import math
import os
import re
import shutil
import threading
import time
from pathlib import Path

from .output import warn
from .paths import DATA_DIR, RUN_DIR

# PRoot shows the host's /proc: these files replace the parts that tell the machine's size,
# so tools such as free, top, htop and neofetch report the container's limits (like LXCFS does)
UPDATE_SECONDS = 1.0
LOAD_SECONDS = 5.0
_LOAD_DECAY = tuple(math.exp(-LOAD_SECONDS / period) for period in (60, 300, 900))
_HZ = 100  # /proc/stat counts in USER_HZ, which is 100 on every Linux system
_CPU_DIR = "/sys/devices/system/cpu"
_V1_STAT = {"total_rss": "anon", "total_cache": "file", "total_shmem": "shmem", "total_mapped_file": "file_mapped",
            "total_active_anon": "active_anon", "total_inactive_anon": "inactive_anon",
            "total_active_file": "active_file", "total_inactive_file": "inactive_file",
            "total_unevictable": "unevictable"}


class CGroup:
    def __init__(self, mount: Path = Path("/sys/fs/cgroup"), proc: Path = Path("/proc")):
        self.mount = mount
        try:
            lines = (proc / "self" / "cgroup").read_text().splitlines()
        except OSError:
            lines = []
        self.chain = self._v2_chain(lines)  # our cgroup first, then its parents
        self.v1 = {} if self.chain else self._v1_dirs(lines)

    def memory_limit(self) -> int | None:
        if self.chain:
            return _smallest(_number(folder / "memory.max") for folder in self.chain)
        stat = self._v1_stat()
        return _smallest([_number(self.v1.get("memory", self.mount) / "memory.limit_in_bytes"),
                          stat.get("hierarchical_memory_limit")])

    def memory_usage(self) -> int:
        if self.chain:
            return _number(self.chain[0] / "memory.current") or 0
        return _number(self.v1.get("memory", self.mount) / "memory.usage_in_bytes") or 0

    def memory_stat(self) -> dict:
        if self.chain:
            return _key_values(self.chain[0] / "memory.stat")
        return {_V1_STAT[key]: value for key, value in self._v1_stat().items() if key in _V1_STAT}

    def swap(self) -> tuple:  # (limit or None, usage), in bytes
        if self.chain:
            limit = _smallest(_number(folder / "memory.swap.max") for folder in self.chain)
            return limit, _number(self.chain[0] / "memory.swap.current") or 0
        memory = self.v1.get("memory", self.mount)
        both = _number(memory / "memory.memsw.limit_in_bytes")
        ram = self.memory_limit()
        limit = None if both is None or ram is None else max(both - ram, 0)
        usage = (_number(memory / "memory.memsw.usage_in_bytes") or 0) - self.memory_usage()
        return limit, max(usage, 0)

    def cpu_quota(self) -> float | None:  # in CPUs
        if self.chain:
            quotas = []
            for folder in self.chain:
                with contextlib.suppress(OSError, ValueError, IndexError):
                    quota, period = (folder / "cpu.max").read_text().split()
                    if quota != "max":
                        quotas.append(int(quota) / int(period))
            return min(quotas, default=None)
        cpu = self.v1.get("cpu", self.mount)
        quota, period = _number(cpu / "cpu.cfs_quota_us"), _number(cpu / "cpu.cfs_period_us")
        return quota / period if quota and quota > 0 and period else None

    def cpu_time(self) -> tuple | None:  # (user, system) in microseconds
        if self.chain:
            stat = _key_values(self.chain[0] / "cpu.stat")
            return (stat["user_usec"], stat["system_usec"]) if "user_usec" in stat else None
        stat = _key_values(self.v1.get("cpuacct", self.mount) / "cpuacct.stat")
        return (stat["user"] * 10_000, stat["system"] * 10_000) if "user" in stat else None

    def _v2_chain(self, lines: list) -> list:
        path = next((line[3:] for line in lines if line.startswith("0::")), None)
        if path is None or not (self.mount / "cgroup.controllers").exists():
            return []
        # inside a cgroup namespace the mount is our own cgroup, otherwise ours lies below it
        folder = self.mount.joinpath(*[part for part in path.split("/") if part])
        folder = folder if folder.is_dir() else self.mount
        chain = [folder]
        while chain[-1] != self.mount and self.mount in chain[-1].parents:
            chain.append(chain[-1].parent)
        return chain

    def _v1_dirs(self, lines: list) -> dict:
        dirs = {}
        for line in lines:
            _, controllers, path = (line.split(":", 2) + ["", ""])[:3]
            for controller in controllers.split(","):
                for mount in (self.mount / controllers, self.mount / controller):
                    if mount.is_dir():
                        below = mount.joinpath(*[part for part in path.split("/") if part])
                        dirs[controller] = below if below.is_dir() else mount
                        break
        return dirs

    def _v1_stat(self) -> dict:
        return _key_values(self.v1.get("memory", self.mount) / "memory.stat")


class ResourceView:
    def __init__(self, cgroup: CGroup | None = None, proc: Path = Path("/proc"), folder: Path | None = None,
                 cpu_dir: Path = Path(_CPU_DIR)):
        self.cgroup = cgroup or CGroup()
        self.proc = proc
        self.folder = folder
        self.cpu_dir = cpu_dir
        allowed = sorted(os.sched_getaffinity(0))
        quota = self.cgroup.cpu_quota()
        self.cpus = max(1, min(len(allowed), math.ceil(quota))) if quota else len(allowed)
        self.cpu_ids = allowed[:self.cpus]
        self.memory = self._memory_limit()
        self.cpu_limited = self.cpus < _count_processors(proc)
        self.started = self._container_start()
        self._fds: dict = {}
        self._warned = False
        self._idle = 0
        self._load = [0.0, 0.0, 0.0]
        self._tasks = (0, 0, 0)  # running, blocked, all
        self.files = {}  # guest path -> name in the folder
        self._host_binds = []  # (host path, guest path)
        if self.memory is not None:
            self.files["/proc/meminfo"] = "meminfo"
        if self.cpu_limited:
            self.files["/proc/cpuinfo"] = "cpuinfo"
            self.files[_CPU_DIR] = "cpu"
            if self.cgroup.cpu_time() is not None:
                self.files["/proc/stat"] = "stat"
        if self.files:
            self.files["/proc/loadavg"] = "loadavg"

    def summary(self) -> str:
        parts = []
        if self.memory is not None:
            parts.append(f"{self.memory // 1048576} MiB memory")
        if self.cpu_limited:
            quota = self.cgroup.cpu_quota()
            parts.append(f"{self.cpus} CPU" + ("" if self.cpus == 1 else "s")
                         + (f" ({quota * 100:.0f}%)" if quota is not None and quota < self.cpus else ""))
        return ", ".join(parts)

    def binds(self) -> list:
        own = [(self.folder / name, guest) for guest, name in self.files.items()]
        return [f"--bind={host}:{guest}" for host, guest in own + self._host_binds]

    def environment(self) -> dict:
        return {"OMP_NUM_THREADS": str(self.cpus)} if self.cpu_limited else {}  # what nproc reports

    def start(self) -> None:
        if not self.files:
            return
        try:
            self.folder = self.folder or _folder()
            if self.cpu_limited:
                self._write("cpuinfo", self.cpuinfo())
                self._cpu_directory()
            self._update(sample_load=True, raise_errors=True)
        except Exception as exc:  # only a view: never stop the VPS for it
            warn(f"The VPS shows the host's resources instead of its limits ({exc}).")
            self.files = {}
            self._host_binds = []
            return
        threading.Thread(target=self._run, daemon=True).start()

    def meminfo(self) -> str:
        host = (self.proc / "meminfo").read_text()
        host_values = _key_values_text(host)
        stat = self.cgroup.memory_stat()
        get = lambda key: stat.get(key, 0)  # noqa: E731
        total = min(self.memory, host_values.get("MemTotal", 0) * 1024 or self.memory)
        free = max(total - self.cgroup.memory_usage(), 0)
        swap_limit, swap_used = self.cgroup.swap()
        swap_total = host_values.get("SwapTotal", 0) * 1024
        if swap_limit is not None:
            swap_total = min(swap_limit, swap_total)
        values = {
            "MemTotal": total, "MemFree": free,
            "MemAvailable": min(total, free + get("active_file") + get("inactive_file") + get("slab_reclaimable")),
            "Buffers": 0, "Cached": get("file"), "SwapCached": 0,
            "Active": get("active_anon") + get("active_file"), "Inactive": get("inactive_anon") + get("inactive_file"),
            "Active(anon)": get("active_anon"), "Inactive(anon)": get("inactive_anon"),
            "Active(file)": get("active_file"), "Inactive(file)": get("inactive_file"),
            "Unevictable": get("unevictable"), "SwapTotal": swap_total, "SwapFree": max(swap_total - swap_used, 0),
            "AnonPages": get("anon"), "Mapped": get("file_mapped"), "Shmem": get("shmem"),
            "Slab": get("slab_reclaimable") + get("slab_unreclaimable"),
            "SReclaimable": get("slab_reclaimable"), "SUnreclaim": get("slab_unreclaimable"),
        }
        lines = []
        for line in host.splitlines():
            key = line.split(":", 1)[0]
            lines.append(f"{key + ':':<16}{values[key] // 1024:>8} kB" if key in values else line)
        return "\n".join(lines) + "\n"

    def cpuinfo(self) -> str:
        blocks = (self.proc / "cpuinfo").read_text().strip("\n").split("\n\n")
        processors = {int(match.group(1)): block for block in blocks
                      for match in [re.search(r"^processor\s*:\s*(\d+)", block, re.M)] if match}
        kept = [processors[cpu] for cpu in self.cpu_ids if cpu in processors] or list(processors.values())[:self.cpus]
        renumbered = []
        for index, block in enumerate(kept):
            block = re.sub(r"^(processor\s*:\s*)\d+", rf"\g<1>{index}", block, flags=re.M)
            block = re.sub(r"^((?:siblings|cpu cores)\s*:\s*)\d+", rf"\g<1>{self.cpus}", block, flags=re.M)
            renumbered.append(block)
        others = [block for block in blocks if not re.search(r"^processor\s*:", block, re.M)]
        return "\n\n".join(renumbered + others) + "\n\n"

    def stat(self) -> str:
        user, system = (value * _HZ // 1_000_000 for value in self.cgroup.cpu_time() or (0, 0))
        elapsed = _first_number((self.proc / "uptime").read_text()) - self.started
        self._idle = max(self._idle, int(elapsed * _HZ * self.cpus) - user - system)
        count = self.cpus
        lines = [f"cpu  {user} 0 {system} {self._idle} 0 0 0 0 0 0"]
        lines += [f"cpu{index} {user // count} 0 {system // count} {self._idle // count} 0 0 0 0 0 0"
                  for index in range(count)]
        running, blocked, _ = self._tasks
        for line in (self.proc / "stat").read_text().splitlines():
            if line.startswith("cpu"):
                continue
            if line.startswith("intr "):
                line = " ".join(line.split()[:2])
            elif line.startswith("procs_running "):
                line = f"procs_running {running}"
            elif line.startswith("procs_blocked "):
                line = f"procs_blocked {blocked}"
            lines.append(line)
        return "\n".join(lines) + "\n"

    def loadavg(self) -> str:
        last_pid = (self.proc / "loadavg").read_text().split()[-1]
        running, _, tasks = self._tasks
        return "{:.2f} {:.2f} {:.2f} {}/{} {}\n".format(*self._load, max(running, 1), tasks, last_pid)

    def _run(self) -> None:
        next_load = time.monotonic() + LOAD_SECONDS
        while True:
            time.sleep(UPDATE_SECONDS)
            sample = time.monotonic() >= next_load
            if sample:
                next_load += LOAD_SECONDS
            self._update(sample_load=sample)

    def _update(self, sample_load: bool = False, raise_errors: bool = False) -> None:
        try:
            if sample_load:
                self._sample_load()
            for name, render in (("meminfo", self.meminfo), ("stat", self.stat), ("loadavg", self.loadavg)):
                if name in self.files.values():
                    self._write(name, render())
        except Exception as exc:
            if raise_errors:
                raise
            if not self._warned:
                self._warned = True
                warn(f"Could not update the VPS's resource view: {exc}")

    def _sample_load(self) -> None:
        running = blocked = tasks = 0
        own = str(os.getpid())
        for pid in os.listdir(self.proc):
            if not pid.isdigit() or pid == own:
                continue
            with contextlib.suppress(OSError):
                for task in os.listdir(self.proc / pid / "task"):
                    state = _state(self.proc / pid / "task" / task / "stat")
                    if state:  # not ended meanwhile
                        tasks += 1
                        running += state == "R"
                        blocked += state == "D"
        active = running + blocked
        self._load = [load * decay + active * (1 - decay) for load, decay in zip(self._load, _LOAD_DECAY)]
        self._tasks = (running, blocked, tasks)

    # only the CPUs it may use, which is what glibc, lscpu and htop count; the rest is the host's
    def _cpu_directory(self) -> None:
        folder = self.folder / "cpu"
        shutil.rmtree(str(folder), ignore_errors=True)  # may be left from a start with other limits
        folder.mkdir()
        cpu_range = "0\n" if self.cpus == 1 else f"0-{self.cpus - 1}\n"
        own = dict.fromkeys(("online", "possible", "present", "enabled"), cpu_range)
        own["offline"] = "\n"
        try:
            names = os.listdir(str(self.cpu_dir))
        except OSError:  # unreadable: the files below and empty CPU folders still give the count
            names = []
        for name in dict.fromkeys(["online", "possible", "present", "offline", *names]):
            if name in own:
                (folder / name).write_text(own[name])
            elif not re.fullmatch(r"cpu\d+", name):
                self._mirror(self.cpu_dir / name, name, (self.cpu_dir / name).is_dir())
        for index, cpu in enumerate(self.cpu_ids):
            self._mirror(self.cpu_dir / f"cpu{cpu}", f"cpu{index}", True)

    def _mirror(self, host: Path, name: str, directory: bool) -> None:
        placeholder = self.folder / "cpu" / name  # PRoot binds the host's over it
        if directory:
            placeholder.mkdir()
        else:
            placeholder.write_text("")
        if host.exists():
            self._host_binds.append((host, f"{_CPU_DIR}/{name}"))

    def _write(self, name: str, text: str) -> None:
        fd = self._fds.get(name)
        if fd is None:
            fd = self._fds[name] = os.open(str(self.folder / name), os.O_RDWR | os.O_CREAT | os.O_CLOEXEC, 0o644)
        data = text.encode()
        os.pwrite(fd, data, 0)
        os.ftruncate(fd, len(data))  # rewritten in place: top keeps the file open and reads it again

    def _memory_limit(self) -> int | None:
        limit = self.cgroup.memory_limit()
        planned = os.environ.get("SERVER_MEMORY", "")  # Pterodactyl's plan in MiB, below its hard limit
        if planned.isdigit() and int(planned) > 0:
            limit = min(limit or math.inf, int(planned) * 1048576)
        host = _key_values_text(_read(self.proc / "meminfo")).get("MemTotal", 0) * 1024
        return int(limit) if limit is not None and (not host or limit < host) else None

    def _container_start(self) -> float:
        fields = _read(self.proc / "1" / "stat").rsplit(")", 1)[-1].split()
        return int(fields[19]) / os.sysconf("SC_CLK_TCK") if len(fields) > 19 else 0.0


def _folder() -> Path:
    shm = Path("/dev/shm")
    if shm.is_dir() and os.access(str(shm), os.W_OK | os.X_OK):  # in memory: rewritten every second
        folder = shm / f"ubuntuproot-{hashlib.sha1(str(DATA_DIR).encode()).hexdigest()[:12]}"
    else:
        folder = RUN_DIR / "proc"
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def _count_processors(proc: Path) -> int:
    return len(re.findall(r"^processor\s*:", _read(proc / "cpuinfo"), re.M)) or (os.cpu_count() or 1)


def _smallest(values) -> int | None:
    return min((value for value in values if value is not None), default=None)


def _number(path: Path) -> int | None:
    with contextlib.suppress(OSError, ValueError):
        text = path.read_text().strip()
        value = int(text)
        return value if 0 <= value < 1 << 62 else None  # cgroup v1 writes a huge number for "no limit"
    return None


def _key_values(path: Path) -> dict:
    return _key_values_text(_read(path))


def _key_values_text(text: str) -> dict:
    values = {}
    for line in text.splitlines():
        parts = line.replace(":", " ").split()
        if len(parts) >= 2 and parts[1].isdigit():
            values[parts[0]] = int(parts[1])
    return values


def _first_number(text: str) -> float:
    return float(text.split()[0])


def _state(path: Path) -> str:
    fields = _read(path).rsplit(")", 1)[-1].split()
    return fields[0] if fields else ""


def _read(path: Path) -> str:
    try:
        return path.read_text()
    except OSError:
        return ""
