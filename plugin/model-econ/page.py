# The model-economics page: page.html beside this file with the extract inlined
# as JSON at /*EXTRACT*/ and the AA source line at /*AA_SOURCE*/. The publish
# copy (a claude.ai artifact) drops every grade reason, since a reason quotes
# session text.
# Version: 1
# Last Changed: 2026-11-05 UTC
import html
import json
import os
from pathlib import Path

HERE = Path(__file__).parent
TEMPLATE = (HERE / "page.html").read_text(encoding="utf-8")
_AA = json.loads((HERE / "aa-scores.json").read_text(encoding="utf-8"))
AA_SOURCE = f"{_AA['source']}; index {_AA['index']}"


def _drop_reasons(obj):
    if isinstance(obj, dict):
        return {k: _drop_reasons(v) for k, v in obj.items() if k != "reason"}
    if isinstance(obj, list):
        return [_drop_reasons(v) for v in obj]
    return obj


def render_page(extract: dict, publish: bool = False) -> str:
    """The page with `extract` inlined; `publish` drops every `reason` key at any depth."""
    data = json.dumps(_drop_reasons(extract) if publish else extract, allow_nan=False)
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
