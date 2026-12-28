"""Play AAB lane: the approved plan fixes the identity, version codes, permissions and 16 KiB rules."""

import hashlib
import json
import os
from pathlib import Path
import runpy
import shutil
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
        # Only this overlay gives the frontend the Play version, and the demo guard runs after the frontend build.
        command = json.loads(text)["build"]["beforeBuildCommand"]
        self.assertIn("FLUUX_PLAY_DISPLAY_VERSION=0.20.0-rc.1 npm run build:play && ", command)
        self.assertIn("android-play-aab.py", command)
        self.assertTrue(command.endswith("dist'") or command.endswith("dist"))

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


NOTICES = "emoji-search-notices.txt"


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
        lane["check_frontend"](self.tree("index.html", NOTICES, "assets/app.js"))
        for label, names in {"demo folder": ("index.html", NOTICES, "demo/avatar-ava.webp"),
                             "demo page": ("index.html", NOTICES, "demo.html"), "not built": ("assets/app.js", NOTICES),
                             "no notices": ("index.html",)}.items():
            with self.subTest(label), self.assertRaises(ValueError):
                lane["check_frontend"](self.tree(*names))


def has_jdk():
    # macOS ships /usr/bin/java stubs that fail when no JDK is installed.
    return all(shutil.which(tool) and subprocess.run([tool, *args], capture_output=True).returncode == 0
               for tool, args in (("java", ["-version"]), ("keytool", ["-help"]), ("jarsigner", ["-help"])))


JAVA = has_jdk()


@unittest.skipUnless(JAVA, "needs a JDK")
class SigningTest(unittest.TestCase):
    """Real jarsigner and JDK verification with a throwaway key made and deleted here."""

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.env = {**os.environ, "STORE": "disposable-store-pass", "KEY": "disposable-store-pass"}
        keytool = lambda alias: subprocess.run(
            ["keytool", "-genkeypair", "-keystore", str(self.root / f"{alias}.jks"), "-alias", alias, "-keyalg", "RSA",
             "-keysize", "2048", "-validity", "2", "-dname", f"CN={alias}", "-storepass", "disposable-store-pass",
             "-keypass", "disposable-store-pass"], check=True, capture_output=True)
        keytool("upload")
        keytool("other")
        self.fingerprint = self.print_fingerprint("upload")
        self.other = self.print_fingerprint("other")
        self.signed = self.sign("upload")

    def print_fingerprint(self, alias):
        digest = subprocess.run(["keytool", "-exportcert", "-keystore", str(self.root / f"{alias}.jks"), "-alias", alias,
                                 "-storepass", "disposable-store-pass"], check=True, capture_output=True).stdout
        return hashlib.sha256(digest).hexdigest()

    def sign(self, alias):
        unsigned = self.root / f"{alias}-in.aab"
        with ZipFile(unsigned, "w") as archive:
            archive.writestr("BundleConfig.pb", b"config")
            archive.writestr("base/dex/classes.dex", b"dex")
        signed = self.root / f"{alias}-out.aab"
        subprocess.run(["jarsigner", "-keystore", str(self.root / f"{alias}.jks"), "-storepass:env", "STORE", "-keypass:env", "KEY",
                        "-sigalg", "SHA256withRSA", "-digestalg", "SHA-256", "-signedjar", str(signed), str(unsigned), alias],
                       check=True, capture_output=True, env=self.env)
        return signed

    def test_fully_signed_bundle_passes_with_the_pinned_certificate_only(self):
        lane["verify_signers"](self.signed, self.fingerprint)
        with self.assertRaisesRegex(ValueError, "another certificate"):
            lane["verify_signers"](self.signed, self.other)

    def test_an_entry_added_after_signing_is_refused(self):
        with ZipFile(self.signed, "a") as archive:
            archive.writestr("base/lib/arm64-v8a/extra.txt", b"unsigned payload")
        with self.assertRaisesRegex(ValueError, "not signed"):
            lane["verify_signers"](self.signed, self.fingerprint)

    def test_a_changed_entry_is_refused(self):
        altered = self.root / "altered.aab"
        with ZipFile(self.signed) as source, ZipFile(altered, "w") as target:
            for entry in source.infolist():
                target.writestr(entry.filename, b"tampered" if entry.filename == "base/dex/classes.dex" else source.read(entry))
        with self.assertRaisesRegex(ValueError, "digest error"):
            lane["verify_signers"](altered, self.fingerprint)


class CollectTest(unittest.TestCase):
    def test_only_the_pinned_release_output_is_accepted(self):
        with tempfile.TemporaryDirectory() as directory:
            previous = Path.cwd()
            os.chdir(directory)
            self.addCleanup(os.chdir, previous)
            debug = Path(lane["BUNDLE_OUTPUTS"], "universalDebug/app-universal-debug.aab")
            debug.parent.mkdir(parents=True)
            debug.write_bytes(b"x")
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
        Path("apps/fluux/public").mkdir(parents=True, exist_ok=True)
        Path("apps/fluux/public", NOTICES).write_text(text)
        self.git("add", "LICENSE", "apps")
        self.git("commit", "-q", "-m", text)
        return self.git("rev-parse", "HEAD")

    def record(self, commit, bundle_path, source, name="r.json"):
        record = Path(name)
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
        other = Path("t.tar")
        lane["archive_commit"](second, other)
        # An archive of the exact commit that has the LICENSE but no shipped notice, with matching digests.
        self.git("rm", "-q", f"apps/fluux/public/{NOTICES}")
        self.git("commit", "-q", "-m", "drop notice")
        bare = self.git("rev-parse", "HEAD")
        bare_source = Path("bare.tar")
        lane["archive_commit"](bare, bare_source)
        with self.assertRaisesRegex(ValueError, "emoji-search-notices"):
            lane["readback"]("0.20.0-rc.1", bare, self.record(bare, bundle_path, bare_source, "bare.json"), bundle_path, bare_source)
        # Only the recorded commit differs from the selected one; the archive is the selected commit's.
        with self.assertRaisesRegex(ValueError, "Record commit"):
            lane["readback"]("0.20.0-rc.1", first, self.record(second, bundle_path, source, "wrong-commit.json"), bundle_path, source)
        # Right commit in the record but an archive of another commit: refused for the source.
        with self.assertRaisesRegex(ValueError, "Source archive is not"):
            lane["readback"]("0.20.0-rc.1", first, self.record(first, bundle_path, other, "wrong-source.json"), bundle_path, other)
        # The good record is kept: a changed bundle fails on its digest.
        bundle_path.write_bytes(bundle_path.read_bytes() + b"x")
        with self.assertRaisesRegex(ValueError, "bundleSha256"):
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
