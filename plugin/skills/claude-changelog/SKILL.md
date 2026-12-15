---
name: claude-changelog
description: "What changed in Claude Code? Is it safe to update Claude Code? Changelog check: assess every entry since last discussed, before or after update, for deck/mod risks and uses. Order fixes and update; get OK before edits."
---

# Claude Changelog

Change the repo, never the installed copy: a release carries the edits and the last discussed version to every install.

`<repo>` is `git rev-parse --show-toplevel` of the working dir. It must hold `deck/.claude-plugin/plugin.json`
with `"name": "deck"`; else say `run the changelog check from a claude-deck checkout` and stop.
`<seen>` is `<repo>/deck/skills/claude-changelog/seen.json` (the tools tab reads only its `version`).
`<claude dir>` is `${CLAUDE_CONFIG_DIR:-$HOME/.claude}`; `<dir>` is `<claude dir>/claude-deck/changelog`,
this machine's run records. Invoke each script as `python3 "${CLAUDE_SKILL_DIR}/<script>"`.

## 1. Versions

- Installed: the first token of `claude --version`. Compare dotted version parts as integers throughout.
- Read `pending` in `<seen>` first (missing list: empty). Items at or below the installed version are due;
  keep their recorded edits for step 7, never before the checks and reply. Name higher versions as waiting for the update.
- Last discussed: `version` in `<seen>`. No file or no version: a first run; omit the optional `--after` argument.
- Make `<run>` = `<dir>/<YYYYMMDD-HHMMSS>/` (local time now).

## 2. Fetch, slice, ledger

ONE Bash call, every run (never a cached copy). Keep the pipeline's error line and status:

```bash
set -o pipefail
curl -fsSL --connect-timeout 10 --max-time 60 https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md | python3 "${CLAUDE_SKILL_DIR}/slice.py" --installed <installed> [--after <last discussed>] > <run>/slice.md
```

In the same call run `ledger.py make --repo <repo> --plugins <claude dir>/plugins/installed_plugins.json --run-dir <run> --installed <installed> [--after <last discussed>]`.
On success feed it `<run>/slice.md`; `<target>` is the newest version heading in the slice (first run: newest 5).
On pipeline failure feed it empty stdin, never a partial slice. No fallback or other changelog source.

- Failed fetch or slice: run step 3 on the installed binary, wait, then run step 5 on the empty ledger.
  Say the check line and the error line and stop; `<seen>` stays as it is.
- Zero rows: take the same installed checks and findings route. Say the check line, the verdict line the script printed and `no new version since <last discussed>`.
  Handle pending items after the reply as in step 7. Advance `<seen>` to the installed version and ship it only if
  installed is newer than last discussed (a first run: always); otherwise keep the version. Stop.

## 3. Checks, in the background

Start ONE Bash call with `run_in_background`. Redirect the chosen `check.py` command's stdout to `<run>/checks.json`:

- Target at or below installed, or empty ledger: `check.py --repo <repo> --installed <installed> --after <last discussed or none> --run-dir <run>`.
- Target above installed: run `fetch_target.py --version <target> --dir <run>/target` in that call.
  Exit 0: use the same check command with `--installed <target> --claude <run>/target/claude` instead of `--installed <installed>`.
  Exit 3: keep `--installed <installed>` and add `--no-target "<the reason line>"` from stderr. Keep all seven checks in the reply;
  load, types and tsc are skipped. Any other fetch exit is an error.

End the call with `rm -rf "<run>/target"` only after verifying the run variable is non-empty and its resolved path is strictly
under `<dir>`. Preserve the check's exit status across cleanup. Start step 4 without waiting.

## 4. Judge every row

Read `<run>/ledger.json`. Take every row in order, none skipped for length. For each target in the row:

1. List what the entry touches: a setting, env name, hook event, tool, command, mod API, file path or behaviour.
2. Search its ledger target directory for each name and for the feature in the words the code uses:
   `command grep -rInF --exclude-dir=.git --exclude-dir=node_modules -- '<term>' '<target dir>'`.
   Single-quote both arguments; write an embedded apostrophe as `'\''`. Count matching output lines, not occurrences;
   hidden files are included. Exit 1 means zero hits; exit 2 or more is an error: fix the command, never record zero.
3. Read each hit. For a setting, hook event or mod API, look it up on the Claude Code docs with WebFetch: find the page of the topic in the index
   `https://code.claude.com/docs/llms.txt`, then fetch that page. WebSearch only when no docs page fits.
