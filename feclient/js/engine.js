// A run (engine/ChainRunner, HTTP cards only): a card, then each card it links to, down its own branch. A failed card
// doesn't stop it, a link with a condition is followed only when it holds, a card reached twice runs once.
// One card is one request per environment it's ticked for, and per variation: its python (or javascript) script's
// run(...) calls, each a set of variables for one version of the request. Then its assertions on each response, its
// JSON paths (the variables it passes on) and its after script on the first response.

import { fill, extract, variableName, describe, parseJson, testCondition, IllegalArgument, hex, segments,
         same, compare, contains, textOf, isNone } from './support.js';
import { resolve, authHeaders, envLabel } from './graph.js';
import { runScript, describeScript } from './scripts.js';
import { sendHttp } from './runners.js';

const envText = (inVars, out) => {
    const lines = (m, empty) => {
        const keys = Object.keys(m).sort();
        return keys.length ? keys.map(k => `\n  ${k} = ${m[k]}`).join('') : `\n  ${empty}`;
    };
    return `ran with (${Object.keys(inVars).length}):${lines(inVars, '(none)')}\n\npassed on (${Object.keys(out).length}):${lines(out, '(nothing new)')}`;
};

export function newRun() {
    const trace = hex(32);
    return { id: `run-${trace.substring(0, 8)}`, traceId: trace, startedAt: Date.now(), steps: [], traceparent: () => `00-${trace}-${hex(16)}-01` };
}

// The cards no link leads to: where the flow starts
export function firstCards(session) {
    const reached = new Set(session.links.map(l => l.to));
    return session.cards.map(c => c.id).filter(id => !reached.has(id));
}

export const headerLines = text => {
    const map = new Map();
    for (const line of String(text || '').split(/\r?\n/)) {
        if (!line.trim() || line.trim().startsWith('#')) continue;
        const colon = line.indexOf(':');
        if (colon <= 0) throw new IllegalArgument(`a header line must look like 'Name: value', got: ${line}`);
        map.set(line.substring(0, colon).trim(), line.substring(colon + 1).trim());
    }
    return map;
};
const setHeader = (map, name, value) => {
    for (const k of [...map.keys()]) if (k.toLowerCase() === name.toLowerCase()) map.delete(k);
    map.set(name, value);
};

// ---- assertions: a part of the response, an operator, what it should be ----
export const ASSERT_OPS = ['==', '!=', 'contains', '!contains', 'exists', '!exists', 'matches', '>', '>=', '<', '<=', 'is'];

// The value at a path of a response: "status", "body", "headers.content-type", "ms", else a JSON path into the body
export function valueAt(result, path) {
    const p = String(path || '').trim();
    if (!p || p === 'status') return result.status;
    if (p === 'body') return result.body;
    if (p === 'ms') return result.ms;
    if (p.startsWith('headers.')) return result.headers?.[p.substring(8).toLowerCase()];
    let node = result.json;
    if (p === '$' || p === 'json') return node;
    try {
        for (const s of segments(p.replace(/^\$\.?/, '').replace(/^json\./, ''))) {
            if (s === 'length' && (Array.isArray(node) || typeof node === 'string')) { node = node.length; continue; }
            if (node === null || typeof node !== 'object' || !Object.prototype.hasOwnProperty.call(node, s)) return undefined;
            node = node[s];
        }
    } catch { return undefined; }
    return node;
}

const parseExpected = text => { const t = String(text ?? '').trim(); try { return JSON.parse(t); } catch { return t; } };
const typeName = v => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

export function checkAssert(a, result, vars) {
    const actual = valueAt(result, a.path);
    let expected;
    try { expected = parseExpected(fill(a.expected, vars)); } catch (e) { return { pass: false, actual, why: describe(e) }; }
    let pass;
    switch (a.op) {
        case '==': pass = typeof expected === 'object' && expected !== null ? JSON.stringify(actual) === JSON.stringify(expected) : same(actual, expected); break;
        case '!=': pass = !same(actual, expected); break;
        case 'contains': pass = !isNone(actual) && (typeof expected === 'object' && expected !== null && !Array.isArray(actual) ? subset(actual, expected) : contains(actual, expected)); break;
        case '!contains': pass = isNone(actual) || !contains(actual, expected); break;
        case 'exists': pass = actual !== undefined && actual !== null; break;
        case '!exists': pass = actual === undefined || actual === null; break;
        case 'matches': try { pass = new RegExp(textOf(expected)).test(textOf(actual)); } catch (e) { return { pass: false, actual, why: `bad pattern: ${e.message}` }; } break;
        case 'is': pass = typeName(actual) === String(expected); break;
        default: if (isNone(actual)) pass = false; else { const c = compare(actual, expected); pass = a.op === '>' ? c > 0 : a.op === '>=' ? c >= 0 : a.op === '<' ? c < 0 : c <= 0; }
    }
    return { pass, actual };
}
// {"a": 1} contains {"a": 1}: every field of the expected one is there, with that value (deeply)
function subset(actual, expected) {
    if (expected === null || typeof expected !== 'object') return same(actual, expected);
    if (actual === null || typeof actual !== 'object') return false;
    if (Array.isArray(expected)) return Array.isArray(actual) && expected.every(e => actual.some(x => subset(x, e)));
    return Object.entries(expected).every(([k, v]) => subset(actual[k], v));
}

