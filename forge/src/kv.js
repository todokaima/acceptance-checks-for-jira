// The knowledge store: a Confluence page "<PROJECT> knowledge store" holding one table, Key | Value | Note.
// Plain functions only (no Forge imports), so `node scripts/test-kv.mjs` can test them on any machine.
//
// Keys (dots separate the parts; app ids, environment names and auth ids have no dots):
//   project.name                         the graph's name
//   env.<env>.label                      an environment's label           env.dev.label = Dev
//   env.<env>.gateway                    its API gateway                  env.dev.gateway = https://api.dev.example.com
//   auth.<id>.type / .grant              an auth entry                    auth.keycloak.type = oauth2
//   auth.<id>.<env>.<field>              per environment                  auth.keycloak.dev.tokenUrl = https://…
//   app.<id>.name / aliases / prefix / openapi / openapiUrl / auth / description
//   app.<id>.<env>.url                   the app's address there          app.shop.local.url = http://localhost:8085
//   app.<id>.<env>.auth                  its auth there                   app.shop.dev.auth = keycloak
//   app.<id>.route.<METHOD> <path>       a route; value = example body    app.shop.route.POST /orders = {"product":"Coffee"}
//   header.<Name>                        a default header                 header.Accept = application/json
//   session.<name>                       a shared session (a child page titled with the key)
//   template.<issue type>                the session new tickets start from   template.story = session.checkout-flow

export const STORE_LABEL = 'acceptance-kv';
export const storeTitle = projectKey => `${projectKey} knowledge store`;

const APP_FIELDS = ['name', 'aliases', 'prefix', 'openapi', 'openapiUrl', 'auth', 'description'];
const SECRET_KEY = /secret|password|passwd|accesstoken|refreshtoken|apikey|api_key|privatekey/i;
const SECRET_VALUE = /^(eyJ[\w-]{10,}\.|ghp_|xox[bp]-|sk-[A-Za-z0-9]{16,})/;

// ---- rows <-> the page's storage (XHTML) ----

const decode = t => String(t).replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&#x27;/g, "'").replace(/&amp;/g, '&');
const cellText = html => decode(String(html).replace(/<br\s*\/?>/g, ' ').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
const esc = t => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The page's table -> [{key, value, note}] (rows whose first cell isn't a key are skipped: the header, empty rows) */
export function parseRows(storage) {
    const rows = [];
    for (const tr of String(storage || '').matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
        const cells = [...tr[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g)].map(m => cellText(m[1]));
        const key = cells[0] || '';
        if (!/^[A-Za-z][\w-]*\.\S/.test(key) || key.toLowerCase() === 'key') continue;
        rows.push({ key, value: cells[1] || '', note: cells[2] || '' });
    }
    return rows;
}

/** [{key, value, note, link?}] -> the page's storage. link: a page url shown on the value (sessions) */
export function renderRows(projectKey, rows) {
    const body = rows.map(r => `<tr><td><code>${esc(r.key)}</code></td>`
        + `<td>${r.link ? `<a href="${esc(r.link)}">${esc(r.value)}</a>` : esc(r.value)}</td><td>${esc(r.note)}</td></tr>`).join('');
    return `<p>The <strong>${esc(projectKey)}</strong> project's knowledge store, read by the Jira <em>Acceptance checks</em> panel and the `
        + `Acceptance agent. Edit it here like a table: one key per row. <strong>No secrets</strong>: client secrets and passwords `
        + `are typed in each developer's browser. Keys: <code>app.&lt;id&gt;.&lt;env&gt;.url</code>, <code>app.&lt;id&gt;.route.POST /path</code>, `
        + `<code>auth.&lt;id&gt;.&lt;env&gt;.tokenUrl</code>, <code>env.&lt;env&gt;.gateway</code>, <code>session.&lt;name&gt;</code> (a child page), `
        + `<code>template.story</code>.</p>`
        + `<table><tbody><tr><th>Key</th><th>Value</th><th>Note</th></tr>${body}</tbody></table>`;
}

