#!/usr/bin/env python3
"""Build inputs, verify, sign and record the Fluux Google Play AAB without publishing it.

This lane is separate from the GitHub APK lane in android-release.py. It is identified by an exact
commit and a display version, never by a tag, so no tag exists only for Play.
"""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import sys
import tarfile
import tempfile
import xml.etree.ElementTree as ET
from zipfile import BadZipFile, ZipFile

APK = runpy.run_path(str(Path(__file__).with_name("android-release.py")))
PACKAGE = APK["PACKAGE"]
LABEL = APK["LABEL"]
MIN_SDK = APK["MIN_SDK"]
PROJECT = APK["PROJECT"]
check_library = APK["check_library"]
run = APK["run"]
MIN_TARGET_SDK = 36
BUNDLE_OUTPUTS = PROJECT / "app/build/outputs/bundle"
# Where the pinned cargo-mobile2 writes the single release bundle; debug outputs live elsewhere.
RELEASE_BUNDLE = BUNDLE_OUTPUTS / "universalRelease/app-universal-release.aab"
FRONTEND = Path("apps/fluux/dist")
ANDROID = "{http://schemas.android.com/apk/res/android}"
# The merged manifest must request exactly these; androidx adds the receiver permission.
PERMISSIONS = {
    "android.permission.INTERNET",
    "android.permission.ACCESS_NETWORK_STATE",
    "android.permission.POST_NOTIFICATIONS",
    # The vendored notification plugin's own manifest already contributes these two.
    "android.permission.RECEIVE_BOOT_COMPLETED",
    "android.permission.WAKE_LOCK",
    f"{PACKAGE}.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION",
}
DISPLAY = re.compile(r"(0|[1-9][0-9]?)\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})(?:-(?:alpha|beta|rc)\.[1-9][0-9]?)?")
# Firebase and Google Play services must not reach the bundle through any dependency.
FORBIDDEN_CLASSES = (b"Lcom/google/firebase/", b"Lcom/google/android/gms/")
SIGNATURE_ENTRY = re.compile(r"META-INF/(?:MANIFEST\.MF|[^/]+\.(?:SF|RSA|DSA|EC)|SIG-[^/]+)", re.I)
SIGNING_PASSWORDS = APK["SIGNING_PASSWORDS"]


def version(display):
    if not DISPLAY.fullmatch(display):
        raise ValueError(f"Unsupported Android display version: {display}")
    return APK["version"](f"v{display}")


def configure(display, commit, config, expected_code=None):
    name, code = version(display)
    if expected_code is not None and expected_code != code:
        raise ValueError(f"Version code {code} differs from the expected {expected_code}")
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise ValueError("Expected the full release commit SHA")
    if run("git", "rev-parse", "HEAD") != commit:
        raise ValueError("Expected commit and checkout must match")
    APK["require_clean_checkout"]()
    overlay = APK["tauri_overlay"](name, code)
    with config.open("x", encoding="utf-8") as output:
        json.dump(overlay, output, indent=2)
        output.write("\n")
    print(f"Play AAB input: {name} at {commit}; versionName={name}, versionCode={code}")


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def bundletool(jar, *arguments):
    """bundletool signs derived APKs with a debug keystore found through HOME, ANDROID_SDK_HOME or Java's
    user.home; point all three at an empty folder so verification never reaches host signing material."""
    with tempfile.TemporaryDirectory(prefix="bundletool-home-") as home:
        env = {**{k: v for k, v in os.environ.items() if k not in SIGNING_PASSWORDS}, "HOME": home, "ANDROID_SDK_HOME": home}
        result = subprocess.run(["java", f"-Duser.home={home}", "-jar", str(jar), *map(str, arguments)],
                                text=True, capture_output=True, check=False, env=env)
    if result.returncode:
        raise ValueError(f"bundletool failed: {result.stderr.strip() or result.stdout.strip()}")
    return result.stdout.strip()


