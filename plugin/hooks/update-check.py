#!/usr/bin/env python3
"""SessionStart hook (startup, clear): one line naming the installed plugins with another version upstream.

`show` (the hook) reads the cache <cache>/claude-deck/updates.json, compares it with
installed_plugins.json and prints {"systemMessage": ...} when a plugin has another version;
a missing cache or one older than 24 h starts `refresh` detached, without waiting. A cached entry
whose marketplace is no github/git repo now (it became a directory) is not shown.
`refresh` runs `git fetch --depth 1` once per github/git marketplace (and per plugin repo a
marketplace entry points to), reads the available version and rewrites the cache. It then packs
the fetched repos again and removes the ones no marketplace names.

Never fails the hook: any error exits 0 with no stdout. Runs only while the deck panel's
hooks switch is On (when-on.sh). Standard library only.
"""
# Version: 5
# Last Changed: 2026-12-24 UTC

import fcntl
import glob
import json
import os
import posixpath
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time

STALE_S = 24 * 3600
FAILED = object()  # a fetch failed: the plugin keeps its earlier cache entry
TIMEOUT_S = 30
MAX_PACKS = 5  # a cached repo with more is packed again
PROTOCOLS = "https:ssh"  # GIT_ALLOW_PROTOCOL: no file://, no ext:: from a remote marketplace.json
REPO_DIR = re.compile(r"^(?:https___|ssh___|git_)[A-Za-z0-9._-]*\.git$")  # the names repo_dir gives
# url and ref come from remote files: anything that could read as a git option or another transport is refused.
URL_OK = re.compile(r"^(?:https://|ssh://|git@[A-Za-z0-9][A-Za-z0-9.-]*:)[^\s-][^\s]*$")
REF_OK = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]*$")


