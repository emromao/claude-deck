## claude.effort
WHAT   Sets how hard Claude thinks: low, medium, high or xhigh.
       Not set leaves the choice to Claude Code.

WHY    A higher level gives deeper answers.
       It also costs more tokens and more time.

HOW    Deck saves the level in ~/.claude/settings.json.
       On an effort model, MAX_THINKING_TOKENS has no effect.
       The models tab measures the trade for each model.

SEE    Effort: Opus · Effort: Sonnet · Effort: Haiku · Effort: Fable

## claude.effort.opus
WHAT   Sets the default effort for Opus: low, medium, high or xhigh.

WHY    Tune how hard Opus thinks without changing the defaults for other models.

HOW    Deck writes modelSettings.claude-opus-5-6.effortLevel,
       and the same level for claude-opus-5-5.
       Claude Code reads the saved effort when you switch to Opus.
       Saving it does not switch models or change the current effort immediately.
       Not set removes this model's override.

COST   Higher effort can use more tokens and take longer.

SEE    Effort · Pin model & effort

## claude.effort.sonnet
WHAT   Sets the default effort for Sonnet: low, medium, high or xhigh.

WHY    Tune how hard Sonnet thinks without changing the defaults for other models.

HOW    Deck writes modelSettings.claude-sonnet-5-6.effortLevel,
       and the same level for claude-sonnet-5-5.
       Claude Code reads the saved effort when you switch to Sonnet.
       Saving it does not switch models or change the current effort immediately.
       Not set removes this model's override.

COST   Higher effort can use more tokens and take longer.

SEE    Effort · Pin model & effort

## claude.effort.haiku
WHAT   Sets the default effort for Haiku: low, medium, high or xhigh.

WHY    Tune how hard Haiku thinks without changing the defaults for other models.

HOW    Deck writes modelSettings.claude-haiku-5-5.effortLevel.
       Claude Code reads the saved effort when you switch to Haiku.
       Saving it does not switch models or change the current effort immediately.
       Not set removes this model's override.

COST   Higher effort can use more tokens and take longer.

SEE    Effort · Pin model & effort

## claude.effort.fable
WHAT   Sets the default effort for Fable: low, medium, high or xhigh.

WHY    Tune how hard Fable thinks without changing the defaults for other models.

HOW    Deck writes modelSettings.claude-fable-5-2.effortLevel.
       Claude Code reads the saved effort when you switch to Fable.
       Saving it does not switch models or change the current effort immediately.
       Not set removes this model's override.

COST   Higher effort can use more tokens and take longer.

SEE    Effort · Pin model & effort

## claude.pinModelEffort
WHAT   On, each session keeps its own model and effort. It starts on the
       Model and Effort rows, or on the --model and --effort it was
       started with. Only your /model, /effort or /fast in that
       session, or deck's own, changes them, and in that session only.

WHY    Sessions share ~/.claude/settings.json. A /effort in one session
       moves every other one, and each move rebuilds its prompt cache.

HOW    Deck sends the session's pair with every model request. Deck answers
       /effort itself: no level is saved, and /effort with no level asks
       deck's question in place of Claude's slider. It puts the model a
       /model saved back in settings.json. A subagent takes its agents-tab
       level, else its own file's, else the session's. ultrathink keeps
       Claude's effort for its turn. A resume gets the session's pair back.
       When Claude Code falls back to another model (a refusal, an API
       error), the model pin pauses and a toast says so. The effort stays
       pinned. Your next model pick, /clear, a resume, or Claude Code back
       on the pinned model ends the pause.
       Off: Claude Code's own behaviour.

## claude.blockFast
WHAT   On, fast mode stays off everywhere: deck refuses /fast and /fast on,
       and a /config change that turns Fast mode on. /fast off runs.

WHY    Fast mode bills each token at a higher rate.