def check_manifest(text, display):
    name, code = version(display)
    root = ET.fromstring(text)
    attr = lambda element, key: element.get(ANDROID + key)
    if root.get("package") != PACKAGE:
        raise ValueError(f"Bundle package {root.get('package')} is not {PACKAGE}")
    if attr(root, "versionCode") != str(code) or attr(root, "versionName") != name:
        raise ValueError(f"Bundle version {attr(root, 'versionName')} ({attr(root, 'versionCode')}) differs from {name} ({code})")
    sdk = root.find("uses-sdk")
    if sdk is None or attr(sdk, "minSdkVersion") != str(MIN_SDK):
        raise ValueError(f"Bundle minSdkVersion is not {MIN_SDK}")
    target = attr(sdk, "targetSdkVersion")
    if not target or not target.isdigit() or int(target) < MIN_TARGET_SDK:
        raise ValueError(f"Bundle targetSdkVersion {target} is below {MIN_TARGET_SDK}")
    application = root.find("application")
    if application is None:
        raise ValueError("Bundle manifest has no application")
    if attr(application, "debuggable") not in (None, "false"):
        raise ValueError("Bundle is debuggable")
    requested = {attr(item, "name") for item in root.findall("uses-permission")}
    requested |= {attr(item, "name") for item in root.findall("uses-permission-sdk-23")}
    if requested != PERMISSIONS:
        raise ValueError(f"Unexpected permissions: extra {sorted(requested - PERMISSIONS)}, missing {sorted(PERMISSIONS - requested)}")
    if re.search(r"firebase|com\.google\.android\.gms", text, re.I):
        raise ValueError("Bundle manifest declares Firebase or Google Play services")
    return sorted(requested), int(target)


def check_config(text):
    try:
        config = json.loads(text)
        libraries = config["optimizations"]["uncompressNativeLibraries"]
    except (ValueError, KeyError, TypeError):
        raise ValueError("BundleConfig.pb has no uncompressed native library setting") from None
    if libraries.get("enabled") is not True or libraries.get("alignment") != "PAGE_ALIGNMENT_16K":
        raise ValueError("BundleConfig.pb does not request 16 KiB alignment for uncompressed native libraries")


def check_frontend(dist):
    """Tauri embeds frontendDist in libfluux_mobile.so, so a bundle listing cannot show demo files.
    Check the tree that gets embedded; vite.config.ts strips these from production builds."""
    if not (dist / "index.html").is_file():
        raise ValueError(f"Frontend build is missing: {dist}/index.html")
    for name in ("demo", "demo.html"):
        if (dist / name).exists():
            raise ValueError(f"Frontend contains demo assets: {dist / name}")
    print(f"Verified the embedded frontend tree {dist}: built, no demo assets")


def check_bundle_files(bundle):
    with ZipFile(bundle) as archive:
        entries = archive.infolist()
        names = [entry.filename for entry in entries]
        if len(names) != len(set(names)):
            raise ValueError("Bundle contains duplicate ZIP entries")
        for entry in entries:
            if entry.flag_bits & 0x1 or entry.filename.startswith("/") or ".." in entry.filename.split("/"):
                raise ValueError(f"Unsafe or encrypted bundle entry: {entry.filename}")
        if "base/manifest/AndroidManifest.xml" not in names or "BundleConfig.pb" not in names:
            raise ValueError("Bundle is missing its manifest or BundleConfig.pb")
        libraries = [entry for entry in entries if entry.filename.endswith(".so")]
        if not any(entry.filename == "base/lib/arm64-v8a/libfluux_mobile.so" for entry in libraries):
            raise ValueError("Bundle has no ARM64 Fluux JNI library")
        for entry in libraries:
            if not re.fullmatch(r"base/lib/arm64-v8a/[^/]+\.so", entry.filename):
                raise ValueError(f"Unexpected native library: {entry.filename}")
            with archive.open(entry) as stream:
                check_library(stream, entry)
        if any(re.search(r"firebase|google-services", name, re.I) for name in names):
            raise ValueError("Bundle contains Firebase files")
        for entry in entries:
            if entry.filename.endswith(".dex"):
                with archive.open(entry) as stream:
                    tail = b""
                    for block in iter(lambda: stream.read(1024 * 1024), b""):
                        data = tail + block
                        if any(marker in data for marker in FORBIDDEN_CLASSES):
                            raise ValueError(f"Bundle code references Firebase or Google Play services: {entry.filename}")
                        tail = data[-64:]
    print(f"Verified 16 KiB ELF load alignment for {len(libraries)} ARM64 libraries; ARM64 only; no Firebase")


def check_aligned(tools, apk):
    run(tools / "zipalign", "-c", "-P", "16", "4", apk)


def check_universal(tools, jar, bundle):
    """Build the universal APK Play would derive and check its ZIP alignment and metadata."""
    with tempfile.TemporaryDirectory(prefix="play-aab-") as temp:
        apks = Path(temp, "universal.apks")
        bundletool(jar, "build-apks", f"--bundle={bundle}", f"--output={apks}", "--mode=universal")
        with ZipFile(apks) as archive:
            archive.extract("universal.apk", temp)
        universal = Path(temp, "universal.apk")
        check_aligned(tools, universal)
        badging = run(tools / "aapt2", "dump", "badging", universal)
        if re.search(r"^application-debuggable", badging, re.M) or "native-code: 'arm64-v8a'" not in badging.splitlines():
            raise ValueError("Universal APK is debuggable or not ARM64 only")
        APK["apk_payload"](universal)
    print("Verified derived universal APK: 16 KiB ZIP alignment, ARM64 only, non-debuggable")


