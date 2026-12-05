import io
import sys
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
PACKAGE = HERE / "ubuntuproot"
TARGET = HERE / "UbuntuProot.pyz"
SHEBANG = b"#!/usr/bin/env python3\n"
ENTRY = b"import sys\nfrom ubuntuproot.__main__ import main\nsys.exit(main())\n"
TIMESTAMP = (1980, 1, 1, 0, 0, 0)  # fixed, so the archive doesn't depend on file times


def sources() -> dict:
    files = {"__main__.py": ENTRY}
    for path in sorted(PACKAGE.rglob("*")):
        if path.is_file() and "__pycache__" not in path.parts:
            files[path.relative_to(HERE).as_posix()] = path.read_bytes()
    return files


def build(files: dict) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for name, data in files.items():
            info = zipfile.ZipInfo(name, TIMESTAMP)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            archive.writestr(info, data)
    return SHEBANG + buffer.getvalue()


def is_current(files: dict) -> bool:
    # compares contents, not bytes: zlib versions compress the same data differently
    try:
        with zipfile.ZipFile(TARGET) as archive:
            return {name: archive.read(name) for name in archive.namelist()} == files
    except (OSError, zipfile.BadZipFile):
        return False


def main() -> int:
    files = sources()
    if is_current(files):
        print(f"{TARGET.name} is up to date.")
        return 0
    if sys.argv[1:] == ["--check"]:
        print(f"{TARGET.name} is out of date. Run: python build.py")
        return 1
    data = build(files)
    TARGET.write_bytes(data)
    TARGET.chmod(0o755)
    print(f"Built {TARGET.name} ({len(data) // 1024} KB).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
