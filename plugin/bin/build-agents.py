#!/usr/bin/env python3
# Builds the deck coder agents into <plugin root>/agents/<name>.md from
# <plugin root>/agent-src/ plus an optional local file
# <claude dir>/claude-deck/agents/<name>.local.md (docs/specs/
# 2026-11-13-deck-coder-agents-design.md, D1 to D12). Each warning or error
# is 1 stderr line; exit 1 on an error, 0 otherwise.
# Version: 8
# Last Changed: 2026-12-10 UTC
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import tempfile
from contextlib import nullcontext
from pathlib import Path

try:
    import fcntl
except ImportError:
    fcntl = None

AGENTS = ('coder', 'coder-expert', 'manager')


def parse_head(text: str) -> tuple[dict[str, str], str]:
    """Splits a `---` head block into key -> raw value and the body after it.

    No head: ({}, text). A line of another shape raises ValueError (D8).
    """
    text = text.replace('\r\n', '\n')
    if not text.startswith('---\n'):
        return {}, text
    head: dict[str, str] = {}
    lines = text.split('\n')
    for i in range(1, len(lines)):
        line = lines[i]
        if line == '---':
            return head, '\n'.join(lines[i + 1:])
        if ':' not in line or line.lstrip().startswith('-'):
            raise ValueError(f'bad head line: {line}')
        key, _, value = line.partition(':')
        head[key.strip()] = value.strip()
    raise ValueError('head block has no closing ---')


def split_list(value: str) -> list[str]:
    value = value.strip()
    if value.startswith('[') and value.endswith(']'):
        value = value[1:-1]
    return [item.strip() for item in value.split(',') if item.strip()]


def merge(generic: dict[str, str], local: dict[str, str]) -> tuple[dict[str, str], list[str]]:
    """Merges the local head over the generic one (D7); returns head, warnings."""
    merged = dict(generic)
    warnings = []
    for key, value in local.items():
        if key == 'name':
            warnings.append("local head sets 'name'; deck owns the agent's identity")
        elif key == 'disallowedTools':
            items = split_list(merged.get('disallowedTools', ''))
            for item in split_list(value):
                if item not in items:
                    items.append(item)
            merged['disallowedTools'] = ', '.join(items)
        else:
            merged[key] = value
    return merged, warnings


def yaml_value(value: str) -> str:
    # a plain value with ': ' or ' #' is invalid YAML and Claude Code skips the agent; a JSON string is valid YAML
    if (': ' in value or ' #' in value or value.endswith(':')) and value[:1] not in ('[', '"', "'"):
        return json.dumps(value)
    return value


def render(head: dict[str, str], body: str) -> str:
    lines = ['---']
    lines.extend(f'{key}: {yaml_value(value)}' for key, value in head.items())
    lines.append('---')
    return '\n'.join(lines) + '\n\n' + body.rstrip('\n') + '\n'


def build_text(src: Path, name: str, local: str | None) -> tuple[str, list[str]]:
    """Builds one agent from its head, its own body or the shared body, and local text."""
    head, head_text = parse_head((src / f'{name}.head.md').read_text(encoding='utf-8'))
    body_path = src / f'{name}.body.md'
    body = (body_path if body_path.is_file() else src / 'body.md').read_text(encoding='utf-8')
    if head_text.strip():
        body = body.rstrip('\n') + '\n\n' + head_text.strip('\n') + '\n'
    if local is None:
        return render(head, body), []
    local_head, local_body = parse_head(local)
    head, warnings = merge(head, local_head)
    if local_body.strip():
        body = body.rstrip('\n') + '\n\n' + local_body.strip('\n') + '\n'
    return render(head, body), warnings


def claude_dir_of() -> Path | None:
    config = os.environ.get('CLAUDE_CONFIG_DIR')
    if config:
        return Path(config)
    home = os.environ.get('HOME')
    if home:
        return Path(home) / '.claude'
    return None


def write_text(path: Path, text: str) -> None:
    # a temp file beside the target plus os.replace keeps a crash from half a file
    path.parent.mkdir(parents=True, exist_ok=True)
    handle_fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=path.name + '.')
    try:
        with os.fdopen(handle_fd, 'w', encoding='utf-8') as handle:
            handle.write(text)
        os.replace(tmp, path)
    except BaseException:
        os.unlink(tmp)
        raise