HOW    Each refusal answers one line that names this row. At each session
       start deck sets fastMode in ~/.claude/settings.json off, so every
       session follows. Where unset, it also writes
       CLAUDE_CODE_DISABLE_FAST_MODE=1 in that file's env, which Claude Code
       reads at launch: the wrapper and a direct headless run on that config
       dir start with fast mode off. Off removes the name only when deck wrote
       it and it still holds 1; a value you set stays. Off: Claude Code's own
       behaviour.

COST   The name guards the next launch, not a running session: restart open
       sessions, and start one deck session on the installed release (such as
       2.1.352) before a Claude Code upgrade. Each config dir
       (CLAUDE_CONFIG_DIR) is primed on its own first deck session. deck
       checks only this file's env: a value of the name set elsewhere is left
       as it is. While deck's config.json loads with a warning, none of this
       is written.

## claude.blockOpusplan
WHAT   On, the opusplan model never runs: deck refuses /model opusplan, the
       model picker's Opus Plan Mode and a /config Model change to it.

WHY    opusplan moves the session between Opus and Sonnet at each plan mode
       change, and each move rebuilds the prompt cache.

HOW    Each refusal answers one line that names this row. A session that
       starts on opusplan sends Sonnet, plan mode too, unless Pin model &
       effort and the Model row name another model.
       Off: Claude Code's own behaviour.

SEE    Pin model & effort

## claude.confirmModelSwitch
WHAT   On, a model switch in a session that already has context asks first:
       the model picker, /model <name> and the /config Model row.

WHY    The next request after a switch re-reads the whole history on the new
       model, with no cache. A switch in the wrong session costs that too.

HOW    A dialog names this row and the token count: inside /model Claude
       Code's own "Switch model?", from the quick model picker deck's own.
       No keeps the model. A switch with no context yet, to the same model,
       or from the SDK runs as before.
       Off: Claude Code's own behaviour.

SEE    Block opusplan

## claude.consultModels
WHAT   The model /deck:consult and /deck:escalate give the manager: one step
       up from the session's model. Each pair is from>to, space-separated.

WHY    A dispute with the agent gets a second view from a stronger model.

HOW    Deck reads the session's model from its pin, else from Claude Code.
       A 1M or gateway id counts as its family (opus[1m] is opus). A model
       with no step stops the command. A text with a bad pair is ignored:
       the default is used, with 1 warning. A sonnet or haiku target with
       xhigh or max effort gets high.

SEE    Consult effort ladder · Pin model & effort

## claude.consultEfforts
WHAT   The effort /deck:consult and /deck:escalate give the manager: one
       step up from the session's effort. Each pair is from>to.

WHY    A harder look at the dispute than the session's own.

HOW    Deck reads the session's effort from its pin, else Claude Code's,
       else the effortLevel in settings.json, else high. A text with a bad
       pair is ignored: the default is used, with 1 warning. A sonnet or
       haiku target gets high in place of xhigh or max (the clamp).

SEE    Consult model ladder · Pin model & effort

## claude.cacheTtl
WHAT   Sets how long the main session's prompt cache stays warm: 5m or 1h.
       Auto lets Claude Code pick.

WHY    After the cache expires, the next send writes the whole context again.
       Auto gives 1 hour on a subscription within its usage limits.
       An API key, Bedrock, Vertex or Foundry gets 5 minutes.

HOW    1h keeps the cache warm for 1 hour at a higher write price.
       A CLAUDE_CODE_PROMPT_CACHE_TTL env var overrides this row.
       The row note then shows that value.

BEFORE At 5m, you pause 20 minutes. The next send writes the whole context again.
AFTER  At 1h, the same send reads the warm cache.

COST   1h writes cost more than 5m writes.

SEE    Subagent cache

## claude.autoCompact
WHAT   On lets Claude Code compact the session when the context gets full.

WHY    A long session fills the model's context window.
       Compaction shortens the history, so the work can go on.

HOW    Auto compact window sets the context size that starts the compaction.

SEE    Auto compact window · Idle compact

## claude.idleCompaction
WHAT   On lets Claude Code compact the session while you are away.

WHY    Auto compact runs in the middle of your work.
       Idle compaction uses the pause instead, so you do not wait.