def verify_unsigned(tools, jar, display, bundle):
    with ZipFile(bundle) as archive:
        if any(SIGNATURE_ENTRY.fullmatch(entry.filename) for entry in archive.infolist()):
            raise ValueError("Build input already has a JAR signature")
    verify_content(tools, jar, display, bundle)


def verify_content(tools, jar, display, bundle):
    check_bundle_files(bundle)
    permissions, target = check_manifest(bundletool(jar, "dump", "manifest", f"--bundle={bundle}"), display)
    check_config(bundletool(jar, "dump", "config", f"--bundle={bundle}"))
    check_universal(tools, jar, bundle)
    name, code = version(display)
    print(f"Verified {PACKAGE} {name} ({code}), minSdk {MIN_SDK}, targetSdk {target}")
    print("Permissions: " + ", ".join(permissions))


def fingerprints(bundle):
    output = run("keytool", "-printcert", "-jarfile", bundle)
    return [value.replace(":", "").lower() for value in re.findall(r"^\s*SHA256: ([0-9A-F:]{95})$", output, re.M)]


def signed_names(bundle):
    """Entries listed in the JAR manifest; jarsigner -verify succeeds even when entries are outside it."""
    with ZipFile(bundle) as archive:
        manifest = archive.read("META-INF/MANIFEST.MF").decode("utf-8")
    unfolded = re.sub(r"\r?\n ", "", manifest)
    return set(re.findall(r"^Name: (.+?)\r?$", unfolded, re.M))


def payload_names(bundle):
    with ZipFile(bundle) as archive:
        return {entry.filename for entry in archive.infolist()
                if not entry.is_dir() and not SIGNATURE_ENTRY.fullmatch(entry.filename)}


def check_coverage(bundle):
    if signed_names(bundle) != payload_names(bundle):
        raise ValueError("Bundle signature does not cover every payload entry")


def verify_signed(tools, jar, display, unsigned, signed, fingerprint):
    if not re.fullmatch(r"[0-9a-fA-F]{64}", fingerprint):
        raise ValueError("Expected a SHA-256 certificate fingerprint as 64 hex digits")
    if "jar verified." not in run("jarsigner", "-verify", signed):
        raise ValueError("Bundle signature does not verify")
    if fingerprints(signed) != [fingerprint.lower()]:
        raise ValueError("Bundle signer does not match the pinned certificate")
    check_coverage(signed)
    print(f"Verified bundle certificate SHA-256: {fingerprint.lower()}")
    verify_content(tools, jar, display, signed)

    def payload(path):
        with ZipFile(path) as archive:
            return {entry.filename: archive.read(entry) for entry in archive.infolist()
                    if not entry.is_dir() and not SIGNATURE_ENTRY.fullmatch(entry.filename)}
    if payload(unsigned) != payload(signed):
        raise ValueError("Signed bundle payload differs from the unsigned build")
    print("Verified unchanged payload")


def sign(tools, jar, display, unsigned, signed, keystore, alias, fingerprint):
    """Sign with jarsigner; Play requires a v1 JAR signature on an AAB. Passwords come from the environment."""
    verify_unsigned(tools, jar, display, unsigned)
    with tempfile.TemporaryDirectory(dir=signed.parent, prefix="aab-sign-") as temp:
        candidate = Path(temp, "signed.aab")
        run("jarsigner", "-keystore", keystore, "-storepass:env", "FLUUX_ANDROID_KEYSTORE_PASSWORD",
            "-keypass:env", "FLUUX_ANDROID_KEY_PASSWORD", "-sigalg", "SHA256withRSA", "-digestalg", "SHA-256",
            "-signedjar", candidate, unsigned, alias, signing=True)
        verify_signed(tools, jar, display, unsigned, candidate, fingerprint)
        os.link(candidate, signed)
    print(f"Signed AAB: {signed}")


def collect(tools, jar, display, output):
    bundles = sorted(BUNDLE_OUTPUTS.rglob("*.aab"))
    if bundles != [RELEASE_BUNDLE] or RELEASE_BUNDLE.is_symlink():
        raise ValueError(f"Expected exactly {RELEASE_BUNDLE}, found {bundles}")
    check_frontend(FRONTEND)
    verify_unsigned(tools, jar, display, RELEASE_BUNDLE)
    with RELEASE_BUNDLE.open("rb") as source, output.open("xb") as destination:
        shutil.copyfileobj(source, destination)
    print(f"Unsigned ARM64 AAB: {output}")


