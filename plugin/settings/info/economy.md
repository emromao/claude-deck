## claude.env.perTurnEffort
WHAT   On, Claude Code sends the effort level with each message instead of keeping
       one session-wide level.

WHY    A change of the top-level effort mid-session rewrites the whole prompt
       cache. The same change sent with one message costs a fraction of that.

HOW    Deck writes CLAUDE_CODE_MODEL_CAPABILITIES=per_turn_effort to
       ~/.claude/settings.json. Claude Code reads the variable at its start,
       so the next session picks it up. The variable can hold other capability
       words; On or Off replaces the whole value, and Off removes the name.

GAIN   An effort change in the session keeps the prompt cache.

COST   First-party API only: a proxy at ANTHROPIC_BASE_URL may not pass it on.
       When the API refuses it, Claude Code falls back to one session-wide level,
       and an effort change then rewrites the cache again.

## economy.promptAdvisor
WHAT   Before the first prompt of a new session, or after /clear, goes out,
       Haiku reads it once and picks the model and effort it needs.

WHY    A trivial task on Opus at a high effort wastes money.
       A hard task on Haiku gives a weak answer.
       The first prompt is the cheap moment to switch: little is cached yet.

HOW    A big mismatch asks Switch, Keep or Cancel: 2 model tiers apart
       (Haiku and Opus), or 2 or more effort levels apart. A smaller one asks nothing.
       Switch sends this prompt on the new pair, through Pin model & effort.
       With the pin Off, only Keep and Cancel: switch by hand.
       A resumed session gets no check. A failed check sends the prompt as typed.
       Subagents get no check, nor does a session an agent opened in a Herdr
       terminal (a child terminal, one started with its task, or one whose
       first prompt came through hc send).

COST   1 Haiku call per session, about $0.0003.

SEE    Pin model & effort

## economy.coldGuardMinTokens
WHAT   The smallest context, in tokens, that the cold peer-message guards check.

WHY    A re-cache of a small context costs little.

HOW    The default is 20000 tokens. The range is 0 to 1000000.
       A context under the count passes with no check.
       0 checks every cold peer message, incoming or outgoing.

SEE    Cold peer msg out · Cold peer msg in

## economy.coldPeerOut
WHAT   Deck refuses a message from Claude to a peer session with a cold cache.

WHY    The message wakes the peer for a full turn.
       With a cold cache, that turn re-caches its whole context.

HOW    The rule applies to messages from Claude to 1 session on this machine.
       Deck skips a peer that is busy.
       The refusal tells Claude to write to a file or issue, or to tell you.

GAIN   No costly re-cache in another session.

COST   The peer does not get the message.

SEE    Guard from tokens · Cold peer msg in

## economy.coldPeerIn
WHAT   Deck holds a peer message to this session while its cache is cold.

WHY    A peer message starts a full turn.
       With a cold cache, that turn re-caches the whole context.

HOW    Deck saves the message to a file and shows a toast.
       The session's next prompt, from you or a machine, takes it to Claude.
       If the message names its sender, deck replies that it is delivered
       with that prompt. A message that deck cannot save goes through.

GAIN   No re-cache until the session's next prompt.

COST   Claude sees the message only with that prompt.

SEE    Guard from tokens · Cold peer msg out

## economy.keepaliveFiveMin
WHAT   Deck pings the session's 5 min prompt cache during a pause.
       1 row holds the switch, the profile and the 3 window values.

WHY    A return after more than 5 min idle re-caches the whole context.
       A ping reads the cache and keeps it warm for 5 more minutes.

HOW    The profile sets the 3 windows, in minutes of pinging after the turn
       ends: waiting for you / work delivered / mid-task. Editing a window
       goes custom; picking a profile overwrites the edits.
       Off keeps the profile and the values; On uses them again.
       n4: 60/25/0; it ignores "Compact at stop" and compacts only after a ping,
       never in a mid-task pause.
       B: balanced's windows, but a ping only while the 5m-vs-1h saving pays
       for it; the values show "-".
       The row of the session's live cache TTL is the one that runs.
       Main interactive sessions only: no subagents, -p or SDK sessions.

GAIN   A warm cache when you return, often cheaper than the 1 hour cache.

COST   Each ping reads the cached context and writes a short answer.
       The Economy report ranks every profile on your last 7 days.

SEE    1h cache keepalive · Compact at stop · Keepalive blackout · Main session cache

## economy.keepaliveOneHour
WHAT   Deck pings the session's 1 hour prompt cache just before it expires.

WHY    A return after the 1 hour cache expires re-caches the whole context.
       A ping just before expiry reads the cache and gives it 1 more hour.

HOW    The values are pings per pause type, each just before the expiry:
       short 1/0/0 · balanced 1/0/1 · aggressive 2/0/1 · max 2/1/2.
       Editing a value goes custom; picking a profile overwrites the edits.
       Off keeps the profile and the values; On uses them again.

GAIN   A warm cache through a long pause, at 1 short ping per hour.

COST   Each ping reads the cached context and writes a short answer.

SEE    5m cache keepalive · Keepalive blackout · Main session cache

## economy.keepaliveCompact
WHAT   Deck compacts the session when the keepalive pings stop.

WHY    A smaller context costs less to re-cache when you return.

HOW    On the 5 min cache only, before the cache expires.
       Only at or above "Idle compact min tokens"; 100,000 tokens when it is unset.
       A blackout start counts as a stop.
       n4 ignores this switch and follows its own rule.

