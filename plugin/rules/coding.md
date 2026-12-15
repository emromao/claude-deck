---
paths:
  - "**/*.{py,sh,bash,js,jsx,mjs,cjs,ts,tsx,mts,cts,go,rs,java,kt,rb,php,c,h,cpp,cs,swift,yml,yaml}"
---

# Coding rules (any source file)

Each rule carries its reason. Shell scripts also get `deck-shell-scripts.md` beside this file.

## Scope

- Make the smallest complete change: no abstraction, option, config or "for later" code nobody asked for. Extra lines need reading and can break.
- Finish every part the change reaches: callers, tests, fixtures, config. A half-changed interface breaks at run time.
- Follow file and project style, layout and conventions. Consistency beats a locally better style.
- Reuse project helpers and patterns, then the standard library, then an installed dependency; never add a dependency for a few lines. Each dependency is code you now maintain.
- Comment only the why the code cannot show, in one line, and change or delete it with its code. A comment that repeats the code goes stale.
- Put the unit in a name or its comment (`timeout_s`, `size_mb`). A bare number invites a 1000x error.
- Mark a known limit you leave in with `shortcut: <the limit>, <when to upgrade>`. The next reader finds it with grep.
- New non-trivial logic (a branch, a loop, a parser, money, security, a new script) leaves one small test or an assert-based self-check. Unchecked logic is unfinished.

## Never cut

- Validate data from outside the program (arguments, environment, files, network replies) for type, range and size before use. Outside data is untrusted.
- Never put a secret on a command line or in a log: any local user can read process arguments. Pass it by stdin, a pipe, or the consuming process’s environment.
- Never put a secret in the code or the repo. A committed secret leaks with every clone.
- Write a file that must survive a crash to a temp file in the same directory, then rename it over the target (`os.replace`, `fs.renameSync`). A mid-write crash preserves the old file.
- Time out every network call and subprocess; dead peers otherwise hang the program.
- Catch only the errors you can handle; log or re-raise the rest. A swallowed error hides data loss.
- Errors and logs go to stderr, results to stdout; a service logs there too and lets its service manager collect them. Callers and pipes read stdout as data.
- Continue after log write failures. Logging must not cause the outage it reports.
- Exit 0 on success, non-zero on failure. Callers decide by the exit code.
- Retry only an error a retry can fix, with a limit and a growing delay; cap parallel requests. An unbounded retry or fan-out overloads the peer.

## Python

- `subprocess.run([...], check=True, timeout=...)` with an argument list; no `shell=True` with a variable part. A shell string turns data into commands.
- No bare `except:` and no `except Exception: pass`. A bare except also catches Ctrl+C and `SystemExit`; a `pass` hides the error.
- `yaml.safe_load` on a file you did not write. An unsafe loader builds any Python object the file names.
- `open(..., encoding="utf-8")` for text, inside `with`. The default encoding differs per platform.

## TypeScript / JavaScript

- Keep `strict` on; type outside data as `unknown`, not `any`, and narrow it before use. `any` turns the type check off.
- Await, return or `.catch()` every promise. A floating promise loses its error.
- `fetch(url, { signal: AbortSignal.timeout(ms) })`. A plain `fetch` waits minutes or longer.
