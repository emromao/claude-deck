---
name: claude-scout
description: "Hygiene scan for token waste: gate on context; collect setup, 30 days of chats, claude doctor, headless /context and prompt-audit scope. Mine <$1; one Explore pass, prompt audit; list proposals via /deck:claude-audit."
---

# Claude Scout

Audit a Claude Code setup for token waste. The run has 4 phases: gate, collect, analyze,
present. Collect writes every input to 1 run dir before any analysis starts; analyze reads only
that run dir. Run the steps in order; stop on a refusal. After the questions in step 1, the run
goes to the end with no other question to the operator: the audit ends with its report of every
proposal and waits for the ids to apply (3c can end a turn to wait for the
audit; the audit's exit notice resumes the run).

The collector is `"${CLAUDE_SKILL_DIR}/../claude-audit/collect.py"`. Step 2's `scan`
creates the run dir, and its `latest` call prints the path as `run_dir`: that path is `<run-dir>` below.

## 1. Gate

Run `python3 "${CLAUDE_SKILL_DIR}/../claude-audit/collect.py" gate --session "${CLAUDE_SESSION_ID}"`.

- `pct` above 30: refuse - tell the operator to run /compact or /clear, and stop with no
  other call.
- `pct` at or below 30: continue. `pct: null`: continue and note `gate: unknown`.

Then one line noting that, when the mining runs, snippets of the operator's own prompts, the
assistant excerpt before each correction, and the text of the rule files in `rules.json` go to
the model provider; then ONE AskUserQuestion call with 3 questions:

1. `Approve mining past conversations (under $1), the prompt audit (up to $5), both or neither?`,
   options `Mining only`, `Prompt audit only`, `Both`, `Neither`;
2. `Model for the prompt audit and the Explore pass?`, options `opus`, `sonnet`, `haiku`,
   `fable`, the alias of this session's model family first with ` (this session)` in its label;
   Other takes any model id the `claude` CLI takes;
3. `Effort for the prompt audit and the Explore pass?`, options `low`, `medium`, `high`, `xhigh`
   (`max` through Other).

Keep the answers: the separate approvals for steps 3b and 3c, `<model>` (the option without its label suffix, or
the Other text as typed) and `<effort>` for steps 3a and 3c. `<alias>` is the word of `<model>`
among `haiku`, `sonnet`, `opus`, `fable`, else the alias of this session's family.

## 2. Collect

Run 2 Bash calls, one after the other. The first has an explicit timeout of 300 s (it runs
`claude doctor`, a headless `/context` and the plugin-cost calls); print the 2 lines it emits:

```
python3 "${CLAUDE_SKILL_DIR}/../claude-audit/collect.py" scan --days 30 | python3 -c 'import json,sys; s=json.load(sys.stdin); print(json.dumps({"ts": s["ts"], "mine": s["mine"], "absent": s["absent"], "context": s.get("context")}))' && python3 "${CLAUDE_SKILL_DIR}/../claude-audit/collect.py" latest --max-age 3600
```

The second has an explicit timeout of 600 s, because it reads every transcript of the window:

```
python3 "${CLAUDE_SKILL_DIR}/../claude-audit/script_suggest.py" run --force >/dev/null
```

The run dir now holds `summary.json`, `candidates.json`, `files.json`, `rules.json`,
`proposals.json`, `doctor.txt`, `context.md`, `context.json` and `prompt-scope.json`. An input
named in `absent` is skipped in step 3, with one line naming it.

Then, only if the prompt audit was approved and `prompt-scope` is not in `absent`, start step 3c's audit at once: one Bash call with
`run_in_background`:

```
python3 "${CLAUDE_SKILL_DIR}/../claude-audit/collect.py" prompt-run <run-dir> --model <model> --effort <effort>
```

It runs Claude Code's prompt audit in a headless `claude -p` on `<model>` and `<effort>`, read-only,
with a 30-min timeout and a $5 budget, and prints 1 line.

## 3. Analyze

Run 3a, 3b, 3d, 3e, then 3c last. 3a and the step 2 audit run in the background while 3b and 3d
run.

**3a. Explore** - dispatch ONE built-in `Explore` subagent with `model: "<alias>"` and
`effort: "<effort>"` on the Agent call, read-only. Its input is the
always-loaded file list in the run dir's `files.json`, the `rules.json` paths for the
stale-rule check, and `context.json` for the measured token count of each memory file and skill
(never the whole repo). It judges:

- on-demand opportunities: path-scoped rules, nested CLAUDE.md files, skills;
- duplicate instructions;
- rephrase/compact and HTML-comment candidates;
- stale rules: a rule that names a file, command, tool or setting that no longer exists, or
  that a later rule replaced.

It returns only a JSON list, no prose, within 3,000 tokens: at most 16 findings, the largest
`gain_tokens_est` first. Each finding is 1 object with the keys `id`, `check`, `title`,
`gain_chars`, `gain_tokens_est`, `target`, `action`, and `edit` for a trim:

- ids `P-MD-COMMENT-<n>` (rephrase, compact, HTML comment), `P-MD-PATHS-<n>` (on-demand),
  `P-DUP-FILES-<n>` (duplicate), `P-MD-STALE-<n>` (stale rule); `check` is the id without the
  `P-` and the `-<n>`;
- `gain_chars` counts the quoted text, `gain_tokens_est` is `gain_chars // 4`;
- a trim (`P-MD-COMMENT`, `P-DUP-FILES`, `P-MD-STALE`) carries
  `"edit": {"kind": "replace", "file": "<absolute path>", "find": "<text copied exactly from the
  file, present once>", "replace": "<the new text, or empty to drop it>"}`;
- a move or split (`P-MD-PATHS`, or any finding whose text must land in another file) carries
  no `edit`, so apply reports `manual edit required` and never deletes the text alone;
- past 16 findings, 1 more object `P-MD-MORE-1` (check `MD-MORE`, no `edit`): the title names
  the count of findings left out, and the gains are their sum.

`Explore` is the only dispatch type: a proxy gateway can refuse `general-purpose`.

**3b. Mining** - runs only when mining was approved and the gain floor holds: candidates >= 8
or >= 3 distinct repeated templates in the step 2 `mine` counts. Below the floor, one line - the
count plus `below the 8-candidate floor`. Declined in step 1: one line, `mining declined`. Else
ONE Bash call, capped at $1:

```
cat <run-dir>/candidates.json <run-dir>/rules.json | CLAUDE_CODE_DISABLE_FEATURE_FLAGS=1 claude -p --model haiku --max-budget-usd 1 --tools "" --strict-mcp-config "<return only a JSON list of proposals in the proposal shape, edit kinds json-set|frontmatter-set|replace or none, <=800 tokens; stdin is the candidates list, then the rules list (path, scope, text): ids P-MIN-<n> for skills and rules from the repeated prompts; for each MIN-COR candidate with an excerpt, judge the excerpt against the rule text in rules.json: P-RULE-BROKEN-<n> for a rule it broke (a replace edit with a new wording, find copied exactly from that file), P-RULE-ADD-<n> when no rule covers the correction (a replace edit whose find is an existing line and whose replace is that line plus the new rule, in the project file when the rule is about that project, else a user file); a rule edit's file is a path from the rules list; the evidence session ids in action>" | python3 "${CLAUDE_SKILL_DIR}/../claude-audit/collect.py" propose <run-dir> --source mining
```

Haiku returns <= 800 tokens of skill and rule proposals; `propose` merges them into the
proposal list, so apply/undo covers them. A rule proposal applies only when the operator
names it after the audit's report.

**3c. Prompt audit** (runs last, after 3e) - skipped when the prompt audit was not approved or `prompt-scope` is in `absent`. Else
print the line of the step 2 `prompt-run`. It wrote `findings.json` and `manifest.json` to the
prompt-audit run dir it names, so the Doctor Prompt card shows this run, marked partial when the
audit did not finish. When `prompt-run` still runs, end the turn with the line
`prompt audit running`: its exit notice starts the next turn, which runs only the rest of 3c and
step 4.

When the line names a run dir (a failed run names one too), one Bash call:

```
python3 "${CLAUDE_SKILL_DIR}/../claude-audit/collect.py" prompt-proposals <run-dir> <prompt-audit run dir>/findings.json
```

It turns each finding into a `P-PROMPT-<n>` proposal in `proposals.json`, and a partial run into
the advice proposal `P-PROMPTGAP-1`. A line that names no run dir (`claude not found`, a bad run
dir): skip this call.

**3d. Script suggestions** - one Bash call, the list step 2's scan wrote:

```
python3 -c 'import json,os
p=os.path.join(os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude"),"claude-deck","script-suggest","suggestions.json")
try: items=json.load(open(p))["items"]
except (OSError,ValueError,KeyError,TypeError): items=None
print("No scan yet" if items is None else "None" if not items else "\n".join("%s× %s tok %s %s" % (i["count"],i["tokens"],i["skill"] or "-",i["head"]) for i in items))'
```

Print its lines, then say "Make or Reject in the deck tools tab".

**3e. Explore result** - wait for 3a, then write its return unchanged to
`<run-dir>/explore.json` and pipe it through `propose` in one Bash call; print its lines:

```
python3 "${CLAUDE_SKILL_DIR}/../claude-audit/collect.py" propose <run-dir> --source explore < <run-dir>/explore.json
```

Each `propose` call appends its verdict lines to `<run-dir>/propose.jsonl`, so a rejected
finding keeps its reason. The audit invoked next reads the accepted findings from
`proposals.json` and does not re-dispatch.

## 4. Present

Invoke `/deck:claude-audit` as the last step, in the same turn as the end of 3c: the audit skips its own gate
(this skill gated at step 1) and presents every proposal of the run dir - the scan's checks,
the mining, the Explore findings and the `P-PROMPT` findings - in one list.

## Subagent models

The mining pass runs on Haiku (price). The Explore pass and the prompt audit run on the
operator's step 1 pick. A deck agents-tab row in mode `always` for `Explore` overrides the pick;
the `prompt-run` line names the model that served the audit, and says so when it differs from the
pick. No other subagent runs in this skill.
