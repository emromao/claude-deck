## layout.spendCard
WHAT   A second line on the CPU and RAM card: the API list-price cost of today and of
       the month to date.

WHY    Shows what the calls of every session on this machine cost, while you work.

HOW    Deck adds up the calls in the transcripts, in local time, about once a minute.
       A model with no price in deck's table counts as $0, so the total is too low.
       The line then ends with "no price:", the first such model and +N for N more.
       The name goes with the next month. A deck release with the price counts new
       calls at that price; the calls before it stay at $0.
       Needs CPU and RAM card On.

SEE    Tokens on the card

## layout.frameHold
WHAT   Stop the display blink.

WHY    The engine draws some updates in 2 screen draws, and the half-done
       screen shows between them.

HOW    The output hold: Claude's output passes through the wrapper's key
       filter. The chat-layout plugin, when installed, tells the filter when a
       Live reply ends, and the filter keeps the output until the finished row
       is drawn, 0.4 s at most.
       Needs Launch wrapper On, python3 and the chat-layout plugin's
       Live reply On.
       A -p or --print run starts the original engine. Takes effect at the
       next start of claude. The health tab shows whether the hold runs.

COST   All of Claude's screen output passes through 1 more process.

SEE    Key filter

## claude.maxProseWidth
WHAT   The columns a reply's prose wraps at: Claude Code's own rows and the reply and
       summary rows of /chat-layout alike. Empty: the pane's full width.

WHY    Full-width lines run past a comfortable read; a cap keeps every reply one width.

HOW    Deck saves the number in ~/.claude/settings.json, 40 or more. Code boxes keep the
       Code block rows of the chat-layout plugin.

## select.enabled
WHAT   Select prompt text with Shift+arrows, Ctrl+Shift+arrows,
       Shift+Home, Shift+End and Ctrl+A.

WHY    Claude Code's prompt has no keyboard selection of its own.

HOW    Deck draws the highlight in the colours tab's palette.
       You can replace, delete or copy the selection with Ctrl+C.
       Off: every key goes to Claude Code and no highlight draws.

## select.leaderKeys
WHAT   Alt+A then 1 key: m model, o mode, e effort, y todos, c cache stop,
       u deck menu, f band.

WHY    One prefix reaches the common actions without typing a command.

HOW    Deck writes the chords to ~/.claude/keybindings.json.
       Off: deck removes them from that file.

## select.keyFilter
WHAT   The launch wrapper turns some keys while a prompt selection shows:
       Ctrl+C copies, Ctrl+X cuts, Delete deletes, Escape and the arrows
       end the selection. Ctrl+Z undoes the last prompt edit at any
       time, in place of Claude Code's suspend. This works in any terminal.

WHY    Claude Code gives deck no hook for a key that makes no edit,
       and Ctrl+C is its own. Claude Code suspends on Ctrl+Z before any
       key binding runs, so a ctrl+z chat:undo binding never fires.

HOW    Claude reads its keys through the wrapper's key filter, which sends
       the Text editing keys while deck says a selection shows.
       Needs Text editing keys On and python3; takes effect at the next
       session start. Ctrl+V paste stays the terminal's job: it reads
       the local clipboard.
       Off: Claude reads the terminal directly.

SEE    Text editing keys · Selection

## select.ctrlCDrop
WHAT   Ctrl+C does nothing in Claude Code unless a prompt selection shows.
       With a selection, Ctrl+C still copies it. Pasted text is unchanged.

WHY    A terminal app may send Ctrl+C straight to Claude Code, where it
       interrupts the reply or exits. Use Escape to stop a reply instead.

HOW    Turn on Key filter and restart Claude Code. Off keeps the normal
       Ctrl+C behaviour.

SEE    Key filter

## colors.enabled
WHAT   Deck writes a claude-deck theme from the colours tab and selects it.

WHY    Your colour choices then apply to Claude Code's own rows too.

HOW    Deck writes themes/claude-deck.json and sets the theme key in
       ~/.claude/settings.json. Deck keeps the earlier theme first.
       Off: deck puts the earlier theme back.

SEE    Base

## colors.base
WHAT   The base of the claude-deck theme: dark or light.

WHY    Your colours apply on top of a dark or light theme.

HOW    Deck writes the value as base in themes/claude-deck.json.
       The Contrast lift of /chat-layout also takes black or white as the
       screen background.

SEE    Theme by deck

## layout.ascii
WHAT   Deck draws plain characters in place of box lines and symbols.

WHY    Some terminals or fonts draw box lines 2 columns wide.

HOW    It applies to the settings panel; the chat-layout plugin has its own
       ASCII lines row for the chat rows.
       Off: deck's box lines and symbols.
