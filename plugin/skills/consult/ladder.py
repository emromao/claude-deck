# Version: 3
# Last Changed: 2026-12-24 UTC
# Computes the manager's model and effort for /deck:consult and /deck:escalate: the session's pair
# (its pin file while the pin row is on, else --model and --effort, settings.json effortLevel, high)
# one step up the 2 ladder settings, plus the session's transcript path and peer name. Prints 1 JSON
# line; exit 2 when the model has no ladder step. Stdlib only; it reads local files only.
from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import sys

MODEL_KEYS = ("opus", "sonnet", "haiku", "fable")
EFFORT_KEYS = ("low", "medium", "high", "xhigh", "max")
# A target that has no xhigh or max effort takes high.
CLAMPED = {"sonnet", "haiku"}
LIST_JSON = pathlib.Path(__file__).resolve().parents[2] / "settings" / "list.json"


def _read_json(path: pathlib.Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


ROW_DEFAULTS = {row.get("key"): row.get("default") for row in _read_json(LIST_JSON) or [] if isinstance(row, dict)}


def parse_ladder(text: str, keys: tuple[str, ...]) -> dict[str, str]:
    """A ladder text, space-separated from>to pairs over keys with no repeated from; ValueError else."""
    pairs = text.split() if isinstance(text, str) else []
    if not pairs:
        raise ValueError("empty ladder")
    ladder: dict[str, str] = {}
    for pair in pairs:
        parts = pair.split(">")
        if len(parts) != 2 or parts[0] not in keys or parts[1] not in keys or parts[0] in ladder:
            raise ValueError(f"bad ladder step {pair}")
        ladder[parts[0]] = parts[1]
    return ladder


DEFAULT_MODELS = parse_ladder(ROW_DEFAULTS.get("claude.consultModels"), MODEL_KEYS)
DEFAULT_EFFORTS = parse_ladder(ROW_DEFAULTS.get("claude.consultEfforts"), EFFORT_KEYS)


def family(model_id: str) -> str | None:
    """A model's family from its alias, 1M alias, id or gateway id (familyOf in deck/hooks/pin.ts,
    plus a GPT id, which climbs from the opus step)."""
    name = next((name for name in MODEL_KEYS
                 if model_id == name or model_id.startswith(f"{name}[") or f"-{name}-" in model_id), None)
    if name is None and re.match(r"(?:[\w.-]+/)?gpt-", model_id):
        return "opus"
    return name


def step(model_id: str, effort: str, models: dict, efforts: dict) -> tuple[str, str]:
    """The pair one ladder step above (model_id, effort); LookupError when either has no step."""
    name = family(model_id)
    if name not in models:
        raise LookupError(f"no ladder step for model {model_id}")
    if effort not in efforts:
        raise LookupError(f"no ladder step for effort {effort}")
    target, level = models[name], efforts[effort]
    if target in CLAMPED and level in ("xhigh", "max"):
        level = "high"
    return target, level


def _ladder(config: dict, key: str, keys: tuple[str, ...], default: dict) -> dict:
    text = config.get(key)
    if text is None:
        return default
    try:
        return parse_ladder(text, keys)
    except ValueError as err:
        print(f"ladder: {key} {err}; the default is used", file=sys.stderr)
        return default


def _peer(claude_dir: pathlib.Path, session: str) -> str | None:
    for path in sorted((claude_dir / "sessions").glob("*.json")):
        data = _read_json(path)
        if isinstance(data, dict) and data.get("sessionId") == session and isinstance(data.get("name"), str):
            return data["name"]
    return None


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="The manager's model and effort, one ladder step up.")
    parser.add_argument("--session", required=True)
    parser.add_argument("--model")
    parser.add_argument("--effort", choices=EFFORT_KEYS)
    parser.add_argument("--kind", required=True, choices=("consult", "escalate"))
    args = parser.parse_args(argv)
    # The id names files and a glob below: a UUID-like word only.
    if not re.fullmatch(r"[A-Za-z0-9_-]+", args.session):
        print("ladder: bad session id", file=sys.stderr)
        return 2

    home = os.environ.get("HOME", "")
    claude_dir = pathlib.Path(os.environ.get("CLAUDE_CONFIG_DIR") or f"{home}/.claude")
    cache = pathlib.Path(os.environ.get("XDG_CACHE_HOME") or f"{home}/.cache")
    config = _read_json(claude_dir / "claude-deck" / "config.json")
    config = config if isinstance(config, dict) else {}
    pin_on = config.get("claude.pinModelEffort")
    pin_on = pin_on if isinstance(pin_on, bool) else ROW_DEFAULTS.get("claude.pinModelEffort", True) is not False
    file_id = re.sub(r"[^\w-]", "_", args.session)  # fileId in deck/hooks/config.ts
    pin = _read_json(cache / "claude-deck" / "pin" / f"{file_id}.json") if pin_on else None
    pin = pin if isinstance(pin, dict) else {}
    settings = _read_json(claude_dir / "settings.json")
    settings = settings if isinstance(settings, dict) else {}

    model = pin.get("model") if isinstance(pin.get("model"), str) and pin.get("model") else args.model
    if not model:
        print("ladder: no model known", file=sys.stderr)
        return 2
    effort = next((one for one in (pin.get("effort"), args.effort, settings.get("effortLevel"))
                   if isinstance(one, str) and one in EFFORT_KEYS), "high")
    models = _ladder(config, "claude.consultModels", MODEL_KEYS, DEFAULT_MODELS)
    efforts = _ladder(config, "claude.consultEfforts", EFFORT_KEYS, DEFAULT_EFFORTS)
    try:
        target, level = step(model, effort, models, efforts)
    except LookupError as err:
        print(f"ladder: {err.args[0]}", file=sys.stderr)
        return 2
    transcript = next((p for p in sorted((claude_dir / "projects").glob(f"*/{args.session}.jsonl")) if p.is_file()), None)
    print(json.dumps({"from_model": model, "from_effort": effort, "model": target, "effort": level,
                      "transcript": str(transcript) if transcript else None, "peer": _peer(claude_dir, args.session)}))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
