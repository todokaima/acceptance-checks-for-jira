#!/usr/bin/env python3
"""The page's static files, and one folder of sessions shared under /files/ so the page can read, watch and save
them (agents edit the same files). Only on this machine (127.0.0.1). Not an application backend: the requests to the
services still go out from the browser.

    python3 serve.py                      # http://localhost:39993, sessions from ../sessions
    python3 serve.py --folder ~/flows     # another folder
    PORT=40000 python3 serve.py
"""
import argparse
import json
import os
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

HERE = Path(__file__).resolve().parent


class Handler(SimpleHTTPRequestHandler):
    folder: Path = HERE.parent / 'sessions'

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(HERE), **kwargs)

    def log_message(self, fmt, *args):  # quiet: the page polls every second
        if not (self.command in ('HEAD', 'GET') and self.path.startswith('/files/')):
            super().log_message(fmt, *args)

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    # /files/<name>: a file of the folder, never outside it
    def target(self):
        path = unquote(urlsplit(self.path).path)[len('/files/'):]
        if not path:
            return None
        resolved = (self.folder / path).resolve()
        if self.folder.resolve() not in resolved.parents or resolved.suffix != '.json':
            return False
        return resolved

    def reply(self, code, body=b'', ctype='application/json', extra=None):
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(body)

    def files(self, head=False):
        target = self.target()
        if target is None:
            items = [{'name': p.name, 'mtime': int(p.stat().st_mtime * 1000), 'size': p.stat().st_size}
                     for p in sorted(self.folder.glob('*.json'))]
            return self.reply(200, json.dumps({'folder': str(self.folder), 'files': items}).encode())
        if target is False:
            return self.reply(403, b'{"error": "only .json files in the shared folder"}')
        if not target.is_file():
            return self.reply(404, b'{"error": "no such file"}')
        data = target.read_bytes()
        return self.reply(200, data, extra={'X-Mtime': str(int(target.stat().st_mtime * 1000))})

    def do_GET(self):
        if self.path.startswith('/files/'):
            return self.files()
        return super().do_GET()

    def do_HEAD(self):
        if self.path.startswith('/files/'):
            return self.files(head=True)
        return super().do_HEAD()

    def do_PUT(self):
        if not self.path.startswith('/files/'):
            return self.reply(405)
        target = self.target()
        if not target:
            return self.reply(403, b'{"error": "only .json files in the shared folder"}')
        body = self.rfile.read(int(self.headers.get('Content-Length', 0)))
        try:
            json.loads(body)
        except ValueError as e:
            return self.reply(400, json.dumps({'error': f'not JSON: {e}'}).encode())
        tmp = target.with_suffix('.json.tmp')
        tmp.write_bytes(body)
        os.replace(tmp, target)   # agents never read a half-written file
        return self.reply(200, b'{}', extra={'X-Mtime': str(int(target.stat().st_mtime * 1000))})


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--folder', default=os.environ.get('SESSIONS', str(HERE.parent / 'sessions')))
    parser.add_argument('--port', type=int, default=int(os.environ.get('PORT', 39993)))
    args = parser.parse_args()
    Handler.folder = Path(args.folder).expanduser().resolve()
    Handler.folder.mkdir(parents=True, exist_ok=True)
    print(f'feclient: http://localhost:{args.port}  (sessions: {Handler.folder})', flush=True)
    ThreadingHTTPServer(('127.0.0.1', args.port), Handler).serve_forever()


if __name__ == '__main__':
    sys.exit(main())
