// Checks a session the agent wants to save, against the format (feclient/AGENTS.md) and the project's knowledge graph.
// Errors refuse it (the agent is told what to fix and tries again), warnings are passed back with the save.

export const ASSERT_OPS = ['==', '!=', 'contains', '!contains', 'exists', '!exists', 'matches', '>', '>=', '<', '<=', 'is'];
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const IS_TYPES = ['string', 'number', 'boolean', 'object', 'array', 'null'];

function findApp(graph, name) {
    const key = String(name || '').toLowerCase();
    return (graph?.apps || []).find(a => String(a.id).toLowerCase() === key || (a.aliases || []).some(x => String(x).toLowerCase() === key)) || null;
}

function routeMatches(route, method, path) {
    if (String(route.method).toUpperCase() !== method) return false;
    const pattern = new RegExp(`^${String(route.path).replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\?\{[^}/]+\\?\}/g, '[^/]+').replace(/\/$/, '')}/?$`);
    return pattern.test(path.split('?')[0].replace(/\$\([^)]*\)/g, 'x'));
}

// The names a card passes on: its extractor and extracts ("name = path", or a path named after its last field),
// and set("name", ...) in its scripts
function passedOn(card) {
    const names = [];
    for (const p of [card.extractor, ...(card.extracts || []).map(e => e?.path)]) {
        const text = String(p || '').trim();
        if (!text) continue;
        const named = text.match(/^([A-Za-z_]\w*)\s*=/);
        names.push(named ? named[1] : text.split(/[.[\]]/).filter(Boolean).pop());
    }
    for (const script of [card.before, card.after]) for (const m of String(script || '').matchAll(/set\(\s*["'](\w+)["']/g)) names.push(m[1]);
    return names;
}

// The variables a card's variations give it: run(name=value, ...) in python, run("name", value, ...) in javascript
function variationNames(card) {
    const names = [];
    for (const call of String(card.before || '').matchAll(/run\(([^)]*)\)/g)) {
        for (const m of call[1].matchAll(/([A-Za-z_]\w*)\s*=(?!=)/g)) names.push(m[1]);
        for (const m of call[1].matchAll(/["'](\w+)["']\s*,/g)) names.push(m[1]);
    }
    return names;
}

const used = text => [...String(text || '').matchAll(/\$\(([^)]+)\)/g)].map(m => m[1].trim());

/** -> {session, errors[], warnings[]}: session is the parsed root, tidied (kind http, methods upper case) */
export function validateSession(text, graph) {
    const errors = [], warnings = [];
    let root;
    try { root = typeof text === 'string' ? JSON.parse(text) : text; } catch (e) { return { session: null, errors: [`not valid JSON: ${e.message}`], warnings }; }
    if (!root || typeof root !== 'object' || Array.isArray(root)) return { session: null, errors: ['the session must be a JSON object'], warnings };
    if (!Array.isArray(root.tabs)) return { session: null, errors: ['the session has no "tabs" array (the checks)'], warnings };

    const envs = Object.keys(graph?.environments || {});
    if (root.env && envs.length && !envs.includes(root.env)) errors.push(`env "${root.env}" isn't an environment of the graph (${envs.join(', ')})`);
    if (root.variables != null && (typeof root.variables !== 'object' || Array.isArray(root.variables))) errors.push('"variables" must be an object of name: value');

    const ids = new Set();
    const known = new Set(Object.keys(root.variables || {}));
    for (const [i, tab] of root.tabs.entries()) {
        const where = `tabs[${i}]${tab?.id ? ` ("${tab.id}")` : ''}`;
        if (!tab || typeof tab !== 'object') { errors.push(`${where} isn't an object`); continue; }
        if (!tab.id || !/^[A-Za-z0-9_-]+$/.test(String(tab.id))) errors.push(`${where}: "id" is needed, letters, digits, - and _ only`);
        else if (ids.has(tab.id)) errors.push(`${where}: the id "${tab.id}" is used twice`);
        else ids.add(tab.id);
        if (tab.kind && tab.kind !== 'http') errors.push(`${where}: only "http" checks are supported, not "${tab.kind}"`);
        tab.kind = 'http';
        tab.method = String(tab.method || 'GET').toUpperCase();
        if (!METHODS.includes(tab.method)) errors.push(`${where}: method "${tab.method}" isn't one of ${METHODS.join(', ')}`);

        const url = String(tab.url || '').trim();
        if (!url) errors.push(`${where}: "url" is needed, as app/path (e.g. registration/parties)`);
        else if (!/^https?:\/\//.test(url) && graph) {
            const [appName, ...rest] = url.replace(/^\/+/, '').split('/');
            const app = findApp(graph, appName);
            if (!app) errors.push(`${where}: "${appName}" (in ${url}) isn't an app of the knowledge graph: ${(graph.apps || []).map(a => a.id).join(', ')}`);
            else if ((app.routes || []).length && !app.routes.some(r => routeMatches(r, tab.method, `/${rest.join('/')}`)))
                warnings.push(`${where}: ${tab.method} ${url} isn't one of ${app.id}'s known routes; check the path`);
        }
        for (const env of tab.envs || []) if (envs.length && !envs.includes(env)) errors.push(`${where}: environment "${env}" isn't in the graph (${envs.join(', ')})`);
        if (tab.body && ['POST', 'PUT', 'PATCH'].includes(tab.method)) {
            const probe = String(tab.body).replace(/"\$\([^)]*\)"/g, '"x"').replace(/\$\([^)]*\)/g, '0');
            try { JSON.parse(probe); } catch { warnings.push(`${where}: the body isn't JSON (even with $(...) filled in); fine if that's meant`); }
        }

        for (const [j, a] of (tab.asserts || []).entries()) {
            if (!a || typeof a !== 'object') { errors.push(`${where}: asserts[${j}] isn't an object`); continue; }
            if (!ASSERT_OPS.includes(a.op || '==')) errors.push(`${where}: asserts[${j}] op "${a.op}" isn't one of ${ASSERT_OPS.join(' ')}`);
            if (a.op === 'is' && !IS_TYPES.includes(String(a.expected))) errors.push(`${where}: asserts[${j}] "is" takes one of ${IS_TYPES.join(', ')}`);
            if (!String(a.path ?? '').trim()) errors.push(`${where}: asserts[${j}] has no path`);
            if (a.expected != null && typeof a.expected !== 'string') a.expected = JSON.stringify(a.expected);
        }
        if (!(tab.asserts || []).length) warnings.push(`${where}: no assertions, so it only checks the request doesn't fail`);

        // $(name) needs a value: an input, something an earlier card passes on, or this card's variations
        const own = new Set([...known, ...variationNames(tab)]);
        const missing = [...new Set([tab.url, tab.body, tab.headers, ...(tab.asserts || []).map(a => a?.expected)].flatMap(used))].filter(n => !own.has(n));
        if (missing.length) warnings.push(`${where}: $(${missing.join('), $(')}) has no value before it: add it to "variables", to an earlier check's extractor, or to a run(...)`);
        for (const n of passedOn(tab)) known.add(n);
        delete tab.layout;   // where it sits on the board is the page's business
        for (const f of ['output', 'extractorOutput', 'results', 'ok']) delete tab[f];
    }

    for (const [i, l] of (root.links || []).entries()) {
        if (!ids.has(l?.from)) errors.push(`links[${i}]: "from" ${JSON.stringify(l?.from)} isn't a check's id`);
        if (!ids.has(l?.to)) errors.push(`links[${i}]: "to" ${JSON.stringify(l?.to)} isn't a check's id`);
    }
    if (!root.tabs.length) warnings.push('the session has no checks');
    return { session: root, errors, warnings };
}

/** The existing session's board positions, kept for the checks that are still there */
export function keepLayout(session, previousText) {
    let previous;
    try { previous = JSON.parse(previousText || 'null'); } catch { return session; }
    const layouts = new Map((previous?.tabs || []).filter(t => t?.layout).map(t => [t.id, t.layout]));
    for (const tab of session.tabs) if (layouts.has(tab.id)) tab.layout = layouts.get(tab.id);
    return session;
}

// Checks a knowledge graph the agent wants to save (format: feclient/AGENTS.md, "graph.json").
/** -> {graph, errors[], warnings[]} */
export function validateGraph(text) {
    const errors = [], warnings = [];
    let g;
    try { g = typeof text === 'string' ? JSON.parse(text) : text; } catch (e) { return { graph: null, errors: [`not valid JSON: ${e.message}`], warnings }; }
    if (!g || typeof g !== 'object' || Array.isArray(g)) return { graph: null, errors: ['the graph must be a JSON object'], warnings };
    if (!Array.isArray(g.apps)) return { graph: null, errors: ['the graph has no "apps" array'], warnings };
    if (g.environments == null) g.environments = { local: { label: 'Local' } };
    if (typeof g.environments !== 'object' || Array.isArray(g.environments)) errors.push('"environments" must be an object, e.g. {"local": {"label": "Local"}, "dev": {"gateway": "https://…"}}');
    const envs = Object.keys(g.environments || {});
    const auths = Object.keys(g.auth || {});
    for (const [id, a] of Object.entries(g.auth || {})) {
        if (a?.type && a.type !== 'oauth2' && a.type !== 'header' && a.type !== 'basic') warnings.push(`auth "${id}": type "${a.type}" (expected oauth2, header or basic)`);
        for (const env of Object.keys(a?.env || {})) if (!envs.includes(env)) errors.push(`auth "${id}" is set for "${env}", which isn't an environment (${envs.join(', ')})`);
    }
    for (const [env, e] of Object.entries(g.environments || {})) {
        if (e?.gateway && !/^https?:\/\//.test(e.gateway)) errors.push(`environment "${env}": gateway "${e.gateway}" must be an http(s) address`);
    }
    const ids = new Set();
    for (const [i, app] of g.apps.entries()) {
        const where = `apps[${i}]${app?.id ? ` ("${app.id}")` : ''}`;
        if (!app || typeof app !== 'object') { errors.push(`${where} must be an object`); continue; }
        if (!/^[A-Za-z][\w-]*$/.test(String(app.id || ''))) { errors.push(`${where}: "id" must be a short name (letters, digits, - _), it's what cards write: <id>/path`); continue; }
        if (ids.has(app.id)) errors.push(`${where}: the id "${app.id}" is used twice`);
        ids.add(app.id);
        if (app.auth && !auths.includes(app.auth)) errors.push(`${where}: auth "${app.auth}" isn't in "auth" (${auths.join(', ') || 'none'})`);
        for (const [env, e] of Object.entries(app.env || {})) {
            if (!envs.includes(env)) errors.push(`${where}: env "${env}" isn't an environment (${envs.join(', ')})`);
            if (e?.baseUrl && !/^https?:\/\//.test(e.baseUrl)) errors.push(`${where}: env.${env}.baseUrl "${e.baseUrl}" must be an http(s) address`);
            if (e?.auth && !auths.includes(e.auth)) errors.push(`${where}: env.${env}.auth "${e.auth}" isn't in "auth"`);
        }
        const reachable = envs.filter(env => app.env?.[env]?.baseUrl || g.environments[env]?.gateway);
        if (!reachable.length) warnings.push(`${where} has no address in any environment (an env.<name>.baseUrl, or a gateway on the environment)`);
        if (app.routes != null && !Array.isArray(app.routes)) errors.push(`${where}: "routes" must be an array`);
        for (const [j, r] of (app.routes || []).entries()) {
            if (!METHODS.includes(String(r?.method || '').toUpperCase())) errors.push(`${where}.routes[${j}]: method "${r?.method}" (${METHODS.join(' ')})`);
            else r.method = r.method.toUpperCase();
            if (!String(r?.path || '').startsWith('/')) errors.push(`${where}.routes[${j}]: path "${r?.path}" must start with /`);
        }
    }
    return { graph: g, errors, warnings };
}
