## hooks.subagentDeny
WHAT   Deny permission prompts from subagents without waiting for an answer.
       Main-session prompts stay unchanged.

WHY    A subagent's permission prompt reaches nobody and stops its work.

HOW    A request from a subagent gets the denial instead of a prompt.
       Claude must rewrite the call without a prompt, or report BLOCKED with it.
       The hook runs only when python3 is installed.

GAIN   Subagents get a denial they can act on instead of waiting.

COST   A subagent cannot obtain approval through that permission prompt.

## hooks.cacheOffBlock
WHAT   Block prompt sends while an environment variable disables prompt caching.
       Slash commands still pass.

WHY    Without caching, repeated input pays the full price on every send.

HOW    Deck checks DISABLE_PROMPT_CACHING and the variable for the model family.
       Fix: remove the variable from settings.json env and restart the session.
       You can also turn this row Off; deck keeps the prompt for another send.

GAIN   The block catches sends with caching disabled before they leave.

COST   You must resolve the setting or turn the block Off before sending.

## hooks.finishLine
WHAT   A Stop hook that blocks a turn's end once while the session left its own git work
       open. It only reports; it never touches a branch or a worktree. The same switch
       also blocks a subagent's end once while a background job it started still runs.

WHY    A task ends shipped and clean; worktrees and merged branches linger when nothing
       names them at the end.

HOW    At a turn's end the hook reads the transcript for the worktrees and branches this
       session created and judges each as the clone's origin refs have it (no fetch).
       At a subagent's end it reads the agent's transcript for background jobs it
       started (a run_in_background call or a command moved to the background) and
       blocks the end once while one still runs.
       Each worktree or branch is reported once; a new one blocks again.
       The check waits while a background task runs, a dev server too.
       The hook runs only when python3 is installed.

GAIN   Work the session opened is finished, merged or removed instead of lingering.

COST   One more turn while work is open, and a scan of the transcript's new part at
       every turn's end.
       A subagent ends one turn later while a background job of its own still runs.

## hooks.localTime
WHAT   Claude writes each time of day in the computer's timezone, with the
       word "local" after it: "01:30 local" in place of "04:30 UTC".

WHY    Claude gets no timezone of its own, and tool output mixes UTC and local
       time, so a reply can show either, with or without the zone.

HOW    At session start, after /clear and after a compaction, deck adds 1
       context line: the zone's UTC offset, its name and the rule. A reply
       shows the local time alone, with no UTC copy beside it. Quotes,
       commands and file content stay exact.
       The hook runs only when python3 is installed.

COST   1 context line. The offset is the one at session start: a session
       open across a clock change keeps the old one until /clear or a compaction.
       A subagent does not get the line.

## hooks.modelNotes
WHAT   Give Claude the deck notes for its current model.

WHY    Model-specific notes supply context when a session starts or changes model.

HOW    At session start and model switch, deck adds that model's notes to the context.
       A missing notes file warns you and tells Claude no notes exist.
       The hook runs only when python3 is installed.

GAIN   Claude receives the notes for its selected model automatically.

COST   The notes add text to the session context.

## hooks.startBanner
WHAT   Show 2 bar charts of the start context when a session opens.

WHY    Every turn re-reads the start context: the system prompt, tools, skills,
       memory files and hook output. A start that grows costs on every request.

HOW    At startup and /clear, deck prints the median start size per week and per
       day, for all sessions and for this workspace. A line warns when the
       recent median rose sharply; /context shows what fills it.
       A background helper reads new transcripts into a small cache; the banner
       reads only that cache. The economy report shows the same charts.
       The hook runs only when python3 is installed.

GAIN   You see a growing start context before it costs for weeks.

COST   None in tokens: the banner shows to you and stays out of the context.

SEE    Start charts layout · Start rise alert % · Start recent days · Start base days

## hooks.turnToast
WHAT   A toast at the end of each main turn shows how long the turn took.

WHY    You can work in another window and still see when a turn ends.

HOW    Deck reads hooks.turnToast at each turn end, so a change applies at once.
       The toast reads "Turn done" and the turn's length. Off shows no toast.
       The default is Off.

## hooks.mcpCheck
WHAT   At session start, deck probes your http MCP servers.
       One toast names the servers that do not answer.

WHY    A dead MCP server fails only when Claude first calls one of its tools.

HOW    Deck reads mcpServers in your user .claude.json and the project .mcp.json.
       Only servers with an http or https url get a probe.
       A server with a command is not started, so it gets no probe.
       Each probe waits 3 seconds at most.
       No answer, or a 502, 503 or 504 status, counts as down.
       The check runs in the background and never delays the start. The default is Off.

