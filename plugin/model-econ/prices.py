# The model-econ price table: one row per model version, keyed by model-id
# prefix, so an Opus 4.x row never takes Opus 5.5's prices. A model id takes
# the row of the LONGEST prefix it starts with (claude-opus-5-5 before
# claude-opus-5); any other id has no price (None), never $0.
# Version: 12
# Last Changed: 2026-12-24 UTC
import re

# (prefix, input, output, cache write 5m, cache write 1h, cache read), USD per MTok.
# The Anthropic rows are the Anthropic list prices
# (claude-api skill + Claude Code 2.1.286 catalog, checked 2026-10-07; Haiku 5.5 from
# https://platform.claude.com/docs/en/about-claude/pricing, fetched 2026-10-09), copied 2026-11-05;
# Fable 5.2 and Mythos 5.2 from the same page, fetched 2026-11-19 (they share their rates);
# Opus 5.6 from the Anthropic pricing table, checked 2026-12-21;
# Sonnet 5.6 input and output from the Claude Code changelog, its cache rates those of Sonnet 5.5.
_ROWS = (
    ("claude-fable-5-2", 8, 40, 10, 16, 0.20),
    ("claude-mythos-5-2", 8, 40, 10, 16, 0.20),
    ("claude-fable-5-1", 10, 50, 12.50, 20, 0.25),
    ("claude-opus-5-6", 4, 20, 5, 8, 0.20),
    ("claude-opus-5-5", 4, 20, 5, 8, 0.20),
    ("claude-opus-5", 5, 25, 6.25, 10, 0.50),
    *((f"claude-opus-4-{n}", 5, 25, 6.25, 10, 0.50) for n in (5, 6, 7, 8)),
    # Opus 4 and 4.1; the bare Opus 4 id is dated (claude-opus-4-20250514).
    *((p, 15, 75, 18.75, 30, 1.50) for p in ("claude-opus-4-0", "claude-opus-4-1", "claude-opus-4-2025")),
    ("claude-sonnet-5-6", 2, 10, 2.50, 4, 0.10),
    ("claude-sonnet-5-5", 2, 10, 2.50, 4, 0.10),
    ("claude-sonnet-5", 2, 10, 2.50, 4, 0.20),
    ("claude-sonnet-4", 3, 15, 3.75, 6, 0.30),  # 4-0 ... 4-6 and the dated bare id
    # Haiku 5.5 at its prompts-up-to-100K rates; over 100K: 0.50/2.50, writes 0.625/1, reads 0.05.
    ("claude-haiku-5-5", 0.10, 0.50, 0.125, 0.20, 0.01),
    ("claude-haiku-4-5", 1, 5, 1.25, 2, 0.10),
    # z.ai list prices, https://docs.z.ai/guides/overview/pricing, read 2026-11-19, USD/MTok
    # (input, cached input, output). z.ai lists no cache-write charge (storage "limited-time
    # free"), so both writes price as input; a model with no cache tier takes its input rate
    # as its read, the free models price everything 0.
    ("glm-5.3", 1.4, 4.4, 1.4, 1.4, 0.26),
    ("glm-5.3-flashx-legal", 0.37, 1.25, 0.37, 0.37, 0.075),
    ("glm-5.3-flashx", 0.37, 1.25, 0.37, 0.37, 0.075),
    ("glm-5.3-flash", 0.15, 0.50, 0.15, 0.15, 0.03),
    ("glm-5.2", 1.4, 4.4, 1.4, 1.4, 0.26),
    ("glm-5.1", 1.4, 4.4, 1.4, 1.4, 0.26),
    ("glm-5", 1, 3.2, 1, 1, 0.2),
    ("glm-4.7-flashx", 0.07, 0.4, 0.07, 0.07, 0.01),
    ("glm-4.7-flash", 0, 0, 0, 0, 0),
    ("glm-4.7", 0.6, 2.2, 0.6, 0.6, 0.11),
    ("glm-4.6", 0.6, 2.2, 0.6, 0.6, 0.11),
    ("glm-4.5-x", 2.2, 8.9, 2.2, 2.2, 0.45),
    ("glm-4.5-airx", 1.1, 4.5, 1.1, 1.1, 0.22),
    ("glm-4.5-air", 0.2, 1.1, 0.2, 0.2, 0.03),
    ("glm-4.5", 0.6, 2.2, 0.6, 0.6, 0.11),
    ("glm-4-32b-0414-128k", 0.1, 0.1, 0.1, 0.1, 0.1),
    ("glm-4.5-flash", 0, 0, 0, 0, 0),
    # OpenAI list price, https://developers.openai.com/api/docs/pricing, read 2026-11-09, standard tier.
    # OpenAI's 30-minute cache write sits in the 5m column, its 12-hour write in the 1h column.
    # shortcut: the rates of a prompt up to 272K input tokens (over it: input x2, output x1.5), add a tier when long prompts matter.
    # OpenAI standard tier, read 2026-12-12.
    # shortcut: 12h write = 2x 30m write, as the other GPT rows; derived, not from the OpenAI page
    ("gpt-6.3-astra", 8, 40, 10, 20, 0.40),
    ("gpt-6.2-sol", 2, 10, 2.50, 5, 0.10),
    ("gpt-6.2-astra", 8, 40, 10, 20, 0.40),  # Standard tier derived as Ultrafast/3.
    ("gpt-6.1-sol", 2, 10, 2.50, 5, 0.10),
    ("gpt-6.1-terra", 1, 5, 1.25, 2.50, 0.05),
    ("gpt-6-luna", 0.10, 0.50, 0.125, 0.25, 0.01),
)
PRICE_ROWS = tuple(sorted(_ROWS, key=lambda r: -len(r[0])))  # longest prefix first