def record(display, commit, bundle, source, certificate):
    """Write the facts a reviewer needs to match a bundle to its exact AGPL source."""
    name, code = version(display)
    if run("git", "rev-parse", "HEAD") != commit:
        raise ValueError("Expected commit and checkout must match")
    archive_commit(commit, source)
    facts = {
        "package": PACKAGE, "versionName": name, "versionCode": code, "commit": commit,
        "bundleSha256": sha256(bundle), "sourceArchive": source.name, "sourceArchiveSha256": sha256(source),
        "certificateSha256": certificate.lower() if certificate else None,
    }
    print(json.dumps(facts, indent=2))


def readback(display, commit, record_file, bundle, source):
    """Recompute every digest and the source archive from the independently chosen commit, never from the record."""
    name, code = version(display)
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise ValueError("Expected the full release commit SHA")
    facts = json.loads(record_file.read_text(encoding="utf-8"))
    expected = {"package": PACKAGE, "versionName": name, "versionCode": code, "commit": commit,
                "bundleSha256": sha256(bundle), "sourceArchive": source.name, "sourceArchiveSha256": sha256(source)}
    for key, value in expected.items():
        if facts.get(key) != value:
            raise ValueError(f"Record {key} {facts.get(key)!r} differs from {value!r}")
    with tempfile.TemporaryDirectory(prefix="play-source-") as temp:
        again = Path(temp, "source.tar")
        archive_commit(commit, again)
        if sha256(again) != expected["sourceArchiveSha256"]:
            raise ValueError("Source archive is not the exact commit's archive")
    with tarfile.open(source) as archive:
        if f"fluux-messenger-{commit[:12]}/LICENSE" not in archive.getnames():
            raise ValueError("Source archive has no AGPL LICENSE")
    print(f"Read back {name} ({code}) at {commit}: bundle {expected['bundleSha256']}, source {expected['sourceArchiveSha256']}")


def archive_commit(commit, destination):
    with destination.open("xb") as archive:
        subprocess.run(["git", "archive", "--format=tar", f"--prefix=fluux-messenger-{commit[:12]}/", commit],
                       stdout=archive, check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    version_check = commands.add_parser("version")
    version_check.add_argument("version")
    config = commands.add_parser("configure")
    config.add_argument("version")
    config.add_argument("commit")
    config.add_argument("config", type=Path)
    config.add_argument("--expect-code", type=int)
    for command in ("collect", "verify", "sign"):
        operation = commands.add_parser(command)
        operation.add_argument("tools", type=Path, help="Android SDK Build Tools directory")
        operation.add_argument("bundletool", type=Path, help="bundletool-all JAR")
        operation.add_argument("version")
        operation.add_argument("unsigned", type=Path)
        if command in ("verify", "sign"):
            operation.add_argument("signed", type=Path)
            operation.add_argument("fingerprint")
        if command == "sign":
            operation.add_argument("keystore", type=Path)
            operation.add_argument("alias")
    notes = commands.add_parser("record")
    notes.add_argument("version")
    notes.add_argument("commit")
    notes.add_argument("bundle", type=Path)
    notes.add_argument("source", type=Path)
    notes.add_argument("--certificate")
    check = commands.add_parser("readback")
    check.add_argument("version")
    check.add_argument("commit")
    check.add_argument("record", type=Path)
    check.add_argument("bundle", type=Path)
    check.add_argument("source", type=Path)
    args = parser.parse_args()
    if args.command == "version":
        print("{} {}".format(*version(args.version)))
    elif args.command == "configure":
        configure(args.version, args.commit, args.config, args.expect_code)
    elif args.command == "collect":
        collect(args.tools, args.bundletool, args.version, args.unsigned)
    elif args.command == "verify":
        verify_signed(args.tools, args.bundletool, args.version, args.unsigned, args.signed, args.fingerprint)
    elif args.command == "sign":
        sign(args.tools, args.bundletool, args.version, args.unsigned, args.signed, args.keystore, args.alias, args.fingerprint)
    elif args.command == "readback":
        readback(args.version, args.commit, args.record, args.bundle, args.source)
    else:
        record(args.version, args.commit, args.bundle, args.source, args.certificate)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, BadZipFile, ET.ParseError, subprocess.CalledProcessError) as error:
        sys.exit(f"Android AAB: {error}")
