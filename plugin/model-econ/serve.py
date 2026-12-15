#!/usr/bin/env python3
# Serves the model economics page over local HTTP: GET / returns the HTML file,
# read fresh per request; every other path is a 404. The port is free and never
# 8765 (the panel mirror); the URL, pid and port go to serve.json beside the page.
# The server exits after idle_s without a request and then removes serve.json only
# when the file still carries its own pid, so a newer server's file stays.
# A request whose Host is a name other than localhost, the bind address or the
# machine's own is a 403: a DNS-rebinding page sends a name it controls.
# Usage: python3 serve.py <html> [--bind ADDR]
# Version: 3
# Last Changed: 2026-12-14 UTC
from __future__ import annotations

import argparse
import ipaddress
import json
import os
import signal
import socket
import sys
import tempfile
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PANEL_PORT = 8765


class _Server(ThreadingHTTPServer):
    def process_request(self, request, client_address):
        # stamped in the loop's thread, so the idle check after this request already sees it
        self.last = time.monotonic()
        super().process_request(request, client_address)


def _host_ok(host: str | None, port: int, names: set) -> bool:
    # An IP address or one of the server's own names, with its port: a rebinding name is neither.
    name, sep, given = (host or "").rpartition(":")
    if not sep or given != str(port):
        return False
    try:
        ipaddress.ip_address(name.strip("[]"))
        return True
    except ValueError:
        return name.lower() in names


class _IPv6Server(_Server):
    address_family = socket.AF_INET6


class _Page(BaseHTTPRequestHandler):
    def do_GET(self):
        if not _host_ok(self.headers.get("Host"), self.server.server_port, self.server.names):
            return self.send_error(403, "open the page by IP address, localhost or this machine's name")
        if self.path != "/":
            return self.send_error(404)
        try:
            body = self.server.html.read_bytes()
        except FileNotFoundError:
            return self.send_error(404)
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)


def _write_atomic(path: Path, data: dict) -> None:
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False, encoding="utf-8") as tmp:
        try:
            json.dump(data, tmp)
        except BaseException:
            tmp.close()
            os.unlink(tmp.name)
            raise
    os.replace(tmp.name, path)


def _drop_own(path: Path, pid: int) -> None:
    # shortcut: read-then-unlink is not atomic; a newer server writing in between loses its file. A lock if that ever shows.
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return
    if isinstance(data, dict) and data.get("pid") == pid:
        path.unlink(missing_ok=True)


def serve(html: Path, bind: str = "127.0.0.1", idle_s: int = 1800) -> None:
    server = _IPv6Server if bind == "::" else _Server
    httpd = server((bind, 0), _Page)
    if httpd.server_port == PANEL_PORT:
        # 8765 stays held while the second bind runs, so the OS hands out another port
        held, httpd = httpd, server((bind, 0), _Page)
        held.server_close()
    httpd.html = html
    hostname = socket.gethostname()
    url_host = hostname if bind in ("0.0.0.0", "::") else bind
    httpd.names = {"localhost", bind.lower(), hostname.lower(), socket.getfqdn().lower()}
    httpd.last = time.monotonic()
    state, pid, port = html.parent / "serve.json", os.getpid(), httpd.server_port
    try:
        _write_atomic(state, {"url": f"http://{url_host}:{port}/", "pid": pid, "port": port})
        while True:
            left_s = idle_s - (time.monotonic() - httpd.last)
            if left_s <= 0:
                break
            httpd.timeout = left_s
            httpd.handle_request()
    finally:
        httpd.server_close()
        _drop_own(state, pid)


def main() -> int:
    ap = argparse.ArgumentParser(description="Serve the model economics page on a free local port.")
    ap.add_argument("html", type=Path)
    ap.add_argument("--bind", default="127.0.0.1")
    args = ap.parse_args()
    if not args.html.is_file():
        ap.error(f"not a file: {args.html}")
    # a kill runs serve()'s cleanup too
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    serve(args.html, args.bind)
    return 0


if __name__ == "__main__":
    sys.exit(main())