export class Runner {
    /** session, graph, hooks: {start(id), done(id), link(from, to, skipped), waitForGo(from, to) -> Promise<boolean>} */
    constructor(session, graph, variables, hooks = {}) {
        this.session = session;
        this.graph = graph;
        this.variables = variables;   // the page's: inputs and what earlier runs passed on; this run adds to them
        this.hooks = hooks;
        this.run = newRun();
        this.stopped = false;
    }

    card(id) { return this.session.cards.find(c => c.id === id); }

    async runChain(start) {
        await this.runFrom(start, null, { ...this.variables }, new Set());
        return this.run;
    }

    async runFrom(id, previous, variables, done) {
        if (this.stopped || done.has(id)) return;
        const card = this.card(id);
        if (!card) return;
        done.add(id);
        this.hooks.start?.(id);
        const passed = {};
        let step;
        try {
            step = await this.send(card, variables, passed);
        } catch (e) {
            step = { ok: false, output: describe(e), result: null };
        }
        card.ok = step.ok;
        card.env = envText(variables, passed);
        card.output = (previous ? `(after ${previous})\n` : '') + step.output;
        const next = Object.keys(passed).length ? { ...variables, ...passed } : variables;
        Object.assign(this.variables, passed);
        this.run.steps.push({ id, label: card.label, ok: step.ok, results: card.results.map(r => ({ env: r.env, variant: r.variant, status: r.status, pass: r.pass })) });
        this.hooks.done?.(id);

        const outcome = step.result ?? { ok: false, output: step.output, json: null };
        const links = this.session.links.filter(l => l.from === id);
        if (!step.ok && links.length) card.output += '\n-> it failed; the cards after it run anyway';
        for (const link of links) {
            if (this.stopped) return;
            const condition = String(link.when || '').trim();
            if (condition) {
                let holds;
                try {
                    if (/^(python|java):/is.test(condition) || /^on\s/is.test(condition)) {
                        throw new IllegalArgument(`a link's condition is on the variables now (python / java / "on ..." are gone): "${condition}"`);
                    }
                    const names = { ...next };
                    if (!('ok' in names)) names.ok = String(outcome.ok !== false);
                    if (!('status' in names) && outcome.status != null) names.status = String(outcome.status);
                    holds = testCondition(condition, {}, names);
                } catch (e) {
                    this.hooks.link?.(id, link.to, true);
                    card.output += `\n-> skipped ${link.to}: ${describe(e)}`;
                    continue;
                }
                if (!holds) {
                    this.hooks.link?.(id, link.to, true);
                    card.output += `\n-> skipped ${link.to}: ${condition} is false`;
                    continue;
                }
            }
            if (link.stop && !(await (this.hooks.waitForGo?.(id, link.to) ?? true))) {
                this.hooks.link?.(id, link.to, true);
                card.output += `\n-> stopped before ${link.to} (manual stop)`;
                continue;
            }
            this.hooks.link?.(id, link.to, false);
            await this.runFrom(link.to, id, next, done);
        }
    }

