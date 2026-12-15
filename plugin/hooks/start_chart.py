"""Render 19-bucket start-context series (12 weekly + 7 daily, oldest first) as bar charts."""
from __future__ import annotations

GLYPHS = " ▁▂▃▄▅▆▇█"
AXIS = "     └" + "─" * 36 + "┴" + "─" * 14
LABELS = " " * 6 + "12 weeks".center(36) + " " + "7 days".center(14)


def top_of(*series: list[float | None]) -> int:
    highest = max((v for rows in series for v in rows if v is not None), default=0)
    return max(20000, int(-(-highest // 20000)) * 20000)  # a median can be a float


def _when(i: int) -> str:
    """The age of bucket i: 0..11 weekly (oldest first), 12..18 daily (18 is today)."""
    if i < 12:
        return "%d wk ago" % (12 - i)
    return {18: "today", 17: "yesterday"}.get(i, "%d days ago" % (18 - i))


def _chart(title: str, buckets: list[float | None], top: int) -> list[str]:
    lines = [title]
    for r in (4, 3, 2, 1):
        cells = []
        for i, v in enumerate(buckets):
            if i == 12:
                cells.append("│")
            if v is None:
                cells.append("   " if i < 12 else "  ")
            else:
                lv = v / top * 32 - (r - 1) * 8
                g = GLYPHS[max(0, min(8, int(lv)))]
                cells.append(g * 2 + " " if i < 12 else g + " ")
        lines.append("%3dK ┤" % (top * r / 4 / 1000) + "".join(cells))
    lines += [AXIS, LABELS]
    filled = [i for i, v in enumerate(buckets) if v is not None]
    if filled:
        a, b = filled[0], filled[-1]
        first, last = buckets[a], buckets[b]
        change = "%dK (%s) → %dK (%s)" % (first / 1000, _when(a), last / 1000, _when(b))
        if first:  # a median of 0 has no percent change
            change += "  (%+d%%)" % round((last / first - 1) * 100)  # round: 40/50 is -19.99..
    else:
        change = "no sessions yet"
    lines.append(change.rjust(57))
    return lines


def render(left: tuple[str, list[float | None]], right: tuple[str, list[float | None]], layout: str) -> list[str]:
    top = top_of(left[1], right[1])
    l_lines = _chart(left[0], left[1], top)
    r_lines = _chart(right[0], right[1], top)
    if layout == "stacked":
        return [ln.rstrip() for ln in l_lines] + [""] + [ln.rstrip() for ln in r_lines]
    # A divider at column 59 parts the 2 charts; the right chart still starts at column 62.
    return [(a.ljust(59) + "│  " + b).rstrip() for a, b in zip(l_lines, r_lines)]
