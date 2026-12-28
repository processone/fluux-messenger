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


# Typed from the approved plan and the vendored notification plugin, not read from the verifier.
EXPECTED_PERMISSIONS = [
    "android.permission.ACCESS_NETWORK_STATE",
    "android.permission.INTERNET",
    "android.permission.POST_NOTIFICATIONS",
    "android.permission.RECEIVE_BOOT_COMPLETED",
    "android.permission.WAKE_LOCK",
    "net.processone.fluux.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION",
]


def manifest(code="2000065", name="0.20.0-rc.1", target="36", extra="", app="", omit=None):
    permissions = "".join(f'<uses-permission android:name="{p}"/>' for p in EXPECTED_PERMISSIONS if p != omit)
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


def bundle(path, library=elf(16384), dex=b"dex\n035\0Lcom/processone/fluux/Main;", extra=(), ordinary=False):
    with ZipFile(path, "w") as archive:
        archive.writestr("BundleConfig.pb", b"")
        archive.writestr("base/manifest/AndroidManifest.xml", b"")
        archive.writestr("base/dex/classes.dex", dex)
        archive.writestr("base/lib/arm64-v8a/libfluux_mobile.so", library)
        for name in extra:
            archive.writestr(name, b"ordinary data" if ordinary else elf(16384))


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
        self.assertEqual((permissions, target), (EXPECTED_PERMISSIONS, 36))

    def test_each_deviation_is_refused(self):
        for label, text in {
            "target below 36": manifest(target="35"),
            "wrong version code": manifest(code="2000099"),
            "debuggable": manifest(app='android:debuggable="true"'),
            "missing permission": manifest(omit="android.permission.WAKE_LOCK"),
            "extra permission": manifest(extra='<uses-permission android:name="android.permission.CAMERA"/>'),
            "firebase component": manifest(extra='<uses-library android:name="com.google.firebase.messaging"/>'),
            "other package": manifest().replace("net.processone.fluux\"", "net.example.app\"", 1),
        }.items():
            with self.subTest(label), self.assertRaises(ValueError):
                lane["check_manifest"](text, "0.20.0-rc.1")


class FrontendTest(unittest.TestCase):
    def tree(self, *names):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        for name in names:
            (root / name).parent.mkdir(parents=True, exist_ok=True)
            (root / name).write_text("x")
        return root

    def test_production_tree_passes_and_demo_or_missing_build_is_refused(self):
        lane["check_frontend"](self.tree("index.html", "assets/app.js"))
        for label, names in {"demo folder": ("index.html", "demo/avatar-ava.webp"),
                             "demo page": ("index.html", "demo.html"), "not built": ("assets/app.js",)}.items():
            with self.subTest(label), self.assertRaises(ValueError):
                lane["check_frontend"](self.tree(*names))


class SignatureCoverageTest(unittest.TestCase):
    def archive(self, listed):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        path = Path(directory.name, "a.aab")
        manifest = "Manifest-Version: 1.0\r\n\r\n" + "".join(f"Name: {name}\r\nSHA-256-Digest: x\r\n\r\n" for name in listed)
        with ZipFile(path, "w") as archive:
            archive.writestr("META-INF/MANIFEST.MF", manifest)
            archive.writestr("a.txt", "a")
            archive.writestr("b.txt", "b")
        return path

    def test_full_and_partial_coverage_differ(self):
        full = self.archive(["a.txt", "b.txt"])
        self.assertEqual(lane["signed_names"](full), lane["payload_names"](full))
        lane["check_coverage"](full)
        with self.assertRaisesRegex(ValueError, "cover every payload entry"):
            lane["check_coverage"](self.archive(["a.txt"]))

    def test_folded_manifest_names_are_joined(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        path = Path(directory.name, "a.aab")
        with ZipFile(path, "w") as archive:
            archive.writestr("META-INF/MANIFEST.MF", "Manifest-Version: 1.0\r\n\r\nName: base/assets/very/lo\r\n ng.txt\r\n\r\n")
        self.assertEqual(lane["signed_names"](path), {"base/assets/very/long.txt"})


class CollectTest(unittest.TestCase):
    def test_only_the_pinned_release_output_is_accepted(self):
        with tempfile.TemporaryDirectory() as directory:
            previous = Path.cwd()
            os.chdir(directory)
            self.addCleanup(os.chdir, previous)
            debug = Path(lane["BUNDLE_OUTPUTS"], "universalDebug/app-universal-debug.aab")
            debug.parent.mkdir(parents=True)
            debug.write_bytes(b"x")
            # A built frontend isolates the output-path rule: nothing else may refuse this input.
            Path(lane["FRONTEND"], "").mkdir(parents=True)
            Path(lane["FRONTEND"], "index.html").write_text("x")
            with self.assertRaisesRegex(ValueError, "Expected exactly"):
                lane["collect"](Path("tools"), Path("bundletool.jar"), "0.20.0-rc.1", Path("out.aab"))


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
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        previous = Path.cwd()
        os.chdir(self.directory.name)
        self.addCleanup(os.chdir, previous)

    def git(self, *a):
        return subprocess.run(("git", "-c", "user.name=t", "-c", "user.email=t@example.test", *a), check=True, capture_output=True, text=True).stdout.strip()

    def commit(self, text):
        Path("LICENSE").write_text(text)
        self.git("add", "LICENSE")
        self.git("commit", "-q", "-m", text)
        return self.git("rev-parse", "HEAD")

    def record(self, commit, bundle_path, source):
        record = Path("r.json")
        record.write_text(json.dumps({
            "package": "net.processone.fluux", "versionName": "0.20.0-rc.1", "versionCode": 2000065, "commit": commit,
            "bundleSha256": lane["sha256"](bundle_path), "sourceArchive": source.name, "sourceArchiveSha256": lane["sha256"](source)}))
        return record

    def test_digests_are_independently_known_and_wrong_inputs_are_refused(self):
        # SHA-256 of the three bytes "abc", from FIPS 180-4.
        sample = Path("abc")
        sample.write_bytes(b"abc")
        self.assertEqual(lane["sha256"](sample), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        self.git("init", "-q")
        first, second = self.commit("one"), self.commit("two")
        bundle_path, source = Path("a.aab"), Path("s.tar")
        bundle(bundle_path)
        lane["archive_commit"](first, source)
        record = self.record(first, bundle_path, source)
        lane["readback"]("0.20.0-rc.1", first, record, bundle_path, source)
        # A record and archive that agree with each other but not with the selected commit are refused.
        with self.assertRaises(ValueError):
            lane["readback"]("0.20.0-rc.1", second, record, bundle_path, source)
        # A record and archive of another commit that agree with each other must still be refused.
        other = Path("t.tar")
        lane["archive_commit"](second, other)
        with self.assertRaises(ValueError):
            lane["readback"]("0.20.0-rc.1", first, self.record(second, bundle_path, other), bundle_path, other)
        bundle_path.write_bytes(bundle_path.read_bytes() + b"x")
        with self.assertRaises(ValueError):
            lane["readback"]("0.20.0-rc.1", first, record, bundle_path, source)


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
            "path escape": {"extra": ["base/assets/../evil.txt"], "ordinary": True},
        }.items():
            with self.subTest(label), self.assertRaisesRegex(ValueError, "Unsafe" if "escape" in label else "."):
                self.check(**options)


if __name__ == "__main__":
    unittest.main()
