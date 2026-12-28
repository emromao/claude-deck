# Version: 2
# Last Changed: 2026-12-24 UTC
# A shared index of the local transcripts: each line is parsed once, by every extractor, and the
# events they found stay in <home>/claude-deck/transcript-index/index.db, so a scan reads only the
# bytes added since the last one. Stdlib only, no network.
# `transcript_index.py errors` is the read of the health tab's Errors card.
from __future__ import annotations

import argparse
import contextlib
import json
import os
import re
import sqlite3
import sys
import time

from _transcripts import claude_dir
from script_events import script_events

# Raise it when any extractor's result changes for a line already read (script_events: also through
# MIN_CHARS, code_only, normalize or suggest_owner.typed_skill): the index is then rebuilt.
VERSION = 2
ERROR_MARKS = (b'"is_error":true', b'"isApiErrorMessage":true', b'"subtype":"api_error"')


def error_events(line: bytes):
    # A line that can hold an error; its position only. Each alternative of ERROR_GREP
    # (hooks/health-tab.ts) holds one of these marks, and print_errors still judges the line.
    if any(mark in line for mark in ERROR_MARKS):
        yield "error", None


# Each takes one line (bytes) and yields (kind, data), data as JSON. Test the bytes before json.loads.
EXTRACTORS = [script_events, error_events]
LOCK_WAIT_S = 60


def db_path(home: str) -> str:
    return os.path.join(home, "claude-deck", "transcript-index", "index.db")


def connect(path: str) -> sqlite3.Connection:
    folder = os.path.dirname(path)
    os.makedirs(folder, mode=0o700, exist_ok=True)
    os.chmod(folder, 0o700)
    # Created here, not by sqlite: its -wal and -shm files take the mode of the db file.
    os.close(os.open(path, os.O_RDWR | os.O_CREAT, 0o600))
    return sqlite3.connect(path, timeout=LOCK_WAIT_S, isolation_level=None)


def prepare(db: sqlite3.Connection) -> None:
    # WAL with NORMAL: a commit per transcript costs no fsync, and a crash loses whole commits only.
    # The switch of a new db to WAL fails at once, without LOCK_WAIT_S, while another process makes it.
    give_up = time.monotonic() + LOCK_WAIT_S
    while True:
        try:
            db.execute("PRAGMA journal_mode = WAL")
            break
        except sqlite3.OperationalError as e:
            if "locked" not in str(e) or time.monotonic() > give_up:
                raise
            time.sleep(0.05)
    db.execute("PRAGMA synchronous = NORMAL")
    if db.execute("PRAGMA user_version").fetchone()[0] == VERSION:
        return
    with db:
        db.execute("BEGIN IMMEDIATE")
        if db.execute("PRAGMA user_version").fetchone()[0] == VERSION:
            return  # another process rebuilt it while this one waited
        db.execute("DROP TABLE IF EXISTS files")
        db.execute("DROP TABLE IF EXISTS events")
        db.execute("CREATE TABLE files (path TEXT PRIMARY KEY, inode INTEGER, size INTEGER, offset INTEGER)")
        db.execute("CREATE TABLE events (path TEXT, pos INTEGER, kind TEXT, data TEXT)")
        db.execute("CREATE INDEX events_path_pos ON events (path, pos)")
        db.execute(f"PRAGMA user_version = {VERSION}")


def with_index(home: str, work):
    # work(db) on the open index. A corrupt db is deleted and work runs once more on a new one.
    path = db_path(home)
    for last in (False, True):
        try:
            with contextlib.closing(connect(path)) as db:
                prepare(db)
                return work(db)
        except sqlite3.DatabaseError as e:
            if last or "locked" in str(e):
                raise
            print(f"transcript_index: {path}: {e}; rebuilding it", file=sys.stderr)
        for end in ("", "-wal", "-shm", "-journal"):
            with contextlib.suppress(FileNotFoundError):
                os.unlink(path + end)


def stored(db: sqlite3.Connection, path: str):
    return db.execute("SELECT inode, size, offset FROM files WHERE path = ?", (path,)).fetchone()


def update(db: sqlite3.Connection, paths) -> None:
    for path in paths:
        try:
            st = os.stat(path)
            row = stored(db, path)
            if row is None or row[:2] != (st.st_ino, st.st_size):
                read_new(db, path)
        except OSError:
            continue  # gone or unreadable


