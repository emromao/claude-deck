"""The git calls in a Bash command, for the hooks that judge a call by its verb.

A here-doc body and a quoted string are data: a report or a message that names `git reset`
runs no git. A string still counts where a shell runs it: the argument of `-c` or of a flag
bundle with c (`bash -lc '…'`) or `eval`, and a string outside single quotes with `$(` or a
backtick. A here-doc body counts on a line that names a shell, `eval` or `source`
(`bash <<EOF`, `cat <<EOF | sh`), and when its delimiter is unquoted and the body holds `$(`
or a backtick. Not a shell parser: an unbalanced quote falls back to the raw text, where
every word after a `git` counts. Standard library only.
"""
# Version: 3
# Last Changed: 2026-12-14 UTC

import os
import re
import shlex

# global options that take the next word as their value; every other `-…`/`--…` word stands
# alone (`--no-pager`, `--git-dir=…`, `--work-tree=…`). The same list as bash-guard.ts's GIT_GLOBAL_VALUE.
OPTIONS_WITH_VALUE = frozenset(("-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path",
                                "--config-env", "--super-prefix"))
# `git` alone or as the last part of a path (`/usr/bin/git`, `./git`), never `.git` or `my-git`.
GIT = re.compile(r"(?:[\w.-]*/)*git")
# The raw-text form of GIT, for the fallback: a quote may stick to the word.
RAW_GIT = re.compile(r"(?<![\w.-])[\"']?(?:[\w.-]*/)*git[\"']?(?![\w-])")
# The body is group 3; the delimiter line ends the match. `(?<!<)` skips a `<<<` here-string.
HEREDOC = re.compile(r"(?<!<)<<-?[ \t]*(['\"]?)([\w.-]+)\1[^\n]*\n(.*?)^[ \t]*\2[ \t]*$", re.DOTALL | re.MULTILINE)
SHELL = re.compile(r"(?<![\w.-])(?:[\w.-]*/)*(?:(?:ba|da|k|z|s)?sh|eval|source)(?![\w.-])")
EXPANDS = ("$(", "`")
SHELLS = ("bash", "sh", "dash", "zsh", "ksh")
COMMAND_FLAG = re.compile(r"-[A-Za-z]*c[A-Za-z]*")
# Strip literal fd duplications before shlex loses adjacency ("2 >&1" keeps the argument 2).
FD_REDIRECT = re.compile(r"""'[^']*'|"(?:\\.|[^"\\])*"|\\.|(?P<fd>(?:(?<![^\s();|&])\d+)?[<>]&[ \t]*(?:\d+|-)(?=$|[\s();|&<>]))""")


def _drop_bodies(command):
    def drop(m):
        line = command[command.rfind("\n", 0, m.start()) + 1:m.start(3)]
        body = m.group(3)
        if SHELL.search(line) or (not m.group(1) and any(e in body for e in EXPANDS)):
            return m.group(0)
        return command[m.start():m.start(3)] + command[m.end(3):m.end()]
    return HEREDOC.sub(drop, command)


def _words(text):
    text = FD_REDIRECT.sub(lambda m: " " if m.group("fd") else m.group(), text)
    lex = shlex.shlex(text, posix=True, punctuation_chars=True)
    lex.whitespace_split = True  # with punctuation_chars: split on blanks and on ();<>|&
    lex.whitespace += "`"
    lex.commenters = ""  # a `#` inside a word starts no comment in a shell
    return list(lex)


def _call(args, cd=None):
    """(verb, the words after it, the global option words before it, cd) of one git call's words."""
    i = 0
    while i < len(args) and args[i].startswith("-"):
        i += 2 if args[i] in OPTIONS_WITH_VALUE else 1
    return (args[i], args[i + 1:], args[:i], cd) if i < len(args) else None


def _sep(word):
    """True for a shell operator word that ends a command (`;`, `&&`, `|`, `(`, `);` ...)."""
    return word not in (">&", "<&") and bool(word) and set(word) <= set("();<>|&") and bool(set(word) & set(";|&()"))


def calls(command):
    """[(verb, words after the verb)] of each git call in `command`, in order."""
    return [(verb, after) for verb, after, _, _ in located(command)]


def located(command, outer=True, cwd=None):
    """[(verb, words after the verb, global option words, cd)] of each git call in `command`:
    `cd` is the absolute path of a `cd /path &&` that the call follows in one `&&` chain with only
    git calls between (`( cd /x && git init && git add . )`), else None. A command of several
    lines gets no cd: a newline is a `;` this lexer does not see. Unbalanced quotes give None
    for the option words too: nothing is known of them. With a session cwd, report the last cd
    in the current subshell instead."""
    text = _drop_bodies(command) if outer else command  # an inner word's bodies were judged once
    try:
        words = _words(text)
    except ValueError:  # an unbalanced quote
        raw = ([t.strip("\"'") for t in command[m.end():].split()] for m in RAW_GIT.finditer(command))
        return [(verb, after, None, None) for verb, after, _, _ in filter(None, map(_call, raw))]
    found = []
    cd = None
    dirs = []
    shell = ""
    for i, word in enumerate(words):
        starts = i == 0 or _sep(words[i - 1])
        if starts:
            shell = word.rsplit("/", 1)[-1]
        if cwd is not None:  # finish-line tracks the session cwd; the checkout gate needs a proven && chain
            for edge in word if _sep(word) else "":
                if edge == "(":
                    dirs.append(cd)
                elif edge == ")" and dirs:
                    cd = dirs.pop()
            if starts and word == "cd" and i + 1 < len(words):
                cd = os.path.join(cd or cwd, words[i + 1])
        elif _sep(word) and word != "&&":
            cd = None  # `;`, `||`, `|` or a subshell edge: the next command may run elsewhere
        elif starts and word == "cd":
            target = words[i + 1] if i + 1 < len(words) else ""
            ok = "\n" not in text and words[i + 2:i + 3] == ["&&"] and target.startswith("/")
            cd = target if ok else None
        elif starts and not GIT.fullmatch(word) and not _sep(word):
            cd = None  # any other command (pushd, an assignment, env) may move or redirect git
        if GIT.fullmatch(word):
            args = []
            for w in words[i + 1:]:
                if _sep(w):
                    break  # the next command
                args.append(w)
            call = _call(args, cd)
            if call:
                found.append(call)
        # shortcut: shlex drops the quote kind, so a word found in single quotes is taken as
        # single-quoted (no expansion); a double-quoted copy of the same word beside it is missed.
        elif (i and (words[i - 1] == "eval" or
                     (shell in SHELLS and COMMAND_FLAG.fullmatch(words[i - 1])) or
                     (shell in ("su", "runuser") and words[i - 1] == "-c"))) or (
                any(e in word for e in EXPANDS) and f"'{word}'" not in text):
            found += located(word, False, (cd or cwd) if cwd is not None else None)  # a word is shorter than its command: the recursion ends
        if (not starts and shell in SHELLS and (word == "--" or not word.startswith(("-", "+")))
                and words[i - 1] not in ("-o", "+o", "-O", "+O")):
            shell = ""  # after the script or command string, shell flags are positional arguments
    return found
