#!/usr/bin/env python3
# claude-deck key filter: starts Claude Code with its stdin on a pty and turns
# some keys into the chords deck's prompt selection hangs on, while a selection
# shows (the flag file says so: absent or "off" nothing, "0" the feature on and
# no selection, "empty" an empty native prompt, "1" a selection shows). Claude Code gives a mod no hook for a key
# that makes no edit, and Ctrl+C is its own; this works over any terminal.
# Only stdin goes through here: Claude's stdout and stderr stay the real
# terminal, so its size and SIGWINCH come from it directly. With
# CLAUDE_DECK_HOLD=1 (deck's Frame hold setting) the output passes through here too, and waits while deck's hold file
# says so. CLAUDE_DECK_KEYS=off: no key is turned. This process keeps
# the launch wrapper's pid; Claude runs as its child, and
# <session-settings dir>/<child pid>.json links to the wrapper's file for the
# session's life. Any fault before Claude starts: the real claude runs stock.
# Usage: key-filter.py <flagfile> <session-settings-file-or-empty> <claude> [args...]
# Version: 9
# Last Changed: 2026-12-18 UTC
from __future__ import annotations

import fcntl
import os
import re
import select
import signal
import sys
import termios
import time

ESC = b'\x1b'
PASTE_START = ESC + b'[200~'
PASTE_END = ESC + b'[201~'
SEL = ('1',)
DRAFT = ('0', '1')
ANY = (*DRAFT, 'empty')
CTRL_C = (b'\x03', ESC + b'[99;5u')
DROP_CTRL_C = os.environ.get('CLAUDE_DECK_CTRLC') == 'drop'
KEYS_OFF = os.environ.get('CLAUDE_DECK_KEYS') == 'off'

# The key (legacy and CSI-u forms), the flag states it is turned in, and
# what it sends then (meta keys in their legacy form, ESC <char>). It mirrors
# select.tsx ACTIONS / keybindings.ts TEXT_KEYS: meta+c copy, meta+x cut,
# meta+j / meta+k collapse, meta+z deselect, meta+e after a move, meta+i /
# meta+s a line up / down, Ctrl+Z undo (Ctrl+_). ESC alone is the Escape key once HOLD passes with
# no byte after it.
TABLE = {
    **dict.fromkeys(CTRL_C, (SEL, ESC + b'c')),
    b'\x18': (SEL, ESC + b'x'),
    ESC + b'[120;5u': (SEL, ESC + b'x'),
    ESC + b'[D': (SEL, ESC + b'j'),
    ESC + b'OD': (SEL, ESC + b'j'),
    ESC + b'[C': (SEL, ESC + b'k'),
    ESC + b'OC': (SEL, ESC + b'k'),
    ESC: (SEL, ESC + b'z'),
    ESC + b'[27u': (SEL, ESC + b'z'),
    **{key: (SEL, key + ESC + b'e') for key in (
        ESC + b'[H', ESC + b'OH', ESC + b'[1~', ESC + b'[7~',
        ESC + b'[F', ESC + b'OF', ESC + b'[4~', ESC + b'[8~',
        ESC + b'[A', ESC + b'OA', ESC + b'[B', ESC + b'OB')},
    ESC + b'[1;2A': (DRAFT, ESC + b'i'),
    ESC + b'[1;2B': (DRAFT, ESC + b's'),
    ESC + b'[3~': (SEL, b'\x7f'),
    # Claude Code suspends on Ctrl+Z before any key binding runs, so a ctrl+z chat:undo
    # binding never fires: Ctrl+Z sends Ctrl+_, the engine's default chat:undo key.
    b'\x1a': (ANY, b'\x1f'),
    ESC + b'[122;5u': (ANY, b'\x1f'),
}
# Longest first, so a key never matches as the start of a longer one.
KEYS = sorted((key for key in TABLE if key != ESC), key=len, reverse=True)
# An escape sequence cut off at the end of a read: held up to HOLD seconds for the rest.
INCOMPLETE = re.compile(rb'\x1b(\[[0-9;]*|O)?')
HOLD = 0.03
# Passed on to the child; blocked until the handlers that pass them are in.
FORWARDED = (signal.SIGTERM, signal.SIGHUP, signal.SIGINT)
# The output hold: with CLAUDE_DECK_HOLD=1 Claude's output passes through here too. While the
# file <flagfile>.hold exists, the output waits; once it is gone, the next finished frame (or
# HOLD_TAIL_S) sends all of it as 1 frame. HOLD_MAX_S caps a wait, so a fault shows late, never not at all.
BSU = ESC + b'[?2026h'
ESU = ESC + b'[?2026l'
HOLD_TAIL_S = 0.06
HOLD_MAX_S = 0.4
HOLD_POLL_S = 0.005


