// The knowledge graph: the project's apps, where each one is in each environment (its own port, or a route on the
// API gateway), how to authenticate to it, its routes, and who calls whom. Admins and developers write it once
// (graph.json, see AGENTS.md); every session of the project reuses it. A card's url "registration/parties" resolves
// through it: the app "registration" (by id or alias), then that environment's base url, then the rest of the path.
//
// {
//   "name": "testclient",
//   "environments": { "local": { "label": "Local" }, "dev": { "label": "Dev", "gateway": "https://api.dev.example.com" } },
//   "defaults": { "headers": { "Accept": "application/json", "Content-Type": "application/json" } },
//   "auth": { "keycloak": { "type": "oauth2", "grant": "client_credentials",
//             "env": { "local": { "tokenUrl": "...", "clientId": "...", "clientSecret": "", "scope": "" } } } },
//   "apps": [ { "id": "registration", "name": "Registration", "aliases": ["reg"], "auth": "keycloak", "prefix": "/registration",
//               "env": { "local": { "baseUrl": "http://localhost:8081" } }, "openapi": "/v3/api-docs",
//               "routes": [ { "method": "POST", "path": "/parties", "name": "create a party", "body": { "name": "ACME" } } ] } ],
//   "edges": [ { "from": "registration", "to": "billing", "label": "POST /accounts" } ]
// }

import { IllegalArgument, store } from './support.js';

export const EMPTY_GRAPH = { name: '', environments: { local: { label: 'Local' } }, defaults: { headers: {} }, auth: {}, apps: [], edges: [] };

export function normalizeGraph(raw) {
    const g = raw && typeof raw === 'object' ? raw : {};
    const environments = g.environments && typeof g.environments === 'object' && Object.keys(g.environments).length
        ? g.environments : { local: { label: 'Local' } };
    return {
        name: String(g.name || ''),
        description: String(g.description || ''),
        environments,
        defaults: { headers: { ...(g.defaults?.headers || {}) } },
        auth: g.auth && typeof g.auth === 'object' ? g.auth : {},
        apps: (Array.isArray(g.apps) ? g.apps : []).filter(a => a && a.id).map(a => ({
            id: String(a.id), name: String(a.name || a.id), aliases: (a.aliases || []).map(String), description: String(a.description || ''),
            auth: a.auth || '', prefix: a.prefix ?? null, env: a.env || {}, headers: a.headers || {}, openapi: a.openapi || '',
            routes: (Array.isArray(a.routes) ? a.routes : []).map(r => ({ method: String(r.method || 'GET').toUpperCase(), path: String(r.path || '/'),
                name: String(r.name || ''), body: r.body ?? null, description: String(r.description || '') })),
        })),
        edges: (Array.isArray(g.edges) ? g.edges : []).filter(e => e && e.from && e.to),
    };
}

export const envNames = graph => Object.keys(graph.environments);
export const envLabel = (graph, env) => graph.environments[env]?.label || env;

export function findApp(graph, name) {
    const key = String(name || '').toLowerCase();
    return graph.apps.find(a => a.id.toLowerCase() === key || a.aliases.some(x => x.toLowerCase() === key)) || null;
}

// "/orders/{processingId}" matches "/orders/5b0c…" (and "/orders/$(processingId)")
function routeMatches(route, method, path) {
    if (route.method !== method) return false;
    const pattern = new RegExp(`^${route.path.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\?\{[^}/]+\\?\}/g, '[^/]+').replace(/\/$/, '')}/?$`);
    return pattern.test(path.split('?')[0]);
}

/**
 * Where a card's url goes in this environment: {url, app, route, auth} — url as given when it's already absolute
 * (http://...), otherwise "app/rest" through the graph. Throws when the graph can't place it.
 */
