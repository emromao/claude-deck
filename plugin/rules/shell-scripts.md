---
paths:
  - "**/*.{sh,bash}"
---

# Shell script rules

Each rule carries its reason. General rules: `deck-coding.md` beside this file.

## When and how

- Use shell for glue. Past about 100 lines, or if you need data structures, use the project's other language. Shell bugs grow faster than its lines.
- Keep existing shebangs. For new scripts: `#!/usr/bin/env bash`, or `#!/bin/sh` with POSIX syntax only when it must run without bash. The shebang decides which rules below apply.
- Start a new bash script with `set -euo pipefail`, and check commands whose failure matters (`cmd || exit 1`, `if ! cmd; then`). `set -e` does not fire inside an `if`, `while`, `&&` or `||` test, or in a function called from one.
- Do not change `IFS` for the whole script. It changes every line’s word splitting; quote instead.
- Add `main`, `usage` and a cleanup trap only when the script needs them: `main` when it has functions, `usage` when it takes options, a trap when it leaves state to undo. A 10-line hook needs none.

## Every line

- Quote every expansion: `"$var"`, `"$(cmd)"`, `"${arr[@]}"`. An unquoted expansion splits on spaces and expands globs.
- `rm -rf -- "${dir:?}/name"`: `${var:?}` on every variable in a destructive path. An empty variable turns `"$dir/"` into `/`.
- `cd dir || exit 1`. A failed `cd` runs the rest in the wrong directory.
- `local x; x=$(cmd)`, never `local x=$(cmd)`. `local` returns 0 and hides the exit code of `cmd`.
- Check optional tools with `command -v tool >/dev/null` and name it in the error. `which` differs per system.
- `printf '%s\n' "$var"` for data, not `echo`. `echo` mangles a leading `-` and backslashes.
- Put `--` before path arguments (`rm -- "$f"`). A name starting with `-` reads as an option.
- Temp files: `tmp=$(mktemp -d)` and `trap 'rm -rf -- "${tmp:?}"' EXIT`. A fixed name in /tmp races and stays behind.
- Loop over a glob or `"$@"`, never over `$(ls)` or `$(find ...)`. Command output splits on spaces in names.
- Bash: `[[ ]]` over `[ ]`, and an array for an argument list. `[[ ]]` does not split words; an array keeps each argument whole.
- Errors go to stderr (`>&2`) with a non-zero exit. Callers read stdout as data.
- Run `shellcheck` if installed; a disable comment states its reason. It finds most of the bugs above.
