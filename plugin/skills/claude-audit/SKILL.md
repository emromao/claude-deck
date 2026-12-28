---
name: claude-audit
description: "Zero-token hygiene audit, alone or after /deck:claude-scout. Present proposals for operator approval; apply accepted changes with backup and undo."
---

# Claude hygiene audit

0. **Gate**: run
   `python3 "${CLAUDE_SKILL_DIR}/collect.py" gate --session "${CLAUDE_SESSION_ID}"`;
   `pct` above 30 → refuse: tell the operator to run /compact or /clear and stop with
   no other call; at or below 30, or `pct: null`, continue and record `gate: unknown`
   when null. **Skip** this step when `/deck:claude-scout` invoked this audit in the same
   session: the scout gated at its start, and its own steps grew the context since.
1. **Run dir**: run `python3 "${CLAUDE_SKILL_DIR}/collect.py" latest --max-age 3600`: `run_dir` is
   the newest scan of this directory under 1 h old. On `null`, run
   `python3 "${CLAUDE_SKILL_DIR}/collect.py" scan --days 30` in one Bash call with an explicit timeout
   of 300 s, then `latest` again. Never take another dir: its proposals can belong to another
   project. The main session reads
   `summary.json` for the checks rows and the step 4 `list` for the proposals: `summary.json`
   holds only the scan's own proposals, never the mining, Explore or prompt-audit ones. A
   subagent reads detail files when a check needs a second look.
2. **Explore merge**: `explore.json` in that same run dir is the scout hand-off. The scout
   already piped it through `propose`: its accepted findings are in `proposals.json`, and each
   verdict line is in `propose.jsonl`. When `explore.json` is absent in that dir, this is an
   audit-only run: dispatch ONE built-in `Explore` subagent (sonnet, "work at low effort",
   read-only, input = the always-loaded file list in `<run-dir>/files.json` and `context.json`
   for the measured token count of each memory file and skill, never the whole repo; `Explore`
   is the only dispatch type) covering the rephrase/compact, HTML-comment and stale-rule pass,
   with the return of `/deck:claude-scout` step 3a
   (`${CLAUDE_SKILL_DIR}/../claude-scout/SKILL.md`): a JSON list of at most 16 findings in the
   proposal shape. Write the return unchanged to `<run-dir>/explore.json`, then run
   `python3 "${CLAUDE_SKILL_DIR}/collect.py" propose <run-dir> --source explore < <run-dir>/explore.json`.
   Never look for `explore.json` in any other dir: findings from another dir belong to a
   different scan. The report lists only ids in `proposals.json`; an item propose rejected
   is shown as advice only.
3. **Walk the catalogue** from the summary's `checks` rows: skills (5-6) — including
   `SKILL-NEW` options built from the top repeated candidates in `candidates.json`
   (advice only; after approval, main writes the new skill with its normal tools);
   plugins (7); config (8); tokens (9); subagents (10); context (CTX-START, CTX-GAP). No subagent is dispatched for
   this: every number is already in the JSON.
4. **Report**: run `python3 "${CLAUDE_SKILL_DIR}/collect.py" list <run-dir>` and print
   every line it prints, whole and unchanged, in a code block: every proposal of the run, the
   fixes (a rule that is wrong, stale or missing) first, then the token savings by the gain of
   1 load, then the other advice. Each line holds the id, the gain, the title, the target and
   the edit apply will make (`manual edit` when apply cannot make it). A last section,
   `Already applied`, holds the proposals whose edit the files already hold; its ids need no
   answer. Never cut the list and
   never ask with AskUserQuestion: end the turn with the line
   `Reply with the ids to apply, or decline <ids> to hide them from later reports.`
   The operator's reply names the ids; declining everything is a normal outcome. The list
   hides each proposal declined in an earlier run; its first line counts them and names
   `declined.json`, where removing a line shows that proposal again.
5. **Apply/undo**: run `python3 "${CLAUDE_SKILL_DIR}/collect.py" apply --run <run-dir> <the ids the operator named>`
   with the step 1 run dir, the run whose proposals the report listed;
   show the result lines; mapped targets show the `edit the source; reinstall to
   apply` note; `python3 "${CLAUDE_SKILL_DIR}/collect.py" undo <ts>` on request (on a file changed
   since the apply, undo reverts each recorded replace edit it still finds once and
   refuses the others by id; show its lines). Every
   change waits for the operator's acceptance; nothing applies on its own. The ids after
   `decline` go to `python3 "${CLAUDE_SKILL_DIR}/collect.py" decline <run-dir> <ids>`; show
   its result lines. An id the operator leaves out stays in the next report.
6. **Subagent models**: an audit-only run's Explore runs on Sonnet at low effort
   (mechanical read-only counting). In a `/deck:claude-scout` run, Explore and the prompt
   audit run on the operator's pick from the scout's step 1, and the mining pass on Haiku
   (price); a deck agents-tab row in mode `always` overrides the Explore pick.
