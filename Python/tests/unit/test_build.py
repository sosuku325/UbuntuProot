import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import build


class BuildTest(unittest.TestCase):
    def test_committed_archive_matches_the_sources(self):
        self.assertTrue(build.is_current(build.sources()), "run: python build.py")

    def test_data_lives_next_to_the_archive(self):
        with tempfile.TemporaryDirectory() as folder:
            archive = Path(folder, "UbuntuProot.pyz")
            archive.write_bytes(build.build(build.sources()))
            result = subprocess.run(
                [sys.executable, "-c", "import sys; sys.path.insert(0, sys.argv[1]); "
                                       "from ubuntuproot import paths; print(paths.DATA_DIR)", str(archive)],
                capture_output=True, text=True, check=True)
            self.assertEqual(result.stdout.strip(), str(Path(folder).resolve() / "vps"))


if __name__ == "__main__":
    unittest.main()
