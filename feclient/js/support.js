// Ports of the server's small helpers: support/QueryTemplate, support/JsonPathExtractor, support/Errors,
// engine/Condition, engine/Link and engine/NodeId. Same behaviour, so sessions and conditions work the same.

// ---- $(name) templates (QueryTemplate.fill) ----
const PLACEHOLDER = /\$\((\w+)\)/g;

export function fill(text, values) {
    return String(text ?? '').replace(PLACEHOLDER, (all, name) => {
        if (!Object.prototype.hasOwnProperty.call(values, name) || values[name] == null) {
            throw new IllegalArgument(`unknown variable $(${name}), the known ones are [${Object.keys(values).join(', ')}]`);
        }
        return values[name];
    });
}

// ---- errors as a card's box shows them (Errors.describe) ----
export class IllegalArgument extends Error {}

export function describe(e) {
    if (e instanceof IllegalArgument) return `Error: ${e.message}`;
    if (e?.name === 'AbortError') return 'Failed: timed out';
    const message = e?.message;
    return `Failed: ${e?.name || 'Error'}${message ? `: ${message}` : ''}`;
}

// ---- JSON paths (JsonPathExtractor) ----
const ALIAS = /^\s*([A-Za-z_][\w-]*)\s*=\s*(.+)$/s;

export function segments(path) {
    let dotted = path.trim().replace(/\[(\d+)\]/g, '.$1');
    if (dotted.startsWith('.')) dotted = dotted.substring(1);
    const parts = dotted.split('.');
    if (parts.some(p => !p.trim())) throw new IllegalArgument('path contains an empty segment');
    return parts;
}

export const pretty2 = value => JSON.stringify(value, null, 2);
const valueText = v => (v === null ? 'null' : typeof v === 'object' ? pretty2(v) : String(v));

// {ok, value}: the value at the path, or (not ok) the error to show
export function extract(body, path) {
    if (path == null || !path.trim()) return { ok: true, value: '' };
    const alias = ALIAS.exec(path);
    if (alias) path = alias[2];
    try {
        let node = JSON.parse(body);
        for (const segment of segments(path)) {
            if (node !== null && typeof node === 'object' && Object.prototype.hasOwnProperty.call(node, segment)) node = node[segment];
            else return { ok: false, value: `No value at ${path.trim()}` };
        }
        return { ok: true, value: valueText(node) };
    } catch (e) {
        if (body == null || !String(body).trim()) return { ok: false, value: `No value at ${path.trim()}` };
        return { ok: false, value: `Extractor error: ${e.message}` };
    }
}

// An HTTP card's box: the status line and headers, a blank line, then the body
export function extractOutput(output, path) {
    const body = output.indexOf('\n\n');
    return body < 0 ? { ok: false, value: 'Extractor error: this card has no HTTP response body yet' } : extract(output.substring(body + 2), path);
}

export function variableName(path) {
    const alias = ALIAS.exec(path);
    if (alias) return alias[1];
    const parts = segments(path);
    for (let i = parts.length - 1; i >= 0; i--) if (!/^\d+$/.test(parts[i])) return parts[i];
    return parts.at(-1);
}

// A JSON value indented so the box is readable; anything else as it is
export function pretty(value) {
    if (value == null) return '';
    try {
        const json = JSON.parse(value);
        return json !== null && typeof json === 'object' ? pretty2(json) : value;
    } catch { return value; }
}

export const parseJson = text => { try { const v = JSON.parse(text); return v === undefined ? null : v; } catch { return null; } };

// ---- node ids (NodeId) ----
const NODE = /^[hqklrg]\d{1,4}$/;
export const isNodeId = id => typeof id === 'string' && NODE.test(id);
const KIND_NAMES = { h: 'HTTP', q: 'Query', l: 'Listener', r: 'RabbitMQ', g: 'gRPC', k: 'Kafka' };
export const displayName = id => (isNodeId(id) ? `${KIND_NAMES[id[0]]} ${+id.substring(1) + 1}` : id);

// ---- links (Link.parse): a card's "next" (ids) and "when" (JSON: id -> condition or {if, stop, listen}) ----
export function parseLinks(next, when) {
    let settings = {};
    try { if (when && when.trim()) settings = JSON.parse(when) || {}; } catch { settings = {}; }
    const links = [];
    for (const entry of String(next || '').split(',')) {
        const target = entry.trim();
        if (!target) continue;
        const s = settings[target];
        const isObj = s !== null && typeof s === 'object';
        const condition = s == null ? '' : isObj ? String(s.if ?? '') : String(s);
        const stop = isObj && !!s.stop;
        let listen = null;
        if (isObj && s.listen && typeof s.listen === 'object' && String(s.listen.table || '').trim()) {
            const l = s.listen;
            listen = { config: Number.isInteger(+l.config) ? +l.config : -1, table: String(l.table), events: l.events || 'insert,update,delete',
                       contains: l.contains || '', timeout: Math.max(1, +l.timeout || 30) };
        }
        links.push({ target, condition, stop, listen });
    }
    return links;
}

