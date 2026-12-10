<div align="center">

# UbuntuProot

**A Linux "VPS" for hosts that can only run Python or Node.js: one file, no root, no Docker.**

**English** · [日本語](README.ja.md)

</div>

UbuntuProot runs a real Linux distribution such as Ubuntu, Debian, Alpine, Arch or Fedora inside a
Python or Node.js server from a hosting panel such as [Pterodactyl](https://pterodactyl.io/) or
[Pelican](https://pelican.dev/), or on any Linux machine, using [PRoot](https://proot-me.github.io/).
SSH, SFTP and a browser terminal share the one port you were given, and the panel console becomes a
root shell.

There are two equivalent versions. Use the one your server runs:

| Version | File | Needs |
|---|---|---|
| Python | [`UbuntuProot.pyz`](https://github.com/sosuku325/UbuntuProot/releases/latest/download/UbuntuProot.pyz) | Python 3.7 or newer |
| Node.js | [`UbuntuProot.js`](https://github.com/sosuku325/UbuntuProot/releases/latest/download/UbuntuProot.js) | Node.js 18 or newer |

Both use the same `.env` and `vps/` folder, so you can switch at any time.

## Features

- **One file, one port.** SSH, SFTP/scp, port forwarding and a web terminal share your port.
- **Shows its own limits.** `free`, `top`, `htop`, `nproc`, `lscpu` and `neofetch` show the server's
  memory and CPU limit, for example 256 MiB and 1 CPU at 20%, not the host's.
- **Almost any distribution, new or old.** `OS` takes any container image, such as `ubuntu:26.04` …
  `ubuntu:12.04`, `debian:13` … `debian:8`, `alpine`, `archlinux`, `fedora`, `rockylinux`, `almalinux`,
  `centos`, `opensuse/leap` or `kalilinux/kali-rolling`.
- **Old releases stay installable.** End-of-life Debian, Ubuntu and CentOS get their package sources
  switched to the archives, and `apt` retries failed downloads.
- **Downloads everything itself.** It fetches PRoot, ttyd and the OS, plus paramiko for the Python
  version, checks published checksums and falls back to other sources when one fails.
- **Settings live in `.env` only.** The first start creates it with every setting.
- **Behaves like a server.** `nohup` jobs keep running after logout, `/etc/rc.local` runs at every start,
  and Ctrl+C, job control and window resizing work.
- **Careful with security.** Repeated failed SSH logins are blocked, package signatures stay checked and
  the password is never printed.

## Requirements

- Linux on x86_64, arm64, armv7, armv6, i686, riscv64 or loongarch64. There is no ttyd for riscv64 and
  loongarch64: no web terminal, and the Node.js version runs SSH and the console without a terminal, so
  full-screen programs don't work there.
- Python 3.7 or newer, or Node.js 18 or newer. Internet access on the first start.
- **Memory:** 256 MB is enough. Idle use is about 45 MB for the Python version and 75–90 MB for the
  Node.js version.
- **Disk:** 30 MB for the Python version with paramiko or 4 MB for the Node.js version, plus the OS:
  Alpine ≈ 10 MB, Ubuntu ≈ 110 MB, Debian ≈ 120 MB.

## Quick start on a hosting panel

1. Create a **Python** or **Node.js** server and upload the file for it.
2. Set the file to run, for example under **Startup** on Pterodactyl:
   - Python egg: *App py file* = `UbuntuProot.pyz`. If only names ending in `.py` are accepted, rename
     the file to `UbuntuProot.py`.
   - Node.js egg: *Main file* = `UbuntuProot.js`.
3. Start the server. The first start creates `.env` and stops:

   ```ini
   # UbuntuProot settings: restart the server after a change
   # Any container image, such as debian:13 or alpine
   OS=ubuntu:26.04
   HOSTNAME=myvps
   # Required: root's password for SSH, SFTP and the web terminal
   PASSWORD=
   # Empty: the panel's SERVER_PORT. Elsewhere: the port to use
   PORT=
   # Empty: the host's DNS. Example: 1.1.1.1,8.8.8.8
   DNS=
   ```

4. Set `PASSWORD` in `.env` and start the server again. It downloads everything, usually within a minute:

   ```text
   [vps] Installing paramiko…
   [vps] Downloading PRoot…
   [vps] Downloading ubuntu:26.04 (amd64, 42 MB)…
   [vps] Downloading ttyd…
   [vps] Inside the VPS, free, top and similar tools show its limits: 256 MiB memory, 1 CPU at 20%.
   [vps] Ready: Ubuntu 26.04.1 LTS. SSH/SFTP: ssh root@203.0.113.10 -p 25565  Web: http://203.0.113.10:25565
   [vps] This console is a root shell of the VPS: type commands here.
   ```

   The Node.js version skips the first line.
5. Connect with `ssh root@<address> -p <port>`, open `http://<address>:<port>` in a browser, or type
   commands into the panel console.

On any other Linux machine, run `python3 UbuntuProot.pyz` or `node UbuntuProot.js` in a folder of its own,
and set `PORT` as well in the `.env` it creates.

## Settings in `.env`

| Setting | Required | Meaning |
|---|---|---|
| `OS` | yes | The system to install. See [Choosing the OS](#choosing-the-os). |
| `HOSTNAME` | yes | Host name in the VPS: the prompt, `hostname` and `/etc/hostname`. |
| `PASSWORD` | yes | `root`'s password for SSH, SFTP and the web terminal. |
| `PORT` | unless the panel sets `SERVER_PORT` | Port for SSH and the web terminal. Empty: `SERVER_PORT`, as Pterodactyl and Pelican set it. |
| `DNS` | no | DNS servers separated by commas, such as `1.1.1.1,8.8.8.8`. Empty: the host's. |

Save `.env` as UTF-8. A `#` after a space starts a comment, so quote values that contain one. All problems
are reported at once when the server starts, with a hint for misspelt names.

## Choosing the OS

`OS` takes an image name as `docker pull` does. Docker itself is not needed.

| Family | Examples |
|---|---|
| Ubuntu | `ubuntu:26.04` `ubuntu:24.04` `ubuntu:22.04` `ubuntu:20.04` `ubuntu:18.04` `ubuntu:16.04` `ubuntu:14.04` |
| Debian | `debian:13` `debian:12` `debian:11` `debian:10` `debian:9` `debian:8` `debian:sid` |
| Alpine | `alpine` `alpine:3.22` `alpine:3.12` |
| Arch Linux | `archlinux`, x86_64 only |
| Red Hat family | `fedora` `rockylinux:9` `almalinux:9` `centos:7` `amazonlinux:2023` |
| Others | `opensuse/leap:15.6` `opensuse/tumbleweed` `kalilinux/kali-rolling` |

- Images come from Docker Hub, or from Google's mirror `mirror.gcr.io` when Docker Hub limits anonymous
  downloads. Other registries work too: `ghcr.io/owner/image:tag`, `quay.io/…`.
- The build for your CPU is chosen automatically.
- `OS` also takes the URL of a root filesystem tarball, `https://…/rootfs.tar.xz`, or the path of one.
  Relative paths start from the folder of `UbuntuProot.pyz` / `UbuntuProot.js`.
- To switch systems, delete `vps/rootfs`, which erases everything in the VPS, and change `OS`.
  UbuntuProot does not start while `OS` differs from the installed system.

See [Tested systems](#tested-systems).

## Connecting

| | How |
|---|---|
| SSH | `ssh root@<address> -p <port>`, with the password or a key in `/root/.ssh/authorized_keys` |
| SFTP | FileZilla, WinSCP, `sftp -P <port> root@<address>`, `scp -P <port> …` |
| Web terminal | Open `http://<address>:<port>` and log in as `root` |
| Panel console | Type commands into the panel's console; they run as root |
| Port forwarding | `ssh -L 8080:127.0.0.1:80 root@<address> -p <port>` reaches a service in the VPS |

The panel console sends whole lines and shows output only line by line, so use SSH or the web terminal
for full-screen programs such as `vim` or `top`, and for Ctrl+C.

## Running programs permanently

There is no systemd in PRoot, so `systemctl enable` does nothing. Instead:

- **Keep it running after you log out:** `nohup python3 bot.py > bot.log 2>&1 &`
- **Start it at every server start:** write `/etc/rc.local` and make it executable.

  ```sh
  #!/bin/sh
  cd /root/mybot && nohup python3 bot.py > bot.log 2>&1 &
  exit 0
  ```

  ```sh
  chmod +x /etc/rc.local
  ```

  It runs as root at every start and logs to `/var/log/rc.local.log`.

Stopping the server stops every program in the VPS.

## Files

```text
UbuntuProot.pyz or UbuntuProot.js
.env                  your settings, created at the first start
vps/                  everything UbuntuProot creates
├── rootfs/           the VPS's "/", also reachable through the panel's file manager
├── bin/              proot and ttyd
├── python/           paramiko for the Python version, per Python version
├── keys/             the SSH host keys
├── run/              sockets, logs and temporary files
└── state.json        which system was installed, and when
```

To update PRoot or ttyd, delete it from `vps/bin/`; the newest version is downloaded at the next start.

## Limitations

Running without root inside a container means:

- **No systemd or `systemctl`.** Use `nohup` or `/etc/rc.local`.
- **The kernel's host name stays.** The prompt, `hostname`, `/etc/hostname` and `/etc/hosts` show
  `HOSTNAME`, but `uname -n` shows the container's name.
- **Disk size and uptime are the host's.** The container is never told its disk limit, which the panel
  enforces from outside, so `df` shows the host's disk; `uptime` shows the machine's.
- **A few tools ask the kernel directly.** On Alpine, BusyBox's `free` and `nproc` show the host's memory
  and CPUs; `apk add procps-ng coreutils` installs versions that show the limits.
- **Only your allocated port is reachable from outside.** Reach other ports with `ssh -L`, or add
  allocations in the panel.
- **No `ping`, Docker, kernel modules or firewall rules:** they need privileges the container lacks.
- **Programs that make many system calls run slower** under PRoot.
- **Very old systems such as CentOS 6 or Debian 7 may not start** on modern kernels; the error says so.
- **The web terminal uses plain HTTP.** On untrusted networks use SSH, or put HTTPS in front of it, for
  example with Cloudflare Tunnel.

## Troubleshooting

| Message | Fix |
|---|---|
| `Please fix .env: …` | Correct the listed problems and start again. |
| `.env must be saved as UTF-8` | Save it as UTF-8, as the panel's file editor does. |
| `UbuntuProot needs Node.js 18 or newer` | Choose a newer Node.js in the panel, under *Startup* → *Docker Image* on Pterodactyl, or use the Python version. |
| `Cannot listen on port …` | Use the server's allocated port, or leave `PORT` empty if the panel sets `SERVER_PORT`. |
| `This VPS was installed from …` | `OS` changed after installation. Set it back, or delete `vps/rootfs` to reinstall. |
| `Image … was not found or is private` | Check the image name and tag on Docker Hub. |
| `… has no build for this CPU` | The image does not support your CPU; the message lists the ones it does. |
| `PRoot could not start the system` | The system is too old for this kernel; choose a newer version. |
| SSH warns `REMOTE HOST IDENTIFICATION HAS CHANGED` | The host keys were recreated, for example after deleting `vps/`. Remove the old line from `~/.ssh/known_hosts`. |
| The panel shows earlier output again, sometimes with timestamps | Some panels replay the container's log when the console reconnects; it was printed once. |
| The panel keeps showing "Starting" | The panel waits for a "startup done" text that UbuntuProot doesn't print. Everything works; a panel admin can set that text to `Ready:`, in the egg on Pterodactyl. |
| `UbuntuProot is already running from this folder` | Another copy, Python or Node.js, is still running. Stop it first. |

## How it works

```mermaid
flowchart LR
    client["SSH / SFTP client<br>Browser"] -->|one port| gateway["Gateway<br>SSH or HTTP?"]
    gateway -->|SSH| ssh["SSH server<br>paramiko / ssh2"]
    gateway -->|HTTP| ttyd["ttyd<br>web terminal"]
    console["Panel console"] --> shell
    ssh --> proot["PRoot"]
    ttyd --> proot
    proot --> shell["root shell in the VPS<br>vps/rootfs"]
```

- The gateway reads the first bytes of each connection: `SSH-…` or silence goes to the SSH server, an HTTP
  request to ttyd on a private socket.
- PRoot runs programs with `vps/rootfs` as `/` and makes them believe they are root, without real
  privileges. The host's `/dev`, `/proc` and `/sys` are shared.
- Like [LXCFS](https://github.com/lxc/lxcfs), PRoot lays files over the host's: `/proc/meminfo`,
  `/proc/cpuinfo`, `/proc/stat` and `/proc/loadavg` are rewritten every second from the container's
  cgroup limits and usage, and `/sys/devices/system/cpu` lists only the usable CPUs.
- Node.js cannot create terminals, so the Node.js version runs each terminal session under its own ttyd.
- The OS is downloaded straight from the image registry with the standard library and unpacked safely:
  links can never lead the unpacking outside `vps/rootfs`.

## Tested systems

Installed, logged in over SSH, refreshed the package lists and installed a package on x86_64,
Linux 6.18, in December 2026:

| Result | Systems |
|---|---|
| Works | **Ubuntu** 27.04 development, 26.04, 24.10¹, 24.04, 22.04, 20.04, 18.04, 16.04, 14.04¹, 12.04¹<br>**Debian** sid, 13, 12, 11, 10¹, 9¹<br>**Red Hat family** Fedora 46 pre-release, 45 · CentOS Stream 10 · Rocky Linux 10, 9 · AlmaLinux 10, 8 · CentOS 7¹ · Amazon Linux 2023<br>**Others** Alpine edge, 3.25, 3.12 · Arch Linux · openSUSE Tumbleweed, Leap 15.6 · Kali Rolling |
| Works with a caveat | Debian 8¹: its archive keys have expired, so `apt-get install` needs `--allow-unauthenticated`, at your own risk |
| Does not start | Debian 7 and older, CentOS 6 and older: their C library needs vsyscall emulation, which modern kernels turn off |

¹ End of life: the package sources were moved to the archive mirror, and entries that need a paid
subscription were disabled.

openSUSE downloads several hundred MB of package metadata on the first `zypper refresh`; on a small
disk, prefer Alpine or Debian.

The full feature test passes under a 256 MB memory limit with `no-new-privileges`, as on Pterodactyl:
logins, terminals, `nohup` jobs, SFTP and scp, port forwarding, the web terminal, the panel console, the
memory and CPU view, installing packages, stopping, restarting and `rc.local`.

| Version | Tested with |
|---|---|
| Python | 3.7 to 3.15 |
| Node.js | 18, 20, 22, 24, 26 |

ARM was not tested. ARM servers get Alpine's PRoot 5.4, as 5.5 is published for x86_64 only; on x86_64,
that build also ran Ubuntu 24.04, 25.10, 26.04 and Debian 13 without problems.

## Security notes

- Everything in the VPS runs as the server's own user. "root" inside is not real root.
- After 10 failed SSH password logins within 10 minutes, the address is blocked for 15 minutes. Failed
  logins in the web terminal are not counted. SSH connections that don't log in within 2 minutes are
  closed, and one address may hold at most 16 connections, 64 in all.
- Use a long random `PASSWORD`, or SSH keys in `/root/.ssh/authorized_keys`. Options in that file, such as
  `from=` or `command=`, are not applied.
- The web terminal accepts WebSocket connections only from its own page.
- ttyd gets `PASSWORD` as a command-line option, so other users of a shared Linux machine can see it in
  the process list. Panels give each server its own container, where this does not apply.

## Upgrading from v2

- Replace the old `.py` file with `UbuntuProot.pyz` or `UbuntuProot.js`, and set it as the start file.
- Settings moved from command-line options to `.env`.
- Move `rootfs/` to `vps/rootfs/` to keep your files, or delete it to start fresh. Until then, UbuntuProot
  stops with this hint. v2's insecure apt setting is removed.
- `server.key` is reused, so SSH clients keep trusting the server. The old `proot`, `ttyd` and
  `.custom_rc` files can be deleted.

## Development

Both versions have the same modules, `.py` or `.ts`:

| Module | Role |
|---|---|
| `app` | Starts and stops everything |
| `config`; `bootstrap` in Python | Reads `.env`; the Python version also installs paramiko |
| `arch`, `binaries` | Detects the CPU; downloads PRoot and ttyd |
| `registry`, `rootfs`, `unpack` | Downloads and unpacks the OS |
| `guest`, `repos`, `templates` | Settings in the VPS; package sources of end-of-life releases |
| `resources` | The VPS's view of its memory and CPU limits |
| `process`; `pty` in Node.js | Runs programs under PRoot, with or without a terminal |
| `gateway`, `ssh`, `sftp`, `web`, `console` | The shared port, SSH/SFTP, web terminal and panel console |

### Python

[`Python/ubuntuproot/`](Python/ubuntuproot) is zipped into `UbuntuProot.pyz`, which Python runs directly.
In the `Python` folder:

| Command | Purpose |
|---|---|
| `python3 -m ubuntuproot` | Runs from the sources, with `.env` and `vps/` in the `Python` folder |
| `python3 build.py` | Rebuilds `UbuntuProot.pyz` |
| `python3 -m unittest discover -s tests/unit` | Fast tests: Linux, no network |
| `python3 -m unittest discover -s tests/integration` | Starts real servers: Linux, network, OpenSSH, curl |

### Node.js

[`NodeJS/src/`](NodeJS/src) is bundled with [ssh2](https://github.com/mscdex/ssh2) into `UbuntuProot.js`,
which ends with the bundled packages' licenses. In the `NodeJS` folder, with Node.js 22.18 or newer:

| Command | Purpose |
|---|---|
| `npm install` | Installs TypeScript, esbuild and ssh2 |
| `npm run build` | Rebuilds `UbuntuProot.js` |
| `npm run check` | Type-checks and verifies that `UbuntuProot.js` is up to date |
| `npm test` | Fast tests: Linux, no network |
| `npm run test:integration` | Starts real servers: Linux, network, OpenSSH, curl, util-linux `script` |

In both versions' integration tests, `UBUNTUPROOT_TEST_OS` and `UBUNTUPROOT_TEST_DISTROS` choose the
systems and `UBUNTUPROOT_TEST_DIR` the working folder; `UBUNTUPROOT_TEST_NODE` runs the Node.js server
with another Node.js.

## License

[MIT](LICENSE)