def write_all(fd: int, data: bytes) -> None:
    while data:
        try:
            data = data[os.write(fd, data):]
        except BlockingIOError:
            select.select([], [fd], [], 1.0)
        except OSError:
            return


def one_frame(data: bytes) -> bytes:
    """The frames in data as 1: only the first frame start and the last frame end stay."""
    first, last = data.find(BSU), data.rfind(ESU)
    if first < 0 or last <= first:
        return data
    inner = data[first + len(BSU):last].replace(BSU, b'').replace(ESU, b'')
    return data[:first + len(BSU)] + inner + data[last:]


class Holder:
    """Passes Claude's output, or keeps it while the hold file says so."""

    def __init__(self, path: str, now=time.monotonic):
        self.path, self.now = path, now
        self.held = b''
        self.since = 0.0   # when this wait started
        self.gone = None   # when the hold file was seen gone during a wait

    def on(self) -> bool:
        """The hold file says "1" and is under 1 s old: a file a dead session left holds nothing."""
        try:
            if time.time() - os.stat(self.path).st_mtime > 1.0:
                return False
            with open(self.path, 'rb') as f:
                return f.read(1) == b'1'
        except OSError:
            return False

    def feed(self, data: bytes) -> bytes:
        if not self.held and not self.on():
            return data
        if not self.held:
            self.since, self.gone = self.now(), None
        self.held += data
        return self.poll(ESU in data)

    def poll(self, frame_end: bool = False) -> bytes:
        if not self.held:
            return b''
        now = self.now()
        if self.gone is None and not self.on():
            self.gone = now
            frame_end = False  # this frame may predate the removal: wait for the next one
        if now - self.since >= HOLD_MAX_S or (self.gone is not None and (frame_end or now - self.gone >= HOLD_TAIL_S)):
            out, self.held = one_frame(self.held), b''
            return out
        return b''


def copy_size(src: int, dst: int) -> None:
    try:
        fcntl.ioctl(dst, termios.TIOCSWINSZ, fcntl.ioctl(src, termios.TIOCGWINSZ, b'\0' * 8))
    except OSError:
        pass


def read_flag(path: str) -> str:
    """The flag file's state; a missing or unreadable file is "off"."""
    try:
        with open(path, encoding='ascii', errors='replace') as f:
            return f.read().strip()
    except OSError:
        return 'off'


class Translator:
    """Turns the keys of TABLE in each read from the terminal; a bracketed paste passes unchanged.
    An escape sequence cut off at a read's end is held (`pending`) and joined with the next
    read; flush() gives it when no read came within HOLD. A paste is never held."""

    def __init__(self, flag):
        self.flag = flag
        self.paste = False
        self.pending = b''
        self.closer = 0

    def feed(self, data: bytes) -> bytes:
        data, self.pending = self.pending + data, b''
        out, i = bytearray(), 0
        while i < len(data):
            if self.paste:
                # A paste passes at once, with no hold: `closer` counts the end marker's bytes
                # matched so far, across reads.
                if self.closer:
                    need = PASTE_END[self.closer:]
                    piece = data[i:i + len(need)]
                    if need.startswith(piece):
                        out += piece
                        i += len(piece)
                        self.closer += len(piece)
                        if self.closer == len(PASTE_END):
                            self.paste, self.closer = False, 0
                        continue
                    self.closer = 0
                end = data.find(PASTE_END, i)
                if end < 0:
                    self.closer = next((n for n in range(len(PASTE_END) - 1, 0, -1) if data.endswith(PASTE_END[:n], i)), 0)
                    out += data[i:]
                    break
                out += data[i:end + len(PASTE_END)]
                i, self.paste = end + len(PASTE_END), False
                continue
            if data.startswith(PASTE_START, i):
                out += PASTE_START
                i += len(PASTE_START)
                self.paste = True
                continue
            key = next((one for one in KEYS if data.startswith(one, i)), None)
            if key is not None:
                out += self.key(key)
                i += len(key)
            elif INCOMPLETE.fullmatch(data, i):
                self.pending = data[i:]
                break
            elif data[i] == 0x1b and i + 1 < len(data) and data[i + 1] != 0x1b:
                # An ESC no key starts takes its next byte along: Alt+Ctrl+C stays itself.
                out += data[i:i + 2]
                i += 2
            else:
                out.append(data[i])
                i += 1
        return bytes(out)

    def flush(self) -> bytes:
        """The held bytes as complete: a lone ESC is the Escape key, anything else passes."""
        held, self.pending = self.pending, b''
        return self.key(ESC) if held == ESC and not self.paste else held

    def key(self, key: bytes) -> bytes:
        states, sent = TABLE[key]
        if self.flag() in states:
            return sent
        return b'' if DROP_CTRL_C and key in CTRL_C else key


