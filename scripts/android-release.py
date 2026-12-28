#!/usr/bin/env python3
"""Build, sign and verify the single ARM64 Fluux release APK without publishing it."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
from struct import unpack_from
import subprocess
import sys
import tempfile
from zipfile import BadZipFile, ZipFile

PACKAGE = "net.processone.fluux"
LABEL = "Fluux Messenger"
MIN_SDK = 24
PAGE_SIZE = 16 * 1024
SIGNING_PASSWORDS = {"FLUUX_ANDROID_KEYSTORE_PASSWORD", "FLUUX_ANDROID_KEY_PASSWORD"}
PROJECT = Path("apps/fluux/src-tauri/gen/android")
APK_OUTPUTS = PROJECT / "app/build/outputs/apk"
TAG = re.compile(r"v(0|[1-9][0-9]?)\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})(?:-(alpha|beta|rc)\.([1-9][0-9]?))?")


def version(tag):
    match = TAG.fullmatch(tag)
    if not match:
        raise ValueError(f"Unsupported Android release tag: {tag}")
    major, minor, patch = (int(value) for value in match.group(1, 2, 3))
    channel, ordinal = match.group(4, 5)
    if ordinal and int(ordinal) > 31:
        raise ValueError("Android prerelease ordinal must be between 1 and 31")
    slot = 99 if channel is None else {"alpha": 0, "beta": 32, "rc": 64}[channel] + int(ordinal)
    code = (major * 1_000_000 + minor * 1_000 + patch) * 100 + slot
    if code > 2_100_000_000:
        raise ValueError("Android versionCode exceeds 2100000000")
    return tag[1:], code


def run(*command, signing=False):
    env = os.environ if signing else {key: value for key, value in os.environ.items() if key not in SIGNING_PASSWORDS}
    result = subprocess.run(command, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False, env=env)
    if result.returncode:
        if signing:
            raise ValueError("apksigner failed to sign the APK")
        raise ValueError(f"{Path(command[0]).name} failed: {result.stderr.strip() or result.stdout.strip()}")
    return result.stdout.strip()


def require_clean_checkout():
    """Shared by the APK and Play AAB lanes: packaging starts from a clean checkout with no local overrides."""
    if run("git", "status", "--porcelain") or PROJECT.exists() or PROJECT.is_symlink():
        raise ValueError("Release packaging requires a clean checkout without a generated Android project")
    if run("git", "ls-files", "--others", "--ignored", "--exclude-standard", "--",
           ":(glob).env*", ":(glob)apps/fluux/.env*") or any(
        name.startswith("VITE_") or name in {"FLUUX_E2E_BUILD", "FLUUX_ANOMALY", "FLUUX_PLAY_DISPLAY_VERSION", "NODE_ENV"}
        for name in os.environ
    ):
        raise ValueError("Release packaging does not accept local frontend environment overrides")


def tauri_overlay(name, code):
    return {
        "productName": LABEL,
        "identifier": PACKAGE,
        "version": name,
        "app": {"windows": [{"title": LABEL, "useHttpsScheme": False}]},
        "bundle": {"android": {"minSdkVersion": MIN_SDK, "versionCode": code, "autoIncrementVersionCode": False}},
    }


def configure(tag, commit, config):
    name, code = version(tag)
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise ValueError("Expected the full release commit SHA")
    target = run("git", "rev-parse", "--verify", f"refs/tags/{tag}^{{commit}}")
    if target != commit or run("git", "rev-parse", "HEAD") != commit:
        raise ValueError("Release tag, expected commit and checkout must match")
    require_clean_checkout()
    overlay = tauri_overlay(name, code)
    with config.open("x", encoding="utf-8") as output:
        json.dump(overlay, output, indent=2)
        output.write("\n")
    print(f"Android input: {tag} at {commit}; versionName={name}, versionCode={code}")


def check_library(stream, entry):
    header = stream.read(64)
    if len(header) != 64 or header[:6] != b"\x7fELF\x02\x01" or header[18:20] != b"\xb7\x00":
        raise ValueError(f"Native library is not little-endian ARM64 ELF: {entry.filename}")
    offset = unpack_from("<Q", header, 32)[0]
    size, count = unpack_from("<HH", header, 54)
    if offset < len(header) or size != 56 or not count or offset + size * count > entry.file_size:
        raise ValueError(f"Invalid ELF program header table: {entry.filename}")
    stream.seek(offset)
    load_segments = 0
    for _ in range(count):
        segment = stream.read(size)
        if len(segment) != size:
            raise ValueError(f"Truncated ELF program header: {entry.filename}")
        kind, _, file_offset, address, _, _, _, alignment = unpack_from("<II6Q", segment)
        if kind != 1:  # PT_LOAD
            continue
        load_segments += 1
        if alignment < PAGE_SIZE or alignment & (alignment - 1) or (address - file_offset) % alignment:
            raise ValueError(f"ELF load segment is not compatible with 16 KiB pages: {entry.filename}")
    if not load_segments:
        raise ValueError(f"No ELF load segments: {entry.filename}")


def apk_payload(apk, *, unsigned=False, hash_entries=False):
    with ZipFile(apk) as archive:
        entries = archive.infolist()
        if len(entries) != len({entry.filename for entry in entries}):
            raise ValueError("APK contains duplicate ZIP entries")
        if unsigned:
            # The APK Signing Block, when present, ends just before the ZIP central directory.
            if archive.start_dir >= 16:
                with apk.open("rb") as stream:
                    stream.seek(archive.start_dir - 16)
                    if stream.read(16) == b"APK Sig Block 42":
                        raise ValueError("Build input already has an APK Signing Block")
            if any(re.fullmatch(r"META-INF/(?:[^/]+\.(?:SF|RSA|DSA|EC)|SIG-[^/]+)", entry.filename, re.I)
                   for entry in entries):
                raise ValueError("Build input already has a JAR signature")
        if "classes.dex" not in archive.namelist():
            raise ValueError("APK has no classes.dex")
        libraries = [entry for entry in entries if entry.filename.startswith("lib/") and entry.filename.endswith(".so")]
        if not any(entry.filename == "lib/arm64-v8a/libfluux_mobile.so" for entry in libraries):
            raise ValueError("APK has no ARM64 Fluux JNI library")
        for entry in libraries:
            if not re.fullmatch(r"lib/arm64-v8a/[^/]+\.so", entry.filename):
                raise ValueError(f"Unexpected native library: {entry.filename}")
            with archive.open(entry) as stream:
                check_library(stream, entry)
        print(f"Verified 16 KiB ELF load alignment for {len(libraries)} ARM64 libraries")
        if not hash_entries:
            return None
        payload = {}
        for entry in entries:
            if not entry.is_dir():
                with archive.open(entry) as stream:
                    digest = hashlib.sha256()
                    for block in iter(lambda: stream.read(1024 * 1024), b""):
                        digest.update(block)
                payload[entry.filename] = (entry.compress_type, digest.hexdigest())
        return payload


def inspect(tools, apk, tag):
    name, code = version(tag)
    badging = run(tools / "aapt2", "dump", "badging", apk)
    lines = [line.rstrip() for line in badging.splitlines()]
    expected = (
        f"package: name='{PACKAGE}' versionCode='{code}' versionName='{name}'",
        f"minSdkVersion:'{MIN_SDK}'",
        f"application-label:'{LABEL}'",
        "native-code: 'arm64-v8a'",
    )
    package = [line for line in lines if line.startswith("package:")]
    if len(package) != 1 or not (package[0] == expected[0] or package[0].startswith(expected[0] + " ")):
        raise ValueError(f"APK package or version differs from {expected[0]}; got {package}")
    for field in expected[1:]:
        if field not in lines:
            raise ValueError(f"APK metadata does not include {field}")
    if any(line.startswith("application-debuggable") for line in lines):
        raise ValueError("APK is debuggable")
    print("\n".join((*expected, "Non-debuggable APK")))


def collect(tools, tag, output):
    apks = sorted(APK_OUTPUTS.rglob("*.apk"))
    if len(apks) != 1 or apks[0].is_symlink() or "release" not in apks[0].relative_to(APK_OUTPUTS).parts[:-1]:
        raise ValueError(f"Expected exactly one release APK, found {apks}")
    apk = apks[0]
    inspect(tools, apk, tag)
    apk_payload(apk, unsigned=True)
    with apk.open("rb") as source, output.open("xb") as destination:
        shutil.copyfileobj(source, destination)
    print(f"Unsigned ARM64 APK: {output}")


def verify(tools, tag, unsigned, signed, fingerprint):
    if not re.fullmatch(r"[0-9a-fA-F]{64}", fingerprint):
        raise ValueError("Expected a SHA-256 certificate fingerprint as 64 hex digits")
    result = run(tools / "apksigner", "verify", "--verbose", "--print-certs", "-Werr", signed)
    signers = re.findall(r"^Signer #\d+ certificate SHA-256 digest: ([0-9a-fA-F]{64})$", result, re.M)
    if [signer.lower() for signer in signers] != [fingerprint.lower()]:
        raise ValueError("APK signer does not match the pinned certificate")
    print(f"Verified APK certificate SHA-256: {signers[0].lower()}")
    run(tools / "zipalign", "-c", "-P", "16", "4", signed)
    print("Verified ZIP alignment (4-byte entries and 16 KiB for uncompressed native libraries)")
    inspect(tools, signed, tag)
    original = apk_payload(unsigned, unsigned=True, hash_entries=True)
    if original != apk_payload(signed, hash_entries=True):
        raise ValueError("Signed APK payload differs from the unsigned build")
    print(f"Verified unchanged payload: {len(original)} ZIP files")


def sign(tools, tag, unsigned, signed, keystore, alias, fingerprint):
    apk_payload(unsigned, unsigned=True)
    inspect(tools, unsigned, tag)
    with tempfile.TemporaryDirectory(dir=signed.parent, prefix="android-sign-") as temp:
        aligned = Path(temp, "aligned.apk")
        candidate = Path(temp, "signed.apk")
        run(tools / "zipalign", "-P", "16", "4", unsigned, aligned)
        # API 24+ supports v2 signatures; disabling v1 keeps the original ZIP payload comparable.
        run(tools / "apksigner", "sign", "--ks", keystore, "--ks-key-alias", alias,
            "--ks-pass", "env:FLUUX_ANDROID_KEYSTORE_PASSWORD", "--key-pass", "env:FLUUX_ANDROID_KEY_PASSWORD",
            "--v1-signing-enabled", "false", "--v4-signing-enabled", "false", "--out", candidate, aligned, signing=True)
        verify(tools, tag, unsigned, candidate, fingerprint)
        # Linking within the destination directory exposes complete bytes without overwriting an existing file.
        os.link(candidate, signed)
    print(f"Signed ARM64 APK: {signed}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    version_check = commands.add_parser("version")
    version_check.add_argument("tag")
    config = commands.add_parser("configure")
    config.add_argument("tag")
    config.add_argument("commit")
    config.add_argument("config", type=Path)
    for command in ("collect", "sign", "verify"):
        operation = commands.add_parser(command)
        operation.add_argument("tools", type=Path, help="Android SDK Build Tools directory")
        operation.add_argument("tag")
        operation.add_argument("unsigned", type=Path)
        if command in ("sign", "verify"):
            operation.add_argument("signed", type=Path)
            operation.add_argument("fingerprint")
        if command == "sign":
            operation.add_argument("keystore", type=Path)
            operation.add_argument("alias")
    args = parser.parse_args()
    if args.command == "version":
        name, code = version(args.tag)
        print(f"{name} {code}")
    elif args.command == "configure":
        configure(args.tag, args.commit, args.config)
    elif args.command == "collect":
        collect(args.tools, args.tag, args.unsigned)
    elif args.command == "verify":
        verify(args.tools, args.tag, args.unsigned, args.signed, args.fingerprint)
    else:
        sign(args.tools, args.tag, args.unsigned, args.signed, args.keystore, args.alias, args.fingerprint)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, BadZipFile) as error:
        sys.exit(f"Android APK: {error}")