HOW    It needs Auto compact On and the main cache at 1h.

SEE    Auto compact

## claude.autoCompactWindow
WHAT   Sets the context size, in tokens, that starts auto compact.

WHY    A larger window keeps more history before the compaction.
       Every 5.x model has a 1M context, the upper limit.

HOW    Accepted values: 100000 to 1000000. Deck clamps other numbers.
       The compaction starts about 33000 tokens under the window.
       Claude Code keeps 20000 tokens for the reply and a margin of 13000.
       The /autocompact command sets a per-model value that overrides this row.
       The row then shows "<value> wins: modelSettings".

BEFORE At 200000, the session compacts near 167000 tokens.
AFTER  At 1000000, the session keeps its history up to about 967000 tokens.

GAIN   More history stays available to Claude.

COST   Until the compaction, every turn pays for the whole grown context.

SEE    Auto compact

## claude.env.idleCompactMin
WHAT   Sets the smallest context, in tokens, that idle compaction acts on.

WHY    The compaction of a small context saves little.

HOW    Not set means 200000. The lowest value is 100000.
       Deck raises a smaller number to 100000.

SEE    Idle compact

## cleanup.stoppedHolder
WHAT   Sets what deck does with a stopped copy of this session at session start.
       Choices: warn (default), end.

WHY    Ctrl+Z leaves the old Claude Code process alive in state T.
       Claude Code then sees a 2nd holder and skips idle compaction.

HOW    Deck checks at each interactive start, resume included.
       warn shows a toast with the kill -KILL command.
       end sends SIGKILL to the stopped process and its stopped key-filter.py.
       end acts only on a process whose command names claude.

BEFORE You press Ctrl+Z in a session, then run claude --continue in the same shell.
AFTER  warn: a toast names the stopped PID. end: the stopped copy is gone.

COST   end loses text typed in the stopped copy and never sent.
       A holder that runs normally stays: deck acts only on a stopped one.

SEE    Idle compact

## claude.recap
WHAT   On enables an automatic recap when you return to a session.

WHY    Catch up without reading back through the conversation.

HOW    Deck changes Claude Code's recap option through /config.
       Off stops the automatic recap. You can still run /recap yourself.

## claude.verbose
WHAT   On shows more session detail, including more tool and thinking output.

WHY    Inspect details that Claude Code normally keeps out of the way.

HOW    Deck changes Claude Code's verbose option through /config.
       Off returns to the less detailed view.

## claude.tui
WHAT   fullscreen uses the full-screen renderer instead of the default terminal view.

WHY    fullscreen draws on the terminal's alternate screen.
       default keeps the terminal's own scrollback.

HOW    Deck writes tui in settings.json. New sessions use the selected renderer.
       Restart an open session to change its renderer.

## claude.editorMode
WHAT   vim enables Vim keybindings in the prompt. normal uses the standard editor.

WHY    Use familiar Vim motions and editing commands without leaving the prompt.

HOW    Deck writes editorMode in settings.json. Claude Code reads it in open sessions.

## claude.spinnerVerbs
WHAT   Dune and Neuromancer replace the words Claude Code shows while it works.

WHY    Pick the set of status messages you want to see during a turn.

HOW    Deck writes a replacement list to spinnerVerbs in settings.json.
       Claude Code reads it in open sessions. Default removes the custom list.

## claude.promptSuggestion
WHAT   On offers a next prompt that you can accept with Tab.

WHY    Send a suggested follow-up without typing it yourself.

HOW    Deck writes promptSuggestionEnabled in settings.json for open sessions.
       Off hides suggestions. Deck marks the row inactive if DISABLE_TELEMETRY is set.

## claude.notifChannel
WHAT   Selects where Claude Code sends terminal notifications.

WHY    Match the channel to your terminal, or silence terminal notifications.

HOW    Deck writes preferredNotifChannel in settings.json.
       Open sessions read it. auto lets Claude Code choose a channel.
       notifications_disabled turns terminal notifications off.

SEE    Notify on input