def plugins_dir() -> str:
    return os.path.join(os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude"), "plugins")


def cache_dir() -> str:
    return os.path.join(os.environ.get("XDG_CACHE_HOME") or os.path.expanduser("~/.cache"), "claude-deck")


def read_json(path: str):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def installed() -> dict:
    """'<name>@<marketplace>' -> the first install entry of installed_plugins.json."""
    data = read_json(os.path.join(plugins_dir(), "installed_plugins.json")) or {}
    plugins = data.get("plugins") if isinstance(data, dict) else None
    return {k: v[0] for k, v in (plugins or {}).items() if isinstance(v, list) and v and isinstance(v[0], dict)}


def repo_url(source):
    """The git url of a github or git (or url) source; None for any other type."""
    if not isinstance(source, dict):
        return None
    if source.get("source") == "github" and isinstance(source.get("repo"), str):
        return f"https://github.com/{source['repo']}.git"
    if source.get("source") in ("git", "url") and isinstance(source.get("url"), str):
        return source["url"]
    return None


def upstream(key: str, markets):
    """The source of the plugin's marketplace when it is a github or git repo; None for a directory (or other) one."""
    entry = markets.get(key.partition("@")[2]) if isinstance(markets, dict) else None
    source = entry.get("source") if isinstance(entry, dict) else None
    return source if repo_url(source) and source.get("source") != "url" else None


def url_ok(url) -> bool:
    return isinstance(url, str) and bool(URL_OK.match(url))


def git(repo: str, *args: str) -> str:
    env = dict(os.environ, GIT_TERMINAL_PROMPT="0", GIT_ALLOW_PROTOCOL=PROTOCOLS)
    # Its own process group, so a timeout also kills the transport git started (ssh, remote-https).
    with subprocess.Popen(["git", "-C", repo, *args], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, text=True, env=env, start_new_session=True) as proc:
        try:
            out, err = proc.communicate(timeout=TIMEOUT_S)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.communicate()
            raise
    if proc.returncode:
        raise subprocess.CalledProcessError(proc.returncode, ["git", *args], out, err)
    return out


def git_fetcher(root: str):
    """fetch(url, ref) -> (sha, read(path) -> text | None), or None when the fetch fails; once per url+ref."""
    seen = {}

    def fetch(url: str, ref: str = "HEAD"):
        if (url, ref) not in seen:
            seen[(url, ref)] = _fetch(root, url, ref)
        return seen[(url, ref)]

    return fetch


def repo_dir(url: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]", "_", url) + ".git"


def _fetch(root: str, url, ref):
    if not url_ok(url) or not (isinstance(ref, str) and REF_OK.match(ref)):
        print(f"update-check: refused url or ref: {url!r} {ref!r}", file=sys.stderr)
        return None
    repo = os.path.join(root, repo_dir(url))
    try:
        if not os.path.isdir(repo):
            os.makedirs(root, exist_ok=True)
            git(root, "init", "--bare", "-q", repo)
        git(repo, "fetch", "--depth", "1", "--quiet", "--", url, ref)
        # The sha, not FETCH_HEAD, for reads: a later fetch of another ref into this repo moves FETCH_HEAD.
        sha = git(repo, "rev-parse", "FETCH_HEAD").strip()
        # A ref, so the next fetch has a commit to offer and gets the difference only.
        git(repo, "update-ref", "refs/deck/last", sha)
    except (OSError, subprocess.SubprocessError) as err:
        print(f"update-check: {url} {ref}: {err}", file=sys.stderr)
        return None

    def read(path: str):
        try:
            return git(repo, "show", f"{sha}:{path}")
        except (OSError, subprocess.SubprocessError):
            return None

    return sha, read


def plugin_version(snap, path: str):
    text = snap[1](posixpath.normpath(posixpath.join(path, ".claude-plugin/plugin.json")).lstrip("/"))
    try:
        version = json.loads(text).get("version") if text else None
    except (ValueError, AttributeError):
        return None
    return str(version) if version else None


def available(entry: dict, snap, fetch):
    """(value, 'version' | 'sha') for a marketplace.json plugin entry; FAILED; or None (nothing to check)."""
    if entry.get("version"):
        return str(entry["version"]), "version"
    source = entry.get("source")
    if isinstance(source, str):
        path = source
    else:
        url = repo_url(source)
        if not url:
            return None
        snap = fetch(url, source.get("sha") or source.get("ref") or "HEAD")
        if snap is None:
            return FAILED
        path = source.get("path") or ""
    version = plugin_version(snap, path)
    return (version, "version") if version else (snap[0], "sha")


def newer(a: str, b: str) -> bool:
    """Whether version a is above b: their number runs compared as numbers (an older cache names no update);
    a pre-release (a '-' suffix) ranks below the same version without one. No digits in a: never newer."""
    def key(version: str):
        core, dash, pre = version.partition("-")
        return [int(n) for n in re.findall(r"\d+", core)], not dash, [int(n) for n in re.findall(r"\d+", pre)]
    return bool(re.search(r"\d", a)) and key(a) > key(b)


def updates(have: dict, cached: dict) -> list:
    """(key, installed, available) for each installed plugin whose cached version is newer (a sha: differs)."""
    rows = []
    for key, info in have.items():
        entry = cached.get(key)
        if not isinstance(entry, dict) or not entry.get("available"):
            continue
        new = str(entry["available"])
        if entry.get("kind") == "sha":
            old = info.get("gitCommitSha")
            if old and old != new:
                rows.append((key, old[:7], new[:7]))
        elif info.get("version") and newer(new, str(info["version"])):
            rows.append((key, str(info["version"]), new))
    return rows


def summary(rows: list) -> str:
    if len(rows) == 1:
        key, old, new = rows[0]
        name, _, market = key.partition("@")
        return (f"Plugin update: {name} {old[:20]} → {new[:20]}. Update: claude plugin marketplace update {market}, "
                f"then claude plugin update {key}.")
    items = [f"{key} {old[:20]} → {new[:20]}" for key, old, new in rows]
    more = 0
    while len(items) > 1 and len(", ".join(items)) > 160:
        items.pop()
        more += 1
    listed = ", ".join(items) + (f" and {more} more" if more else "")
    return (f"Plugin updates: {listed}. Update each: claude plugin marketplace update <marketplace>, "
            "then claude plugin update <plugin>@<marketplace>.")


def stale(cache, now: float) -> bool:
    checked = cache.get("checkedAt") if isinstance(cache, dict) else None
    return not isinstance(checked, (int, float)) or now - checked > STALE_S


def spawn_refresh() -> None:
    subprocess.Popen([sys.executable, os.path.abspath(__file__), "refresh"], start_new_session=True,
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def show() -> None:
    cache = read_json(os.path.join(cache_dir(), "updates.json"))
    if stale(cache, time.time()):
        spawn_refresh()
    cached = cache.get("plugins") if isinstance(cache, dict) else None
    markets = read_json(os.path.join(plugins_dir(), "known_marketplaces.json"))
    # The cache keeps the entry of a marketplace that became a directory until the next refresh.
    have = {key: info for key, info in installed().items() if upstream(key, markets)}
    rows = updates(have, cached if isinstance(cached, dict) else {})
    if rows:
        print(json.dumps({"systemMessage": summary(rows)}))


def check(key: str, markets, fetch, counts: list):
    """The available (value, kind) of one installed plugin; FAILED; or None (nothing to check)."""
    name = key.partition("@")[0]
    source = upstream(key, markets)
    if not source:
        return None  # a directory (or other) marketplace: nothing upstream to compare
    counts[0] += 1
    snap = fetch(repo_url(source), source.get("ref") or "HEAD")
    if snap is None:
        return FAILED
    counts[1] += 1
    try:
        listing = json.loads(snap[1](".claude-plugin/marketplace.json") or "{}")
    except ValueError:
        return None
    entries = listing.get("plugins") if isinstance(listing, dict) else None
    entry = next((p for p in entries if isinstance(p, dict) and p.get("name") == name), None) if isinstance(entries, list) else None
    return available(entry, snap, fetch) if entry else None


def tidy(root: str, named) -> None:
    """Packs each cached repo with over MAX_PACKS packs again, and removes the ones whose folder is not in
    `named` (None: removes none). Runs after the last read: gc drops every commit but the last one fetched."""
    if not os.path.isdir(root):
        return
    for entry in list(os.scandir(root)):
        if not entry.is_dir(follow_symlinks=False) or not REPO_DIR.match(entry.name):
            continue
        try:
            # "." as the git dir: the folder itself is the bare repo, never one above it or in $GIT_DIR.
            if git(entry.path, "rev-parse", "--is-bare-repository", "--git-dir").split() != ["true", "."]:
                continue
            if named is not None and entry.name not in named:
                shutil.rmtree(entry.path)
            elif len(glob.glob(os.path.join(glob.escape(entry.path), "objects", "pack", "*.pack"))) > MAX_PACKS:
                git(entry.path, "gc", "--prune=now", "-q")
        except (OSError, subprocess.SubprocessError) as err:
            print(f"update-check: {entry.name}: {err}", file=sys.stderr)


def write_atomic(path: str, data) -> None:
    with tempfile.NamedTemporaryFile("w", dir=os.path.dirname(path), delete=False, encoding="utf-8") as tmp:
        try:
            json.dump(data, tmp)
        except BaseException:
            tmp.close()
            os.unlink(tmp.name)
            raise
    os.replace(tmp.name, path)


def refresh(fetch=None, now=None) -> int:
    root = cache_dir()
    os.makedirs(root, exist_ok=True)
    with open(os.path.join(root, "updates.lock"), "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 0  # another refresh runs; the kernel drops its lock if it dies
        fetch = fetch or git_fetcher(os.path.join(root, "updates"))
        old = read_json(os.path.join(root, "updates.json"))
        old = old if isinstance(old, dict) else {}
        old_plugins = old.get("plugins") if isinstance(old.get("plugins"), dict) else {}
        markets = read_json(os.path.join(plugins_dir(), "known_marketplaces.json")) or {}
        plugins, tried, fetched = {}, 0, 0
        counts = [0, 0]  # marketplace fetches tried, fetched
        have, urls = installed(), set()

        def noted(url, ref="HEAD"):
            urls.add(url)
            return fetch(url, ref)

        for key in have:
            try:
                result = check(key, markets, noted, counts)
            except Exception as err:  # noqa: BLE001 - a malformed item is skipped, the refresh goes on
                print(f"update-check: {key}: {err!r}", file=sys.stderr)
                continue
            if result is FAILED:
                if key in old_plugins:
                    plugins[key] = old_plugins[key]
            elif result:
                plugins[key] = {"available": result[0], "kind": result[1]}
        tried, fetched = counts
        checked = old.get("checkedAt", 0) if tried and not fetched else int(now if now is not None else time.time())
        write_atomic(os.path.join(root, "updates.json"), {"checkedAt": checked, "plugins": plugins})
        # A failed read or fetch hides the plugin repos a marketplace names: then no repo is removed.
        known = [repo_url(m.get("source")) for m in markets.values() if isinstance(m, dict)] if isinstance(markets, dict) else []
        whole = have and known and tried == fetched
        tidy(os.path.join(root, "updates"), {repo_dir(url) for url in (*urls, *filter(None, known))} if whole else None)
    return 0


def main() -> int:
    try:
        mode = sys.argv[1] if len(sys.argv) > 1 else ""
        if mode == "show":
            show()
        elif mode == "refresh":
            return refresh()
    except Exception as err:  # noqa: BLE001 - never fail the hook
        print(f"update-check: {err}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
