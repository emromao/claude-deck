## layout.frameHold
WHAT   Stop the display blink, by the route this Claude Code build allows.

WHY    The engine draws some updates in 2 screen draws, and the half-done
       screen shows between them.

HOW    Route 1, the engine patch: deck builds a patched copy per engine
       version, which holds the frame and lets deck draw the streaming reply.
       Route 2, the output hold, when the engine takes no patch (a compiled
       build): Claude's output passes through the wrapper's key filter. Deck
       tells the filter when a Live reply ends, and the filter keeps the
       output until the finished row is drawn, 0.4 s at most.
       Needs Launch wrapper On; route 2 needs python3 and Live reply On.
       A -p or --print run starts the original engine. Takes effect at the
       next start of claude. The health tab names the active route.

COST   Route 1: the first launch builds a patched copy in the local cache.
       Route 2: all of Claude's screen output passes through 1 more process.

SEE    Live reply · Stream colours · Key filter

## layout.map
WHAT   Show a scrollbar on the right of the chat: ▲, a draggable thumb, ▼.

WHY    A long chat gives no sign of where the view stands in it.

HOW    With Frame hold On and an engine that takes the patch, the patched engine
       keeps 1 column for the bar in the chat. A compiled build takes no patch: no bar.
       A click on the track jumps there; the arrows move 3 rows.
       Full-screen display only.

COST   The bar takes 1 column from the chat text.

SEE    Frame hold

## layout.liveReply
WHAT   Draw the original engine's streaming reply with the format of a finished reply.

WHY    The original engine streams a reply as plain text.
       Headings, tables, bold words and code boxes appear only when the reply ends.

HOW    Deck holds the streaming text back and draws it above the spinner line.
       The engine's finished row takes over when the reply ends.
       Full-screen display only. The patched engine needs none of this.
       Off: the engine's plain preview, with Stream colours if On.

COST   Deck draws the whole reply again for each new line of a long reply.

SEE    Stream colours · Signal colour · Frame hold

## layout.streamColours
WHAT   Add deck colours to the original engine's streaming reply.
       Only 2 colours: Signal colour and the Code box fill.

WHY    Keep reply colours consistent before and after the reply ends.

HOW    Deck adds the colour codes only in the full-screen display.
       The original engine miscounts replies with these codes and draws blank rows.
       Unset colours mean no codes; the Code box fill must be a #rrggbb value.

BEFORE On: 1 streamed reply carries deck colours, then blank rows appear.
AFTER  Off: that 1 reply has no deck colours and no blank rows.

GAIN   On keeps deck colours while the original engine streams.

COST   The original engine's height count leaves blank rows after long replies.

SEE    Frame hold

## claude.maxProseWidth
WHAT   The columns a reply's prose wraps at: Claude Code's own rows and deck's reply and
       summary rows alike. Empty: the pane's full width.

WHY    Full-width lines run past a comfortable read; a cap keeps every reply one width.

HOW    Deck saves the number in ~/.claude/settings.json, 40 or more. Code boxes keep the
       Code block space and Code block width rows of this tab.

SEE    Code block space · Code block width

## chat.contrast
WHAT   Adjust chat text colours to reach 4.5:1 contrast against their fill.

WHY    Text with low contrast is hard to read.

HOW    Deck checks normal and mouseover text against their backgrounds.
       It shifts low-contrast hex colours toward black or white until they reach 4.5:1.
       Non-hex colours stay unchanged; Mono skips these settings.

BEFORE 1 hex text cell below 4.5:1 keeps its selected colour with lift Off.
AFTER  Lift On adjusts that 1 cell to reach at least 4.5:1.

GAIN   Low-contrast text becomes easier to read.

COST   The displayed text colour can differ from your selected colour.

## layout.sendMessage
WHAT   A SendMessage result opens to the message it sent.
       An AskUserQuestion result opens to each question and its answer.

WHY    Claude Code shows only "sent" for a SendMessage result.

HOW    Deck keeps the sent text and draws it beside a dotted line.
       A failed call keeps Claude Code's own result.
       Off: Claude Code's own result rows. Full-screen display only.

SEE    Fold tool results

## layout.cleanCopy
WHAT   A mouse selection copies the message text, not the screen cells.

WHY    The raw copy holds the prompt box margin, padding and the sent time.

HOW    Deck checks the selection every 50 ms and rewrites the copy for 3 s.
       A prompt row copies its own source text.
       Other rows lose their layout characters.
       It needs Claude Code's copyOnSelect setting On. Off: the raw copy stays.

COST   An idle session runs a check every 250 ms.

SEE    ASCII lines

## layout.turnEndRow
WHAT   Deck's metrics line replaces Claude Code's row at the end of a turn.

WHY    One row at the turn end shows the turn's numbers.

HOW    Deck draws the numbers it recorded for that turn.
       A turn with no recorded numbers keeps Claude Code's row.
       Off: Claude Code draws its own row, with no metrics line.
       Full-screen display only.

SEE    Recency fade

## layout.chatView
WHAT   full: every row shows. texts: each turn's steps fold into 1 line.
       compact: the steps and the texts fold; the last text stays.

WHY    A long turn with many tool calls fills the screen.

HOW    The folded line reads "Ran N steps" with the newest tool.
       The leader key Alt+A t switches to the next view.
       Full-screen display only.

SEE    Errors visible · Leader keys

## layout.compactKeep
WHAT   A failed call shows 1 red row under its closed group or folded line.

WHY    A folded failure would look like a success.

HOW    Deck draws 1 row per failed call outside the closed section.
       Off: only the count on the head row; the rows stay inside.