// ---- the condition language (Condition) ----
const MISSING = Symbol('missing');
const KEYWORDS = new Set(['and', 'or', 'not', 'exists', 'contains', 'matches', 'true', 'false', 'null']);
const TOKEN = /\s*(?:("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(-?\d+(?:\.\d+)?)|(==|!=|>=|<=|&&|\|\||[<>!()])|([A-Za-z_$][\w$]*(?:\.[\w$]+|\[\d+\])*))/y;

export const isNone = v => v === MISSING || v === null || v === undefined;
const isContainer = v => v !== null && typeof v === 'object';
export const sizeOf = v => (Array.isArray(v) ? v.length : isContainer(v) ? Object.keys(v).length : 0);
export const textOf = v => (isNone(v) ? '' : isContainer(v) ? JSON.stringify(v) : String(v));
export function numberOf(v) {
    if (typeof v === 'number') return v;
    if (typeof v === 'string') {
        const t = v.trim();
        if (t && /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$|^[+-]?(Infinity|NaN)$/.test(t)) return Number(t);
    }
    return null;
}
export function truthy(v) {
    if (isNone(v)) return false;
    if (typeof v === 'boolean') return v;
    if (typeof v === 'number') return v !== 0;
    if (typeof v === 'string') return v !== '' && v.toLowerCase() !== 'false';
    return sizeOf(v) > 0;
}
export function same(a, b) {
    const an = isNone(a), bn = isNone(b);
    if (an || bn) return an && bn;
    const x = numberOf(a), y = numberOf(b);
    if (x !== null && y !== null) return x === y;
    return textOf(a) === textOf(b);
}
export function compare(a, b) {
    const x = numberOf(a), y = numberOf(b);
    if (x !== null && y !== null) return x < y ? -1 : x > y ? 1 : 0;
    const s = textOf(a), t = textOf(b);
    return s < t ? -1 : s > t ? 1 : 0;
}
export function contains(a, b) {
    if (Array.isArray(a)) return a.some(item => same(item, b));
    return textOf(a).includes(textOf(b));
}

export function testCondition(expression, prev, vars) {
    const tokens = [], kinds = [];
    let at = 0;
    while (at < expression.length) {
        if (!expression.substring(at).trim()) break;
        TOKEN.lastIndex = at;
        const m = TOKEN.exec(expression);
        if (!m) throw new IllegalArgument(`can't read the condition at "${expression.substring(at).trim()}"`);
        for (let g = 1; g <= 4; g++) if (m[g] !== undefined) { tokens.push(m[g]); kinds.push(g); }
        at = TOKEN.lastIndex;
    }
    if (!tokens.length) return true;
    prev = prev && typeof prev === 'object' ? prev : {};
    let pos = 0;
    const peek = () => (pos < tokens.length ? tokens[pos] : null);
    const accept = t => { if (t === peek() && kinds[pos] !== 1) { pos++; return true; } return false; };
    const expect = t => { if (!accept(t)) throw new IllegalArgument(`expected "${t}" in the condition`); };

    function resolve(path) {
        const segs = path.replace(/\[(\d+)\]/g, '.$1').split('.');
        const first = segs[0];
        const json = prev.json;
        const has = (o, k) => isContainer(o) && Object.prototype.hasOwnProperty.call(o, k);
        let node;
        if (first === 'vars' && segs.length > 1) {
            segs.shift();
            const name = segs.shift();
            node = has(vars, name) ? String(vars[name]) : MISSING;
        } else if (has(prev, first)) {
            node = prev[segs.shift()];
        } else if (!has(json, first) && has(vars, first)) {
            node = String(vars[segs.shift()]);
        } else {
            node = has(prev, 'json') ? json : MISSING;
        }
        for (const s of segs) {
            if (s === 'length' && !has(node, 'length')) node = typeof node === 'string' ? node.length : sizeOf(node === MISSING ? null : node);
            else if (Array.isArray(node) && /^\d+$/.test(s)) node = +s < node.length ? node[+s] : MISSING;
            else node = has(node, s) && !Array.isArray(node) ? node[s] : MISSING;
        }
        return node === undefined ? MISSING : node;
    }
    function value() {
        if (pos >= tokens.length) throw new IllegalArgument('the condition ends too early');
        const token = tokens[pos], kind = kinds[pos];
        pos++;
        if (kind === 1) return token.substring(1, token.length - 1).replace(/\\(.)/g, '$1');
        if (kind === 2) return Number(token);
        if (kind === 4) {
            if (token === 'true') return true;
            if (token === 'false') return false;
            if (token === 'null') return null;
            if (KEYWORDS.has(token)) throw new IllegalArgument(`expected a value, got "${token}"`);
            return resolve(token);
        }
        throw new IllegalArgument(`expected a value, got "${token}"`);
    }
    function comparison() {
        const left = value();
        const op = peek();
        if (op === null || !['==', '!=', '>', '>=', '<', '<=', 'contains', 'matches'].includes(op)) return truthy(left);
        pos++;
        const right = value();
        switch (op) {
            case '==': return same(left, right);
            case '!=': return !same(left, right);
            case 'contains': return contains(left, right);
            case 'matches': return new RegExp(textOf(right)).test(textOf(left));
            default: {
                const c = compare(left, right);
                return op === '>' ? c > 0 : op === '>=' ? c >= 0 : op === '<' ? c < 0 : c <= 0;
            }
        }
    }
    function unary() {
        if (accept('!') || accept('not')) return !unary();
        if (accept('exists')) return !isNone(value());
        if (accept('(')) { const r = or(); expect(')'); return r; }
        return comparison();
    }
    function and() { let r = unary(); while (accept('&&') || accept('and')) { const right = unary(); r = r && right; } return r; }
    function or() { let r = and(); while (accept('||') || accept('or')) { const right = and(); r = r || right; } return r; }

    const result = or();
    if (pos < tokens.length) throw new IllegalArgument(`unexpected "${tokens[pos]}" in the condition`);
    return result;
}

export const hex = n => [...crypto.getRandomValues(new Uint8Array(n / 2))].map(b => b.toString(16).padStart(2, '0')).join('');

// ---- this browser's storage ----
export const store = {
    get(key, fallback) { try { const v = localStorage.getItem(key); return v == null ? fallback : JSON.parse(v); } catch { return fallback; } },
    set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; } },
    remove(key) { try { localStorage.removeItem(key); } catch {} },
};
