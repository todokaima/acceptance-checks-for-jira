// A session: one flow of HTTP cards, kept as a JSON file in a folder, where people (in this page) and agents (editing
// the file) work on it together. The format is the server's session format (tabs, links), HTTP tabs only, plus:
//   name, graph (the knowledge graph's file, relative to the session's), env (the default environment),
//   headers (sent with every card), variables (the flow's inputs, as $(name)).
// See AGENTS.md for the whole format.

import { IllegalArgument } from './support.js';

export const NEW_CARD = () => ({
    id: '', kind: 'http', label: '', method: 'GET', url: '', body: '', headers: '', envs: [], auth: '',
    before: '', beforeLanguage: 'python', beforeHidden: true,
    asserts: [],
    extractor: '', extracts: [],
    after: '', afterLanguage: 'python', afterHidden: true,
    responseHidden: false, layout: '', note: '',
});

const CARD_FIELDS = Object.keys(NEW_CARD());
// What a run fills in: kept in the page (and in "<session>.run.json"), never in the session file
export const RUN_FIELDS = ['output', 'extractorOutput', 'env', 'results', 'ok'];

export function cardOf(values = {}) {
    const card = { ...NEW_CARD() };
    for (const k of CARD_FIELDS) if (values[k] !== undefined && values[k] !== null) card[k] = values[k];
    card.id = String(values.id || '');
    card.method = String(card.method || 'GET').toUpperCase();
    card.envs = Array.isArray(card.envs) ? card.envs.map(String) : String(card.envs || '').split(',').map(s => s.trim()).filter(Boolean);
    card.extracts = (Array.isArray(card.extracts) ? card.extracts : []).map(e => ({ path: String(e?.path || ''), output: '' }));
    card.asserts = (Array.isArray(card.asserts) ? card.asserts : []).map(a => ({
        path: String(a?.path ?? 'status'), op: String(a?.op || '=='), expected: a?.expected == null ? '' : typeof a.expected === 'string' ? a.expected : JSON.stringify(a.expected),
    }));
    for (const f of ['label', 'url', 'body', 'headers', 'before', 'after', 'extractor', 'layout', 'note', 'auth']) card[f] = String(card[f] ?? '');
    for (const f of RUN_FIELDS) card[f] = f === 'results' ? [] : f === 'ok' ? null : '';
    return card;
}

export function newSession(name = '') {
    return { name, graph: 'graph.json', env: 'local', headers: '', variables: {}, cards: [], links: [], by: '' };
}

const linkOf = l => {
    const link = { from: String(l.from), to: String(l.to) };
    if (l.when != null && String(l.when).trim()) link.when = String(l.when);
    if (l.stop) link.stop = true;
    return link;
};

// A session file (or an older one, with other kinds of cards: only its HTTP cards come along) -> {session, dropped}
export function readSession(text) {
    const root = typeof text === 'string' ? JSON.parse(text) : text;
    if (!root || typeof root !== 'object' || Array.isArray(root)) throw new IllegalArgument('not a JSON object');
    if (!Array.isArray(root.tabs)) throw new IllegalArgument('no "tabs": not a session file');
    const s = newSession(String(root.name || ''));
    if (root.graph != null) s.graph = String(root.graph);
    if (root.env) s.env = String(root.env);
    s.by = String(root.by || '');
    s.headers = typeof root.headers === 'string' ? root.headers
        : root.headers && typeof root.headers === 'object' ? Object.entries(root.headers).map(([k, v]) => `${k}: ${v}`).join('\n') : '';
    // the server's sessions kept the headers in their HTTP config
    const http = root.configs?.http?.[0];
    if (!s.headers && http && http.headers) s.headers = String(http.headers);
    s.variables = root.variables && typeof root.variables === 'object' ? Object.fromEntries(Object.entries(root.variables).map(([k, v]) => [k, String(v)])) : {};
    let dropped = 0;
    const seen = new Set();
    for (const tab of root.tabs) {
        if (tab?.kind && tab.kind !== 'http') { dropped++; continue; }
        const card = cardOf(tab);
        if (!card.id || seen.has(card.id)) { card.id = nextId({ cards: s.cards }); }
        seen.add(card.id);
        s.cards.push(card);
    }
    const ids = new Set(s.cards.map(c => c.id));
    s.links = (Array.isArray(root.links) ? root.links : [])
        .filter(l => l && ids.has(String(l.from)) && ids.has(String(l.to)) && String(l.branch) !== 'false' && l.from !== l.to)
        .map(linkOf);
    return { session: s, dropped };
}