## claude.inputNeededNotif
WHAT   On enables notifications for input requests.

WHY    Notice when Claude needs you to respond while you are away from the pane.

HOW    Deck writes inputNeededNotifEnabled.
       Open sessions read the setting. Off disables these alerts.

SEE    Notify channel · Agent push alerts

## claude.agentPushNotif
WHAT   On lets Claude decide when to send a mobile push alert.
       This requires Remote Control.

WHY    Let Claude notify you when it has something worth your attention.

HOW    Deck writes agentPushNotifEnabled.
       Open sessions read the setting. Off turns off agent-initiated push alerts.

SEE    Notify on input

## claude.autoContinue
WHAT   On makes a session wait at the usage limit and continue after the reset.

WHY    Without it, a run that hits the usage limit stops until you return.

HOW    The session must stay open to continue.

BEFORE A run hits the limit at 02:00. It sits stopped until you return.
AFTER  The run continues by itself when the limit resets.

## claude.switchModels
WHAT   Sets what happens when a safety classifier flags a request.
       On switches to the fallback model, and the run goes on.

WHY    Without the switch, a flag stops the run.

HOW    Off pauses an interactive session: you pick the switch or edit the prompt.
       Off ends a flagged request in a -p run as an error.
       Not set works as On.

## claude.workflows
WHAT   On turns on workflows: scripts that run agent steps in a fixed order.

WHY    A workflow runs many agent steps from 1 start.

HOW    Workflow scripts live in .claude/workflows, in the project or in ~/.claude.
       A <workflow>.agents.json file next to the script lists its steps.
       Each listed step gets 1 <workflow>/<step> row in the agents tab.

## claude.workflowSize
WHAT   Sets the number of agents Claude aims for in a dynamic workflow.

WHY    A dynamic workflow starts as many agents as Claude decides.
       This row sets the target for that number.

HOW    The value goes to Claude Code's /config.

## claude.workflowKeywords
WHAT   On lets the word ultracode in a prompt start a workflow.

WHY    You can use the word ultracode for something else.
       Off keeps the word as plain text.

HOW    The value goes to Claude Code's /config.

## claude.askTimeout
WHAT   Sets how long a question from Claude waits for your answer.
       Choices: never, 60s, 5m, 10m.

WHY    An unanswered question stops the turn.
       After the time limit, Claude continues without your answer.

HOW    never means no time limit.
       After you pick a choice, the row cannot go back to Not set.

## claude.feedbackSurvey
WHAT   Sets the session feedback survey sample rate.

WHY    Choose how often Claude Code asks for feedback.

HOW    Deck writes a number to feedbackSurveyRate in settings.json.
       Not set removes the user setting.

## cleanup.tempDays
WHAT   Sets how many days to keep files in selected Claude Code temp directories.
       The minimum is 7 days.

WHY    Reclaim disk space without deleting transcripts, memories or /usage data.

HOW    Deck reads cleanup.tempDays at session start and sweeps at most once daily.
       Blank disables the age-based sweep.

COST   The sweep deletes old temporary files without asking.

## claude.autoMemory
WHAT   On allows Claude Code to keep automatic memories across sessions.

WHY    Reuse what Claude learned about a project. Deck's memory index needs it on.

HOW    Deck writes autoMemoryEnabled in settings.json.
       Open sessions read the setting. Off disables automatic memory.

## claude.remoteControlOff
WHAT   On turns Remote Control off everywhere it can start.
       Off removes the block.

WHY    Remote Control connects claude.ai or the mobile app to a session here.

HOW    Remote Control needs a direct connection to api.anthropic.com.
       On a custom endpoint it cannot start at all.

## claude.bashOutput
WHAT   Sets how many characters of Bash output Claude can receive inline.

WHY    Raise the limit when Claude needs more command output without reading a file.

HOW    Deck writes bashOutputMaxChars in settings.json: 4000 to 128000 characters.
       Open sessions read it. Claude Code saves larger output to a file.
       Blank removes the override.

COST   A higher limit can put more tool output into context.

