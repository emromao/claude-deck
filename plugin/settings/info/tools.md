## tools-scout
WHAT   Scan the Claude Code setup for token waste, then run the audit.

WHY    Find repeated prompts and instructions that need less context.

HOW    The skill stops above 30% session context.
       It asks first: the mining approval, a model and an effort.
       Then it runs to the end.
       It collects first: setup files, 30 days of conversations,
       claude doctor, a headless /context and the prompt-audit scope.
       Then it analyzes: mining, an Explore pass and the prompt audit.
       The prompt audit runs in a headless claude on the picked model.
       The Explore pass also uses the pick. Mining uses Haiku.
       The audit shows every proposal in 1 list.

GAIN   The scan combines conversation mining, measured context and the prompt audit.

COST   Mining sends your prompt snippets to the model provider after approval.
       The mining call has a $1 budget cap.
       The prompt audit has a $5 budget cap and a 30-min limit.
       A run that hits a cap shows as partial on the Doctor Prompt card.

SEE    Audit only

## tools-audit
WHAT   Propose setup changes that reduce token waste.
       Apply only the changes you accept.

WHY    Review setup waste without the scout's mining step.

HOW    The skill stops above 30% session context.
       It reuses a scan summary less than 1 hour old, or scans 30 days again.
       It measures the start context with a headless /context.
       Each choice shows the edit it makes, in up to 100 characters.

GAIN   You review proposals before they change the setup.

COST   The audit reads setup files and uses an Explore subagent when needed.

SEE    Full scan

## tools-changelog
WHAT   Before a Claude Code update, judge every changelog entry
       against deck and its mods. Apply only the edits you accept.

WHY    Know whether the update is safe. The check ends with "safe to update",
       "update, then fix" (each break needs the new version for its fix)
       or "change first".

HOW    Run is always active: run it before you update.
       In a Herdr terminal Run opens a new tab that runs it at once;
       elsewhere it fills the prompt and you press Enter.
       It fetches the changelog and proposes edits; you approve each edit.
       It records the discussion after your decisions and accepted edits finish.

BEFORE 0 discussions: the first check reads the newest 5 versions.
AFTER  1 completed discussion: the next check reads versions after that record.

GAIN   You get changes relevant to your setup instead of the full changelog.

COST   The check fetches the changelog and reads the setup files each entry names.

## tools-style
WHAT   Compare the output styles on your real replies of the last 14 days.

WHY    See how well each style keeps its writing rules, per model.

HOW    In a Herdr terminal Run opens a new tab with /deck:style-report;
       elsewhere it fills the prompt with it.
       The script reads the local transcripts: 1 table row per style and model.
       Name another number of days in the prompt to change the window.

GAIN   You see whether a style change holds on real replies.

COST   The script reads local files only.
       The model cost is the reply that names the largest differences.
