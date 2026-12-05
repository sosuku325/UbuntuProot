<div align="center">

# UbuntuProot

**A Linux "VPS" for hosts that can only run Python or Node.js — one file, no root, no Docker.**

**English** · [日本語](README.ja.md)

</div>

UbuntuProot runs a real Linux distribution (Ubuntu, Debian, Alpine, Arch, Fedora and many more)
inside a [Pterodactyl](https://pterodactyl.io/) Python or Node.js server, or on any Linux machine,
using [PRoot](https://proot-me.github.io/). You get SSH, SFTP and a browser terminal on the single
port you were given, and the panel console becomes a root shell.

There are two equivalent versions. Use the one your server runs:

| Version | File | Needs |
|---|---|---|
| Python | [`UbuntuProot.pyz`](https://github.com/sosuku325/UbuntuProot-Lastest/raw/main/Python/UbuntuProot.pyz) | Python 3.7 or newer |
| Node.js | [`UbuntuProot.js`](https://github.com/sosuku325/UbuntuProot-Lastest/raw/main/NodeJS/UbuntuProot.js) | Node.js 18 or newer |

Both use the same `.env` and keep the VPS in the same `vps/` folder, so you can switch between them
at any time.

## Features

- **One file, one port.** SSH, SFTP/scp, port forwarding and a web terminal share your port;
  each connection is recognised automatically.
- **Shows its own limits.** Inside the VPS, `free`, `top`, `htop`, `nproc`, `lscpu` and `neofetch`
  report the server's memory and CPU limit (for example 256 MiB and 1 CPU at 20%), not the whole host's.
- **Almost any distribution, from the latest to very old releases.** Anything published as a
  container image works: `ubuntu:26.04` … `ubuntu:12.04`, `debian:13` … `debian:8`, `alpine`,
  `archlinux`, `fedora`, `rockylinux`, `almalinux`, `centos`, `opensuse/leap`, `kalilinux/kali-rolling`, …
- **Old releases stay installable.** End-of-life Debian, Ubuntu and CentOS releases are switched
  to their archive mirrors automatically, so `apt` / `yum` keep working. On older releases `apt`
  also retries failed downloads, as newer ones do by default.
- **Everything is downloaded for you:** PRoot, the terminal server (ttyd) and the OS, plus paramiko
  for the Python version (the Node.js version needs nothing else). Downloads are checked against
  published SHA-256 checksums where the source provides them, and fall back to mirrors.
- **Settings live in `.env` only.** There is nothing to edit in the code.
- **Behaves like a server.** Programs started with `nohup` keep running after you log out,
  `/etc/rc.local` runs at every start, and Ctrl+C, job control and window resizing work.
- **Careful with security.** Repeated failed logins are blocked, package signatures stay checked
  and the password is never printed.

## Requirements

- Linux on x86_64, arm64, armv7, armv6, i686, riscv64 or loongarch64. There is no ttyd for riscv64
  and loongarch64, so there is no web terminal there; with the Node.js version, SSH and the console
  also run without a terminal (commands work, full-screen programs do not).
- Python 3.7 or newer, or Node.js 18 or newer. Internet access on the first start.
- **Memory:** 256 MB is enough: the whole test suite, `apt` included, passes under a 256 MB limit.
  Idle use is about 45 MB for the Python version and 75–90 MB for the Node.js version.
- **Disk:** UbuntuProot itself needs about 30 MB (Python version, with paramiko) or 4 MB (Node.js
  version), plus the OS (Alpine ≈ 10 MB, Ubuntu ≈ 85 MB, Debian ≈ 120 MB) and whatever you install.

## Quick start (Pterodactyl)

1. Create a server with a **Python** egg or a **Node.js** egg.
2. Download the file for your egg (see the table above), upload it with the file manager and
   create a file named `.env`:

   ```ini
   OS=ubuntu:24.04
   HOSTNAME=myvps
   PASSWORD=a-long-random-password
   ```

   `PORT` can stay unset: the server's own port is used automatically.
3. In **Startup**, set the file to run:
   - Python egg: *App py file* = `UbuntuProot.pyz`. If the panel only accepts names ending in
     `.py`, rename the file to `UbuntuProot.py`; it works the same.
   - Node.js egg: *Main file* = `UbuntuProot.js`.
4. Start the server. The first start downloads everything (usually under a minute):

   ```text
   [vps] Installing Python packages (paramiko)…
   [vps] Downloading PRoot…
   [vps] Downloading ubuntu:24.04 (amd64, 30 MB)…
   [vps] Downloading ttyd (web terminal)…
   [vps] Inside the VPS, free, top and similar tools show its limits: 256 MiB memory, 1 CPU (20%).
   [vps] Ready: Ubuntu 24.04.5 LTS. SSH/SFTP: ssh root@203.0.113.10 -p 25565  Web: http://203.0.113.10:25565
   [vps] This console is a root shell of the VPS: type commands here.
   ```

   The Node.js version needs no Python packages, so it skips the first line, and it shows
   `Downloading ttyd (terminal)…`, because it also runs SSH sessions under ttyd.
5. Connect with `ssh root@<address> -p <port>`, open `http://<address>:<port>` in a browser, or
   type commands straight into the panel console.

On any other Linux machine: put the file and `.env` in a folder, set `PORT` in `.env`, and run
`python3 UbuntuProot.pyz` or `node UbuntuProot.js`.

## Settings (`.env`)

| Setting | Required | Meaning |
|---|---|---|
| `OS` | yes | The system to install. See [Choosing the OS](#choosing-the-os). |
| `HOSTNAME` | yes | Host name shown inside the VPS (prompt, `hostname`, `/etc/hostname`). |
| `PASSWORD` | yes | Password of `root` for SSH, SFTP and the web terminal. |
| `PORT` | on Pterodactyl, no | Port for SSH and the web terminal. Leave it unset on Pterodactyl to use the server's port (`SERVER_PORT`). |
| `DNS` | no | DNS servers, comma-separated (for example `1.1.1.1,8.8.8.8`). Unset means the host's DNS. |

See `.env.example` ([Python](Python/.env.example), [Node.js](NodeJS/.env.example); they are the
same). Save `.env` as UTF-8. Missing or invalid settings are all reported at once when the server
starts, and misspelt names get a "did you mean …?" hint.

## Choosing the OS

`OS` takes a container image name, exactly like `docker pull` (Docker is not needed):

| Family | Examples |
|---|---|
| Ubuntu | `ubuntu:26.04` `ubuntu:24.04` `ubuntu:22.04` `ubuntu:20.04` `ubuntu:18.04` `ubuntu:16.04` `ubuntu:14.04` |
| Debian | `debian:13` `debian:12` `debian:11` `debian:10` `debian:9` `debian:8` `debian:sid` |
| Alpine | `alpine` `alpine:3.22` `alpine:3.12` |
| Arch Linux | `archlinux` (x86_64 only) |
| Red Hat family | `fedora` `rockylinux:9` `almalinux:9` `centos:7` `amazonlinux:2023` |
| Others | `opensuse/leap:15.6` `opensuse/tumbleweed` `kalilinux/kali-rolling` |

- Images come from Docker Hub, with Google's mirror (`mirror.gcr.io`) as a fallback when Docker Hub
  limits anonymous downloads. Images from other registries work too, for example
  `ghcr.io/owner/image:tag` or `quay.io/…`.
- The right build for your CPU is chosen automatically (x86_64, arm64, armv7, armv6, i686, riscv64, loongarch64).
- `OS` also accepts a URL of a root filesystem tarball (`https://…/rootfs.tar.xz`) or the path of
  one next to `UbuntuProot.pyz` / `UbuntuProot.js`.
- To switch to another system later, delete the folder `vps/rootfs` (this erases everything inside
  the VPS) and change `OS`. UbuntuProot refuses to start if `OS` no longer matches the installed system.

**Tested** (x86_64, Linux 6.18): see [Tested systems](#tested-systems).

## Connecting

| | How |
|---|---|
| SSH | `ssh root@<address> -p <port>` — password or the keys in `/root/.ssh/authorized_keys` |
| SFTP | FileZilla, WinSCP, `sftp -P <port> root@<address>`, `scp -P <port> …` |
| Web terminal | `http://<address>:<port>` and log in as `root` |
| Panel console | Type commands into the Pterodactyl console (runs as root) |
| Port forwarding | `ssh -L 8080:127.0.0.1:80 root@<address> -p <port>` reaches a service in the VPS |

The panel console sends whole lines and only shows output once a line is complete, so full-screen
programs (`vim`, `top`, …) and Ctrl+C need SSH or the web terminal.

## Running programs permanently

There is no systemd inside PRoot, so `systemctl enable` does nothing. Use either of these:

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

  It runs as root at every start; its output goes to `/var/log/rc.local.log`.

When the Pterodactyl server stops, every program in the VPS is stopped as well.

## Files

```text
UbuntuProot.pyz or UbuntuProot.js
.env                  your settings
vps/                  everything UbuntuProot creates
├── rootfs/           the VPS's files ("/"); also reachable through the panel's file manager
├── bin/              proot and ttyd
├── python/           paramiko for the Python version (one folder per Python version)
├── keys/             the server's SSH host keys
├── run/              sockets, logs, temporary files
└── state.json        which system was installed, and when
```

To update PRoot or ttyd, delete the file in `vps/bin/`; the newest version is downloaded at the
next start.

## Limitations

These come from running without root inside a container:

- **No systemd / `systemctl`.** Use `nohup` or `/etc/rc.local` (above).
- **The kernel's host name cannot change.** The prompt, `hostname`, `/etc/hostname` and
  `/etc/hosts` show `HOSTNAME`, but `uname -n` still shows the container's name.
- **Disk size and uptime are the host's.** `df` shows the host's disk, because the container is
  never told its disk limit (Pterodactyl enforces it from outside), and `uptime` shows how long the
  machine has been running.
- **A few tools ask the kernel directly.** On Alpine, BusyBox's `free` and `nproc` show the host's
  memory and CPUs; `apk add procps-ng coreutils` installs versions that show the limits.
- **Only your allocated port is reachable from outside.** Services in the VPS may listen on any
  port; reach them with `ssh -L`, or add more allocations in the panel.
- **No `ping`, Docker, kernel modules or firewall rules** (they need privileges the container does
  not have).
- **Programs that make many system calls run slower** under PRoot.
- **Very old systems** (for example CentOS 6 or Debian 7) may not start on modern kernels; the
  error message says so. See [Tested systems](#tested-systems).
- The web terminal uses plain HTTP. Prefer SSH on untrusted networks, or put HTTPS (for example
  Cloudflare Tunnel) in front of it.

## Troubleshooting

| Message | Fix |
|---|---|
| `.env not found` | Create `.env` next to `UbuntuProot.pyz` / `UbuntuProot.js` (see `.env.example`). |
| `Please fix .env: …` | Every problem is listed; correct them and start again. |
| `.env must be saved as UTF-8` | Save the file as UTF-8 (the panel's file editor does). |
| `UbuntuProot needs Node.js 18 or newer` | Choose a newer Node.js image under *Startup* → *Docker Image*, or use the Python version. |
| `Cannot listen on port …` | Use the port allocated to the server, or leave `PORT` unset on Pterodactyl. |
| `This VPS was installed from …` | `OS` changed after installation. Set it back, or delete `vps/rootfs` to reinstall. |
| `Image … was not found` | Check the image name and tag on Docker Hub. |
| `… has no build for this CPU` | That image does not support your CPU; the message lists the ones it supports. |
| `PRoot could not start the system` | The system is too old for this kernel; choose a newer version. |
| SSH warns `REMOTE HOST IDENTIFICATION HAS CHANGED` | The host keys were recreated (for example after deleting `vps/`). Remove the old line from `~/.ssh/known_hosts`. |
| The panel shows earlier output again, sometimes with timestamps | Some panels replay the container's log when the console reconnects. UbuntuProot printed those lines only once. |
| The panel keeps showing "Starting" | The egg's "startup done" text does not match UbuntuProot's output. Everything works anyway; a panel admin can set the egg's done text to `Ready:`. |
| `UbuntuProot is already running from this folder` | Another copy (Python or Node.js) is still running. Stop it first (or kill the leftover process). |

## How it works

```mermaid
flowchart LR
    client["SSH / SFTP client<br>Browser"] -->|one port| gateway["Gateway<br>(recognises SSH or HTTP)"]
    gateway -->|SSH| ssh["SSH server<br>(paramiko / ssh2)"]
    gateway -->|HTTP| ttyd["ttyd<br>(web terminal)"]
    console["Panel console"] --> shell
    ssh --> proot["PRoot"]
    ttyd --> proot
    proot --> shell["root shell in the VPS<br>vps/rootfs"]
```

- The gateway peeks at the first bytes of each connection: `SSH-…` (or silence) goes to the SSH
  server, an HTTP request goes to ttyd, which listens on a private socket.
- PRoot runs programs with `vps/rootfs` as their `/` and makes them believe they are root, without
  any real privileges. The host's `/dev`, `/proc` and `/sys` are shared with the VPS.
- PRoot also lays a few files over the host's ones, as [LXCFS](https://github.com/lxc/lxcfs) does
  for containers: `/proc/meminfo`, `/proc/cpuinfo`, `/proc/stat` and `/proc/loadavg` are rewritten
  every second from the container's cgroup limits and usage, and `/sys/devices/system/cpu` lists only
  the CPUs the server may use.
- Node.js cannot create terminals by itself, so the Node.js version runs each terminal session under
  its own ttyd, the same program as the web terminal.
- The OS is downloaded straight from the image registry with the language's standard library and
  unpacked safely (links can never point the unpacking outside `vps/rootfs`).

## Tested systems

Installed, logged in over SSH, refreshed the package lists and installed a package (x86_64,
Linux 6.18, December 2026):

| Result | Systems |
|---|---|
| Works | **Ubuntu** 27.04 (development), 26.04, 24.10¹, 24.04, 22.04, 20.04, 18.04, 16.04, 14.04¹, 12.04¹<br>**Debian** sid, 13, 12, 11, 10¹, 9¹<br>**Red Hat family** Fedora 46 (pre-release), 45 · CentOS Stream 10 · Rocky Linux 10, 9 · AlmaLinux 10, 8 · CentOS 7¹ · Amazon Linux 2023<br>**Others** Alpine edge, 3.25, 3.12 · Arch Linux · openSUSE Tumbleweed, Leap 15.6 · Kali Rolling |
| Works, with a caveat | Debian 8¹: its archive signing keys have expired, so `apt-get install` needs `--allow-unauthenticated` (only if you accept the risk) |
| Does not start | Debian 7 and older, CentOS 6 and older: their C library needs a kernel feature (vsyscall emulation) that modern kernels turn off |

¹ End-of-life release: its package sources were adjusted automatically (moved to the archive
mirror; entries that need a paid subscription were disabled).

openSUSE downloads several hundred MB of package metadata on the first `zypper refresh`; on a
small disk, prefer Alpine or Debian.

The full feature test (logins, terminals, `nohup` jobs, SFTP and scp, port forwarding, the web
terminal, the panel console, the memory and CPU view, installing packages, stopping, restarting and
`rc.local`) passes under a 256 MB memory limit with `no-new-privileges`, as on Pterodactyl:

| Version | Tested with |
|---|---|
| Python | 3.10, 3.11, 3.12 (the code supports 3.7 and newer) |
| Node.js | 18, 20, 22, 24, 26 |

ARM was not tested. ARM servers get Alpine's PRoot 5.4 build (5.5 is published for x86_64 only);
on x86_64 that build also ran Ubuntu 24.04, 25.10, 26.04 and Debian 13 without problems.

## Security notes

- Everything in the VPS runs as the Pterodactyl server's own user. "root" inside is not real root.
- After 10 failed password logins within 10 minutes, the address is blocked for 15 minutes.
  SSH connections that have not logged in within 2 minutes are closed.
- Use a long random `PASSWORD`, or SSH keys (`/root/.ssh/authorized_keys`).
- The web terminal only accepts WebSocket connections from its own page (cross-site requests are refused).

## Upgrading from v2

- Replace the old `.py` file with `UbuntuProot.pyz` (or `UbuntuProot.js`) and set the start file to it.
- Settings moved from command-line options to `.env`; see the table above.
- Move `rootfs/` to `vps/rootfs/` to keep your files (UbuntuProot stops with this hint if it finds
  `rootfs/`), or delete it to start fresh. The insecure apt setting written by v2 is removed.
- `server.key` is reused, so SSH clients keep trusting the server. The old `proot`, `ttyd` and
  `.custom_rc` files can be deleted.

## Development

Both versions are split into the same modules (`.py` / `.ts`):

| Module | Role |
|---|---|
| `app` | Starts and stops everything |
| `bootstrap` (Python), `config` | Reads `.env`; the Python version also installs paramiko |
| `arch`, `binaries` | Detects the CPU; downloads PRoot and ttyd |
| `registry`, `rootfs`, `unpack` | Downloads and unpacks the OS |
| `guest`, `repos`, `templates` | Settings inside the VPS; package sources of end-of-life releases |
| `resources` | The VPS's view of its memory and CPU limits |
| `process`, `pty` (Node.js) | Runs programs under PRoot, with or without a terminal |
| `gateway`, `ssh`, `sftp`, `web`, `console` | The shared port, SSH/SFTP, web terminal and panel console |

### Python

The package [`Python/ubuntuproot/`](Python/ubuntuproot) is zipped into `UbuntuProot.pyz`, which
Python runs directly. Run these in the `Python` folder:

| Command | Purpose |
|---|---|
| `python3 -m ubuntuproot` | Run from the sources (uses `.env` and `vps/` in the `Python` folder) |
| `python3 build.py` | Rebuild `UbuntuProot.pyz` after changing the sources |
| `python3 -m unittest discover -s tests/unit` | Fast tests (Linux, no network) |
| `python3 -m unittest discover -s tests/integration` | Starts real servers and connects to them (Linux, network, OpenSSH, curl) |

### Node.js

The TypeScript sources in [`NodeJS/src/`](NodeJS/src) are bundled with the SSH library
[ssh2](https://github.com/mscdex/ssh2) into `UbuntuProot.js`; the licenses of the bundled packages
are kept at the end of that file. Run these in the `NodeJS` folder (Node.js 22.18 or newer, which
runs TypeScript directly):

| Command | Purpose |
|---|---|
| `npm install` | Installs the development tools (TypeScript, esbuild, ssh2) |
| `npm run build` | Rebuilds `UbuntuProot.js` after changing the sources |
| `npm run check` | Type-checks and verifies that `UbuntuProot.js` is up to date |
| `npm test` | Fast tests (Linux, no network) |
| `npm run test:integration` | Starts real servers and connects to them (Linux, network, OpenSSH, curl, util-linux `script`) |

For the integration tests, `UBUNTUPROOT_TEST_OS` and `UBUNTUPROOT_TEST_DISTROS` choose the systems,
and `UBUNTUPROOT_TEST_NODE` runs the Node.js version's server with another Node.js.

## License

[MIT](LICENSE)