## claude.env.fileReadTokens
WHAT   Overrides the token limit for file reads.

WHY    Raise the limit to allow larger reads or lower it to cap their token use.

HOW    Deck sets CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS for the next session.
       Blank removes the override. Restart an open session to apply the change.

## claude.env.mcpMaxOutputTokens
WHAT   Sets the token limit for MCP tool output.

WHY    Adjust how much output an MCP tool can return to Claude.

HOW    Deck sets MAX_MCP_OUTPUT_TOKENS. Open sessions get a new value.
       Blank removes the override; restart to clear it from open sessions.
       Claude Code uses 25000 tokens without an override.

## claude.env.mcpTimeout
WHAT   Sets how long Claude Code waits for an MCP server to start, in ms.

WHY    A slow server would hold its first use.
       The time limit ends the wait as an error Claude can handle.

HOW    MCP tool timeout ms sets the limit for 1 tool call.
       Open sessions get the new value; a row with ! waits for a restart.

SEE    MCP tool timeout ms

## claude.env.mcpToolTimeout
WHAT   Sets how long 1 MCP tool call can run, in ms.

WHY    1 slow tool call would hold the whole turn.
       The time limit ends the call as an error Claude can handle.

HOW    MCP timeout ms sets the limit for the server start.
       Type digits only. Deck checks no range.

SEE    MCP timeout ms

## claude.env.toolSearch
WHAT   On, Claude Code defers the full schemas of MCP tools and other
       deferred tools. Each request lists their names only. Claude loads
       a schema with the ToolSearch tool when it needs that tool.

WHY    Tool schemas are large. With many MCP servers, the schemas fill
       the context and every request pays for them.

HOW    Deck sets ENABLE_TOOL_SEARCH in the session's environment.
       Off: every schema loads at the session start and stays in each
       request, so Claude calls any tool directly. A change applies to
       the next session, because it alters the cached prompt prefix.

## claude.env.terminalImages
WHAT   On forces Claude Code to enable terminal image handling.

WHY    Use it when automatic detection does not enable images in your terminal.

HOW    Deck sets CLAUDE_CODE_FORCE_TERMINAL_IMAGES=1. Off removes the override.
       Restart an open session to apply either change.

## claude.env.telemetry
WHAT   On disables telemetry, error reporting and the bug report command.

WHY    Turn those features off together instead of setting 3 flags separately.

HOW    Deck sets DISABLE_TELEMETRY, DISABLE_ERROR_REPORTING and
       DISABLE_BUG_COMMAND to 1. Managed settings take precedence.
       Off removes those user flags. Restart open sessions to clear them.

COST   It also turns feature flags off, so flag-gated built-ins such as
       Easel charts stay hidden.

SEE    Prompt suggestions · Feature flags · Saved flags

## claude.env.autoUpdates
WHAT   Off stops Claude Code from updating automatically.

WHY    Choose when to update instead of letting Claude Code do it for you.

HOW    Off sets DISABLE_AUTOUPDATER=1. Managed settings take precedence.
       On removes the user flag. Restart open sessions to clear it.

COST   With automatic updates off, you must update Claude Code yourself.

## claude.env.featureFlags
WHAT   Off stops Claude Code from fetching feature flags.
       Each flag uses its built-in default.

WHY    Use built-in behavior without fetching flags or turning off telemetry.

HOW    Off sets CLAUDE_CODE_DISABLE_FEATURE_FLAGS=1. On removes the override.
       Relaunch Claude Code to apply the change.
       On is inert while DISABLE_TELEMETRY, DO_NOT_TRACK or
       CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC is set: flags stay off,
       unless Saved flags is On.

COST   Flag-gated built-ins such as Easel charts stay hidden.

SEE    No telemetry · Saved flags

## claude.env.savedFlags
WHAT   On lets a session with telemetry off read the feature flags that
       Claude Code saved on this machine.

WHY    Keep flag-gated built-ins such as Easel charts while telemetry is off.

