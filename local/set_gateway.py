#!/usr/bin/env python3
"""Writes this laptop's gateway address into the project's knowledge store page in Confluence:

    env.<env>.label   = <name>'s laptop
    env.<env>.gateway = https://<tunnel>

so the Jira panel offers the environment "<name>'s laptop", reaching every service through the gateway (gateway + the
app's prefix). Only those two rows change; the rest of the page stays as it is.

Needs an Atlassian API token (id.atlassian.com -> Security -> API tokens), from the environment:
    ATLASSIAN_EMAIL, ATLASSIAN_API_TOKEN, and optionally ATLASSIAN_SITE (default todokaima.atlassian.net)

    python3 set_gateway.py https://x.trycloudflare.com [--project SHOP] [--env local-teo] [--name teo]
"""
import argparse
import base64
import html
import json
import os
import re
import sys
import urllib.parse
import urllib.request


def call(site, auth, method, path, body=None):
    req = urllib.request.Request(f'https://{site}{path}', method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={'Authorization': auth, 'Accept': 'application/json', 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read() or b'null')
    except urllib.error.HTTPError as e:
        sys.exit(f'Confluence answered HTTP {e.code} to {method} {path}: {e.read()[:400].decode(errors="replace")}')


def cell_text(s):
    return re.sub(r'\s+', ' ', html.unescape(re.sub(r'<[^>]+>', '', s))).strip()


def set_row(storage, key, value, note):
    row = f'<tr><td><code>{html.escape(key)}</code></td><td>{html.escape(value)}</td><td>{html.escape(note)}</td></tr>'
    for m in re.finditer(r'<tr[^>]*>([\s\S]*?)</tr>', storage):
        first = re.search(r'<t[dh][^>]*>([\s\S]*?)</t[dh]>', m.group(1))
        if first and cell_text(first.group(1)) == key:
            return storage[:m.start()] + row + storage[m.end():]
    i = storage.rfind('</tbody>')
    if i < 0:
        sys.exit('the page has no table: create the knowledge store from the Jira panel first (☰ -> + Create the knowledge store)')
    return storage[:i] + row + storage[i:]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('url')
    ap.add_argument('--project', default='SHOP')
    ap.add_argument('--name', default=os.environ.get('USER', 'me'))
    ap.add_argument('--env', default=None)
    a = ap.parse_args()
    env = a.env or f'local-{re.sub(r"[^a-z0-9-]", "-", a.name.lower())}'
    site = os.environ.get('ATLASSIAN_SITE', 'todokaima.atlassian.net')
    email, token = os.environ.get('ATLASSIAN_EMAIL'), os.environ.get('ATLASSIAN_API_TOKEN')
    rows = [(f'env.{env}.label', f"{a.name}'s laptop", 'set by local/start.sh'),
            (f'env.{env}.gateway', a.url.rstrip('/'), 'this laptop\'s tunnel; changes on every start')]
    if not email or not token:
        print('No ATLASSIAN_EMAIL / ATLASSIAN_API_TOKEN: add these rows to the knowledge store page by hand:')
        for k, v, n in rows:
            print(f'   {k} | {v} | {n}')
        return
    auth = 'Basic ' + base64.b64encode(f'{email}:{token}'.encode()).decode()
    title = f'{a.project} knowledge store'
    found = call(site, auth, 'GET', f'/wiki/api/v2/pages?title={urllib.parse.quote(title)}&status=current&limit=5')
    pages = (found or {}).get('results') or []
    if not pages:
        sys.exit(f'no page "{title}": create it from the Jira panel first (☰ -> + Create the knowledge store)')
    page = call(site, auth, 'GET', f'/wiki/api/v2/pages/{pages[0]["id"]}?body-format=storage')
    storage = page['body']['storage']['value']
    for k, v, n in rows:
        storage = set_row(storage, k, v, n)
    call(site, auth, 'PUT', f'/wiki/api/v2/pages/{page["id"]}', {
        'id': page['id'], 'status': 'current', 'title': page['title'],
        'body': {'representation': 'storage', 'value': storage},
        'version': {'number': page['version']['number'] + 1, 'message': f'{env} gateway from local/start.sh'},
    })
    print(f'[store] "{title}": env.{env}.gateway = {a.url.rstrip("/")} (version {page["version"]["number"] + 1})')
    print(f'[store] in Jira: pick the environment "{a.name}\'s laptop" (press ⟳ Reload in ☰ if it is not there yet)')


if __name__ == '__main__':
    main()
