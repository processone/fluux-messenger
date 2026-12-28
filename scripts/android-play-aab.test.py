"""Play AAB lane: the approved plan fixes the identity, version codes, permissions and 16 KiB rules."""

import json
import os
from pathlib import Path
import runpy
import struct
import subprocess
import tempfile
import unittest
from zipfile import ZipFile

lane = runpy.run_path(str(Path(__file__).with_name("android-play-aab.py")))
ANDROID = 'xmlns:android="http://schemas.android.com/apk/res/android"'


def manifest(code="2000065", name="0.20.0-rc.1", target="36", extra="", app=""):
    permissions = "".join(f'<uses-permission android:name="{p}"/>' for p in sorted(lane["PERMISSIONS"]))
    return (f'<manifest {ANDROID} android:versionCode="{code}" android:versionName="{name}" package="net.processone.fluux">'
            f'<uses-sdk android:minSdkVersion="24" android:targetSdkVersion="{target}"/>{permissions}{extra}'
            f'<application {app}/></manifest>')


def elf(alignment):
    header = bytearray(64)
    header[:6] = b"\x7fELF\x02\x01"
    struct.pack_into("<H", header, 18, 0xB7)
    struct.pack_into("<Q", header, 32, 64)
    struct.pack_into("<HH", header, 54, 56, 1)
    segment = struct.pack("<II6Q", 1, 5, 0, 0, 0, 64, 64, alignment)
    return bytes(header) + segment


def bundle(path, library=elf(16384), dex=b"dex\n035\0Lcom/processone/fluux/Main;", extra=()):
    with ZipFile(path, "w") as archive:
        archive.writestr("BundleConfig.pb", b"")
        archive.writestr("base/manifest/AndroidManifest.xml", b"")
        archive.writestr("base/dex/classes.dex", dex)
        archive.writestr("base/lib/arm64-v8a/libfluux_mobile.so", library)
        for name in extra:
            archive.writestr(name, elf(16384))