HOW    Deck's launch wrapper exports
       CLAUDE_CODE_GB_DISK_CACHE_WHEN_TELEMETRY_OFF=1 for the next session.
       Claude Code ignores this name in a settings file, so the row needs
       the Launch wrapper switch On.

COST   Claude Code downloads no flags while telemetry is off: the saved
       flags stay as old as the last session with telemetry on, and a
       machine that never had one has none.

SEE    No telemetry · Feature flags

## claude.env.ultrathink
WHAT   On lets the ultrathink keyword raise effort for a turn when supported.

WHY    Ask for more reasoning on one prompt without changing the saved effort.

HOW    Off sets CLAUDE_CODE_DISABLE_ULTRATHINK=1, disabling the keyword.
       On removes the flag. Restart open sessions to clear it.

COST   Higher effort can use more tokens and take longer.

SEE    Effort

## claude.env.loopKeepalive
WHAT   On, a self-paced /loop (a /loop with no interval) keeps going after
       a turn that schedules no next wakeup.

WHY    Since Claude Code 2.1.319, such a turn ends the loop. Before, the
       turn scheduled a fallback wakeup, so the loop went on.

HOW    On sets CLAUDE_CODE_LOOP_KEEPALIVE=1: the old behaviour.
       Off: Claude Code's own behaviour, the loop ends.
       Open sessions get the new value; a row with ! waits for a restart.

COST   Each fallback wakeup is 1 more turn, with its tokens.

## claude.env.codeMode
WHAT   On, Claude Code starts in Code Mode (experimental): the model gets
       2 tools, REPL and Poll, and runs every other tool from inside a
       REPL script.

WHY    One script can run many tool calls in 1 turn, so a long chain of
       small calls costs fewer turns.

HOW    On sets CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1 in settings.json.
       Off removes it. A new session reads it. Claude Code keeps Code
       Mode off, with a warning at start, when a base URL, an API key
       helper, an auth token or an auth header sends requests elsewhere,
       or when it cannot read the account's policy. The health tab lists
       the settings that block it.

COST   Unknown: each REPL turn sends a script and its output in place of
       several tool calls.

SEE    Health tab, Code Mode

## claude.env.toolMemory
WHAT   Caps memory use for tools that Claude Code puts under a Linux cgroup limit.

WHY    Stop a runaway command from using so much memory that the session stalls.

HOW    Deck sets CLAUDE_CODE_TOOL_MEMORY_LIMIT. Enter a size such as 6G.
       Blank removes the limit override. Relaunch to apply either change.

COST   Claude Code can kill a tool at the limit without a message.

SEE    Tool memory exclude

## claude.env.toolMemoryExclude
WHAT   Names the tool types that the tool memory limit does not cover.

WHY    The limit kills a tool that uses too much memory, with no message.
       Exclude a tool type that needs much memory.

HOW    Type a comma list from: mcp, lsp, hooks, plugin, helper, agent.
       none and all-new also work. Deck does not check the text.

GAIN   An excluded tool is not killed at the limit.

COST   An excluded tool can use memory with no limit.

SEE    Tool memory limit

## claude.env.maxSubagents
WHAT   Sets how many subagents can run at the same time.

WHY    Limit how widely one request can fan out into background work.

HOW    Deck sets CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS.
       Open sessions get a new value. Blank removes the override.
       Restart to clear it from open sessions. Before 2.1.349 the default is 20.
       From 2.1.349 it is 64, or 32 on machines with 4 GB of memory or less.

SEE    Max workflow agents

## claude.env.workflowAgents
WHAT   Sets the number of agents a single workflow can run at once.

WHY    Raise the cap for a wider workflow or lower it to limit parallel work.

HOW    Deck sets CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS from 1 to 256.
       Open sessions get a new value. Blank removes the override.
       Restart to clear it from open sessions.

SEE    Max parallel subagents

## claude.worktreeBase
WHAT   fresh branches new worktrees from the remote default branch.
       head branches them from the current checkout's HEAD.

WHY    Use head to carry your current branch's commits into a new worktree.