def digest(text: str) -> str:
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def load_record(path: Path) -> dict[str, str]:
    # a missing or bad record is an empty one; deck still writes its own files (D9)
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def build_one(src: Path, root: Path, claude: Path, name: str, record: dict[str, str]) -> None:
    target = root / 'agents' / f'{name}.md'
    local_path = claude / 'claude-deck' / 'agents' / f'{name}.local.md'
    local = None
    if local_path.is_file():
        local = local_path.read_text(encoding='utf-8')
    text, warnings = build_text(src, name, local)
    for warning in warnings:
        print(f'build-agents: {warning}', file=sys.stderr)
    if target.exists():
        actual = hashlib.sha256(target.read_bytes()).hexdigest()
        generic = digest(build_text(src, name, None)[0])
        # this run's own build counts too: a crash before the record write must not orphan it
        if actual not in (record.get(str(target)), generic, digest(text)):
            print(f"build-agents: {target} is not deck's; left as it is", file=sys.stderr)
            return
    if target.exists() and target.read_text(encoding='utf-8') == text:
        record[str(target)] = digest(text)
        return
    write_text(target, text)
    record[str(target)] = digest(text)


def is_inside(path: Path, parent: Path) -> bool:
    try:
        path.relative_to(parent)
    except ValueError:
        return False
    return True


def build_all(src: Path, root: Path) -> int:
    claude = claude_dir_of()
    if claude is None:
        print('build-agents: no claude dir; set CLAUDE_CONFIG_DIR or HOME', file=sys.stderr)
        return 1
    claude = claude.resolve()
    # install.sh's dist folder counts too: Claude Code reads a managed directory marketplace's plugin in place
    if not any(is_inside(root.resolve(), claude / sub) for sub in ('plugins/cache', 'claude-deck/dist')):
        return 0  # a repo or --plugin-dir root: the committed builds serve (D10)
    record_path = claude / 'claude-deck' / 'agents.json'
    record_path.parent.mkdir(parents=True, exist_ok=True)
    with (Path(str(record_path) + '.lock').open('a') if fcntl else nullcontext()) as lock:
        if lock is not None:
            fcntl.flock(lock, fcntl.LOCK_EX)
        record = load_record(record_path)
        loaded = dict(record)
        # old version folders leave no entries behind (D9)
        record = {path: sha for path, sha in record.items() if Path(path).exists()}
        failed = False
        for name in AGENTS:
            try:
                build_one(src, root, claude, name, record)
            except ValueError as err:
                print(f'build-agents: {name}: {err}', file=sys.stderr)
                failed = True
        if record != loaded:
            write_text(record_path, json.dumps(record, indent=2, sort_keys=True) + '\n')
        return 1 if failed else 0


def check_sources(src: Path, root: Path) -> int:
    ok = True
    for name in AGENTS:
        target = root / 'agents' / f'{name}.md'
        if not target.is_file() or target.read_text(encoding='utf-8') != build_text(src, name, None)[0]:
            print(f'build-agents: {target} differs from the build of the sources', file=sys.stderr)
            ok = False
    return 0 if ok else 1


def write_generic(src: Path, root: Path) -> int:
    for name in AGENTS:
        text, _ = build_text(src, name, None)
        write_text(root / 'agents' / f'{name}.md', text)
    return 0


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog='build-agents.py')
    parser.add_argument('plugin_root', type=Path, help='the deck plugin folder, holding agent-src/')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--check', action='store_true',
                      help='compare <root>/agents/ with a no-local build; exit 1 on a difference')
    mode.add_argument('--generic', action='store_true',
                      help='write <root>/agents/ from the sources with no local file')
    opts = parser.parse_args(argv)
    src = opts.plugin_root / 'agent-src'
    if opts.check:
        return check_sources(src, opts.plugin_root)
    if opts.generic:
        return write_generic(src, opts.plugin_root)
    return build_all(src, opts.plugin_root)


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
