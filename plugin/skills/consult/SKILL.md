---
name: consult
description: "Ask a stronger model to review a user-assistant dispute when the user says \"consult\" or \"ask your manager\", or accepts a proposal to consult."
---

# Consult

0. **Name the dispute** in one line. If the user's message contains no dispute
   between the user and you (for example, "consult the docs"), ask what the user disputes and stop.
1. **Pick the reviewer.** Run
   `python3 "${CLAUDE_SKILL_DIR}/ladder.py" --session "${CLAUDE_SESSION_ID}" --model <your exact model ID> --kind consult`,
   substituting your exact model ID as one shell argument. Exit 2: quote the
   stderr line to the user and stop. On any other failure, report it and stop.
2. **Write the brief** for the reviewer:
   - **Request**: your reading of what the user wants.
   - **Agent's claim**: your claim, findings and evidence, including commands and key output.
   - **The dispute**: what the user objects to, as you read it.
   - **Transcript**: the JSON `transcript` value and the disputed turns identified by their opening words.
3. **Call the Agent tool** once with `subagent_type: "deck:manager"`, the JSON
   `model` and `effort` as the corresponding tool arguments, and the brief as the prompt.
4. **Show the report verbatim** in a quote block before adding your own comment
   and then proposing a next step. Wait for the user's instruction; do not act
   on any verdict on your own.
