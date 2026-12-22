#!/usr/bin/env python3
"""One local address for all of a project's services, so one tunnel is enough.

    /shop/orders     -> http://localhost:8085/orders
    /kitchen/menu    -> http://localhost:8086/menu

The routes come from the knowledge graph (each app's "prefix" and its env.local.baseUrl), so a new service needs no
change here. Headers (Origin, Authorization ...) and bodies pass through as they are; the services answer CORS
themselves. GET /_gateway lists the routes.

    python3 gateway.py [--port 8090] [--graph ../sessions/graph.json]
"""
import argparse
import http.client
import json
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOP = {'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailers', 'transfer-encoding', 'upgrade', 'host'}


def routes_from(graph_file):
    with open(graph_file) as f:
        graph = json.load(f)
    routes = {}
    for app in graph.get('apps', []):
        base = (app.get('env', {}).get('local') or {}).get('baseUrl')
        if not base:
            continue
        prefix = (app.get('prefix') or f"/{app['id']}").rstrip('/')
        routes[prefix] = base.rstrip('/')
    return routes


class Gateway(BaseHTTPRequestHandler):
    routes = {}
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *args):
        sys.stderr.write('[gateway] %s\n' % (fmt % args))

    def send_json(self, status, body):
        data = json.dumps(body, indent=2).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Access-Control-Allow-Origin', '*')
        self.end_headers()
        self.wfile.write(data)

    def proxy(self):
        path = self.path
        if path.split('?')[0] in ('/_gateway', '/_gateway/'):
            return self.send_json(200, {'routes': self.routes})
        prefix = next((p for p in sorted(self.routes, key=len, reverse=True) if path == p or path.startswith(p + '/') or path.startswith(p + '?')), None)
        if not prefix:
            return self.send_json(404, {'error': f'no service for {path}', 'routes': self.routes})
        target = urllib.parse.urlsplit(self.routes[prefix])
        rest = path[len(prefix):] or '/'
        if rest.startswith('?'):
            rest = '/' + rest
        length = int(self.headers.get('Content-Length') or 0)
        body = self.rfile.read(length) if length else None
        headers = {k: v for k, v in self.headers.items() if k.lower() not in HOP}
        try:
            conn = http.client.HTTPConnection(target.hostname, target.port or 80, timeout=30)
            conn.request(self.command, (target.path.rstrip('/') + rest), body=body, headers=headers)
            r = conn.getresponse()
            data = r.read()
        except OSError as e:
            return self.send_json(502, {'error': f'{prefix} -> {self.routes[prefix]} is not answering: {e}'})
        self.send_response(r.status, r.reason)
        for k, v in r.getheaders():
            if k.lower() not in HOP and k.lower() != 'content-length':
                self.send_header(k, v)
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(data)
        conn.close()

    do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = do_HEAD = do_OPTIONS = proxy


def main():
    here = __import__('os').path.dirname(__import__('os').path.abspath(__file__))
    ap = argparse.ArgumentParser()
    ap.add_argument('--port', type=int, default=8090)
    ap.add_argument('--graph', default=f'{here}/../sessions/graph.json')
    ap.add_argument('--route', action='append', default=[], help='/prefix=http://host:port (repeatable): instead of the graph')
    ap.add_argument('--host', default='127.0.0.1', help='0.0.0.0 inside a container')
    args = ap.parse_args()
    Gateway.routes = dict(r.split('=', 1) for r in args.route) if args.route else routes_from(args.graph)
    if not Gateway.routes:
        sys.exit(f'no apps with an env.local.baseUrl in {args.graph}')
    for p, u in Gateway.routes.items():
        print(f'[gateway] {p}/... -> {u}/...', flush=True)
    print(f'[gateway] listening on http://{args.host}:{args.port}', flush=True)
    ThreadingHTTPServer((args.host, args.port), Gateway).serve_forever()


if __name__ == '__main__':
    main()