export function resolve(graph, url, env, method = 'GET') {
    const text = String(url || '').trim();
    if (/^https?:\/\//i.test(text)) return { url: text, app: null, route: null, auth: null };
    const [first, ...rest] = text.replace(/^\/+/, '').split('/');
    const app = findApp(graph, first);
    if (!app) {
        const known = graph.apps.map(a => a.id).join(', ') || 'none: load the project\'s graph.json';
        throw new IllegalArgument(`"${first}" isn't an app of the knowledge graph (apps: ${known}); or write a full http:// url`);
    }
    const path = `/${rest.join('/')}`;
    const own = app.env?.[env] || {};
    const environment = graph.environments[env];
    if (!environment) throw new IllegalArgument(`no environment "${env}" in the knowledge graph (${envNames(graph).join(', ')})`);
    let base;
    const typed = loadAddresses()[`${app.id}|${env}`];
    if (typed) base = typed;
    else if (own.baseUrl) base = own.baseUrl;
    else if (environment.gateway) base = environment.gateway.replace(/\/+$/, '') + (app.prefix ?? `/${app.id}`);
    else throw new IllegalArgument(`${app.id} has no ${env} url in the knowledge graph (an env.${env}.baseUrl, or a gateway for ${env})`);
    const route = app.routes.find(r => routeMatches(r, method, path)) || null;
    return { url: base.replace(/\/+$/, '') + (path === '/' ? '' : path), app, route, auth: own.auth ?? app.auth ?? null };
}

// Every "app/path" the graph knows, for the url box's suggestions
export function routeList(graph) {
    return graph.apps.flatMap(app => app.routes.map(r => ({ app, route: r, uri: `${app.id}${r.path}` })));
}

// ---- auth: what an app's requests carry, per environment. Secrets typed in the page stay in this browser ----
const SECRETS_KEY = 'fe:secrets';
export const loadSecrets = () => store.get(SECRETS_KEY, {});

// An app's address typed in this browser, over the graph's: "shop|local" -> "https://x.trycloudflare.com" (inside
// Jira the panel can't call localhost, so a developer's local services go through a tunnel with its own address)
const ADDRESSES_KEY = 'fe:addresses';
export const loadAddresses = () => store.get(ADDRESSES_KEY, {});
export const saveAddresses = a => store.set(ADDRESSES_KEY, a);
export const saveSecrets = s => store.set(SECRETS_KEY, s);

// The auth settings for this environment: the graph's, with what's typed in the page on top
export function authSettings(graph, authId, env) {
    const auth = graph.auth[authId];
    if (!auth) return null;
    const typed = loadSecrets()[authId]?.[env] || {};
    const fromGraph = auth.env?.[env] || {};
    const merged = { ...fromGraph };
    for (const [k, v] of Object.entries(typed)) if (v !== '' && v != null) merged[k] = v;
    return { type: auth.type || 'oauth2', grant: auth.grant || 'client_credentials', ...merged };
}

const tokens = new Map();   // "authId|env" -> {token, until}
export const forgetTokens = () => tokens.clear();

// The headers this app's requests need here: Authorization from a bearer, basic or OAuth2 token (cached until it expires)
export async function authHeaders(graph, authId, env) {
    if (!authId || authId === 'none') return {};
    const a = authSettings(graph, authId, env);
    if (!a) throw new IllegalArgument(`the knowledge graph has no auth "${authId}"`);
    if (a.type === 'none') return {};
    if (a.type === 'bearer') {
        if (!a.token) throw new IllegalArgument(`no ${env} token for "${authId}": paste one in Project → Auth`);
        return { Authorization: `Bearer ${String(a.token).replace(/^bearer\s+/i, '').trim()}` };
    }
    if (a.type === 'basic') return { Authorization: `Basic ${btoa(`${a.username || ''}:${a.password || ''}`)}` };
    if (a.type === 'header') return { [a.name || 'X-Api-Key']: a.value || '' };
    const key = `${authId}|${env}`;
    const cached = tokens.get(key);
    if (cached && cached.until > Date.now() + 10_000) return { Authorization: `Bearer ${cached.token}` };
    if (!a.tokenUrl) throw new IllegalArgument(`"${authId}" has no ${env} tokenUrl (Project → Auth)`);
    const form = new URLSearchParams({ grant_type: a.grant });
    if (a.clientId) form.set('client_id', a.clientId);
    if (a.clientSecret) form.set('client_secret', a.clientSecret);
    if (a.scope) form.set('scope', a.scope);
    if (a.audience) form.set('audience', a.audience);
    if (a.grant === 'password') { form.set('username', a.username || ''); form.set('password', a.password || ''); }
    let response;
    try {
        response = await fetch(a.tokenUrl, { method: 'POST', body: form, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    } catch (e) {
        throw new Error(`couldn't get a token from ${a.tokenUrl}: ${e.message} (does the identity provider allow this page's origin? Keycloak: the client's Web origins)`);
    }
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (!response.ok || !json?.access_token) throw new Error(`token request to ${a.tokenUrl} answered HTTP ${response.status}: ${text.slice(0, 300)}`);
    tokens.set(key, { token: json.access_token, until: Date.now() + (Number(json.expires_in) || 300) * 1000 });
    return { Authorization: `Bearer ${json.access_token}` };
}

// ---- OpenAPI: an app's routes from its running service (springdoc's /v3/api-docs) ----
export async function importOpenApi(graph, app, env) {
    const { url } = resolve(graph, `${app.id}/`, env);
    const docs = `${url.replace(/\/+$/, '')}${app.openapi || '/v3/api-docs'}`;
    const response = await fetch(docs);
    if (!response.ok) throw new Error(`HTTP ${response.status} from ${docs}`);
    const spec = await response.json();
    const found = [];
    for (const [path, ops] of Object.entries(spec.paths || {})) {
        for (const [method, op] of Object.entries(ops || {})) {
            if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) continue;
            const schema = op.requestBody?.content?.['application/json'];
            const example = schema?.example ?? Object.values(schema?.examples || {})[0]?.value ?? exampleOf(schema?.schema, spec);
            found.push({ method: method.toUpperCase(), path, name: op.summary || op.operationId || '', body: example ?? null, description: op.description || '' });
        }
    }
    const known = new Set(app.routes.map(r => `${r.method} ${r.path}`));
    const added = found.filter(r => !known.has(`${r.method} ${r.path}`));
    app.routes.push(...added);
    return { docs, found: found.length, added: added.length };
}

function exampleOf(schema, spec, depth = 0) {
    if (!schema || depth > 5) return undefined;
    if (schema.$ref) return exampleOf(schema.$ref.split('/').slice(1).reduce((o, k) => o?.[k], spec), spec, depth + 1);
    if (schema.example !== undefined) return schema.example;
    if (schema.type === 'object' || schema.properties) {
        const out = {};
        for (const [k, v] of Object.entries(schema.properties || {})) out[k] = exampleOf(v, spec, depth + 1) ?? null;
        return out;
    }
    if (schema.type === 'array') return [exampleOf(schema.items, spec, depth + 1)].filter(x => x !== undefined);
    return { string: '', integer: 0, number: 0, boolean: false }[schema.type];
}
