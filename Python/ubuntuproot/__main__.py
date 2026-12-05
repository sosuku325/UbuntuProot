import sys


def main() -> int:
    if sys.platform != "linux":
        print("UbuntuProot runs on Linux only (for example a Pterodactyl Python server).", file=sys.stderr)
        return 1
    from . import bootstrap
    from .output import Fatal, error

    try:
        config = bootstrap.prepare()
    except (Fatal, OSError) as exc:
        error(f"Error: {exc}")
        return 1
    except KeyboardInterrupt:
        return 1
    from . import app  # needs paramiko, which prepare() installs on first run
    return app.main(config)


if __name__ == "__main__":
    sys.exit(main())