def set_raw(fd: int) -> None:
    """Raw input as Claude Code's own raw mode sets it; output processing stays, as Claude's
    stdout is this same terminal and counts on it."""
    mode = termios.tcgetattr(fd)
    mode[0] &= ~(termios.BRKINT | termios.ICRNL | termios.INPCK | termios.ISTRIP | termios.IXON)
    mode[2] |= termios.CS8
    mode[3] &= ~(termios.ECHO | termios.ICANON | termios.IEXTEN | termios.ISIG)
    mode[6][termios.VMIN] = 1
    mode[6][termios.VTIME] = 0
    termios.tcsetattr(fd, termios.TCSAFLUSH, mode)


def reap(pid: int, saved) -> int | None:
    """The child's exit code (a signal death: 128 + its number), None while it runs. A stopped
    child (Ctrl+Z) stops this process too, the terminal restored, so the shell gets it back."""
    while True:
        try:
            got, status = os.waitpid(pid, os.WNOHANG | os.WUNTRACED)
        except ChildProcessError:
            return 1
        if got == 0:
            return None
        if os.WIFSTOPPED(status):
            termios.tcsetattr(0, termios.TCSADRAIN, saved)
            os.kill(os.getpid(), signal.SIGSTOP)
            set_raw(0)
            os.kill(pid, signal.SIGCONT)
            continue
        return 128 + os.WTERMSIG(status) if os.WIFSIGNALED(status) else os.WEXITSTATUS(status)


def follow_cwd(pid: int) -> None:
    # Terminal apps show the foreground process's folder, not its child's.
    try:
        target = os.readlink(f'/proc/{pid}/cwd')
        if target != os.getcwd() and os.path.isdir(target):
            os.chdir(target)
    except OSError:
        return


def drain(master: int, holder: Holder) -> None:
    """Sends what the exited child left in the pty and in the hold: its last frame resets the terminal."""
    while True:
        try:
            got = os.read(master, 65536)
        except OSError:  # nothing left, or the pty closed
            break
        if not got:
            break
        holder.held += got
    write_all(1, holder.held)
    holder.held = b''


def pump(pid: int, master: int, wake: int, saved, flag_path: str, hold: bool = False) -> int:
    """Copies the terminal's keys to the child's pty, turned, until the child exits; the pty's
    echo is read and dropped."""
    translator = Translator(lambda: read_flag(flag_path))
    holder = Holder(flag_path + '.hold') if hold else None
    out = b''
    tty_open = master_open = True
    deadline = None  # when the held bytes count as complete
    last_cwd_check = float('-inf')
    while True:
        code = reap(pid, saved)
        if code is not None:
            if holder:
                drain(master, holder)
            return code
        now = time.monotonic()
        if now - last_cwd_check >= 1.0:
            last_cwd_check = now
            follow_cwd(pid)
        reads = [wake] + ([0] if tty_open else []) + ([master] if master_open else [])
        timeout = 1.0 if deadline is None else max(0.0, deadline - time.monotonic())
        if holder and holder.held:
            timeout = min(timeout, HOLD_POLL_S)
        readable, writable, _ = select.select(reads, [master] if out and master_open else [], [], timeout)
        if wake in readable:
            while True:
                try:
                    if not os.read(wake, 512):
                        break
                except BlockingIOError:
                    break
            if holder:
                # A resize: the pty takes the terminal's size, then Claude reads it.
                copy_size(1, master)
                try:
                    os.kill(pid, signal.SIGWINCH)
                except OSError:
                    pass
        if 0 in readable:
            try:
                data = os.read(0, 4096)
            except OSError:
                data = b''
            if data:
                out += data if KEYS_OFF else translator.feed(data)
            else:
                tty_open = False
        if not translator.pending:
            deadline = None
        elif deadline is None or 0 in readable:
            deadline = time.monotonic() + HOLD
        elif time.monotonic() >= deadline:
            out += translator.flush()
            deadline = None
        if master in readable:
            try:
                got = os.read(master, 65536)
                if holder:
                    write_all(1, holder.feed(got))
            except BlockingIOError:
                pass
            except OSError:
                master_open = False
        elif holder and holder.held:
            write_all(1, holder.poll())
        if master in writable:
            try:
                out = out[os.write(master, out):]
            except BlockingIOError:
                pass
            except OSError:
                out, master_open = b'', False


