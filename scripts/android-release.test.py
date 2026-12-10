"""Version codes mandated by the Android release plan."""

from pathlib import Path
import runpy
import unittest

version = runpy.run_path(str(Path(__file__).with_name("android-release.py")))["version"]


class AndroidVersionTest(unittest.TestCase):
    def test_release_channels_keep_display_versions_and_order(self):
        # The approved release plan reserves separate, increasing slots for each channel.
        for display, code in {
            "0.19.0-alpha.1": 1_900_001,
            "0.19.0-alpha.31": 1_900_031,
            "0.19.0-beta.1": 1_900_033,
            "0.19.0-beta.31": 1_900_063,
            "0.19.0-rc.1": 1_900_065,
            "0.19.0-rc.31": 1_900_095,
            "0.19.0": 1_900_099,
            "0.19.1-alpha.1": 1_900_101,
            "0.20.0-alpha.1": 2_000_001,
            "1.0.0-alpha.1": 100_000_001,
            "20.999.999": 2_099_999_999,
        }.items():
            with self.subTest(display=display):
                self.assertEqual(version(f"v{display}"), (display, code))

    def test_unsupported_tags_and_overflow_have_no_version_code(self):
        for tag in (
            "0.19.0", "v00.19.0", "v0.19.0-dev.1", "v0.19.0+build", "v0.19.0-beta.0",
            "v0.19.0-rc.32", "v0.1000.0", "v0.19.1000", "v21.0.0-alpha.1",
        ):
            with self.subTest(tag=tag):
                with self.assertRaises(ValueError):
                    version(tag)


if __name__ == "__main__":
    unittest.main()
