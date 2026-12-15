# The AA Intelligence Index of a model + effort, from the hand-edited
# aa-scores.json beside this file ("*" = one score for every effort), and the
# model family a chart colours by, its display name and its newest-first order.
# Version: 4
# Last Changed: 2026-11-13 UTC
import json
import pathlib
import re

SCORES = json.loads(pathlib.Path(__file__).with_name("aa-scores.json").read_text(encoding="utf-8"))["scores"]
FAMILIES = ("opus", "sonnet", "haiku", "fable", "glm")
CLAUDE_ORDER = ("fable", "opus", "sonnet", "haiku")  # ties within one Claude version
CLAUDE_RE = re.compile(r"claude-(fable|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$")
GLM_RE = re.compile(r"glm-(\d+(?:\.\d+)?)(.*)$")
# z.ai has only low, high and max: its conversion of the effort Claude Code sends.
# shortcut: the default conversion; a remap by a routing proxy is not read.
ZAI_EFFORT = {"low": "low", "medium": "high", "high": "high", "xhigh": "max", "max": "max"}


def aa_score(model: str, effort: "str | None") -> "int | None":
    """The score of the longest model id `model` starts with at `effort` ("*" also serves an unknown effort); else None."""
    key = max((k for k in SCORES if (model or "").startswith(k)), key=len, default=None)
    if key is None:
        return None
    by_effort = SCORES[key]
    return by_effort.get("*") if effort is None else by_effort.get(effort, by_effort.get("*"))


def served_effort(model: str, effort: "str | None") -> "str | None":
    """The effort the model runs at: a GLM id gets z.ai's low | high | max, any other model keeps `effort`."""
    return ZAI_EFFORT.get(effort, effort) if family(model) == "glm" else effort


def family(model: str) -> str:
    """opus | sonnet | haiku | fable | glm | other, by the name in the model id."""
    return next((f for f in FAMILIES if f in (model or "")), "other")


def display_name(model: str) -> str:
    """"Opus 5.5", "Haiku 4.5" (no date), "GLM-5.3-Flash"; any other id as it is."""
    m = CLAUDE_RE.match(model or "")
    if m:
        return f"{m[1].capitalize()} {m[2]}" + (f".{m[3]}" if m[3] else "")
    m = GLM_RE.match(model or "")
    if m:
        return "GLM-" + "-".join(part.capitalize() for part in (m[1] + m[2]).split("-"))
    return model


def gen_order(model: str) -> int:
    """Sort key, newest first: Claude by version descending (ties fable, opus, sonnet, haiku), then GLM by version, then others."""
    m = CLAUDE_RE.match(model or "")
    if m:
        return (10_000 - int(m[2]) * 100 - int(m[3] or 0)) * 10 + CLAUDE_ORDER.index(m[1])
    m = GLM_RE.match(model or "")
    if m:
        major, _, minor = m[1].partition(".")
        return 1_000_000 + 10_000 - int(major) * 100 - int(minor or 0)
    return 2_000_000