# The model each Claude Code alias (opus, sonnet, ...) resolves to.
ALIASES = {"opus": "claude-opus-5-6", "sonnet": "claude-sonnet-5-6", "haiku": "claude-haiku-5-5", "fable": "claude-fable-5-2"}


def price_row(model: str) -> "tuple | None":
    """The row of the longest prefix `model` starts with, or None. A bare family id
    (claude-opus), as a gateway can record it, takes the row of its alias's model;
    a routing prefix "<word>/" and a routing suffix "@..." are stripped first."""
    # shortcut: assumes the gateway serves the alias's current model, add a setting if one pins an older one.
    model = model or ""
    model = model.split("@", 1)[0]
    if "/" in model:
        model = model.split("/", 1)[1]
    model = ALIASES.get(model[len("claude-"):] if model.startswith("claude-") else model, model)
    return next((r for r in PRICE_ROWS if model.startswith(r[0])), None)


# A Claude id's family, major and minor; a date after the version (claude-opus-4-20250514) is no minor.
_VERSION = re.compile(r"claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?!\d)")


def _version(model: str) -> "tuple | None":
    """(family, (major, minor)) of a Claude id; None for another id."""
    m = _VERSION.search(model or "")
    return m and (m[1], (int(m[2]), int(m[3] or 0)))


def newer_than_table(model: str) -> bool:
    """Whether a Claude model is newer than each row of its family: with a row, it is priced as an
    older model (claude-opus-5-7 takes the claude-opus-5 row)."""
    found = _version(model)
    known = [v[1] for v in (_version(row[0]) for row in PRICE_ROWS) if found and v and v[0] == found[0]]
    return bool(known) and found[1] > max(known)


FAST_MODELS = ("claude-opus-5-6", "claude-opus-5-5", "claude-fable-5-2")


def cache_writes(usage: dict) -> "tuple[int, int]":
    """(5m, 1h) cache write tokens. What the total holds beyond the split counts as 5m: a gateway can send a 0/0 split beside a total."""
    split = usage.get("cache_creation")
    split = split if isinstance(split, dict) else {}
    w5, w1, total = (n if isinstance(n, (int, float)) else 0 for n in (
        split.get("ephemeral_5m_input_tokens"), split.get("ephemeral_1h_input_tokens"), usage.get("cache_creation_input_tokens")))
    return w5 + max(0, total - w5 - w1), w1


def prompt_tokens(usage: dict) -> int:
    return (usage.get("input_tokens") or 0) + (usage.get("cache_read_input_tokens") or 0) + sum(cache_writes(usage))


def rates(usage: dict, model: str) -> "tuple | None":
    """API list prices, including the request's prompt tier and speed."""
    row = price_row(model)
    if row is None:
        return None
    values = row[1:]
    if row[0] == "claude-haiku-5-5" and prompt_tokens(usage) > 100_000:
        values = (0.50, 2.50, 0.625, 1, 0.05)
    if usage.get("speed") == "fast" and row[0] in FAST_MODELS:
        values = tuple(rate * 2 for rate in values)
    return values


def usage_cost(usage: dict, model: str) -> "float | None":
    """USD for one message's usage at `model`'s row; None for a model with no row."""
    row = rates(usage, model)
    if row is None:
        return None
    tokens = (usage.get("input_tokens") or 0, usage.get("output_tokens") or 0, *cache_writes(usage), usage.get("cache_read_input_tokens") or 0)
    return sum(n * rate for n, rate in zip(tokens, row)) / 1e6