HOW    Deck writes worktree.baseRef in settings.json. The default is fresh.
       Claude Code uses it when you create a worktree.
       It applies to --worktree, EnterWorktree and agent-isolation worktrees.

## claude.worktreeLinks
WHAT   Names the directories that each worktree shares with the main repo.

WHY    Large directories like .venv and node_modules make each worktree heavy.
       A symlink shares 1 copy.

HOW    Type the names with spaces between them: .venv node_modules.
       An empty field removes the setting.

BEFORE 3 worktrees each hold their own 500 MB node_modules: 1.5 GB.
AFTER  The 3 worktrees link to 1 node_modules: 500 MB.

## cleanup.mergedWorktrees
WHAT   Sets how long a clean, merged worktree stays before deck removes it.
       Choices: no, 48h (default), 7d.

WHY    Finished worktrees pile up under .claude/worktrees.
       A clean, merged worktree holds no unmerged work.

HOW    Deck checks at session start, at most once per 24 h per repo.
       It removes a worktree idle past the age, clean and merged into origin.
       worktree-clean.log gets each removal, and the reason an idle one stays.
       Deck does not fetch or push.

BEFORE A worktree on branch feat/x is idle 3 days, clean and merged; row at 48h.
AFTER  The next session start removes the folder and branch feat/x.

COST   The removal runs without a question.
       A live session, a lock or unusual ignored files keep the worktree.
       So do edits hidden from git status (skip-worktree, assume-unchanged) and
       commits only in its reflog, as after a reset or a rebase before the merge.

SEE    Cleanup leftover

## cleanup.leftoverWorktrees
WHAT   Sets how long any worktree stays idle before deck removes it.
       Choices: no (default), 7d, 14d, 1m (30 days).

WHY    A worktree can hold work that nobody finished.
       It uses disk and hides among the live ones.

HOW    Deck checks with Cleanup merged, at session start, once per 24 h per repo.
       A worktree with changes is first saved to branch deck-leftover/<name>-<date>.
       A live session, a lock or a nested git repo keeps the worktree.
       So do edits hidden from git status (skip-worktree, assume-unchanged) and
       commits only in its reflog, as after a reset, an amend or a rebase.

BEFORE A worktree with uncommitted edits is idle 20 days; the row is at 14d.
AFTER  Its files go to branch deck-leftover/<name>-<YYYYMMDD>, then the folder goes.

COST   Ignored build and cache folders (.venv, node_modules, dist, __pycache__,
       .pytest_cache, .ruff_cache) are deleted with no backup.
       Any other git-ignored file keeps the worktree.
       The backup branch is the only copy; check it before you delete it.

SEE    Cleanup merged

## claude.thinking
WHAT   On enables thinking for Claude Code sessions launched through deck.

WHY    Enable thinking when you want Claude to spend more time reasoning.

HOW    Deck holds alwaysThinkingEnabled for the launch wrapper.
       The wrapper passes that setting at startup, so open sessions keep their value.
       Off passes false; Not set leaves the setting to Claude Code.

COST   Thinking can use more tokens and take longer.

SEE    Thinking summaries · Effort

## claude.thinkingSummaries
WHAT   On shows summaries of Claude's thinking when you expand it with Ctrl+O.

WHY    Off, the expanded thinking shows only a short collapsed line.

HOW    Not set works as Off.

## claude.subagentCacheTtl
WHAT   Sets the prompt cache time for subagents, workflows and background calls.
       Choices: 5m or 1h. Auto lets Claude Code pick.

WHY    Subagents often wait more than 5 minutes between turns.
       After the cache expires, the agent writes its whole context again.

HOW    Auto means 5m, unless ENABLE_PROMPT_CACHING_1H=1 is set.
       When the main cache is Off, this row is Off too.
       1h has the higher write price, as for the main session.

GAIN   1h keeps a slow agent's cache warm between its turns.

SEE    Main session cache

## claude.env.noAgentSummaries
WHAT   On stops the progress summaries of running agents.

WHY    Off, Claude Code sends each agent's transcript to a model every 30 s or more.
       The reply is a 3 to 5 word status line.

