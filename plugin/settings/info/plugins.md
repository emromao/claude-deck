## plugins.launchWrapper
WHAT   Enable deck's steps before Claude Code starts.

WHY    Held settings and Frame hold need a launch step.

HOW    On copies held settings into a private file and starts Claude Code with it.
       Off, a subcommand and a -p run start the original engine.
       A --settings call skips the held settings; a change applies at the next launch.

GAIN   Held settings reach new sessions without changing existing sessions.

COST   Startup includes the settings step and, with Frame hold, the engine build.

SEE    Frame hold

## plugins.ponytail.effort
WHAT   Set Ponytail's default level and request that level in this session.

WHY    Keep new sessions on your chosen Ponytail level.

HOW    Choose off, lite, full or ultra; the default is full.
       Deck saves the choice as Ponytail's default for new sessions.
       It also requests the level for this session, using 1 turn.

GAIN   You set the saved default and current session from 1 row.

COST   The current-session switch uses 1 turn.

## plugins.ponytail.band
WHAT   Show the Ponytail band above the prompt. The band is On by default.

WHY    Hide the band if you want more room for the conversation.

HOW    Deck writes on or off to .ponytail-band in the Claude config directory.
       Ponytail reads the flag on each draw. Off hides the band without changing Effort.

SEE    Effort

## plugins.codingRules
WHAT   On installs general coding rules and extra rules for shell scripts.

WHY    Guide Claude to keep changes small, validate inputs and test its work.

HOW    Deck installs deck-coding.md and deck-shell-scripts.md in Claude rules.
       Claude loads each file when it reads a matching source file.
       Off removes the installed copies unless you changed them.

## plugins.peerMessages
WHAT   On installs rules for sending and handling messages between sessions.

WHY    A peer message wakes its receiver for a turn. The rules help avoid wasted turns.

HOW    Deck installs deck-peer-messages.md in the Claude rules directory.
       It has no path filter, so Claude loads it at session start.
       Off removes the file unless you changed it.

COST   Claude reads these instructions even in sessions that never use peer messages.

## plugins.consultRule
WHAT   On installs a rule that lets Claude propose /deck:consult or /deck:escalate
       in a dispute.

WHY    After 2 pushbacks on 1 point, a stronger model's verdict can end a loop
       of reversals.

HOW    Deck installs deck-consult.md in the Claude rules directory.
       It has no path filter, so Claude loads it at session start.
       Claude only proposes; no command starts without your word.
       Off removes the file unless you changed it.

COST   Claude reads the rule in every session. Each consult or escalation
       you accept runs a stronger model; the economy report shows that spend.