def run(flag_path: str, session: str, real: str, args: list) -> int:
    # A signal before the handlers are in waits, so none ends this process with the terminal raw.
    signal.pthread_sigmask(signal.SIG_BLOCK, FORWARDED)
    saved = None
    try:
        saved = termios.tcgetattr(0)
        hold = os.environ.get('CLAUDE_DECK_HOLD') == '1' and os.isatty(1)
        master, slave = os.openpty()
        if hold:
            copy_size(1, slave)
        termios.tcsetattr(slave, termios.TCSANOW, saved)
        sync_r, sync_w = os.pipe()
        wake_r, wake_w = os.pipe()
        for fd in (master, wake_r, wake_w):
            os.set_blocking(fd, False)
        signal.signal(signal.SIGCHLD, lambda *_: None)
        if hold:
            signal.signal(signal.SIGWINCH, lambda *_: None)
        signal.set_wakeup_fd(wake_w)
        set_raw(0)
        pid = os.fork()
    except (OSError, termios.error):
        if saved is not None:
            try:
                termios.tcsetattr(0, termios.TCSAFLUSH, saved)
            except termios.error:
                pass
        signal.pthread_sigmask(signal.SIG_UNBLOCK, FORWARDED)
        os.execv(real, [real, *args])
    if pid == 0:
        try:
            os.close(sync_w)
            os.dup2(slave, 0)
            if hold:
                os.dup2(slave, 1)
                os.dup2(slave, 2)
            # exec keeps the mask: Claude gets these signals as usual.
            signal.pthread_sigmask(signal.SIG_UNBLOCK, FORWARDED)
            # The parent links the session file under this pid first; its death starts nothing.
            if os.read(sync_r, 1) == b'1':
                os.execv(real, [real, *args])
        finally:
            os._exit(127)
    link = None
    try:
        os.close(slave)
        os.close(sync_r)
        if session and os.path.isfile(session):
            link = os.path.join(os.path.dirname(session), f'{pid}.json')
            try:
                # A dead session's file under this pid is stale: the link takes its place.
                os.symlink(os.path.basename(session), link + '.new')
                os.replace(link + '.new', link)
            except OSError:
                link = None

        def forward(signum, _frame):
            try:
                os.kill(pid, signum)
            except OSError:
                pass

        for signum in FORWARDED:
            signal.signal(signum, forward)
        signal.pthread_sigmask(signal.SIG_UNBLOCK, FORWARDED)
        try:
            os.write(sync_w, b'1')
        except OSError:
            pass  # the child died first (a signal passed on): pump reaps its status
        os.close(sync_w)
        return pump(pid, master, wake_r, saved, flag_path, hold)
    finally:
        try:
            termios.tcsetattr(0, termios.TCSAFLUSH, saved)
        except termios.error:
            pass
        for path in (flag_path, flag_path + '.hold', link):
            try:
                if path:
                    os.unlink(path)
            except OSError:
                pass


def main(argv: list) -> int:
    if len(argv) < 4:
        print('usage: key-filter.py <flagfile> <session-settings-file-or-empty> <claude> [args...]', file=sys.stderr)
        return 2
    return run(argv[1], argv[2], argv[3], argv[4:])


if __name__ == '__main__':
    sys.exit(main(sys.argv))