HOW    Open sessions get the new value; a row with ! waits for a restart.

GAIN   On removes 1 model call per agent every 30 s or more.

COST   The agent's status line stops updating.
       After a compaction, the Progress: line of a running agent is gone.

## claude.permissionMode
WHAT   Sets when Claude Code asks you before an action.
       Choices: default, acceptEdits, plan, auto, dontAsk, bypassPermissions.

WHY    Fewer questions let Claude work without you.
       bypassPermissions asks nothing; deny rules still apply.

HOW    The next session uses the new mode. A live session keeps its start mode.
       If project or managed settings disable bypass, the row hides that choice.
       If they set another mode, the row note shows "<value> wins: project/managed".

SEE    Deny, not prompt

## claude.denyPrompts
WHAT   On changes each permission question into a deny, and the turn goes on.

WHY    A run you do not watch would stop at every permission question.

HOW    The turn goes on without the tool. Claude must find another way.

GAIN   No stops at permission questions in a run you do not watch.

COST   The denied tool does not run.

## claude.deny.rmRf
WHAT   On denies a recursive delete: rm -r, -R or --recursive (with or without -f),
       find -delete, and find -exec rm, in a Bash or a Monitor command.
       On on a fresh install.

WHY    One recursive delete can wipe a tree that has no backup. Claude's Bash has
       no terminal, so rm -r asks nothing and acts as rm -rf.

HOW    Deck's Bash guard stops the call before it runs and tells Claude why.
       A delete runs when every target is a literal absolute path, with no glob,
       that resolves (symlinks too) strictly below /tmp or $TMPDIR; never one
       xargs runs, nor a find that follows links (-L, -H, -follow).
       rm without -r and rmdir always run. Deck writes no deny row.
       In a trap's script, a target held in a variable is not checked.
       Such a row, in settings.json or the managed settings, keeps the guard
       on even with the row Off.

## claude.deny.rmRfHome
WHAT   On lets a recursive delete run below a home folder, such as /home/me/build.

WHY    Build folders and old checkouts sit in the home folder, not in /tmp.

HOW    The recursive delete guard treats /home/<user>/ as it treats /tmp:
       every target is a literal absolute path, with no glob, symlinks resolved.
       /home and a whole home folder (/home/<user>) stay blocked.
       With recursive delete Off, this row does nothing.

COST   A wrong path can wipe files that have no backup.

## claude.deny.pushForce
WHAT   On denies a force push in every spelling: --force, -f, --force-with-lease, +ref.

WHY    A force push can drop commits others already pulled.

HOW    Deck writes Bash(git push --force:*) to permissions.deny.
       Deck's Bash guard blocks the other spellings and tells Claude why.
       Off removes Bash(git push --force:*) and Bash(git push -f:*).

## claude.deny.resetHard
WHAT   On denies Bash calls that match git reset --hard.

WHY    A hard reset can discard uncommitted changes to tracked files.

HOW    Deck adds Bash(git reset --hard:*) to permissions.deny for open sessions.
       Off removes the rule from the user settings. Other rules can still block it.

## claude.deny.clean
WHAT   On denies Bash calls that match git clean.

WHY    Git clean can delete untracked files that Git cannot restore.

HOW    Deck adds Bash(git clean:*) to permissions.deny for open sessions.
       Off removes the rule from the user settings. Other rules can still block it.

## claude.guard.findRoot
WHAT   On blocks find on the whole disk, such as find / -name x.

WHY    A find from / crawls every mount and can run for minutes.

HOW    Deck's Bash guard stops the call before it runs and tells Claude why.
       Claude then searches a path such as the repo or ~.
       A find with -maxdepth 0, 1 or 2 runs.

## claude.guard.pkillF
WHAT   On blocks pkill -f.

WHY    pkill -f matches the full command line, so it can kill its own shell.

HOW    Deck's Bash guard stops the call before it runs and tells Claude why.
       Claude then runs pgrep -af <pattern>, and kill <PID>.