class VersionTest(unittest.TestCase):
    def test_pilot_and_release_codes_follow_the_launch_plan(self):
        # The Play launch plan targets these two exact codes.
        self.assertEqual(lane["version"]("0.20.0-rc.1"), ("0.20.0-rc.1", 2_000_065))
        self.assertEqual(lane["version"]("0.20.0"), ("0.20.0", 2_000_099))

    def test_a_tag_spelling_or_unknown_channel_is_not_a_display_version(self):
        for value in ("v0.20.0", "0.20.0-dev.1", "0.20", "0.20.0+play"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                lane["version"](value)


class ConfigureTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.previous = Path.cwd()
        os.chdir(self.directory.name)
        self.addCleanup(os.chdir, self.previous)
        git = lambda *a: subprocess.run(("git", *a), check=True, capture_output=True)
        git("init", "-q")
        git("-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "--allow-empty", "-m", "x")
        self.commit = subprocess.run(("git", "rev-parse", "HEAD"), check=True, capture_output=True, text=True).stdout.strip()

    def test_configures_the_exact_checkout_without_a_tag(self):
        config = Path(self.directory.name, "overlay.json")
        lane["configure"]("0.20.0-rc.1", self.commit, config, 2_000_065)
        text = config.read_text()
        for expected in ('"versionCode": 2000065', '"identifier": "net.processone.fluux"', '"minSdkVersion": 24'):
            self.assertIn(expected, text)
        self.assertNotIn("debugApplicationIdSuffix", text)

    def test_any_identity_mismatch_stops(self):
        config = Path(self.directory.name, "overlay.json")
        for label, arguments in {
            "other commit": ("0.20.0-rc.1", "0" * 40, config, None),
            "short commit": ("0.20.0-rc.1", self.commit[:12], config, None),
            "used version code": ("0.20.0-rc.1", self.commit, config, 2_000_099),
        }.items():
            with self.subTest(label), self.assertRaises(ValueError):
                lane["configure"](*arguments)
        Path(self.directory.name, "untracked").write_text("x")
        with self.assertRaises(ValueError):
            lane["configure"]("0.20.0-rc.1", self.commit, config)
        self.assertFalse(config.exists())


class ManifestTest(unittest.TestCase):
    def test_accepts_the_expected_manifest_and_reports_permissions(self):
        permissions, target = lane["check_manifest"](manifest(), "0.20.0-rc.1")
        self.assertEqual((permissions, target), (sorted(lane["PERMISSIONS"]), 36))

    def test_each_deviation_is_refused(self):
        for label, text in {
            "target below 36": manifest(target="35"),
            "wrong version code": manifest(code="2000099"),
            "debuggable": manifest(app='android:debuggable="true"'),
            "extra permission": manifest(extra='<uses-permission android:name="android.permission.CAMERA"/>'),
            "firebase component": manifest(extra='<uses-library android:name="com.google.firebase.messaging"/>'),
            "other package": manifest().replace("net.processone.fluux\"", "net.example.app\"", 1),
        }.items():
            with self.subTest(label), self.assertRaises(ValueError):
                lane["check_manifest"](text, "0.20.0-rc.1")


class ConfigTest(unittest.TestCase):
    def test_requires_uncompressed_16k_libraries(self):
        good = '{"optimizations": {"uncompressNativeLibraries": {"enabled": true, "alignment": "PAGE_ALIGNMENT_16K"}}}'
        lane["check_config"](good)
        for label, text in {
            "4k": good.replace("16K", "4K"), "disabled": good.replace("true", "false"),
            "absent": "{}", "not json": "PAGE_ALIGNMENT_16K",
        }.items():
            with self.subTest(label), self.assertRaises(ValueError):
                lane["check_config"](text)


class ReadbackTest(unittest.TestCase):
    def test_source_and_digests_must_match_the_recorded_commit(self):
        with tempfile.TemporaryDirectory() as directory:
            os.chdir(directory)
            self.addCleanup(os.chdir, Path(__file__).resolve().parent)
            git = lambda *a: subprocess.run(("git", *a), check=True, capture_output=True, text=True).stdout.strip()
            git("init", "-q")
            Path("file").write_text("source")
            git("add", "file")
            git("-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "-m", "x")
            commit = git("rev-parse", "HEAD")
            bundle_path, source, record = Path("a.aab"), Path("s.tar"), Path("r.json")
            bundle(bundle_path)
            with source.open("xb") as archive:
                subprocess.run(["git", "archive", "--format=tar", f"--prefix=fluux-messenger-{commit[:12]}/", commit], stdout=archive, check=True)
            facts = {"package": "net.processone.fluux", "versionName": "0.20.0-rc.1", "versionCode": 2000065, "commit": commit,
                     "bundleSha256": lane["sha256"](bundle_path), "sourceArchive": "s.tar", "sourceArchiveSha256": lane["sha256"](source)}
            record.write_text(json.dumps(facts))
            lane["readback"]("0.20.0-rc.1", record, bundle_path, source)
            bundle_path.write_bytes(bundle_path.read_bytes() + b"x")
            with self.assertRaises(ValueError):
                lane["readback"]("0.20.0-rc.1", record, bundle_path, source)


class BundleFilesTest(unittest.TestCase):
    def check(self, **options):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, "app.aab")
            bundle(path, **options)
            lane["check_bundle_files"](path)

    def test_arm64_16k_bundle_passes(self):
        self.check()

    def test_each_deviation_is_refused(self):
        for label, options in {
            "4 KiB ELF alignment": {"library": elf(4096)},
            "x86 library": {"extra": ["base/lib/x86_64/libx.so"]},
            "Firebase classes": {"dex": b"Lcom/google/firebase/FirebaseApp;"},
            "Firebase file": {"extra": ["base/root/firebase-config.json"]},
            "demo asset": {"extra": ["base/assets/demo/avatar-ava.webp"]},
            "demo page": {"extra": ["base/assets/demo.html"]},
            "path escape": {"extra": ["base/../evil.so"]},
        }.items():
            with self.subTest(label), self.assertRaises(ValueError):
                self.check(**options)


if __name__ == "__main__":
    unittest.main()
