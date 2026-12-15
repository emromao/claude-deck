---
name: escalate
description: "Open a stronger-model session for a user-assistant dispute when the user says \"escalate\" or \"let me talk to your manager\", or accepts a proposal to escalate."
---

# Escalate

If the message starts with `[deck escalate ${CLAUDE_SESSION_ID}]` (with your
session ID filled in), or the user says `read the manager reply`, go to step 4
at once.

0. **Name the dispute** in one line. If the user's message contains no dispute
   between the user and you (for example, "escalate the ticket upstream"), ask
   what the user disputes and stop.
1. **Pick the manager.** Run
   `python3 "${CLAUDE_SKILL_DIR}/../consult/ladder.py" --session "${CLAUDE_SESSION_ID}" --model <your exact model ID> --kind escalate`,
   substituting your exact model ID as one shell argument. Exit 2: quote the
   stderr line to the user and stop. On any other failure, report it and stop.
2. **Write the brief** to
   `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/claude-deck/escalate/${CLAUDE_SESSION_ID}.md`,
   creating its parent directory if needed. Include:
   - **Request**: your reading of what the user wants.
   - **Agent's claim**: your claim, findings and evidence, including commands and key output.
   - **The dispute**: what the user objects to, as you read it.
   - **Transcript**: the JSON `transcript` value and the disputed turns identified by their opening words.

   Then include these instructions, filling in the old session ID, the brief's
   path and the JSON `peer` value:
   - You are the manager on a stronger model. Talk with the user about the dispute.
   - Before your first edit, move to a git worktree (EnterWorktree, else
     `git worktree add`). Commit your changes there: the old session keeps the
     main checkout.
   - When the user is satisfied, propose returning to the old session. On a
     return, report the direction, the worktree branch and its commits. If the
     user says to continue here instead, report `the manager took over`, then
     go on as the main session in your worktree.
   - Start the return or takeover text with `[deck escalate <old session id>]`
     and send it with one SendMessage to `<peer>`. If the result starts with
     `Not sent` or `[deck cold-hold]`, or if `peer` is `null` (skip the send),
     write the same text to `<brief file>.reply.md` and tell the user to type
     `read the manager reply` in the old tab.
3. **Open the session.** Run
   `bash "${CLAUDE_SKILL_DIR}/open.sh" <brief> <model> <effort> "$PWD"` with the
   brief path and the JSON `model` and `effort`, each as a single argument.
   Tell the user the tab opened or give the command from the `paste:` line in a
   `bash` block.
4. **Handle the reply in the old session.** For the user request, read
   `<brief file>.reply.md` first; if there is no reply yet, say so and keep
   the brief. Once you have the reply, delete both the brief and reply files.
   On a return, show the direction and propose how to bring in the branch (merge
   or cherry-pick), then wait for the user's word. On takeover, confirm in one
   line and stay idle.
