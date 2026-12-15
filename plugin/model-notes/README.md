# Model notes

One file per model id: `<model id>.md`. The hook `hooks/model-notes.py` gives the file of the session's model to Claude at SessionStart (startup, resume, clear, compact) and at PostModelSwitch. Every line costs context in every session on that model, so a line must earn its place.

## Rules for a note line

1. One line states one behaviour of that model and its correction, taken from the model's prompting page. The last line of the file is `Source: <url>, read <date>`.
2. No line about the shape of a reply: format, length, order, wording or report structure. The output style owns those.
3. No line that repeats a text every session already loads: the Claude Code system prompt, a tool description, the deck coding rules. Read those before you add a line; a prompting page's advice is often already in the system prompt for that model.
4. A line holds for every deck user. A house rule goes in the user's `CLAUDE.md`.
5. On a conflict with the output style, the output style wins: delete the note line.