export function writeSession(s) {
    const tabs = s.cards.map(card => {
        const tab = { id: card.id, kind: 'http' };
        for (const k of CARD_FIELDS) {
            if (k === 'id' || k === 'kind') continue;
            const v = card[k];
            const empty = v === '' || (Array.isArray(v) && !v.length) || v === NEW_CARD()[k];
            if (!empty || ['method', 'url'].includes(k)) tab[k] = k === 'extracts' ? v.map(e => ({ path: e.path })) : v;
        }
        return tab;
    });
    const root = { name: s.name, graph: s.graph, env: s.env };
    if (s.headers) root.headers = s.headers;
    if (Object.keys(s.variables).length) root.variables = s.variables;
    root.tabs = tabs;
    root.links = s.links.map(linkOf);
    return `${JSON.stringify(root, null, 2)}\n`;
}

export function nextId(s) {
    const used = new Set(s.cards.map(c => c.id));
    let i = 0;
    while (used.has(`h${i}`)) i++;
    return `h${i}`;
}

// ---- what changed between two versions of a session (an agent's edit, seen when the file changes) ----
const SHOWN = { url: 'url', method: 'method', body: 'body', label: 'label', envs: 'environments', asserts: 'assertions', before: 'variations script',
                after: 'after script', extractor: 'JSON path', extracts: 'extractions', headers: 'headers', auth: 'auth', note: 'note', layout: 'position' };

export function diffSessions(a, b) {
    const changes = [];
    const before = new Map(a.cards.map(c => [c.id, c])), after = new Map(b.cards.map(c => [c.id, c]));
    for (const [id, card] of after) {
        const old = before.get(id);
        if (!old) { changes.push({ kind: 'added', id, text: `added ${describeCard(card)}` }); continue; }
        const fields = Object.keys(SHOWN).filter(k => JSON.stringify(old[k]) !== JSON.stringify(card[k]));
        if (fields.length) {
            const detail = fields.filter(f => f !== 'layout').map(f => (['url', 'method', 'label'].includes(f) ? `${SHOWN[f]} → ${card[f] || '""'}` : SHOWN[f]));
            changes.push({ kind: fields.every(f => f === 'layout') ? 'moved' : 'changed', id, fields,
                           text: detail.length ? `${describeCard(card)}: ${detail.join(', ')}` : `moved ${describeCard(card)}` });
        }
    }
    for (const [id, card] of before) if (!after.has(id)) changes.push({ kind: 'removed', id, text: `removed ${describeCard(card)}` });
    const key = l => `${l.from}>${l.to}`;
    const la = new Map(a.links.map(l => [key(l), l])), lb = new Map(b.links.map(l => [key(l), l]));
    for (const [k, l] of lb) {
        const old = la.get(k);
        if (!old) changes.push({ kind: 'link', id: k, text: `linked ${l.from} → ${l.to}${l.when ? ` if ${l.when}` : ''}` });
        else if ((old.when || '') !== (l.when || '') || !!old.stop !== !!l.stop) changes.push({ kind: 'link', id: k, text: `link ${l.from} → ${l.to}: ${l.when ? `if ${l.when}` : 'always'}${l.stop ? ' ⏸' : ''}` });
    }
    for (const [k, l] of la) if (!lb.has(k)) changes.push({ kind: 'unlink', id: k, text: `unlinked ${l.from} → ${l.to}` });
    for (const f of ['env', 'graph', 'headers', 'name']) {
        if (JSON.stringify(a[f]) !== JSON.stringify(b[f])) changes.push({ kind: 'session', id: f, text: `session ${f} → ${String(b[f]).slice(0, 60) || '""'}` });
    }
    if (JSON.stringify(a.variables) !== JSON.stringify(b.variables)) changes.push({ kind: 'session', id: 'variables', text: 'session inputs (variables) changed' });
    return changes;
}

const describeCard = c => `${c.id}${c.label ? ` “${c.label}”` : ''} (${c.method} ${c.url || '…'})`;