/** Why a row may not be written, or null */
export function refuseRow(key, value) {
    if (!/^[A-Za-z][\w-]*(\.[^.\s][^.]*)+$/.test(String(key || '')) && !/^app\.[\w-]+\.route\.[A-Z]+ \/\S*$/.test(String(key || ''))) {
        return `"${key}" isn't a key: parts joined by dots, like app.shop.local.url`;
    }
    if (SECRET_KEY.test(key) || SECRET_VALUE.test(String(value || '').trim())) return `"${key}" looks like a secret: secrets aren't kept in Confluence, each developer types them in the panel (☰ → Auth)`;
    return null;
}

/** Sets (or, with value null, removes) keys in rows; keeps the order, new keys go after their group */
export function setRows(rows, changes) {
    const out = rows.map(r => ({ ...r }));
    for (const c of changes) {
        const i = out.findIndex(r => r.key === c.key);
        if (c.value == null) { if (i >= 0) out.splice(i, 1); continue; }
        const row = { key: c.key, value: String(c.value), note: c.note ?? (i >= 0 ? out[i].note : '') };
        if (i >= 0) { out[i] = row; continue; }
        const group = c.key.split('.').slice(0, 2).join('.');
        let at = -1;
        out.forEach((r, j) => { if (r.key.startsWith(`${group}.`)) at = j; });
        if (at < 0) out.forEach((r, j) => { if (r.key.split('.')[0] === c.key.split('.')[0]) at = j; });
        out.splice(at < 0 ? out.length : at + 1, 0, row);
    }
    return out;
}

// ---- rows <-> the knowledge graph (feclient/AGENTS.md) ----

const parseValue = v => { const t = String(v ?? '').trim(); if (!t) return null; try { return JSON.parse(t); } catch { return t; } };

/** rows -> graph. previous: the graph kept so far, whose routes stay for apps the store lists no routes for */
export function rowsToGraph(rows, previous) {
    const g = { name: '', environments: {}, auth: {}, defaults: { headers: {} }, apps: [] };
    const app = id => {
        let a = g.apps.find(x => x.id === id);
        if (!a) { a = { id, name: id, aliases: [], env: {}, routes: [] }; g.apps.push(a); }
        return a;
    };
    const env = name => (g.environments[name] = g.environments[name] || { label: name });
    const later = [];
    for (const { key, value } of rows) {
        const p = key.split('.');
        if (key === 'project.name') g.name = value;
        else if (p[0] === 'env' && p.length === 3) env(p[1])[p[2]] = value;
        else if (p[0] === 'header' && p.length >= 2) g.defaults.headers[p.slice(1).join('.')] = value;
        else if (p[0] === 'app' && p.length >= 3) {
            const a = app(p[1]);
            const routeKey = key.match(/^app\.[\w-]+\.route\.([A-Za-z]+) (\/.*)$/);
            if (routeKey) {
                const body = parseValue(value);
                a.routes.push({ method: routeKey[1].toUpperCase(), path: routeKey[2], name: '', body: body ?? null, description: '' });
            } else if (p.length === 3 && APP_FIELDS.includes(p[2])) {
                a[p[2]] = p[2] === 'aliases' ? value.split(',').map(s => s.trim()).filter(Boolean) : value;
            } else if (p.length === 4) {
                later.push(() => {
                    env(p[2]);
                    a.env[p[2]] = a.env[p[2]] || {};
                    a.env[p[2]][p[3] === 'url' ? 'baseUrl' : p[3]] = value;
                });
            }
        } else if (p[0] === 'auth' && p.length >= 3) {
            const a = (g.auth[p[1]] = g.auth[p[1]] || { type: 'oauth2' });
            if (p.length === 3) a[p[2]] = value;
            else if (p.length === 4) { a.env = a.env || {}; a.env[p[2]] = a.env[p[2]] || {}; a.env[p[2]][p[3]] = value; later.push(() => env(p[2])); }
        }
    }
    later.forEach(f => f());
    // A route's name comes from its row's note (filled in by rowsToGraph's caller through notes)
    for (const { key, note } of rows) {
        const m = key.match(/^app\.([\w-]+)\.route\.([A-Za-z]+) (\/.*)$/);
        if (!m || !note) continue;
        const r = g.apps.find(a => a.id === m[1])?.routes.find(x => x.method === m[2].toUpperCase() && x.path === m[3]);
        if (r) { const [name, ...rest] = note.split(' — '); r.name = name.trim(); r.description = rest.join(' — ').trim(); }
    }
    if (!Object.keys(g.environments).length) g.environments.local = { label: 'Local' };
    for (const a of g.apps) {
        const was = (previous?.apps || []).find(x => x.id === a.id);
        if (!a.routes.length && was?.routes?.length) a.routes = was.routes;
    }
    if (!Object.keys(g.defaults.headers).length) g.defaults.headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
    if (!g.name) delete g.name;
    return g;
}