def read_new(db: sqlite3.Connection, path: str) -> None:
    # One transaction, the files row read inside it: two updaters cannot add an event twice.
    with open(path, "rb") as f, db:
        db.execute("BEGIN IMMEDIATE")
        st = os.fstat(f.fileno())
        inode, _, offset = stored(db, path) or (None, 0, 0)
        if inode != st.st_ino or st.st_size < offset:
            offset = 0
        elif offset:
            f.seek(offset - 1)
            if f.read(1) != b"\n":
                offset = 0  # rewritten in place
        if not offset:
            db.execute("DELETE FROM events WHERE path = ?", (path,))
        f.seek(offset)
        for line in f:
            if not line.endswith(b"\n"):
                break  # still being written: read when it is complete
            db.executemany("INSERT INTO events VALUES (?, ?, ?, ?)", [
                (path, offset, kind, json.dumps(data, separators=(",", ":")))
                for extract in EXTRACTORS
                for kind, data in extract(line)
            ])
            offset += len(line)
        # The file can grow while it is read, past the size of the fstat.
        db.execute("INSERT OR REPLACE INTO files VALUES (?, ?, ?, ?)", (path, st.st_ino, max(st.st_size, offset), offset))


def prune(db: sqlite3.Connection) -> None:
    # No fact outlives its transcript.
    gone = [(path,) for (path,) in db.execute("SELECT path FROM files") if not os.path.exists(path)]
    if gone:
        with db:
            db.execute("BEGIN IMMEDIATE")
            db.executemany("DELETE FROM events WHERE path = ?", gone)
            db.executemany("DELETE FROM files WHERE path = ?", gone)


def events(db: sqlite3.Connection, path: str):
    # (pos, kind, data) in row order; the events of one line in the order they were found.
    for pos, kind, data in db.execute("SELECT pos, kind, data FROM events WHERE path = ? ORDER BY pos, rowid", (path,)):
        yield pos, kind, json.loads(data)


# health-tab.ts TOOL_LINE: a piece that is a failed tool result, and its text.
TOOL_PIECE = re.compile(r'"(?:content|text)":"(.*)(?:"|"\}\]),"is_error":true')


def counts(piece: str, kinds: re.Pattern) -> bool:
    if piece in ('"subtype":"api_error"', '"isApiErrorMessage":true'):
        return True
    tool = TOOL_PIECE.fullmatch(piece)
    if tool is None:
        return False
    try:
        return kinds.search(json.loads(f'"{tool[1]}"')) is not None
    except ValueError:
        return False


def print_errors(db: sqlite3.Connection, args, out) -> None:
    # What `grep -h -E lines | grep -no -E pieces` prints for these files, less the lines that hold no
    # error of a kind: those are most of the failed tool results, and the card counts none of them.
    lines, pieces, kinds = re.compile(args.lines), re.compile(args.pieces), re.compile(args.kinds, re.ASCII)
    prune(db)
    update(db, args.paths)
    n = 0
    for path in args.paths:
        found = db.execute("SELECT pos FROM events WHERE path = ? AND kind = 'error' ORDER BY pos", (path,)).fetchall()
        if not found:
            continue
        with contextlib.suppress(FileNotFoundError), open(path, "rb") as f:
            for (pos,) in found:
                f.seek(pos)
                line = f.readline().decode("utf-8", "replace")
                if not lines.search(line):
                    continue
                got = [m.group() for m in pieces.finditer(line)]
                if any(counts(piece, kinds) for piece in got):
                    n += 1
                    out.writelines(f"{n}:{piece}\n".encode("utf-8") for piece in got)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="The shared index of the local transcripts.")
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("errors", help="index these transcripts, then print the pieces of their error lines")
    p.add_argument("--home", default=claude_dir(), help="the Claude config dir (default: $CLAUDE_CONFIG_DIR or ~/.claude)")
    p.add_argument("lines", help="the pattern of a line with an error (ERROR_GREP)")
    p.add_argument("pieces", help="the pattern of the pieces to print (pieceGrep)")
    p.add_argument("kinds", help="the pattern of a failed tool result's text that counts (ERROR_KINDS)")
    p.add_argument("paths", nargs="+")
    args = parser.parse_args(argv)
    try:
        with_index(args.home, lambda db: print_errors(db, args, sys.stdout.buffer))
    except (OSError, sqlite3.Error) as e:
        print(f"transcript_index: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
