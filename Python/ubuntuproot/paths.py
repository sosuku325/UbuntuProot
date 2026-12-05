import sys
from pathlib import Path

_PACKAGE_DIR = Path(__file__).resolve().parent
# the folder holding UbuntuProot.pyz, or holding ubuntuproot/ when run from source
BASE_DIR = _PACKAGE_DIR.parent.parent if _PACKAGE_DIR.parent.is_file() else _PACKAGE_DIR.parent

ENV_FILE = BASE_DIR / ".env"
DATA_DIR = BASE_DIR / "vps"
ROOTFS_DIR = DATA_DIR / "rootfs"
BIN_DIR = DATA_DIR / "bin"
KEY_DIR = DATA_DIR / "keys"
RUN_DIR = DATA_DIR / "run"
PY_LIB_DIR = DATA_DIR / "python" / "py{}{}".format(*sys.version_info[:2])
STATE_FILE = DATA_DIR / "state.json"
