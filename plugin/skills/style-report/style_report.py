# Compares the output styles on real replies: 1 Markdown table row per style and model.
# Version: 2
# Last Changed: 2026-11-15 UTC
from __future__ import annotations

import argparse
import datetime
import pathlib
import statistics
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from _metrics import counts
from _replies import Reply, claude_dir, scan

MIN_COUNTED = 10  # fewer counted replies in a row: its % and /100 cells show "-"
MIN_WORDS = 15  # a reply of this many words or fewer counts only in the replies column

HEADER = ["style", "model", "replies", "FOR YOU last %", "first line plain neg %",
          "plain neg /100", "bold neg /100", ">15 words %", "dash+semi /100",
          "contractions /100", "modals /100", "median words"]


def _row(style: str, model: str, replies: list[Reply]) -> list[str]:
    counted = [c for c in (counts(r.text) for r in replies) if c["words"] > MIN_WORDS]
    if len(counted) < MIN_COUNTED:
        return [style, model, str(len(replies))] + ["-"] * (len(HEADER) - 3)
    n = len(counted)

    def total(*keys: str) -> int:
        return sum(c[k] for c in counted for k in keys)

    sentences = total("sentences")
    return [style, model, str(len(replies))] + [f"{v:.1f}" for v in (
        100 * total("for_you_last") / n,
        100 * total("first_line_plain_neg") / n,
        100 * total("plain_neg") / n,
        100 * total("bold_neg") / n,
        100 * total("long_sentences") / sentences if sentences else 0.0,
        100 * total("dashes", "semicolons") / n,
        100 * total("contractions") / n,
        100 * total("modals") / n,
    )] + [f"{statistics.median(c['words'] for c in counted):g}"]


def table(rows: list[Reply]) -> str:
    groups: dict[tuple[str, str], list[Reply]] = {}
    for reply in rows:
        groups.setdefault((reply.style, reply.model), []).append(reply)
    lines = [HEADER, ["---"] * len(HEADER)]
    lines += [_row(style, model, groups[(style, model)]) for style, model in sorted(groups)]
    return "\n".join("| " + " | ".join(cells) + " |" for cells in lines)


def _days(value: str) -> int:
    days = int(value)
    if not 1 <= days <= 365:
        raise argparse.ArgumentTypeError("must be 1 to 365")
    return days


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Compare the output styles on real replies.")
    parser.add_argument("--days", type=_days, default=14, help="days back to read (1 to 365)")
    parser.add_argument("--config", type=pathlib.Path,
                        default=pathlib.Path(claude_dir()))
    args = parser.parse_args(argv)
    since = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=args.days)
    rows = scan(args.config, since)
    print(table(rows) if rows else f"no replies in the last {args.days} days")
    return 0


if __name__ == "__main__":
    sys.exit(main())
