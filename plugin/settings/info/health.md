## health-error-gateway
WHAT   Count failed tool results that report a proxy gateway error.
       The gw: prefix separates gateway errors from API errors.

WHY    A proxy gateway in front of the API refused the call or hit a limit.
       With no such gateway, the count stays 0.

HOW    The scan reads transcripts changed within 7 days, newest first, 15 s at most.
       It matches text that starts with a gateway name and a colon, as in my-gateway:.
       Dispatch the task again; a gateway with several accounts picks another.

## health-error-overloaded
WHAT   Count failed tool results that report API overload.

WHY    The API is at capacity.

HOW    The scan reads transcripts changed within 7 days, newest first, 15 s at most.
       It matches 529, Overloaded, or is experiencing high load.
       Wait, then retry; check status.claude.com.

## health-error-server
WHAT   Count failed tool results that report an API server error.

WHY    The API server returned a 5xx error.

HOW    The scan reads transcripts changed within 7 days, newest first, 15 s at most.
       It matches API Error: followed by a 5xx code.
       Retry the request; check status.claude.com.
       An overload match counts as overloaded, not here.

## health-error-midstream
WHAT   Count failed tool results that report an interrupted response stream.

WHY    The stream stopped after part of the answer arrived.

HOW    The scan reads transcripts changed within 7 days, newest first, 15 s at most.
       It matches mid-response, may be incomplete, or Response stalled mid-stream.
       Check the answer, then ask Claude for the missing part.

## health-error-timeout
WHAT   Count failed tool results that report an API timeout.

WHY    The API supplied no data within the allowed time.

HOW    The scan reads transcripts changed within 7 days, newest first, 15 s at most.
       It matches Request timed out, No response from API, or Stream idle timeout.
       Check the network or proxy.

## health-error-disk
WHAT   Count failed tool results that report exhausted disk space or quota.

WHY    The disk or temporary filesystem is full.

HOW    The scan reads transcripts changed within 7 days, newest first, 15 s at most.
       It matches ENOSPC, EDQUOT, or disk is full.
       Free space or increase the available quota.

## health-error-context
WHAT   Count failed tool results that report a full context window.

WHY    The prompt exceeds the available context.

HOW    The scan reads transcripts changed within 7 days, newest first, 15 s at most.
       It matches Prompt is too long or Context limit reached.
       Use /compact to shorten the context, or /clear to start fresh.

## health-error-limit
WHAT   Count failed tool results that report a plan usage limit.

WHY    A session, weekly, Opus or Sonnet allowance is exhausted.

HOW    The scan reads transcripts changed within 7 days, newest first, 15 s at most.
       It matches usage-limit messages for those 4 allowances.
       Wait for the usage reset.

## health-prompt-last
WHAT   The last prompt-audit run of this checkout: when it ran and on which model.
       Run starts a new one.

WHY    Claude Code's prompt audit finds instruction text that no longer fits the
       model or the project. It costs tokens, so it runs only on Run.

HOW    The card reads the newest run kept for this checkout. Run sends
       /deck:prompt-audit into the prompt box without sending it.

## health-prompt-findings
WHAT   The last run's findings by confidence, one row per finding.

WHY    A finding is instruction text the audit judged obsolete for this model or
       project; the confidence says how sure the audit is.

HOW    View opens the finding: the pattern, the quoted evidence and the action it
       suggests; Investigate hands it to a new Claude. The card changes nothing
       itself.

## health-prompt-due
WHAT   Why a new prompt-audit run is due: the model, scope files or plugins that
       changed since the last run.

WHY    The audit's judgment ages: a new model, an edited instruction file or an
       updated plugin can make old findings wrong and new ones findable.

HOW    The card compares the run's manifest with a fresh scope snapshot, with no
       model call. Empty means nothing changed; due check failed means the
       snapshot itself could not be read.