COST   1 HTTP request for each server at each session start.

## hooks.sharedCheckout
WHAT   A second session in the same git checkout must move to a worktree.

WHY    2 sessions in 1 checkout share the working tree and the index.
       Their edits and commits then clash.

HOW    The first session in a checkout is its primary. A later one is a secondary.
       At start, deck tells the secondary to call the EnterWorktree tool.
       A toast also tells you that this is a second session.
       While the secondary works in the main checkout, deck denies its file edits.
       Git commands that change the tree, the index or the branch are denied too.
       A session in a linked worktree is never blocked.
       When the primary ends, the first secondary takes its place.
       The env var CC_NO_ISOLATION=1 makes a session a primary.
       The hook runs only when python3 is installed. The default is Off.

GAIN   2 sessions never overwrite each other's work.

COST   A second session must work in a worktree, not in the checkout.

## hooks.syntaxCheck
WHAT   After an edit, a JSON or YAML file must still parse.
       A file that does not parse goes back to Claude with the error.

WHY    A broken config file often fails only later, far from the edit.

HOW    A PostToolUse hook runs after each Edit or Write of a .json, .yaml or .yml file.
       YAML is checked only when PyYAML is installed. A YAML file over 1 MiB is skipped.
       Known JSON-with-comments files, such as tsconfig.json, are skipped.
       Another .json with comments is parsed again with comments removed.
       The hook runs only when python3 is installed. The default is Off.

GAIN   Claude fixes the broken file in the same turn.

## hooks.updateCheck
WHAT   At start and after /clear, 1 line names installed plugins with a newer version.

WHY    Claude Code does not tell you when a plugin has a new version.

HOW    A SessionStart hook reads a cache of available versions.
       A cache older than 24 hours starts a refresh in the background.
       The refresh runs git fetch once for each git or GitHub marketplace.
       The line names the claude plugin commands that install the update.
       The deck version on the home tab also shows a newer deck version.
       The hook runs only when python3 is installed. The default is Off.

COST   1 git fetch for each marketplace, at most once a day.

## hooks.researchGate
WHAT   A question answered with no lookup gets 1 second look before the turn ends.
       Claude checks whether the answer needs facts newer than its training cut-off.

WHY    Claude answers "how does X work" from memory, and tools change after the cut-off.

HOW    A prompt that reads as a question marks the turn.
       WebSearch, WebFetch, Context7 or a lookup by the chosen MCP server clears it.
       A marked turn ends once more with the cut-off question.
       Claude then searches, or adds 1 line "No search needed: <reason>".
       The hook blocks at most 1 time for each prompt.
       The hook runs only when python3 is installed.

GAIN   Answers about new versions, APIs and products come from current sources.

COST   1 extra turn on cached context for a question answered with no lookup.

## hooks.searchFirst
WHAT   The first built-in WebSearch or WebFetch call in each prompt is refused
       so Claude uses the chosen MCP server's tools first.

WHY    You can prefer another search tool and keep the built-in tools as a fallback.

HOW    The second built-in call passes, even if the server is missing or disconnected.
       A credit, quota or rate-limit error from the chosen tool lets the built-in
       tools pass at once in all sessions for 1 hour. Then the chosen tool goes first.
       Localhost, private IPs, single-label hosts and Built-in fetch hosts always
       use WebFetch.
       Choose built-in to turn this hook off. The hook needs python3.

## search.directHosts
WHAT   A comma-separated list of host suffixes that always use built-in WebFetch.

WHY    A private host on a public-looking domain stays away from the chosen MCP server.

HOW    A suffix matches the host itself and its subdomains, with or without the
       leading dot. Case does not matter. Local and private hosts already use WebFetch.

## health.check
WHAT   Deck checks its own install and setup at regular times.
       A problem shows as 1 warning line above the prompt.

WHY    A broken install or setting can fail quietly in another part of deck.

HOW    Every session looks each minute, and 1 session runs the checks for all.
       The checks run again once the last result is older than the interval.
       The warning line names each problem. The health tab shows its fix.
       Off stops the runs in every session and clears the warning line.
       The default is On.

COST   A short run of checks once per interval.

SEE    Health check every (min)

## health.intervalMin
WHAT   The minutes between 2 health check runs.

WHY    A shorter interval finds a problem sooner but runs the checks more often.

HOW    The default is 60 minutes. The range is 5 to 1440.
       The value applies to all sessions, since they share 1 result.
       The error check also counts only errors from the last interval.
       It applies only while "Health check" is On.

SEE    Health check