COST   The session continues from a summary.

SEE    5m cache keepalive · 1h cache keepalive · Keepalive blackout

## economy.keepaliveBlackout
WHAT   A daily time window with no keepalive pings.

WHY    Pings at night keep a cache warm that nobody comes back to.

HOW    HH:MM-HH:MM in the host's local time; empty: no blackout.
       A window that crosses midnight works, e.g. 23:00-09:00.
       A value deck cannot read means no blackout.
       Pings do not restart after the window: the cache is cold by then.

SEE    5m cache keepalive · 1h cache keepalive · Compact at stop

## economy.idleCompactFallback
WHAT   Deck compacts an idle session when Claude Code skipped its idle compaction.

WHY    Claude Code skips idle compaction near a usage limit and logs nothing.
       The next prompt then writes the whole context to a cold cache.

HOW    Only on the 1h cache, with Idle compact and Auto compact On.
       Deck compacts 3 min before the cache expires, when no compaction ran.
       Only at or above "Idle compact min tokens"; 200,000 tokens when it is unset.
       Running agents or a new prompt stop it.
       Each step is logged in claude-deck/idle-compact.

COST   The session continues from a summary.
       A session you never return to still pays the compaction.

SEE    Idle compact · Idle compact min tokens · Compact at stop

## economy.cmdDiet
WHAT   Deck adds quiet flags to some noisy commands before they run.

WHY    Progress lines fill the context and give Claude no facts.

HOW    git status gets --short --branch. pytest, cargo, mvn,
       docker pull, curl and wget get their quiet flags.
       Deck skips a command with a pipe, a redirect or a heredoc. The default is Off.

GAIN   Shorter command output.

COST   Claude sees less detail, such as each passed test.

SEE    Quiet cmd holdout %

## economy.cmdDietHoldout
WHAT   The share of "Quiet commands" rewrites that deck skips on purpose, as a holdout.

WHY    The report compares held-out events with rewritten events and gives the
       real saving, side effects included.

HOW    The default is 10%. The range is 0 to 100; 0 turns the holdout off.
       It applies only while "Quiet commands" is On.
       Each held-out event loses its saving.

SEE    Quiet commands

## economy.spendSoft
WHAT   The turn spend, in USD, at which deck asks
       "Turn spend $X since your last prompt, subagents included: continue?".

WHY    A runaway turn can spend a lot before you look.

HOW    The spend counts from your last prompt: main and its subagents.
       A prompt from a machine or another agent does not restart the count,
       except the first prompt of a session.
       Deck asks at the next tool call, in the main session; parallel
       calls share 1 question. Continue raises the bar by its own amount.
       No answer before the waiting agent's cache expires: the turn goes
       on, 1 log line says so, and the bar rises. Stop ends the turn.
       Interactive sessions only. 0 turns this bar off.

COST   The waiting call holds until you answer or the wait ends.

SEE    Spend hard bar

## economy.spendHard
WHAT   The turn spend, in USD, at which deck asks and stops on no answer.

WHY    A cap that holds while you are away from the screen.

HOW    The same question as Spend soft bar. Continue raises this bar by its
       own amount. No answer before the waiting agent's cache expires
       (5m cache: 4 min; 1h cache: 55 min), or Stop: deck refuses the call
       and every later tool call of the turn, until your next prompt.
       A prompt from a machine or another agent does not end the stop.
       0 turns this bar off.

SEE    Spend soft bar

## economy.haikuCap
WHAT   The context size, in tokens, at which a Haiku subagent gets a note to report.

WHY    Haiku bills a request over 100K input tokens at 5 times the price.
       The note asks the subagent to stop below that step when it can.

HOW    deck reads each subagent request's size (input, cache read and cache
       write tokens). At or over the cap, the next tool call of that Haiku
       subagent runs, and its result carries 1 note: report now if the facts
       answer the task, else continue and say so in the report. Nothing is
       refused. 80000 leaves room for the report. 0 turns this off.

COST   Best effort: the subagent decides. A large task continues past 100K
       and pays the higher price. A subagent that stops can miss its answer.

SEE    The loop handoff, which moved to contextmon 0.6.5 or later (setting
       loopHandoff)

## startBanner.layout
WHAT   How the 2 start-context charts draw: side by side or stacked.

WHY    A hook does not know the terminal width, so you pick the layout.

HOW    side: the 2 charts on the same rows (the default).
       stacked: the all-sessions chart, a blank line, then this workspace.

SEE    Start-context banner

## startBanner.alertPct
WHAT   How far the recent start median must rise before the banner warns.

WHY    A small rise is noise; a sharp one means something new fills the start.

HOW    The default is 20%. The range is 5 to 200.
       Each median needs at least 3 sessions, or no warning shows.

SEE    Start-context banner · Start recent days · Start base days

## startBanner.recentDays
WHAT   The days in the recent median of the start-context warning.

WHY    A few days show a new rise; one day is too few sessions.

HOW    The default is 3 days. The range is 1 to 14.

SEE    Start-context banner · Start rise alert % · Start base days

## startBanner.baseDays
WHAT   The days before the recent ones that form the base median of the warning.

WHY    A longer base is steadier, a shorter one follows recent changes.

HOW    The default is 30 days. The range is 7 to 90.

SEE    Start-context banner · Start rise alert % · Start recent days