    // One card: its variations script, then each environment x variation, then its JSON paths and after script
    async send(card, given, passed) {
        card.results = [];
        card.extractorOutput = '';
        card.extracts.forEach(e => { e.output = ''; });
        if (!card.url.trim()) return { ok: false, output: 'No url' };
        let said = '';
        let variants = [{}];
        if (card.before.trim()) {
            try {
                const s = await runScript(card.beforeLanguage, 'runs', { ...given }, null, {}, card.before);
                Object.assign(passed, s.set);
                if (s.runs.length) variants = s.runs;
                said = describeScript(s);
            } catch (e) {
                return { ok: false, output: `Failed: the variations script failed\n${describe(e)}` };
            }
        }
        const envs = card.envs.length ? card.envs : [this.session.env];
        for (const env of envs) {
            for (let v = 0; v < variants.length; v++) {
                if (this.stopped) break;
                const vars = { ...given, ...passed, ...variants[v] };
                card.results.push(await this.request(card, env, vars, variants.length > 1 ? v + 1 : 0, variants[v]));
                this.hooks.progress?.(card.id);
            }
        }
        const first = card.results[0];
        const ok = card.results.every(r => r.pass);
        const lines = card.results.map(r => `${r.pass ? '✓' : '✗'} ${envLabel(this.graph, r.env)}${r.variant ? ` · variation ${r.variant}` : ''}: `
            + (r.error ? r.error.split('\n')[0] : `HTTP ${r.status} in ${r.ms} ms${r.asserts.length ? ` · ${r.asserts.filter(a => a.pass).length}/${r.asserts.length} assertions` : ''}`));
        let output = `${lines.join('\n')}\n\n${first.error ? first.error : first.output}`;
        if (said) output += `\n\n-- variations --\n${said}`;
        if (first.error || (first.status >= 400 && !first.pass)) return { ok: false, output, result: first.result };

        // the variables it passes on: from the first response
        const x = extract(first.body, card.extractor);
        card.extractorOutput = x.value;
        if (!x.ok) return { ok: false, output: `${output}\n\nFailed: ${x.value}`, result: first.result };
        if (card.extractor.trim()) passed[variableName(card.extractor)] = x.value;
        for (const e of card.extracts) {
            if (!e.path.trim()) continue;
            const r = extract(first.body, e.path);
            e.output = r.value;
            if (!r.ok) return { ok: false, output: `${output}\n\nFailed: ${r.value}`, result: first.result };
            passed[variableName(e.path)] = r.value;
        }
        if (card.after.trim()) {
            try {
                const s = await runScript(card.afterLanguage, 'set', { ...given, ...passed }, first.result, {}, card.after);
                Object.assign(passed, s.set);
                output += `\n\n-- after --\n${describeScript(s) || '(done, nothing printed or set)'}`;
            } catch (e) {
                return { ok: false, output: `${output}\n\n-- after --\n${describe(e)}\n\nFailed: the script after the response failed`, result: first.result };
            }
        }
        return { ok, output: ok ? output : `${output}\n\nFailed: ${card.results.some(r => r.error) ? 'a request failed' : 'an assertion failed'}`, result: first.result };
    }

    async request(card, env, vars, variant, variantVars) {
        const res = { env, variant, variantVars, url: '', status: 0, ms: 0, body: '', output: '', json: null, headers: {}, asserts: [], pass: false, error: '', result: null };
        try {
            const where = resolve(this.graph, fill(card.url, vars), env, card.method);
            res.url = where.url;
            const headers = new Map();
            for (const [k, v] of Object.entries(this.graph.defaults.headers || {})) headers.set(k, fill(String(v), vars));
            for (const [k, v] of Object.entries(where.app?.headers || {})) setHeader(headers, k, fill(String(v), vars));
            for (const [k, v] of headerLines(this.session.headers)) setHeader(headers, k, fill(v, vars));
            const authId = card.auth || where.auth;
            for (const [k, v] of Object.entries(await authHeaders(this.graph, authId, env))) setHeader(headers, k, v);
            for (const [k, v] of headerLines(card.headers)) setHeader(headers, k, fill(v, vars));
            const has = n => [...headers.keys()].some(h => h.toLowerCase() === n.toLowerCase());
            if (!has('X-Link-Run')) headers.set('X-Link-Run', this.run.id);
            if (!has('traceparent')) headers.set('traceparent', this.run.traceparent());
            if (card.label && !has('X-Link-Card')) headers.set('X-Link-Card', card.label);
            const r = await sendHttp(headers, card.method, where.url, fill(card.body, vars));
            Object.assign(res, { status: r.status, ms: r.ms, body: r.body, output: r.output, json: parseJson(r.body) });
            const head = r.output.split('\n\n')[0].split('\n').slice(2);
            for (const line of head) { const c = line.indexOf(':'); if (c > 0) res.headers[line.substring(0, c).trim().toLowerCase()] = line.substring(c + 1).trim(); }
            res.result = { ok: r.status < 400, status: r.status, body: r.body, output: r.output, json: res.json, env, ms: r.ms };
            res.asserts = card.asserts.filter(a => String(a.path).trim() || a.op).map(a => ({ ...a, ...checkAssert(a, res, vars) }));
            res.pass = r.status < 400 && res.asserts.every(a => a.pass);
            // with assertions, they decide: a 404 can be what's expected
            if (res.asserts.length && res.asserts.some(a => String(a.path).trim() === 'status')) res.pass = res.asserts.every(a => a.pass);
        } catch (e) {
            res.error = `${card.method} ${res.url || card.url} (${env}) failed:\n${describe(e)}`;
            res.pass = false;
        }
        return res;
    }
}
