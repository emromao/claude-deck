# The model-economics page: page.html beside this file with the extract inlined
# as JSON at /*EXTRACT*/ and the AA source line at /*AA_SOURCE*/. The page can be
# published (a claude.ai artifact): the extract holds no grade reason, which can
# quote session text (test_extract.py checks it).
# Version: 2
# Last Changed: 2026-12-24 UTC
import html
import json
import os
from pathlib import Path

HERE = Path(__file__).parent
TEMPLATE = (HERE / "page.html").read_text(encoding="utf-8")
_AA = json.loads((HERE / "aa-scores.json").read_text(encoding="utf-8"))
AA_SOURCE = f"{_AA['source']}; index {_AA['index']}"


def render_page(extract: dict) -> str:
    """The page with `extract` inlined."""
    data = json.dumps(extract, allow_nan=False)
    # No "<" in the data, so a model id like "</script>" cannot end the script tag; JSON.parse reads < back as "<".
    data = data.replace("<", "\\u003c")
    page = TEMPLATE.replace("/*AA_SOURCE*/", html.escape(AA_SOURCE, quote=False))
    return page.replace("/*EXTRACT*/", data, 1)


def write_page(data: Path, extract: dict) -> Path:
    """The page of `extract` atomically to data/model-econ.html; that path."""
    path = data / "model-econ.html"
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(render_page(extract), encoding="utf-8")
    os.replace(tmp, path)
    return path
