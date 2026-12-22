// The HTTP card's markup. Every field carries data-f, the name of the card's field it edits; app.js fills values in
// and writes edits back.

import { ASSERT_OPS } from './engine.js';

export const esc = text => String(text ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export const PLACEHOLDERS = {
    before: {
        python: '# python (optional): variations of this request. Each run(...) is one, with its own $(...) values;\n'
            + '# none: the request runs once. vars = the variables so far, set(name, value) passes one on\n'
            + 'for qty in [1, 2, 10]:\n    run(quantity=qty)\nrun(quantity=0)   # one that should be refused',
        javascript: '// javascript (optional): variations of this request. Each run({...}) is one, with its own $(...) values\n'
            + 'for (const qty of [1, 2, 10]) run({ quantity: qty });\nrun({ quantity: 0 });   // one that should be refused',
        java: '// java (rewritten to javascript in the browser, best effort): each run(name, value, ...) is one variation\n'
            + 'for (int qty : List.of(1, 2, 10)) run("quantity", qty);',
    },
    after: {
        python: '# python (optional), after the first response: prev["status"], prev["json"], prev["body"]\n'
            + '# set(name, value) passes a variable on to the next cards, as $(name)\nset("orderId", prev["json"]["id"])',
        javascript: '// javascript (optional), after the first response: prev.status, prev.json, prev.body\nset("orderId", prev.json.id);',
        java: '// java (rewritten to javascript in the browser): num("status"), str("json.id"), has("json.items")\nset("orderId", str("json.id"));',
    },
};

const langOptions = () => ['python', 'javascript', 'java'].map(l => `<option value="${l}">${l}</option>`).join('');

function io({ code, lang, hidden, label, ctx, rows = 4, cls = 'extra', tip = '' }) {
    return `<div class="io ${cls}" data-hide-f="${hidden}">
        <div class="py-bar">
            <button type="button" class="py-toggle" title="Show / hide ${esc(tip)}">${label}</button>
            <select class="lang" data-f="${lang}" data-ctx="${ctx}" title="Language of ${esc(tip)}">${langOptions()}</select>
        </div>
        <textarea class="py" rows="${rows}" data-f="${code}"></textarea>
    </div>`;
}

export function extractRow() {
    return `<div class="extract-row">
        <input class="x-path" data-xf="path" placeholder="name = data.items[0].id, or just a path">
        <input class="x-out" readonly placeholder="value...">
        <button type="button" class="x-remove" title="Remove this one">&minus;</button>
    </div>`;
}

export function assertRow() {
    return `<div class="assert-row">
        <input class="a-path" data-af="path" placeholder="status · data.id · items.length · headers.location" list="assert-paths">
        <select class="a-op" data-af="op">${ASSERT_OPS.map(o => `<option>${esc(o)}</option>`).join('')}</select>
        <input class="a-expected" data-af="expected" placeholder="201 · &quot;created&quot; · {&quot;state&quot;: &quot;created&quot;}">
        <span class="a-result" title="The last run, per environment / variation"></span>
        <button type="button" class="a-remove" title="Remove this assertion">&minus;</button>
    </div>`;
}

export function cardElement(card) {
    const el = document.createElement('section');
    el.className = 'island movable node http-card';
    el.dataset.kind = 'http';
    el.dataset.node = card.id;
    el.id = `card-${card.id}`;
    el.innerHTML = `
        <span class="port port-in" title="Click to disconnect the cards that run before this one"></span>
        <h2 class="handle" title="Drag to move, double-click to reset the size"><span class="card-id">${esc(card.id)}</span><span class="card-state" title="The last run"></span></h2>
        <input class="card-label" data-f="label" placeholder="label, e.g. register a party" title="What this step is: kept in the session, sent as X-Link-Card">
        <div class="request">
            <select data-f="method">${['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map(m => `<option>${m}</option>`).join('')}</select>
            <input class="uri" data-f="url" list="routes" placeholder="app/path, e.g. shop/orders (the knowledge graph places it), or http://..."
                   title="app/path: the app by its name in the knowledge graph, then the path. $(name) fills a variable in">
            <button type="button" data-act="run" title="Send to the ticked environments (Enter)">Send</button>
        </div>
        <div class="where">
            <span class="env-chips" title="Where it's sent: none ticked = the session's environment"></span>
            <span class="resolved"></span>
        </div>
        <div class="body-row">
            <textarea data-f="body" rows="4" placeholder='Payload (optional), $(name) fills a variable in, e.g. {"product": "$(product)", "quantity": $(quantity)}'></textarea>
            <button type="button" class="example" data-act="example" hidden title="The knowledge graph's example payload for this route">example</button>
        </div>
        ${io({ code: 'before', lang: 'beforeLanguage', hidden: 'beforeHidden', label: 'variations', ctx: 'before', tip: 'the script that makes variations of this request', cls: 'extra before' })}
        <details class="response-toggle" data-open-f="responseHidden">
            <summary>response <span class="summary-line"></span></summary>
            <div class="result-tabs"></div>
            <div class="json-view" title="Click a value to assert on it"></div>
            <textarea class="out" data-f="output" rows="6" readonly placeholder="Response..."></textarea>
        </details>
        <div class="asserts">
            <div class="section-title">assert <span class="hint">what the response must be (click a value in the response to add one)</span></div>
            <div class="assert-rows"></div>
            <button type="button" class="a-add" title="One more check on the response">+ assertion</button>
        </div>
        <div class="extractor">
            <label><span>pass on</span><input data-f="extractor" placeholder="JSON path, e.g. processingId (a variable for the next cards)"></label>
            <textarea class="out" data-f="extractorOutput" rows="1" readonly placeholder="value..."></textarea>
            <div class="extracts"></div>
            <button type="button" class="x-add" title="One more value passed on (name = path names it)">+ variable</button>
        </div>
        <details class="more">
            <summary>headers, auth, note</summary>
            <textarea data-f="headers" rows="2" placeholder="Headers for this card only, Name: value per line"></textarea>
            <label><span>auth</span><select class="auth-select" data-f="auth"></select></label>
            <textarea data-f="note" rows="2" placeholder="A note for whoever reads this flow (PO, dev, agent)"></textarea>
        </details>
        ${io({ code: 'after', lang: 'afterLanguage', hidden: 'afterHidden', label: 'after script', ctx: 'after', rows: 4, tip: 'the script that runs on the first response', cls: 'extra after' })}
        <textarea class="out env" rows="6" readonly hidden data-f="env"></textarea>
        <span class="port port-out" title="Drag onto another card to run it after this one"></span>
        <div class="mini">
            <button type="button" class="add" title="Add a copy of this card">+</button>
            <button type="button" class="remove" title="Remove this card">&minus;</button>
            <button type="button" class="env-btn" title="The variables this card ran with, and what it passed on">{x}</button>
        </div>`;
    return el;
}

// A response's JSON, each value clickable: a click adds an assertion "path == value"
export function jsonTree(value, path = '') {
    const key = k => (/^\d+$/.test(k) ? `[${k}]` : path ? `.${k}` : k);
    if (value === null || typeof value !== 'object') {
        const text = typeof value === 'string' ? JSON.stringify(value) : String(value);
        return `<span class="jv ${typeName(value)}" data-path="${esc(path)}" data-value="${esc(JSON.stringify(value))}">${esc(text)}</span>`;
    }
    const entries = Array.isArray(value) ? value.map((v, i) => [String(i), v]) : Object.entries(value);
    if (!entries.length) return `<span class="jv" data-path="${esc(path)}" data-value="${esc(JSON.stringify(value))}">${Array.isArray(value) ? '[]' : '{}'}</span>`;
    const open = Array.isArray(value) ? '[' : '{', close = Array.isArray(value) ? ']' : '}';
    const rows = entries.slice(0, 200).map(([k, v]) => {
        const p = Array.isArray(value) ? `${path}[${k}]` : path ? `${path}.${k}` : k;
        return `<div class="jrow">${Array.isArray(value) ? '' : `<span class="jk" data-path="${esc(p)}" title="assert it exists">${esc(JSON.stringify(k))}</span>: `}${jsonTree(v, p)}</div>`;
    }).join('');
    const more = entries.length > 200 ? `<div class="jrow muted">… ${entries.length - 200} more</div>` : '';
    return `<span class="jb" data-path="${esc(path)}" data-len="${entries.length}" title="${entries.length} item(s): click to assert the length">${open}</span><div class="jin">${rows}${more}</div><span class="jb">${close}</span>`;
}
const typeName = v => (v === null ? 'null' : typeof v);
