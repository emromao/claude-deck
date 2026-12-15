# Claude Deck

Claude Code plugin for the chat layout, status line, metrics, and settings. This release branch contains the public marketplace package.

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