SEE    Chat view · Questions visible

## layout.keepQuestions
WHAT   An AskUserQuestion shows under the folded line, open to each
       question and its answer.

WHY    A folded question hides what the person chose.

HOW    The question row stays out of the "Ran N steps" count and opens by
       default; a click closes it.
       Off: the question folds into the line with the other steps.
       Full-screen display only.

SEE    Chat view · Errors visible

## layout.recencyFade
WHAT   Rows of older turns dim. The previous turn dims 1 level, older turns 2.

WHY    The current turn stands out from earlier ones.

HOW    Deck binds each row to its turn and draws it in a faded colour.
       Error red and hover fills never fade.
       Off: every row draws at full brightness. Full-screen display only.

SEE    Fade divider

## layout.fadeDivider
WHAT   A line above the prompt of the oldest bright turn.
       Choose its character: ⠒, ┈ or ┄; off draws no line.

WHY    The line marks where the dimmed rows end.

HOW    Deck draws it only while Recency fade is On.
       With ASCII lines On, deck uses a plain character.

SEE    Recency fade · ASCII lines

## layout.signalColour
WHAT   Bold words and ↗ links in a reply draw in colour.

WHY    Claude Code draws them with no colour of their own.

HOW    Deck draws paragraphs and lists up to 2 levels deep as its own text.
       Fences, tables, headings and quotes stay Claude Code's Markdown.
       Off: Claude Code's Markdown for the whole reply.

SEE    Choice IDs · Stream colours

## layout.choiceIds
WHAT   List IDs in a reply, such as A1 or B2, draw in colour.

WHY    Coloured IDs are easy to find when you answer by ID.

HOW    Deck draws the reply blocks that hold an ID as its own text.
       Off: the IDs keep the reply's text colour.

SEE    Signal colour · Cite links

## layout.citeLinks
WHAT   An ID that a reply or your message cites, such as A2, links to its list item.

WHY    You find a cited item without scrolling back for it.

HOW    Deck underlines the cite as A2↗. Hover shows the item; a click scrolls to it and
       lights it until your next prompt. Fullscreen only. Off: cites stay plain text.
       Colours: Cite highlight and Cite card; empty or Mono, the item ends in ◀.

SEE    Choice IDs · Cite highlight · Cite card

## layout.codeIndent
WHAT   The columns between the reply text and a code box: 0 to 20.
       prompt: the box starts where the prompt box starts.

WHY    Space sets the code apart from the prose around it.

HOW    Deck reads the value as it draws each code box. The default is 5.

SEE    Code block width · Prose width

## layout.codeWidth
WHAT   The code box width: 30 to 500 columns.
       prompt: the box ends where the prompt box ends.

WHY    A narrow box keeps long code lines easy to follow.

HOW    Empty: the box runs to the end of the screen. The code wraps inside it.

SEE    Code block space · Prose width

## layout.widthNote
WHAT   A prompt tells Claude the columns a line of a diagram, chart or table holds.

WHY    Claude draws without the pane width; a long line wraps and breaks the drawing.

HOW    Deck adds 1 context line to a prompt when the budget differs from the last sent.
       The budget: the Prose width when narrower, else the code box's text room.
       A /clear or a resume sends it again. Off: no line.

COST   1 context line per change of the budget.

SEE    Prose width · Code block width

## select.enabled
WHAT   Select prompt text with Shift+arrows, Ctrl+Shift+arrows,
       Shift+Home, Shift+End and Ctrl+A.

WHY    Claude Code's prompt has no keyboard selection of its own.

HOW    Deck draws the highlight in the colours tab's palette.
       You can replace, delete or copy the selection with Ctrl+C.
       Off: every key goes to Claude Code and no highlight draws.

## select.leaderKeys
WHAT   Alt+A then 1 key: m model, o mode, e effort, y todos, c cache stop,
       t chat view, u deck menu, f band.

WHY    One prefix reaches the common actions without typing a command.

HOW    Deck writes the chords to ~/.claude/keybindings.json.
       Off: deck removes them from that file.

SEE    Chat view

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
       Contrast lift also takes black or white as the screen background.

SEE    Theme by deck

## chat.mono
WHAT   The chat draws in no colour of deck's own.

WHY    Some terminals or eyes need plain text without added colours.

HOW    Deck leaves its colours and its grey hover off.
       Contrast lift then makes no changes.
       Off: deck's colours apply.

## layout.spacing
WHAT   1 blank row above and below Claude's text, and none elsewhere.

WHY    The space marks the replies; tool rows stay close.

HOW    Off: every row keeps Claude Code's blank top row, with the timeline
       through it. Full-screen display only.

## layout.imageLinks
WHAT   Timeline links join the [Image #n] rows under a prompt.

WHY    The links show which image rows belong to that prompt.

HOW    Deck draws the links only while the prompt and every image row show.
       A prompt with images only gets no links.
       Off: Claude Code's own rows.

SEE    Image thumbnails

## layout.imageThumbnails
WHAT   Pasted images show as tiles above the prompt.

WHY    You see the images without opening them.

HOW    In a terminal that draws pictures, the label opens it big in the chat.
       The close button under the picture, or the label again, removes it.
       Off: deck neither draws nor reads the images.

SEE    Image links

## layout.ascii
WHAT   Deck draws plain characters in place of box lines and symbols.

WHY    Some terminals or fonts draw box lines 2 columns wide.

HOW    It applies to the chat rows, the settings panel, the fade divider
       and the clean copy.
       Off: deck's box lines and symbols.

SEE    Fade divider · Clean copy