4. Write the result under the row's `targets` key for this target. Examples:

```json
{"result":"none","searched":[{"term":"ExampleEvent","hits":0},{"term":"example event","hits":1}]}
{"result":"breaks","where":["hooks/config.ts:12"],"impact":"The old setting no longer enables the hook","action":"adapt","when":"before"}
{"result":"use","where":["new"],"how":"Register the new event to refresh the settings view"}
```

A `none` records each term with its hit count (no searchable term: empty `searched` and a non-empty `reason`).
Use real target-relative paths in `where`; only `use` can say `new`. For `breaks` choose `remove`, `change` or `adapt`:
`before` when the fix also works on installed, `after` when it needs the target. Both `breaks` and `use`: store the two objects in a list.
After each batch of 10 rows run `ledger.py gate --run-dir <run>` and fix the rows of that batch it names.

Then wait for the checks to end and read `<run>/checks.json` (`<checks>`). On non-zero exit or empty output, record `{"error":"<last stderr line>"}`
there for findings. Do the types pass only after the checks:

- Each name in `<checks>` `types` `added`, `removed` and `changed` (`<module>:<Name>`): grep
  `<Name>` in `<repo>/deck/`; a hit is a **Breaks** item. For a hit no row covers, append a row to `<run>/ledger.json`
  with id `<target>-T<NN>`, version `<target>`, text `types: <the changed declaration>` and the same `targets` keys.
  Search, judge and gate it like any row.
- For each row naming a setting, hook event or mod API, read its declaration in `<run>/claude-code.d.ts`; correct the row if they differ.
  On `--no-target`, `types` is skipped: append no T rows. Read `<repo>/deck/.claude-plugin/types/claude-code/index.d.ts` instead
  if present and say `types read from the installed version <the version on its first line>, not from <target>` in the reply.
  If absent say `no declarations on disk: types lookups skipped`. The docs lookups still run.

## 5. Gate and findings

Once the checks and declaration lookups finish, run `ledger.py gate --run-dir <run>`, then `ledger.py findings --run-dir <run> --checks <run>/checks.json`.
On refusal fix the rows it names and run it again. Never write `findings.json` by hand.

## 6. Reply

Open with one check line, ✓ pass, ✗ fail, – skip, in this order:
`load ✓ engine ✗ health ✓ errors ✓ types – tsc ✓ pytest ✓` (`load` is `plugin_test`). Give the verdict line the script printed, unchanged.
Then **Breaks** (id, target, where, action, when; a failed check uses `check` as id and `-` as where), **Can use** (id, target, how),
and the findings path. Add the update guide, only the steps that apply, in order:

1. Ship the `before` fixes: a deck release, or the mod's own release from the repo named by `source` in `MODS`.
2. Update Claude Code to `<target>` and restart the sessions.
3. Run this check again.
4. Ship the `after` fixes.

For each item propose the file and edit or say why to skip it. Edit a mod only in its source checkout at `<repo>/../<label>`;
otherwise name its repo in the proposal. Report waiting pending items. Wait for the operator's OK before any new edit.

## 7. Record the discussion and ship it

The verdict describes the checkout before edits. After the reply, when the operator has ruled on every item, make accepted edits
on a new branch (a worktree when the checkout is shared). Do not edit a newly accepted `breaks` fix with `when: after` now:
append its `id`, `version`, `target`, `item`, `where`, `action` and `impact` from findings as one object in `<seen>`'s `pending` list.

For a due pending item apply only its approved `where`, `action` and `impact` in its source checkout. Any different edit needs a new OK.
After editing, repeat step 3’s installed-binary command (`--repo <repo>`) with the edits in place, writing `<run>/checks-after-pending.json`.
Require a successful run with valid check statuses and zero failures. `check.py` tests deck only: for a mod, also run the tests its own repo names
(its `CLAUDE.md` or README) on the installed Claude Code, with zero failures; a mod with no test command does not ship without a new OK. Report every failure, even one that predates the edit, and stop the ship.
Do not run a second baseline or change `findings.json`. Remove the pending item only when its fix has shipped.

Write `<seen>` only after `ledger.py gate` exits 0. Set `version` to the findings' `to` (empty ledger: step 2's rule) and
`checked_at` to ISO now. Every write keeps all waiting or unshipped items in `pending`. With no breaks, use or due fixes,
write only `<seen>` right after the reply. Ship the branch by the steps in `<repo>/CLAUDE.md`; each mod ships from its own repo.
