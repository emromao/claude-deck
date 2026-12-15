# Messages between sessions

Each cross-session message wakes the recipient for a full turn, costs tokens and prints to the operator’s screen.

- **Sending to a session you cannot name**: run `claude-peers` (peer name, status and AI title of each local live session) and send to the 1 session whose title matches the topic. No match: send nothing; tell your own user. Never send the same news to several sessions to find the right one.
- **A message for this session**: one addressed to this session by name, a reply to this session’s message, or a report or question from an agent this session started. Handle it as usual.
- **Any other message** (meant for another session, or news with no bearing on your task): answer in 1 line, `Peer message from <name>: not for this session.`, only: no report, no status block, no action, no reply to the sender.
