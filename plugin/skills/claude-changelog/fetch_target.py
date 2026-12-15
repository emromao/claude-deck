# Version: 1
# Last Changed: 2026-11-30 UTC
# Downloads the Claude Code binary of 1 version from the release host into <dir>/claude, checks its
# size and SHA-256 against the release manifest, then prints its path and exits 0; exits 3 with
# 1 line "fetch_target: <reason>" on stderr when there is no binary. Stdlib only.
from __future__ import annotations

import argparse
import glob
import hashlib
import http.client
import json
import os
import platform
import re
import shutil
import sys
import urllib.request

BASE = "https://downloads.claude.ai/claude-code-releases"
CHUNK = 1024 * 1024
TIMEOUT_S = 30
SPARE = 100 * 1024 * 1024  # free space to keep beside the binary
MANIFEST_CAP = 1024 * 1024


class NoTarget(Exception):
    """No target binary on disk; the message is the reason."""


def platform_key(system: str, machine: str, musl: bool) -> str | None:
    os_name = {"Linux": "linux", "Darwin": "darwin"}.get(system)
    arch = {"x86_64": "x64", "amd64": "x64", "aarch64": "arm64", "arm64": "arm64"}.get(machine)
    if os_name is None or arch is None:
        return None
    return f"{os_name}-{arch}" + ("-musl" if musl and os_name == "linux" else "")


def host_key() -> str | None:
    return platform_key(platform.system(), platform.machine(), bool(glob.glob("/lib/ld-musl-*")))


def checked_entry(manifest: object, version: str, key: str) -> tuple[str, int, str]:
    """The binary name, size and checksum of key in the manifest of version; NoTarget when one is bad."""
    if not isinstance(manifest, dict):
        raise NoTarget(f"bad manifest for {version}")
    if manifest.get("version") != version:
        raise NoTarget(f"manifest is for {' '.join(str(manifest.get('version')).split())}")  # 1 line
    platforms = manifest.get("platforms")
    entry = platforms.get(key) if isinstance(platforms, dict) else None
    if not isinstance(entry, dict):
        raise NoTarget(f"no {key} in the manifest of {version}")
    binary, size, checksum = entry.get("binary"), entry.get("size"), entry.get("checksum")
    if not (isinstance(binary, str) and binary and "/" not in binary and "\\" not in binary
            and not binary.startswith(".")):
        raise NoTarget(f"bad binary name in the manifest of {version}")
    if not (type(size) is int and size > 0 and isinstance(checksum, str)
            and re.fullmatch(r"[0-9a-fA-F]{64}", checksum)):
        raise NoTarget(f"bad manifest for {version}")
    return binary, size, checksum.lower()


def fetch(version: str, dest_dir: str, opener=urllib.request.urlopen, key: str | None = None) -> str:
    """Downloads the binary of version into dest_dir/claude and returns its absolute path; raises NoTarget."""
    if not re.fullmatch(r"[0-9]+(\.[0-9]+)+", version):
        raise NoTarget(f"bad version {' '.join(version.split())}")  # 1 line, whatever the argument holds
    key = key or host_key()
    if key is None:
        raise NoTarget("no build for this platform")
    try:
        with opener(f"{BASE}/{version}/manifest.json", timeout=TIMEOUT_S) as resp:
            manifest = json.loads(resp.read(MANIFEST_CAP))
    except (OSError, ValueError, http.client.HTTPException) as err:
        raise NoTarget(f"no manifest for {version}: {err}") from err
    binary, size, checksum = checked_entry(manifest, version, key)
    try:
        os.makedirs(dest_dir, exist_ok=True)
        free = shutil.disk_usage(dest_dir).free
    except OSError as err:
        raise NoTarget(f"download failed: {err}") from err
    if free < size + SPARE:
        raise NoTarget(f"not enough disk space in {dest_dir}")
    path = os.path.join(dest_dir, "claude")
    digest, count = hashlib.sha256(), 0
    try:
        try:
            if os.path.lexists(path):
                os.remove(path)
            # "xb" refuses a symlink and starts without the x bit: nothing runs before the checksum passed.
            with opener(f"{BASE}/{version}/{key}/{binary}", timeout=TIMEOUT_S) as resp, open(path, "xb") as out:
                while count <= size:  # a stream longer than the manifest size stops 1 chunk past it
                    chunk = resp.read(CHUNK)
                    if not chunk:
                        break
                    count += len(chunk)
                    digest.update(chunk)
                    out.write(chunk)
        except (OSError, http.client.HTTPException) as err:
            raise NoTarget(f"download failed: {err}") from err
        if count != size:
            raise NoTarget(f"size mismatch for {version}")
        if digest.hexdigest() != checksum:
            raise NoTarget(f"checksum mismatch for {version}")
        try:
            os.chmod(path, 0o755)
        except OSError as err:
            raise NoTarget(f"download failed: {err}") from err
    except BaseException:
        # A partial or mismatched file, or a stale one from an earlier run, never stays as the target.
        try:
            os.remove(path)
        except OSError:
            pass
        raise
    return os.path.abspath(path)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Download the Claude Code binary of 1 version and print its path.")
    parser.add_argument("--version", required=True, help="the dotted version to download (2.1.333)")
    parser.add_argument("--dir", required=True, help="the dir to write <dir>/claude into; made when missing")
    args = parser.parse_args(argv)
    try:
        print(fetch(args.version, args.dir))
    except NoTarget as err:
        print(f"fetch_target: {err}", file=sys.stderr)
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main())
