# Claude Deck

Claude Code plugin for the colors, settings, and subagent defaults. This release branch contains the public marketplace package. It needs Claude Code 2.1.352 or later.

Since 0.181.0 the chat layout and the metrics line, and since 0.182.0 the status line, are no longer part of deck. They live in 2 separate plugins, which this package does not contain: [chat-layout](https://github.com/emromao/chat-layout) and [statusbar](https://github.com/emromao/statusbar).

Since 0.192.0 the cold cache guards are no longer part of deck. They live in [contextmon](https://github.com/emromao/contextmon) 0.6.71 or later. Their switches do not carry over: turn them on again there.

## Install

In a terminal on Linux or WSL, replace `OWNER` with the GitHub owner shown above this README:

```sh
claude plugin marketplace add OWNER/claude-deck#release
claude plugin install deck@claude-deck
```

Restart Claude Code.

## Update

```sh
claude plugin marketplace update claude-deck
claude plugin update deck@claude-deck
```

Restart Claude Code after the update.

## Differences from the archive installer

Marketplace installation does not install the optional launcher on PATH. Features that require that launcher, including Frame hold and next-session setting overrides, need separate setup. Managed settings on a work PC can also restrict plugins and live stream colors; ask the administrator about local policy.
