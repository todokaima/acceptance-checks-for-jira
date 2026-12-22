// An HTTP card's request (runtime/http/HttpRunner), with fetch: the services must allow this page's origin (CORS).

import { IllegalArgument } from './support.js';

export const HTTP_TIMEOUT_MS = 30_000;
const PAGE = location.origin;

function corsHint(url, e) {
    return new Error(`${e.message || e} — the browser couldn't reach ${url} or wasn't allowed to read the answer. `
        + `Is it running? A service on another origin has to allow ${PAGE} (CORS: Access-Control-Allow-Origin, and for these `
        + `headers Access-Control-Allow-Headers), and a https page can't call http://`);
}

async function timed(url, init, ms) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), ms);
    try {
        return await fetch(url, { ...init, signal: abort.signal });
    } catch (e) {
        if (e.name === 'AbortError') throw new Error(`no answer within ${ms / 1000}s`);
        throw corsHint(url, e);
    } finally {
        clearTimeout(timer);
    }
}

// One HTTP card's request: {status, output (what its box shows), body}
export async function sendHttp(headers, method, url, body) {
    const started = performance.now();
    url = url.trim();
    try { new URL(url); } catch { throw new IllegalArgument(`not a url: ${url}`); }
    // Inside Jira (the Forge panel) a local service is only reachable through a tunnel, typed in Addresses
    const target = new URL(url);
    if (document.documentElement.classList.contains('forge') && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(target.hostname))
        throw new IllegalArgument(`inside Jira the panel can't call ${target.origin}: start a tunnel for it (cloudflared tunnel --url ${target.origin}) `
            + `and paste its https address in ☰ → Addresses, for this app's Local`);
    const init = { method, headers: Object.fromEntries(headers), redirect: 'follow', cache: 'no-store' };
    let note = '';
    if (body.trim()) {
        if (method === 'GET' || method === 'HEAD') note = `(the body wasn't sent: a browser can't send one with ${method})\n`;
        else init.body = body;
    }
    const response = await timed(url, init, HTTP_TIMEOUT_MS);
    const text = await response.text();
    let out = `${method} ${response.url || url}\nHTTP ${response.status}\n${note}`;
    // only the headers the server lets the browser read (CORS) are here
    for (const [name, value] of response.headers) out += `${name}: ${value}\n`;
    return { status: response.status, output: `${out}\n${text}`, body: text, ms: Math.round(performance.now() - started) };
}
