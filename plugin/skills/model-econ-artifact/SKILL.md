---
name: model-econ-artifact
description: Publish deck's model economics page (model-econ.html) as a claude.ai artifact with Claude Code's Artifact tool and return its link. Run from the deck Models tab's Artifact row, after its confirm.
disable-model-invocation: true
---

# Model economics artifact

Publish one file and return its link. Publishing sends the page to claude.ai: the deck panel asked
the operator first. The page holds models, counts, costs and scores, and no text from sessions.

1. **Check for the tool.** Look for a tool named `Artifact` in your tool list. When there is none,
   reply with exactly this line and stop, with no tool call:
   `The Artifact tool is not in this Claude Code: nothing was published. Use HTML file or HTTP server in deck's Models tab.`
2. **The file** is `<claude dir>/claude-deck/model-econ/model-econ.html`, where
   `<claude dir>` is `$CLAUDE_CONFIG_DIR` when set, else `$HOME/.claude`. Run one Bash call:
   `f="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/claude-deck/model-econ/model-econ.html"; test -s "$f" && echo "$f"`.
   No path printed: reply `No model-econ.html yet: press Refresh in deck's Models tab, then Artifact when the job has run.` and stop.
3. **Publish** that file, and only that file, with the Artifact tool, as an HTML artifact titled
   `Model economics`: pass its path when the tool takes a file, else its whole text read with Read.
   Never publish another file of that folder: the session files hold grade reasons that can quote session text.
4. **Reply** with the artifact's link on one line and nothing else. When the tool refuses or fails,
   reply with its error on one line and stop; do not retry.