/** graph -> [{key, value, note}] (what a new store starts with; secrets left out) */
export function graphToRows(graph) {
    const rows = [];
    const add = (key, value, note = '') => { if (value != null && value !== '' && !refuseRow(key, value)) rows.push({ key, value: typeof value === 'string' ? value : JSON.stringify(value), note }); };
    add('project.name', graph.name);
    for (const [name, e] of Object.entries(graph.environments || {})) {
        add(`env.${name}.label`, e.label || name);
        add(`env.${name}.gateway`, e.gateway);
    }
    for (const [k, v] of Object.entries(graph.defaults?.headers || {})) add(`header.${k}`, v);
    for (const [id, a] of Object.entries(graph.auth || {})) {
        for (const [k, v] of Object.entries(a)) if (k !== 'env' && typeof v === 'string') add(`auth.${id}.${k}`, v);
        for (const [env, fields] of Object.entries(a.env || {})) for (const [k, v] of Object.entries(fields || {})) if (typeof v === 'string') add(`auth.${id}.${env}.${k}`, v);
    }
    for (const a of graph.apps || []) {
        add(`app.${a.id}.name`, a.name && a.name !== a.id ? a.name : '');
        add(`app.${a.id}.aliases`, (a.aliases || []).join(', '));
        for (const f of ['prefix', 'openapi', 'openapiUrl', 'auth', 'description']) add(`app.${a.id}.${f}`, a[f]);
        for (const [env, e] of Object.entries(a.env || {})) {
            add(`app.${a.id}.${env}.url`, e.baseUrl);
            add(`app.${a.id}.${env}.auth`, e.auth);
        }
        for (const r of a.routes || []) {
            rows.push({ key: `app.${a.id}.route.${r.method} ${r.path}`, value: r.body != null ? JSON.stringify(r.body) : '',
                note: [r.name, r.description].filter(Boolean).join(' — ') });
        }
    }
    return rows;
}

/** A session name -> its key: session.checkout-flow */
export const sessionKey = name => `session.${String(name || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'session'}`;

/** The session.json code block in a session page's storage, as text, or null */
export function sessionFromStorage(storage) {
    const blocks = [...String(storage || '').matchAll(/<ac:structured-macro[^>]*ac:name="code"[^>]*>([\s\S]*?)<\/ac:structured-macro>/g)].map(m => m[1]);
    for (const b of blocks) {
        const m = b.match(/<ac:plain-text-body><!\[CDATA\[([\s\S]*?)\]\]><\/ac:plain-text-body>/);
        if (!m) continue;
        const text = m[1].replace(/\]\]\]\]><!\[CDATA\[>/g, ']]>');
        try { const s = JSON.parse(text); if (s && Array.isArray(s.tabs)) return text; } catch { /* the next block */ }
    }
    return null;
}
