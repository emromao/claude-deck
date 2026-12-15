---
name: make-script
description: "Turn one script suggestion from the deck tools tab into a saved script, or remove an unused one. Argument: the suggestion id, or remove <id>."
disable-model-invocation: true
---

# Make script

The tools tab's **Make** button runs this skill with one suggestion id, `$ARGUMENTS`; its
**Remove** button runs it with `remove <id>`. When `$ARGUMENTS` starts with `remove `, run only
**Remove mode** below; else run steps 1 to 6 in order. `~/.claude` below means
`$CLAUDE_CONFIG_DIR` when that is set.

## Remove mode

`<id>` is the rest of `$ARGUMENTS`: a made script with no use in 30 days.

1. Run `python3 "${CLAUDE_SKILL_DIR}/../claude-audit/script_suggest.py" show <id>`. Exit 2: tell
   the operator `<id>` is no unused script and stop. Exit 0 prints its `unused` entry as JSON:
   `path` (the script), `owner` (as `skill` in step 1), `uses` and `last_used`.
2. Find its instruction line, the one step 4 wrote, by where `path` lies:
   - beside the owner workflow file (`owner` is `workflow:<scriptPath>#<step>`): the lines of
     `<scriptPath>` that contain `path`;
   - in the owner skill's folder: the lines of that folder's `SKILL.md` that contain
     `${CLAUDE_SKILL_DIR}/<file name>`;
   - in `~/.claude/bin/`: step 4 wrote no line, so there is none to delete.

   Not exactly one such line in that file (zero or several): show the operator the file and the
   lines, and stop. Delete nothing and record nothing.
3. Delete the script file `path` (that one file, never a folder; already gone: say so and go on)
   and that one line.
4. Commit per the target repo's rules (its branch, message and PR rules); a script in
   `~/.claude/bin/` has no commit.
5. Run `python3 "${CLAUDE_SKILL_DIR}/../claude-audit/script_suggest.py" decide <id> removed`.

## 1. Read the suggestion

Run `python3 "${CLAUDE_SKILL_DIR}/../claude-audit/script_suggest.py" show "$ARGUMENTS" --full`.

- Exit 2: tell the operator the suggestion `$ARGUMENTS` is gone (made, rejected or dropped by a
  newer scan) and stop.
- Exit 0 prints the item as JSON: `sample` (one of the repeated commands, in full), `head`,
  `count`, `skill` (the owner: a skill name, `workflow:<scriptPath>#<step>` for a command of a
  workflow agent, or null) and `lines` (its normalized lines, where `<path>`, `<uuid>`, `<hex>`
  and `<n>` mark the parts that vary).

## 2. Write the script

Write the script from the `sample`: the varying parts (paths, ids, numbers) become arguments;
it has `--help`; it carries the house header lines of the target repo (its CLAUDE.md and rule
files say which). A script outside any repo gets `# Version: 1` and
`# Last Changed: <YYYY-MM-DD> UTC` under the shebang.

No secret goes into the file. A token, password, key or bearer value in the `sample` becomes an
environment variable or a vault read (the target repo's rule says which), never a literal, because
step 6 commits the script.

## 3. Place it

The script goes in the owner's folder when `skill` is set and that folder is writable and in a
repo; else in `~/.claude/bin/`. A skill's folder is `<project>/.claude/skills/<skill>/` or
`~/.claude/skills/<skill>/`. A workflow owner `workflow:<scriptPath>#<step>` (split at the last
`#`) has the folder of `<scriptPath>`: the script goes beside the workflow file. The folder
counts only when its real path (`realpath`, symlinks resolved) passes `test -w`, passes
`git -C <dir> rev-parse --show-toplevel`, and is not under `~/.claude/plugins/`. Never the
plugin cache: a plugin skill (`<plugin>:<name>`) goes to `~/.claude/bin/`. Never overwrite an
existing file; `chmod +x` the script.

## 4. Name it

Only when the script landed in the owner's folder, add one line,
`` `<script> --help`: <what it does> ``:

- a skill owner: to that skill's `SKILL.md`, with `<script>` as the skill runs it
  (`${CLAUDE_SKILL_DIR}/<file>`);
- a workflow owner: to the prompt text that the workflow script builds for `<step>` (the
  `agent()` call whose `label` is `<step>` or starts with `<step>:`), in that prompt's own string
  form, with `<script>` the script's absolute path, because workflow agents read no skill. When
  that prompt is not plain to find, ask the operator.

When it landed in `~/.claude/bin/`, edit no file and tell the operator its full path. Never write
a line in CLAUDE.md, a rule file or MEMORY.md.

## 5. Run it

Always run `<script> --help` first and show the output. Run the script with the sample's values
only when the sample is plainly read-only: it only lists, shows, reads or greps, and does no
write, deploy, delete, push, apply, restart, POST/PUT/DELETE or redirect into a file. Otherwise
show the full command line and ask the operator before running it. When you are unsure, treat it
as not read-only. When the operator declines, skip the run and go on to step 6. Show the output
of every run.

## 6. Record and commit

Run `python3 "${CLAUDE_SKILL_DIR}/../claude-audit/script_suggest.py" decide "$ARGUMENTS" made --path <absolute script path>`:
the path lets the hint hook name the script and count its runs, and Remove find it.
Commit per the target repo's rules (its branch, message and PR rules); a script outside any
repo has no commit.
