// The app's backend: the issue panel's resolver (feclient reads and writes the issue as its "folder") and the
// Rovo agent's actions.
//
// Where things are kept:
//   the acceptance session   issue property "acceptance-session": {text, mtime, by}   (on the issue, travels with it)
//   the last run's results   app storage "results:<issueKey>":      {text, mtime}       (too big for a property)
//   the knowledge graph      app storage "graph:<projectKey>", else "graph:default", else src/default-graph.js

import * as resolverModule from '@forge/resolver';
import * as forgeApi from '@forge/api';
import * as kvsModule from '@forge/kvs';

// The packages are CommonJS: depending on how the bundler wraps them, what we need is on the module or on its default
const pick = (mod, test) => [mod, mod?.default, mod?.default?.default].find(test);
const Resolver = pick(resolverModule, m => typeof m === 'function');
const api = pick(forgeApi, m => typeof m?.asUser === 'function');
const route = pick(forgeApi, m => typeof m?.route === 'function').route;
const forgeFetch = pick(forgeApi, m => typeof m?.fetch === 'function')?.fetch;
const kvs = pick(kvsModule, m => typeof m?.kvs?.get === 'function')?.kvs ?? pick(kvsModule, m => typeof m?.get === 'function');
import defaultGraph from './default-graph.js';
import { validateSession, keepLayout, validateGraph } from './validate.js';
import { storeTitle, parseRows, renderRows, refuseRow, setRows, rowsToGraph, graphToRows, sessionKey, sessionFromStorage } from './kv.js';

const SESSION_PROPERTY = 'acceptance-session';
const PROPERTY_LIMIT = 32 * 1024;   // Jira's limit for an issue property

// ---- Jira ----
async function jira(path, options = {}) {
    const response = await api.asUser().requestJira(path, {
        ...options,
        headers: { Accept: 'application/json', ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) },
    });
    const text = await response.text();
    if (!response.ok) {
        const error = new Error(`Jira answered HTTP ${response.status}: ${text.slice(0, 500)}`);
        error.status = response.status;
        throw error;
    }
    return text ? JSON.parse(text) : null;
}

async function readProperty(issueKey) {
    try {
        const p = await jira(route`/rest/api/3/issue/${issueKey}/properties/${SESSION_PROPERTY}`);
        return p?.value || null;
    } catch (e) {
        if (e.status === 404) return null;
        throw e;
    }
}

async function writeProperty(issueKey, text, by) {
    const value = { text, mtime: Date.now(), by };
    if (JSON.stringify(value).length > PROPERTY_LIMIT) throw new Error(`the session is over ${PROPERTY_LIMIT / 1024} KB, Jira's limit for an issue property: split it, or shorten its scripts and payloads`);
    await jira(route`/rest/api/3/issue/${issueKey}/properties/${SESSION_PROPERTY}`, { method: 'PUT', body: JSON.stringify(value) });
    return value.mtime;
}

const projectOf = issueKey => String(issueKey || '').split('-')[0];

// The graph changes rarely, and every panel poll needs it: kept in memory for 30 s per warm function instance, so a
// poll reads Forge storage once (the results), not three times. Writes below clear the cache.
const graphCache = new Map();
async function readGraph(projectKey) {
    const hit = graphCache.get(projectKey);
    if (hit && Date.now() - hit.at < 30000) return hit.value;
    const stored = (await kvs.get(`graph:${projectKey}`)) || (await kvs.get('graph:default'));
    const value = stored || { text: `${JSON.stringify(defaultGraph, null, 2)}\n`, mtime: 1 };
    graphCache.set(projectKey, { at: Date.now(), value });
    return value;
}

const emptySession = name => `${JSON.stringify({ name, graph: 'graph.json', env: 'local', tabs: [], links: [] }, null, 2)}\n`;

// ---- the panel: the issue as feclient's folder (files.js, IssueFolder) ----
const resolver = new Resolver();

const issueOf = context => ({ issueKey: context?.extension?.issue?.key, projectKey: context?.extension?.project?.key || projectOf(context?.extension?.issue?.key) });

resolver.define('info', async ({ context }) => {
    const { issueKey, projectKey } = issueOf(context);
    console.log(`[panel] opened on ${issueKey} (project ${projectKey})`);
    return { issueKey, projectKey };
});

// Every file's mtime in one call: the page polls this
resolver.define('stat', async ({ context }) => {
    const { issueKey, projectKey } = issueOf(context);
    const [session, results, graph] = await Promise.all([readProperty(issueKey), kvs.get(`results:${issueKey}`), readGraph(projectKey)]);
    return {
        'session.json': session?.mtime || 0,
        ...(results ? { 'session.run.json': results.mtime } : {}),
        'graph.json': graph.mtime,
    };
});

resolver.define('read', async ({ payload, context }) => {
    const { issueKey, projectKey } = issueOf(context);
    try {
        if (payload.name === 'session.json') {
            const p = await readProperty(issueKey);
            if (p) return { text: p.text, mtime: p.mtime };
            const issue = await jira(route`/rest/api/3/issue/${issueKey}?fields=summary`);
            const template = await kvs.get(`template:${projectKey}`);
            if (template) return { text: fromTemplate(template, issueKey, issue?.fields?.summary), mtime: 0 };
            return { text: emptySession(`${issueKey} ${issue?.fields?.summary || ''}`.trim()), mtime: 0 };
        }
        if (payload.name === 'session.run.json') {
            const r = await kvs.get(`results:${issueKey}`);
            return r ? { text: r.text, mtime: r.mtime } : { error: 'no run yet' };
        }
        if (payload.name === 'graph.json') return await readGraph(projectKey);
        return { error: `${payload.name} isn't kept on the issue` };
    } catch (e) {
        return { error: e.message };
    }
});

resolver.define('write', async ({ payload, context }) => {
    const { issueKey, projectKey } = issueOf(context);
    try {
        JSON.parse(payload.text);
        if (payload.name === 'session.json') return { mtime: await writeProperty(issueKey, payload.text, 'panel') };
        if (payload.name === 'session.run.json') {
            const value = { text: payload.text, mtime: Date.now() };
            await kvs.set(`results:${issueKey}`, value);
            return { mtime: value.mtime };
        }
        if (payload.name === 'graph.json') {
            const value = { text: payload.text, mtime: Date.now() };
            graphCache.delete(projectKey); await kvs.set(`graph:${projectKey}`, value);
            return { mtime: value.mtime };
        }
        return { error: `${payload.name} can't be kept on the issue` };
    } catch (e) {
        return { error: e.message };
    }
});


// ---- the agent's actions ----
// The issue key: the input, else the issue the agent was opened on
const keyOf = payload => String(payload?.issueKey || payload?.context?.jira?.issueKey || '').trim().toUpperCase();

function needKey(payload) {
    const key = keyOf(payload);
    if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) throw new Error(`"${key}" isn't an issue key (like REG-12)`);
    return key;
}

// Jira's rich text (ADF) as plain text: paragraphs, headings and list items on their own lines
function adfText(node, depth = 0) {
    if (!node) return '';
    if (node.type === 'text') return node.text || '';
    if (node.type === 'hardBreak') return '\n';
    const inner = (node.content || []).map(n => adfText(n, depth + (node.type === 'bulletList' || node.type === 'orderedList' ? 1 : 0))).join('');
    if (node.type === 'listItem') return `${'  '.repeat(Math.max(0, depth - 1))}- ${inner.trim()}\n`;
    if (['paragraph', 'heading', 'codeBlock', 'blockquote'].includes(node.type)) return `${inner}\n`;
    return inner;
}

async function getIssue_(payload) {
    try {
        const issueKey = needKey(payload);
        const issue = await jira(route`/rest/api/3/issue/${issueKey}?fields=summary,description,issuetype,status`);
        const f = issue?.fields || {};
        return `${issueKey}: ${f.summary || ''}\nType: ${f.issuetype?.name || ''}, status: ${f.status?.name || ''}\n\nDescription:\n${adfText(f.description).trim() || '(empty)'}`;
    } catch (e) {
        return `Couldn't read the issue: ${e.message}`;
    }
}

async function getGraph_(payload) {
    try {
        const graph = await readGraph(projectOf(needKey(payload)));
        return graph.text;
    } catch (e) {
        return `Couldn't read the knowledge graph: ${e.message}`;
    }
}

async function getSession_(payload) {
    try {
        const issueKey = needKey(payload);
        const p = await readProperty(issueKey);
        return p ? p.text : `${issueKey} has no acceptance session yet: write one and save it with save-session.`;
    } catch (e) {
        return `Couldn't read the session: ${e.message}`;
    }
}

async function saveSession_(payload) {
    try {
        const issueKey = needKey(payload);
        const graph = JSON.parse((await readGraph(projectOf(issueKey))).text);
        const { session, errors, warnings } = validateSession(String(payload.session || ''), graph);
        if (errors.length) return `NOT SAVED. Fix these and call save-session again:\n- ${errors.join('\n- ')}${warnings.length ? `\nAlso:\n- ${warnings.join('\n- ')}` : ''}`;
        const previous = await readProperty(issueKey);
        keepLayout(session, previous?.text);
        session.by = 'Rovo agent';
        session.graph = 'graph.json';
        await writeProperty(issueKey, `${JSON.stringify(session, null, 2)}\n`, 'agent');
        return `Saved ${session.tabs.length} check(s) on ${issueKey}: ${session.tabs.map(t => `${t.id} (${t.method} ${t.url})`).join(', ')}. `
            + 'The developer runs them from the issue\'s Acceptance checks panel.'
            + (warnings.length ? `\nWarnings (worth fixing):\n- ${warnings.join('\n- ')}` : '');
    } catch (e) {
        return `Couldn't save the session: ${e.message}`;
    }
}

const clip = (text, n) => { const s = String(text ?? ''); return s.length > n ? `${s.slice(0, n)}… (${s.length} characters)` : s; };

// The last run, made short enough for the agent to read: the failures in full, the passes in a line
function summarise(record) {
    const lines = [`Last run: ${record.at}, default environment ${record.env}: ${record.passed ? 'everything passed' : 'something failed'}.`];
    for (const [id, card] of Object.entries(record.cards || {})) {
        const results = card.results || [];
        if (!results.length) { lines.push(`\n[${id}] not run`); continue; }
        lines.push(`\n[${id}] ${card.ok ? 'PASSED' : 'FAILED'}`);
        for (const r of results) {
            const variation = r.variant ? ` variation ${r.variant}${r.variantVars ? ` ${JSON.stringify(r.variantVars)}` : ''}` : '';
            lines.push(`  ${r.pass ? '✓' : '✗'} ${r.env}${variation}: ${r.url} → HTTP ${r.status} in ${r.ms} ms${r.error ? ` (error: ${r.error})` : ''}`);
            if (r.pass) continue;
            for (const a of r.asserts || []) lines.push(`      ${a.pass ? 'ok  ' : 'FAIL'} ${a.path} ${a.op} ${a.expected} — actual: ${clip(JSON.stringify(a.actual), 300)}`);
            lines.push(`      response: ${clip(r.body, 1500)}`);
        }
        if (!card.ok && card.output) lines.push(`  output: ${clip(card.output, 800)}`);
    }
    return lines.join('\n');
}

async function getResults_(payload) {
    try {
        const issueKey = needKey(payload);
        const r = await kvs.get(`results:${issueKey}`);
        if (!r) return `${issueKey}'s checks haven't been run yet: the developer runs them from the issue's Acceptance checks panel.`;
        return summarise(JSON.parse(r.text));
    } catch (e) {
        return `Couldn't read the results: ${e.message}`;
    }
}

// ---- file-bug ----
const text = t => ({ type: 'text', text: String(t) });
const paragraph = t => ({ type: 'paragraph', content: [text(t)] });
const heading = t => ({ type: 'heading', attrs: { level: 3 }, content: [text(t)] });
const code = t => ({ type: 'codeBlock', attrs: { language: 'json' }, content: [text(t || ' ')] });
const bullets = items => ({ type: 'bulletList', content: items.map(i => ({ type: 'listItem', content: [paragraph(i)] })) });

async function bugType(projectKey) {
    const meta = await jira(route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes`);
    const types = (meta?.issueTypes || meta?.values || []).filter(t => !t.subtask);
    return types.find(t => /^bug$/i.test(t.name)) || types.find(t => /^task$/i.test(t.name)) || types[0];
}

async function fileBug_(payload) {
    try {
        const issueKey = needKey(payload);
        const cardId = String(payload.cardId || '').trim();
        const stored = await kvs.get(`results:${issueKey}`);
        if (!stored) return `${issueKey}'s checks haven't been run yet: there's nothing to file.`;
        const record = JSON.parse(stored.text);
        const card = record.cards?.[cardId];
        if (!card) return `No check "${cardId}" in the last run; the checks are: ${Object.keys(record.cards || {}).join(', ')}`;
        const failed = (card.results || []).filter(r => !r.pass);
        if (!failed.length) return `"${cardId}" passed in the last run: there's no failure to file.`;

        const sessionText = (await readProperty(issueKey))?.text;
        const tab = sessionText ? JSON.parse(sessionText).tabs?.find(t => t.id === cardId) : null;
        const r = failed[0];
        const content = [
            paragraph(`Found by the acceptance checks of ${issueKey} (check "${cardId}", run ${record.at}).`),
            ...(payload.analysis ? [heading('What goes wrong'), paragraph(payload.analysis)] : []),
            heading('Request'),
            code(`${tab?.method || ''} ${r.url}\n${r.variantVars ? `variation: ${JSON.stringify(r.variantVars)}\n` : ''}${tab?.body ? `\n${tab.body}` : ''}`),
            heading('Expected'),
            bullets((r.asserts || []).filter(a => !a.pass).map(a => `${a.path} ${a.op} ${a.expected} (actual: ${clip(JSON.stringify(a.actual), 200)})`)),
            heading('Actual response'),
            code(`HTTP ${r.status} in ${r.ms} ms (${r.env})\n\n${clip(r.body, 3000)}`),
            ...(failed.length > 1 ? [paragraph(`${failed.length - 1} more failing request(s) of this check in the same run.`)] : []),
        ];
        const type = await bugType(projectOf(issueKey));
        const created = await jira(route`/rest/api/3/issue`, {
            method: 'POST',
            body: JSON.stringify({ fields: {
                project: { key: projectOf(issueKey) },
                issuetype: { id: type.id },
                summary: String(payload.summary || `Acceptance check ${cardId} fails`).slice(0, 250),
                description: { version: 1, type: 'doc', content },
                labels: ['acceptance-check'],
            } }),
        });
        let linked = true;
        try {
            await jira(route`/rest/api/3/issueLink`, { method: 'POST', body: JSON.stringify({ type: { name: 'Relates' }, inwardIssue: { key: created.key }, outwardIssue: { key: issueKey } }) });
        } catch { linked = false; }
        return `Created ${type.name} ${created.key}${linked ? `, linked to ${issueKey}` : ` (couldn't link it to ${issueKey})`}.`;
    } catch (e) {
        return `Couldn't file the bug: ${e.message}`;
    }
}

// ---- Confluence: the issue's checks and last run as a page, with the session and results attached ----
// One page per issue (its id kept in app storage "page:<issueKey>"), in the project's space ("space:<projectKey>",
// else the first space the user can see). The issue gets a link to it.

async function confluence(path, { multipart, ...options } = {}) {
    const response = await api.asUser().requestConfluence(path, {
        ...options,
        headers: { Accept: 'application/json', ...(typeof options.body === 'string' && !multipart ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) },
    });
    const text = await response.text();
    if (!response.ok) {
        const error = new Error(`Confluence answered HTTP ${response.status}: ${text.slice(0, 400)}`);
        error.status = response.status;
        throw error;
    }
    return text ? JSON.parse(text) : null;
}

const xml = t => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const cdata = t => String(t ?? '').replace(/]]>/g, ']]]]><![CDATA[>');
const codeMacro = (text, language = 'json') => `<ac:structured-macro ac:name="code"><ac:parameter ac:name="language">${language}</ac:parameter>`
    + `<ac:parameter ac:name="collapse">true</ac:parameter><ac:plain-text-body><![CDATA[${cdata(text)}]]></ac:plain-text-body></ac:structured-macro>`;
const statusMacro = (title, colour) => `<ac:structured-macro ac:name="status"><ac:parameter ac:name="colour">${colour}</ac:parameter><ac:parameter ac:name="title">${xml(title)}</ac:parameter></ac:structured-macro>`;

function pageBody(issueKey, summary, session, record) {
    const tabs = session?.tabs || [];
    const rows = tabs.map(t => {
        const ran = record?.cards?.[t.id];
        const result = !ran || !(ran.results || []).length ? statusMacro('not run', 'Grey')
            : ran.ok ? statusMacro('passed', 'Green') : statusMacro('failed', 'Red');
        const asserts = (t.asserts || []).map(a => `<li><code>${xml(a.path)} ${xml(a.op)} ${xml(a.expected)}</code></li>`).join('');
        const variations = (String(t.before || '').match(/run\(/g) || []).length;
        return `<tr><td><strong>${xml(t.label || t.id)}</strong><br/><code>${xml(t.id)}</code></td>`
            + `<td><code>${xml(t.method)} ${xml(t.url)}</code>${variations ? `<br/>${variations} variations` : ''}</td>`
            + `<td>${asserts ? `<ul>${asserts}</ul>` : '—'}</td><td>${xml(t.note || '')}</td><td>${result}</td></tr>`;
    }).join('');
    const run = record
        ? `<p>Last run: ${xml(record.at)}, environment ${xml(record.env)}: ${record.passed ? statusMacro('all passed', 'Green') : statusMacro('failures', 'Red')}</p>`
        : '<p>Not run yet: the checks run from the issue\'s Acceptance checks panel.</p>';
    return `<p>Acceptance checks of <a href="/browse/${xml(issueKey)}">${xml(issueKey)} ${xml(summary)}</a>, kept on the issue and run from its `
        + `<em>Acceptance checks</em> panel. Published ${xml(new Date().toISOString().slice(0, 16).replace('T', ' '))} UTC.</p>`
        + `<h2>Checks</h2><table><tbody><tr><th>Check</th><th>Request</th><th>Asserts</th><th>Criterion</th><th>Last run</th></tr>${rows}</tbody></table>`
        + `<h2>Last run</h2>${run}`
        + `<h2>Files</h2><p>Attached to this page: <code>${xml(issueKey)}.acceptance.json</code> (the session: put it in a sessions folder and open it `
        + `in the acceptance page locally) and <code>${xml(issueKey)}.run.json</code> (the last run's results).</p>`
        + `<h2>Session</h2>${codeMacro(JSON.stringify(session, null, 2))}`;
}

// The site's address, for links (Jira knows it)
async function siteUrl() {
    const info = await jira(route`/rest/api/3/serverInfo`);
    return String(info?.baseUrl || '').replace(/\/+$/, '');
}

// The space to publish in: {id, key}. The one asked for, else the project's (kept), else the first shared space
async function spaceFor(projectKey, wanted) {
    const stored = wanted ? null : await kvs.get(`space:${projectKey}`);
    if (stored?.id) return stored;
    const spaces = (await confluence(route`/wiki/api/v2/spaces?limit=100`))?.results || [];
    const space = wanted ? spaces.find(s => s.key === wanted || s.name === wanted)
        : spaces.find(s => s.key === projectKey) || spaces.find(s => s.type !== 'personal') || spaces[0];
    if (!space) throw new Error(wanted ? `no Confluence space "${wanted}"` : 'no Confluence space to publish to: create one');
    const value = { id: space.id, key: space.key };
    if (!wanted) await kvs.set(`space:${projectKey}`, value);
    return value;
}

// Creates or updates the page (Confluence's v2 API): -> {id, url, created}
async function upsertPage(issueKey, space, title, body) {
    const id = await kvs.get(`page:${issueKey}`);
    let current = null;
    if (id) {
        try { current = await confluence(route`/wiki/api/v2/pages/${id}`); } catch (e) { if (e.status !== 404) throw e; }
        if (current?.status && current.status !== 'current') current = null;   // trashed or archived: make a new one
    }
    if (!current) {
        const found = await confluence(route`/wiki/api/v2/pages?space-id=${space.id}&title=${title}&status=current`);
        current = found?.results?.[0] || null;
    }
    let page, created = false;
    if (current) {
        page = await confluence(route`/wiki/api/v2/pages/${current.id}`, { method: 'PUT', body: JSON.stringify({
            id: current.id, status: 'current', title,
            body: { representation: 'storage', value: body },
            version: { number: (current.version?.number || 1) + 1, message: 'acceptance checks updated' },
        }) });
    } else {
        page = await confluence(route`/wiki/api/v2/pages`, { method: 'POST', body: JSON.stringify({
            spaceId: space.id, status: 'current', title, body: { representation: 'storage', value: body },
        }) });
        created = true;
    }
    await kvs.set(`page:${issueKey}`, page.id);
    const base = page._links?.base || `${await siteUrl()}/wiki`;
    return { id: page.id, url: `${base}${page._links?.webui || `/pages/viewpage.action?pageId=${page.id}`}`, created };
}

// A file on the page (a new version when it's there already): multipart, built by hand
async function attach(pageId, fileName, text) {
    const boundary = `----acceptance${Date.now().toString(16)}`;
    const body = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: application/json\r\n\r\n${text}\r\n`
        + `--${boundary}\r\nContent-Disposition: form-data; name="minorEdit"\r\n\r\ntrue\r\n--${boundary}--\r\n`;
    await confluence(route`/wiki/rest/api/content/${pageId}/child/attachment`, {
        method: 'PUT', body, multipart: true,
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'X-Atlassian-Token': 'no-check' },
    });
}

async function publish(issueKey, spaceKey) {
    const issue = await jira(route`/rest/api/3/issue/${issueKey}?fields=summary`);
    const summary = issue?.fields?.summary || '';
    const sessionText = (await readProperty(issueKey))?.text;
    if (!sessionText) throw new Error(`${issueKey} has no acceptance checks yet`);
    const session = JSON.parse(sessionText);
    const results = await kvs.get(`results:${issueKey}`);
    const record = results ? JSON.parse(results.text) : null;
    const space = await spaceFor(projectOf(issueKey), spaceKey);
    const title = `${issueKey} Acceptance checks`;
    const page = await upsertPage(issueKey, space, title, pageBody(issueKey, summary, session, record));
    // The files: the page is there even if they can't be attached (said in the answer)
    const files = [], failed = [];
    for (const [name, text] of [[`${issueKey}.acceptance.json`, sessionText], ...(results ? [[`${issueKey}.run.json`, results.text]] : [])]) {
        try { await attach(page.id, name, text); files.push(name); } catch (e) { failed.push(`${name}: ${e.message}`); console.log(`[publish] attaching ${name}: ${e.message}`); }
    }
    // The issue's link to the page (the same globalId updates it)
    try {
        await jira(route`/rest/api/3/issue/${issueKey}/remotelink`, { method: 'POST', body: JSON.stringify({
            globalId: `acceptance-page-${page.id}`,
            object: { url: page.url, title: `${title} (Confluence)`, icon: { url16x16: 'https://www.atlassian.com/favicon.ico', title: 'Confluence' } },
        }) });
    } catch (e) { console.log(`[publish] couldn't link ${issueKey} to the page: ${e.message}`); }
    return { ...page, title, space: space.key, files, failed };
}

resolver.define('publish', async ({ context }) => {
    const { issueKey } = issueOf(context);
    try {
        return await publish(issueKey);
    } catch (e) {
        console.log(`[publish] ${issueKey}: ${e.message}`);
        return { error: e.message };
    }
});

async function publishPage_(payload) {
    try {
        const issueKey = needKey(payload);
        const r = await publish(issueKey, String(payload.spaceKey || '').trim() || undefined);
        return `${r.created ? 'Published' : 'Updated'} "${r.title}" in the ${r.space} space: ${r.url} (attached: ${r.files.join(', ') || 'nothing'}). The issue links to it.`
            + (r.failed.length ? `\nCouldn't attach: ${r.failed.join('; ')}` : '');
    } catch (e) {
        return `Couldn't publish to Confluence: ${e.message}`;
    }
}

// ---- Connections in Confluence: a project's knowledge graph as a page, published from and imported into Jira ----
// The page ("<PROJECT> connections", label acceptance-graph) shows the apps × environments for people and carries the
// graph itself in a code block titled graph.json (what an import reads) and as an attached graph.json. Pages this app
// published are listed in storage "graphpages"; Confluence's label search adds the others it can see.

const GRAPH_LABEL = 'acceptance-graph';
const GRAPH_MARK = 'graph.json';

function graphPageBody(projectKey, graph) {
    const envs = Object.entries(graph.environments || {});
    const address = (app, env, e) => app.env?.[env]?.baseUrl
        || (e.gateway ? `${String(e.gateway).replace(/\/+$/, '')}${app.prefix ?? `/${app.id}`}` : '');
    const apps = (graph.apps || []).map(app => {
        const rows = envs.map(([env, e]) => `<tr><td>${xml(e.label || env)} <code>${xml(env)}</code></td><td><code>${xml(address(app, env, e) || '—')}</code></td>`
            + `<td>${xml(app.env?.[env]?.auth ?? app.auth ?? 'none')}</td></tr>`).join('');
        const routes = (app.routes || []).map(r => `<li><code>${xml(r.method)} ${xml(app.id)}${xml(r.path)}</code> ${xml(r.name || '')}</li>`).join('');
        return `<h3>${xml(app.name || app.id)} <code>${xml(app.id)}</code></h3>`
            + `${app.aliases?.length ? `<p>Also called: ${xml(app.aliases.join(', '))}</p>` : ''}${app.description ? `<p>${xml(app.description)}</p>` : ''}`
            + `<table><tbody><tr><th>Environment</th><th>Address</th><th>Auth</th></tr>${rows}</tbody></table>`
            + (routes ? `<p>Routes:</p><ul>${routes}</ul>` : '');
    }).join('');
    const envRows = envs.map(([env, e]) => `<tr><td><code>${xml(env)}</code></td><td>${xml(e.label || '')}</td><td><code>${xml(e.gateway || '—')}</code></td></tr>`).join('');
    const auth = Object.entries(graph.auth || {}).map(([id, a]) => `<li><code>${xml(id)}</code>: ${xml(a.type || 'oauth2')}${a.grant ? ` (${xml(a.grant)})` : ''}`
        + `${Object.keys(a.env || {}).length ? `, set for ${xml(Object.keys(a.env).join(', '))}` : ''}</li>`).join('');
    return `<p>Where the <strong>${xml(projectKey)}</strong> apps are, per environment: the connections the Jira <em>Acceptance checks</em> panel `
        + `uses. Import this page into a project from the panel (Graph → Import from Confluence); developers append their own environments `
        + `(Addresses → Append). <strong>No secrets here</strong>: client secrets and passwords are typed in each browser.</p>`
        + `<h2>Environments</h2><table><tbody><tr><th>Name</th><th>Label</th><th>Gateway</th></tr>${envRows}</tbody></table>`
        + (auth ? `<h2>Auth</h2><ul>${auth}</ul>` : '')
        + `<h2>Apps</h2>${apps}`
        + `<h2>Configuration</h2><p>What an import reads. Edit it here (keep it valid JSON) or publish again from Jira.</p>`
        + `<ac:structured-macro ac:name="code"><ac:parameter ac:name="title">${GRAPH_MARK}</ac:parameter><ac:parameter ac:name="language">json</ac:parameter>`
        + `<ac:parameter ac:name="collapse">true</ac:parameter><ac:plain-text-body><![CDATA[${cdata(JSON.stringify(graph, null, 2))}]]></ac:plain-text-body></ac:structured-macro>`;
}

// No secrets leave Jira: anything secret-looking in an auth entry is dropped
function withoutSecrets(graph) {
    const copy = JSON.parse(JSON.stringify(graph));
    for (const a of Object.values(copy.auth || {})) {
        for (const holder of [a, ...Object.values(a.env || {})]) {
            for (const k of Object.keys(holder || {})) if (/secret|password|passwd|^token$|accesstoken|refreshtoken|apikey|^value$/i.test(k) && typeof holder[k] === 'string') delete holder[k];
        }
    }
    return copy;
}

async function rememberGraphPage(page) {
    const list = (await kvs.get('graphpages')) || [];
    const rest = list.filter(p => p.id !== page.id);
    await kvs.set('graphpages', [{ id: page.id, title: page.title, space: page.space, project: page.project, at: Date.now() }, ...rest].slice(0, 100));
}

async function publishGraph(projectKey, spaceKey) {
    const stored = await readGraph(projectKey);
    const graph = withoutSecrets(JSON.parse(stored.text));
    const space = await spaceFor(projectKey, spaceKey);
    const title = `${projectKey} connections`;
    const kept = await kvs.get(`graphpage:${projectKey}`);
    if (kept) await kvs.set(`page:graph-${projectKey}`, kept);       // upsertPage keeps ids under page:<key>
    const page = await upsertPage(`graph-${projectKey}`, space, title, graphPageBody(projectKey, graph));
    await kvs.set(`graphpage:${projectKey}`, page.id);
    let attached = true;
    try { await attach(page.id, GRAPH_MARK, `${JSON.stringify(graph, null, 2)}\n`); } catch (e) { attached = false; console.log(`[graph] attaching graph.json: ${e.message}`); }
    try {
        await confluence(route`/wiki/rest/api/content/${page.id}/label`, { method: 'POST', body: JSON.stringify([{ prefix: 'global', name: GRAPH_LABEL }]) });
    } catch (e) { console.log(`[graph] labelling the page: ${e.message}`); }
    await rememberGraphPage({ id: page.id, title, space: space.key, project: projectKey });
    await kvs.set(`graphsource:${projectKey}`, { id: page.id, title, url: page.url, at: Date.now() });
    return { ...page, title, space: space.key, attached };
}

async function graphPages() {
    const known = (await kvs.get('graphpages')) || [];
    const found = [];
    try {
        const r = await confluence(route`/wiki/rest/api/search?cql=${`label = "${GRAPH_LABEL}" and type = page`}&limit=50`);
        for (const hit of r?.results || []) {
            const c = hit.content || {};
            if (c.id) found.push({ id: c.id, title: c.title || hit.title, space: c.space?.key || hit.resultGlobalContainer?.title || '' });
        }
    } catch (e) { console.log(`[graph] label search: ${e.message}`); }
    const all = [...known, ...found.filter(f => !known.some(k => k.id === f.id))];
    return all.map(p => ({ id: String(p.id), title: p.title, space: p.space || '' }));
}

// The graph in a page: the code block titled graph.json (or the first JSON code block with "apps")
function graphFromStorage(storage) {
    const blocks = [...String(storage || '').matchAll(/<ac:structured-macro[^>]*ac:name="code"[^>]*>([\s\S]*?)<\/ac:structured-macro>/g)].map(m => m[1]);
    const text = b => {
        const m = b.match(/<ac:plain-text-body><!\[CDATA\[([\s\S]*?)\]\]><\/ac:plain-text-body>/);
        return m ? m[1].replace(/\]\]\]\]><!\[CDATA\[>/g, ']]>') : null;
    };
    const titled = blocks.find(b => new RegExp(`ac:name="title">${GRAPH_MARK.replace('.', '\\.')}<`).test(b));
    for (const b of [titled, ...blocks].filter(Boolean)) {
        try {
            const g = JSON.parse(text(b));
            if (g && typeof g === 'object' && Array.isArray(g.apps)) return g;
        } catch { /* the next one */ }
    }
    return null;
}

async function importGraph(projectKey, pageId) {
    const page = await confluence(route`/wiki/api/v2/pages/${pageId}?body-format=storage`);
    const graph = graphFromStorage(page?.body?.storage?.value);
    if (!graph) throw new Error(`"${page?.title || pageId}" has no graph.json code block with "apps"`);
    if (graph.environments && (typeof graph.environments !== 'object' || Array.isArray(graph.environments))) throw new Error('its "environments" must be an object');
    const value = { text: `${JSON.stringify(graph, null, 2)}\n`, mtime: Date.now() };
    graphCache.delete(projectKey); await kvs.set(`graph:${projectKey}`, value);
    const base = page._links?.base || `${await siteUrl()}/wiki`;
    await kvs.set(`graphsource:${projectKey}`, { id: String(page.id), title: page.title, url: `${base}${page._links?.webui || ''}`, version: page.version?.number, at: Date.now() });
    return { title: page.title, apps: graph.apps.length, environments: Object.keys(graph.environments || {}) };
}

resolver.define('graphPages', async () => {
    try { return { pages: await graphPages() }; } catch (e) { return { error: e.message }; }
});
resolver.define('graphSource', async ({ context }) => {
    const { projectKey } = issueOf(context);
    return (await kvs.get(`graphsource:${projectKey}`)) || null;
});
resolver.define('publishGraph', async ({ context }) => {
    const { projectKey } = issueOf(context);
    try { return await publishGraph(projectKey); } catch (e) { console.log(`[graph] publish ${projectKey}: ${e.message}`); return { error: e.message }; }
});
resolver.define('importGraph', async ({ payload, context }) => {
    const { projectKey } = issueOf(context);
    try { return await importGraph(projectKey, String(payload.pageId)); } catch (e) { console.log(`[graph] import ${projectKey}: ${e.message}`); return { error: e.message }; }
});

// ---- Setting up a ticket: a template session per project, written onto new issues ----
// The panel saves the open session as the project's template ("template:<PROJECT>"); new issues of the chosen types
// get it at once (the trigger below), and an issue opened without a session starts from it.

const TEMPLATE_TYPES = ['story', 'task', 'bug', 'feature', 'improvement'];

function fromTemplate(template, issueKey, summary) {
    const session = JSON.parse(template.text);
    session.name = `${issueKey} ${summary || ''}`.trim();
    session.by = 'template';
    return `${JSON.stringify(session, null, 2)}\n`;
}

resolver.define('saveTemplate', async ({ payload, context }) => {
    const { projectKey } = issueOf(context);
    try {
        JSON.parse(payload.text);
        const types = Array.isArray(payload.types) && payload.types.length ? payload.types.map(t => String(t).toLowerCase()) : TEMPLATE_TYPES;
        await kvs.set(`template:${projectKey}`, { text: payload.text, types, at: Date.now() });
        return { ok: true, types };
    } catch (e) { return { error: e.message }; }
});
resolver.define('clearTemplate', async ({ context }) => {
    const { projectKey } = issueOf(context);
    await kvs.delete(`template:${projectKey}`);
    return { ok: true };
});

// The trigger: a new issue in a project with a template gets its session right away (as the app: no user here)
export async function onIssueCreated(event) {
    try {
        const issueKey = event?.issue?.key;
        const fields = event?.issue?.fields || {};
        const projectKey = fields.project?.key || projectOf(issueKey);
        const type = String(fields.issuetype?.name || '').toLowerCase();
        let template = null;
        try { template = await storeTemplate(projectKey, type); } catch (e) { console.log(`[template] the store: ${e.message}`); }
        if (template) template.types = [type];
        else template = await kvs.get(`template:${projectKey}`);
        if (!issueKey || !template) return;
        if (fields.issuetype?.subtask || !(template.types || TEMPLATE_TYPES).includes(type)) return;
        const text = fromTemplate(template, issueKey, fields.summary);
        const value = { text, mtime: Date.now(), by: 'template' };
        const response = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/properties/${SESSION_PROPERTY}`, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
        });
        console.log(`[template] ${issueKey} (${type}): ${response.ok ? 'set up from the template' : `HTTP ${response.status}`}`);
    } catch (e) {
        console.log(`[template] ${e.message}`);
    }
}

// ---- The knowledge base in Confluence, for the agent ----
// Teams keep their services' addresses and OAuth2 clients in Confluence. The agent finds those pages (find-pages),
// reads them (read-page), and either takes a published "connections" page as it is (use-connections) or writes the
// project's graph from what it read (save-graph). get-routes lists an app's routes, read from its OpenAPI (Swagger)
// when the graph has none, so a PO can say "a POST to the shop" and pick one.

const pageText = storage => String(storage || '')
    .replace(/<ac:plain-text-body><!\[CDATA\[([\s\S]*?)\]\]><\/ac:plain-text-body>/g, (_, c) => `\n\`\`\`\n${c}\n\`\`\`\n`)
    .replace(/<ac:parameter[^>]*>[\s\S]*?<\/ac:parameter>/g, '')
    .replace(/<\/(p|h\d|li|tr|div|pre|blockquote)>|<br\s*\/?>/g, '\n')
    .replace(/<h(\d)[^>]*>/g, (_, n) => `${'#'.repeat(+n)} `)
    .replace(/<li[^>]*>/g, '- ')
    .replace(/<(td|th)[^>]*>/g, ' | ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

async function pageLink(page) {
    const base = page?._links?.base || `${await siteUrl()}/wiki`;
    return `${base}${page?._links?.webui || ''}`;
}

async function findPages_(payload) {
    try {
        const query = String(payload?.query || '').trim().replace(/["\\]/g, ' ');
        const lines = [];
        if (query) {
            const cql = `type = page and (title ~ "${query}" or text ~ "${query}") order by lastmodified desc`;
            const r = await confluence(route`/wiki/rest/api/search?cql=${cql}&limit=15`);
            const hits = (r?.results || []).map(h => ({ id: h.content?.id, title: h.content?.title || h.title, space: h.resultGlobalContainer?.title || '', excerpt: String(h.excerpt || '').replace(/@@@(end)?hl@@@/g, '').slice(0, 160) })).filter(h => h.id);
            lines.push(hits.length ? `\nPages matching "${query}":` : `\nNo page matches "${query}".`, ...hits.map(h => `- ${h.id} · ${h.title}${h.space ? ` · ${h.space}` : ''}${h.excerpt ? ` — ${h.excerpt}` : ''}`));
        }
        return lines.length ? `${lines.join('\n')}\n\nRead one with read-page (its id).` : 'Give a query: the service\'s name, "oauth", "client id", "endpoints" or "swagger".';
    } catch (e) {
        return `Couldn't search Confluence: ${e.message}`;
    }
}

async function readPage_(payload) {
    try {
        const pageId = String(payload?.pageId || '').trim();
        if (!/^\d+$/.test(pageId)) return `"${pageId}" isn't a page id: find one with find-pages`;
        const page = await confluence(route`/wiki/api/v2/pages/${pageId}?body-format=storage`);
        const storage = page?.body?.storage?.value;
        const hasGraph = !!graphFromStorage(storage);
        return `${page?.title} (${await pageLink(page)}), version ${page?.version?.number}\n`
            + (hasGraph ? 'This page has a graph.json block (an older connections page): turn it into knowledge store keys with kv-set.\n' : '')
            + `\n${clip(pageText(storage), 14000)}`;
    } catch (e) {
        return `Couldn't read the page: ${e.message}`;
    }
}

export async function useConnections(payload) {
    try {
        const issueKey = needKey(payload);
        const r = await importGraph(projectOf(issueKey), String(payload?.pageId || '').trim());
        return `The ${projectOf(issueKey)} project now uses the connections of "${r.title}": ${r.apps} app(s), environments ${r.environments.join(', ') || 'none'}. `
            + 'Open panels pick it up within a few seconds. Call get-graph to see it.';
    } catch (e) {
        return `Couldn't use those connections: ${e.message}`;
    }
}

export async function saveGraph(payload) {
    try {
        const issueKey = needKey(payload);
        const projectKey = projectOf(issueKey);
        const { graph, errors, warnings } = validateGraph(String(payload?.graph || ''));
        if (errors.length) return `NOT SAVED. Fix these and call save-graph again:\n- ${errors.join('\n- ')}`;
        // No secrets in the graph: they're typed in each developer's browser (panel → Auth)
        const before = JSON.stringify(graph);
        const clean = withoutSecrets(graph);
        if (JSON.stringify(clean) !== before) warnings.push('client secrets / passwords / tokens were left out: each developer types them in the panel (☰ → Auth)');
        // Routes already known (e.g. read from OpenAPI) stay when the new graph lists none for that app
        try {
            const old = JSON.parse((await readGraph(projectKey)).text);
            for (const app of clean.apps) {
                const was = (old.apps || []).find(a => a.id === app.id);
                if (!app.routes?.length && was?.routes?.length) app.routes = was.routes;
            }
        } catch { /* nothing to keep */ }
        graphCache.delete(projectKey); await kvs.set(`graph:${projectKey}`, { text: `${JSON.stringify(clean, null, 2)}\n`, mtime: Date.now() });
        if (payload?.sourcePageId) {
            try {
                const page = await confluence(route`/wiki/api/v2/pages/${String(payload.sourcePageId)}`);
                await kvs.set(`graphsource:${projectKey}`, { id: String(page.id), title: page.title, url: await pageLink(page), at: Date.now() });
            } catch { /* the source line is a nicety */ }
        }
        return `Saved the ${projectKey} knowledge graph: ${clean.apps.map(a => `${a.id} (${(a.routes || []).length} route(s))`).join(', ')}; `
            + `environments ${Object.keys(clean.environments).join(', ')}${Object.keys(clean.auth || {}).length ? `; auth ${Object.keys(clean.auth).join(', ')}` : ''}.`
            + (warnings.length ? `\nWarnings:\n- ${warnings.join('\n- ')}` : '');
    } catch (e) {
        return `Couldn't save the graph: ${e.message}`;
    }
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

// The same reading as the panel's "routes from OpenAPI" (feclient/js/graph.js importOpenApi)
function routesOfSpec(spec) {
    const found = [];
    for (const [path, ops] of Object.entries(spec?.paths || {})) {
        for (const [method, op] of Object.entries(ops || {})) {
            if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) continue;
            const schema = op.requestBody?.content?.['application/json'];
            const example = schema?.example ?? Object.values(schema?.examples || {})[0]?.value ?? exampleOf(schema?.schema, spec);
            const answers = Object.entries(op.responses || {}).map(([code, r]) => `${code}${r?.description && r.description !== code ? ` ${r.description}` : ''}`).join('; ');
            found.push({ method: method.toUpperCase(), path, name: op.summary || op.operationId || '',
                body: example ?? null, description: [op.description, answers && `answers: ${answers}`].filter(Boolean).join(' — ') });
        }
    }
    return found;
}

// Public https addresses the backend can read an app's OpenAPI from (never localhost: the backend is in Atlassian's cloud)
function specAddresses(graph, app, given) {
    const path = app.openapi || '/v3/api-docs';
    const out = [];
    if (given) out.push(/\/(v3\/api-docs|v2\/api-docs|openapi|swagger)[^/]*(\.json|\.yaml)?$/i.test(given) ? given : `${given.replace(/\/+$/, '')}${path}`);
    if (app.openapiUrl) out.push(app.openapiUrl);
    for (const [env, e] of Object.entries(graph.environments || {})) {
        const base = app.env?.[env]?.baseUrl || (e?.gateway ? `${String(e.gateway).replace(/\/+$/, '')}${app.prefix ?? `/${app.id}`}` : '');
        if (/^https:\/\//.test(base) && !/localhost|127\.0\.0\.1|example\.com/.test(base)) out.push(`${base.replace(/\/+$/, '')}${path}`);
    }
    return [...new Set(out)];
}

async function getRoutes_(payload) {
    try {
        const issueKey = needKey(payload);
        const projectKey = projectOf(issueKey);
        const stored = await readGraph(projectKey);
        const graph = JSON.parse(stored.text);
        const name = String(payload?.app || '').trim();
        const key = name.toLowerCase();
        const app = (graph.apps || []).find(a => a.id.toLowerCase() === key || (a.aliases || []).some(x => String(x).toLowerCase() === key)
            || String(a.name || '').toLowerCase().includes(key));
        if (!app) return `"${name}" isn't an app of the ${projectKey} graph (apps: ${(graph.apps || []).map(a => a.id).join(', ') || 'none'}). Find its connections in Confluence (find-pages) first.`;
        app.routes = app.routes || [];
        const notes = [];
        const given = String(payload?.openapiUrl || '').trim();
        if (given || !app.routes.length) {
            const tried = specAddresses(graph, app, given);
            let read = false;
            for (const url of tried) {
                try {
                    const response = await forgeFetch(url, { headers: { Accept: 'application/json' } });
                    if (!response.ok) throw new Error(`HTTP ${response.status}`);
                    const found = routesOfSpec(await response.json());
                    const known = new Set(app.routes.map(r => `${r.method} ${r.path}`));
                    const added = found.filter(r => !known.has(`${r.method} ${r.path}`));
                    app.routes.push(...added);
                    if (added.length) { graphCache.delete(projectKey); await kvs.set(`graph:${projectKey}`, { text: `${JSON.stringify(graph, null, 2)}\n`, mtime: Date.now() }); }
                    notes.push(`Read ${found.length} route(s) from ${url} (${added.length} new, saved in the graph).`);
                    // ... and in the knowledge store, when the project has one (best effort)
                    if (added.length && await kvs.get(`kvpage:${projectKey}`)) {
                        try {
                            await setKeys(projectKey, added.map(r => ({ key: `app.${app.id}.route.${r.method} ${r.path}`, value: r.body != null ? JSON.stringify(r.body) : '',
                                note: [r.name, r.description].filter(Boolean).join(' — ') })), `routes of ${app.id} from its OpenAPI`);
                            notes.push('The routes are in the knowledge store too.');
                        } catch (e) { notes.push(`Couldn't add them to the knowledge store: ${e.message}`); }
                    }
                    read = true;
                    break;
                } catch (e) { notes.push(`Couldn't read ${url}: ${e.message}`); }
            }
            if (!read) notes.push(tried.length
                ? 'If the service only runs on a laptop, the developer can press "routes from OpenAPI" on the app in the panel (☰), or give a public address of its Swagger (a tunnel) as openapiUrl.'
                : 'No public address for its OpenAPI: ask for one (openapiUrl), or the developer presses "routes from OpenAPI" on the app in the panel (☰).');
        }
        const method = String(payload?.method || '').trim().toUpperCase();
        const routes = app.routes.filter(r => !method || r.method === method);
        const lines = routes.map(r => `- ${r.method} ${app.id}${r.path}${r.name ? ` — ${r.name}` : ''}${r.body != null ? `\n    example body: ${clip(JSON.stringify(r.body), 400)}` : ''}${r.description ? `\n    ${clip(r.description, 300)}` : ''}`);
        const auth = app.auth || Object.values(app.env || {}).find(e => e?.auth)?.auth;
        return `${app.name || app.id} (${app.id})${auth ? `, auth ${auth}` : ''}: ${routes.length} ${method || ''} route(s)${method && routes.length < app.routes.length ? ` of ${app.routes.length}` : ''}\n`
            + (lines.join('\n') || '(none)') + (notes.length ? `\n\n${notes.join('\n')}` : '');
    } catch (e) {
        return `Couldn't list the routes: ${e.message}`;
    }
}

export async function publishConnections(payload) {
    try {
        const issueKey = needKey(payload);
        const r = await publishGraph(projectOf(issueKey), payload?.spaceKey ? String(payload.spaceKey) : undefined);
        return `Published "${r.title}" in Confluence (space ${r.space}): ${r.url}${r.attached ? '' : ' (graph.json not attached)'}. No secrets are on it.`;
    } catch (e) {
        return `Couldn't publish the connections: ${e.message}`;
    }
}

// ---- The knowledge store: one Confluence page per project, a table of Key | Value | Note (src/kv.js) ----
// The page is the source; "graph:<PROJECT>" is the copy the panel and the agent read (rebuilt when the page changes).
// Shared sessions are child pages titled "<PROJECT> session.<name>", with the session in a code block.
// Every step logs "[store] …": `forge logs` shows what happened.

const slog = (...a) => console.log('[store]', ...a);
const sessionTitle = (projectKey, key) => `${projectKey} ${key}`;

async function pageByTitle(projectKey, title) {
    const space = await spaceFor(projectKey);
    const found = await confluence(route`/wiki/api/v2/pages?space-id=${space.id}&title=${title}&status=current&body-format=storage&limit=1`);
    return found?.results?.[0] || null;
}

// The store page with its storage, or null
async function storePage(projectKey) {
    const kept = await kvs.get(`kvpage:${projectKey}`);
    if (kept?.id) {
        try {
            const page = await confluence(route`/wiki/api/v2/pages/${kept.id}?body-format=storage`);
            if (page?.status === 'current') return page;
        } catch (e) { if (e.status !== 404) throw e; }
        slog(projectKey, 'kept page', kept.id, 'is gone: looking it up by title');
        await kvs.delete(`kvpage:${projectKey}`);
    }
    const page = await pageByTitle(projectKey, storeTitle(projectKey));
    if (page) await kvs.set(`kvpage:${projectKey}`, { id: String(page.id) });
    return page;
}

// Creates or updates a page (parentId: a child of it) -> the page
async function writePage(projectKey, { current, title, body, parentId, message }) {
    if (current) {
        return confluence(route`/wiki/api/v2/pages/${current.id}`, { method: 'PUT', body: JSON.stringify({
            id: current.id, status: 'current', title, body: { representation: 'storage', value: body },
            version: { number: (current.version?.number || 1) + 1, message: message || 'acceptance knowledge store' },
        }) });
    }
    const space = await spaceFor(projectKey);
    return confluence(route`/wiki/api/v2/pages`, { method: 'POST', body: JSON.stringify({
        spaceId: space.id, status: 'current', title, ...(parentId ? { parentId: String(parentId) } : {}),
        body: { representation: 'storage', value: body },
    }) });
}

// Writes the rows (creating the page if there's none) and rebuilds the graph copy -> {id, url, version, rows}
async function writeStore(projectKey, rows, message) {
    const current = await storePage(projectKey);
    const page = await writePage(projectKey, { current, title: storeTitle(projectKey), body: renderRows(projectKey, rows), message });
    await kvs.set(`kvpage:${projectKey}`, { id: String(page.id) });
    slog(projectKey, current ? 'updated' : 'created', 'page', page.id, 'with', rows.length, 'rows');
    await graphFromRows(projectKey, rows, page);
    return { id: String(page.id), url: await pageLink(page), version: page.version?.number, rows: rows.length, created: !current };
}

// The graph copy from the rows; kept routes stay for apps the store lists none for
async function graphFromRows(projectKey, rows, page) {
    let previous = null;
    try { previous = JSON.parse((await readGraph(projectKey)).text); } catch { /* none */ }
    const graph = rowsToGraph(rows, previous);
    const text = `${JSON.stringify(graph, null, 2)}\n`;
    const stored = await kvs.get(`graph:${projectKey}`);
    if (stored?.text !== text) {
        graphCache.delete(projectKey); await kvs.set(`graph:${projectKey}`, { text, mtime: Date.now() });
        slog(projectKey, 'graph rebuilt:', graph.apps.map(a => a.id).join(', ') || 'no apps');
    }
    await kvs.set(`kvsource:${projectKey}`, { id: String(page.id), version: page.version?.number, url: await pageLink(page), at: Date.now() });
    return graph;
}

// The rows of the store, or null when the project has none. sync: rebuild the graph copy if the page changed
async function readStore(projectKey, sync = true) {
    const page = await storePage(projectKey);
    if (!page) return null;
    const rows = parseRows(page.body?.storage?.value);
    if (sync) {
        const seen = await kvs.get(`kvsource:${projectKey}`);
        if (seen?.version !== page.version?.number || seen?.id !== String(page.id)) {
            slog(projectKey, 'page', page.id, 'version', page.version?.number, '(seen', seen?.version, '): rebuilding the graph');
            await graphFromRows(projectKey, rows, page);
        }
    }
    return { page, rows, url: await pageLink(page) };
}

// Sets keys: [{key, value, note}] (value null removes it). Refuses keys that aren't keys, and secrets
async function setKeys(projectKey, changes, message) {
    for (const c of changes) {
        const why = c.value == null ? null : refuseRow(c.key, c.value);
        if (why) throw new Error(why);
    }
    const store = await readStore(projectKey, false);
    const rows = setRows(store?.rows || [], changes);
    return writeStore(projectKey, rows, message);
}

// A new store: the project's graph so far as rows
async function createStore(projectKey) {
    const existing = await readStore(projectKey, false);
    if (existing) return { id: String(existing.page.id), url: existing.url, rows: existing.rows.length, created: false };
    const graph = JSON.parse((await readGraph(projectKey)).text);
    return writeStore(projectKey, graphToRows(graph), 'knowledge store created from the Jira panel');
}

// The graph as it is in the panel -> the store's graph rows (sessions, templates and unknown keys stay)
async function graphToStore(projectKey) {
    const graph = JSON.parse((await readGraph(projectKey)).text);
    const store = await readStore(projectKey, false);
    const graphRows = graphToRows(graph);
    const isGraphKey = k => /^(project|env|auth|app|header)\./.test(k);
    const notes = new Map((store?.rows || []).map(r => [r.key, r.note]));
    const kept = (store?.rows || []).filter(r => !isGraphKey(r.key));
    const rows = [...graphRows.map(r => ({ ...r, note: r.note || notes.get(r.key) || '' })), ...kept];
    return writeStore(projectKey, rows, 'graph saved from the Jira panel');
}

async function issueSummary(issueKey) {
    try { return (await jira(route`/rest/api/3/issue/${issueKey}?fields=summary`))?.fields?.summary || ''; } catch { return ''; }
}

// The issue's session -> a child page of the store, and a session.<name> row
async function shareSession(issueKey, name) {
    const projectKey = projectOf(issueKey);
    const text = (await readProperty(issueKey))?.text;
    if (!text) throw new Error(`${issueKey} has no checks to share yet`);
    const session = JSON.parse(text);
    const key = sessionKey(name || session.name || issueKey);
    let store = await readStore(projectKey, false);
    if (!store) { await createStore(projectKey); store = await readStore(projectKey, false); }
    const title = sessionTitle(projectKey, key);
    const current = await pageByTitle(projectKey, title);
    const results = await kvs.get(`results:${issueKey}`);
    const body = pageBody(issueKey, await issueSummary(issueKey), session, results ? JSON.parse(results.text) : null);
    const page = await writePage(projectKey, { current, title, body, parentId: store.page.id, message: `shared from ${issueKey}` });
    slog(projectKey, current ? 'updated' : 'created', 'session page', page.id, title);
    await setKeys(projectKey, [{ key, value: title, note: `${session.tabs?.length || 0} check(s), shared from ${issueKey}` }], `${key} shared from ${issueKey}`);
    await kvs.set(`opened:${issueKey}`, { key, pageId: String(page.id), version: page.version?.number });
    return { key, title, url: await pageLink(page), created: !current, checks: session.tabs?.length || 0 };
}

// The session text of a session.<name> key (its row's value is the page title), or throws
async function sessionText(projectKey, key, rows) {
    const row = (rows || []).find(r => r.key === key);
    const page = await pageByTitle(projectKey, row?.value || sessionTitle(projectKey, key));
    if (!page) throw new Error(`no page for ${key} ("${row?.value || sessionTitle(projectKey, key)}")`);
    const text = sessionFromStorage(page.body?.storage?.value);
    if (!text) throw new Error(`the page "${page.title}" has no session code block (JSON with "tabs")`);
    return { text, page };
}

// A shared session -> the issue's checks (replaces them)
async function openSession(issueKey, key) {
    const projectKey = projectOf(issueKey);
    const store = await readStore(projectKey);
    if (!store) throw new Error(`${projectKey} has no knowledge store yet`);
    const { text, page } = await sessionText(projectKey, key, store.rows);
    const session = JSON.parse(text);
    const previous = await readProperty(issueKey);
    keepLayout(session, previous?.text);
    session.by = `knowledge store (${key})`;
    session.graph = 'graph.json';
    await writeProperty(issueKey, `${JSON.stringify(session, null, 2)}\n`, 'knowledge store');
    await kvs.set(`opened:${issueKey}`, { key, pageId: String(page.id), version: page.version?.number });
    slog(issueKey, 'opened', key, 'from page', page.id);
    return { key, title: page.title, url: await pageLink(page), checks: session.tabs.length };
}

const storeError = (what, e) => { slog(what, 'failed:', e.message); return { error: e.message }; };

resolver.define('storeInfo', async ({ context }) => {
    const { projectKey, issueKey } = issueOf(context);
    try {
        const store = await readStore(projectKey);
        if (!store) return { exists: false, title: storeTitle(projectKey) };
        return { exists: true, title: store.page.title, url: store.url, version: store.page.version?.number, rows: store.rows.length,
            sessions: store.rows.filter(r => r.key.startsWith('session.')).map(r => ({ key: r.key, title: r.value, note: r.note })),
            opened: await kvs.get(`opened:${issueKey}`) };
    } catch (e) { return storeError(`info ${projectKey}`, e); }
});
resolver.define('storeCreate', async ({ context }) => {
    const { projectKey } = issueOf(context);
    try { return await createStore(projectKey); } catch (e) { return storeError(`create ${projectKey}`, e); }
});
resolver.define('storeSaveGraph', async ({ context }) => {
    const { projectKey } = issueOf(context);
    try { return await graphToStore(projectKey); } catch (e) { return storeError(`save graph ${projectKey}`, e); }
});
resolver.define('storeShare', async ({ payload, context }) => {
    const { issueKey } = issueOf(context);
    try { return await shareSession(issueKey, String(payload?.name || '')); } catch (e) { return storeError(`share ${issueKey}`, e); }
});
resolver.define('storeOpen', async ({ payload, context }) => {
    const { issueKey } = issueOf(context);
    try { return await openSession(issueKey, String(payload?.key || '')); } catch (e) { return storeError(`open ${issueKey}`, e); }
});

// ---- the agent's store actions ----

async function kvList_(payload) {
    try {
        const projectKey = projectOf(needKey(payload));
        const store = await readStore(projectKey);
        if (!store) return `${projectKey} has no knowledge store yet ("${storeTitle(projectKey)}"). Create it with kv-set (any key), or the panel creates it.`;
        const prefix = String(payload?.prefix || '').trim();
        const rows = store.rows.filter(r => !prefix || r.key.startsWith(prefix));
        return `${store.page.title} (${store.url}), ${rows.length} of ${store.rows.length} key(s)${prefix ? ` under "${prefix}"` : ''}:\n`
            + (rows.map(r => `- ${r.key} = ${clip(r.value, 300)}${r.note ? `   (${clip(r.note, 160)})` : ''}`).join('\n') || '(none)');
    } catch (e) {
        return `Couldn't read the knowledge store: ${e.message}`;
    }
}

async function kvGet_(payload) {
    try {
        const projectKey = projectOf(needKey(payload));
        const key = String(payload?.storeKey ?? payload?.key ?? '').trim();
        const store = await readStore(projectKey);
        if (!store) return `${projectKey} has no knowledge store yet.`;
        if (key.startsWith('session.')) {
            const { text, page } = await sessionText(projectKey, key, store.rows);
            return `${key}: the session on "${page.title}" (${await pageLink(page)}):\n${clip(text, 20000)}`;
        }
        const row = store.rows.find(r => r.key === key);
        return row ? `${key} = ${row.value}${row.note ? `\nnote: ${row.note}` : ''}` : `No key "${key}". Call kv-list to see the keys.`;
    } catch (e) {
        return `Couldn't read the key: ${e.message}`;
    }
}

async function kvSet_(payload) {
    try {
        const projectKey = projectOf(needKey(payload));
        let changes;
        if (payload?.entries) {
            const parsed = JSON.parse(String(payload.entries));
            changes = (Array.isArray(parsed) ? parsed : Object.entries(parsed).map(([key, value]) => ({ key, value })))
                .map(c => ({ key: String(c.key).trim(), value: c.value == null ? null : (typeof c.value === 'string' ? c.value : JSON.stringify(c.value)), note: c.note }));
        } else {
            changes = [{ key: String(payload?.storeKey ?? payload?.key ?? '').trim(), value: payload?.remove === true || payload?.remove === 'true' ? null : String(payload?.value ?? ''), note: payload?.note }];
        }
        if (changes.some(c => c.key.startsWith('session.'))) return 'Sessions are shared with share-session (they are pages, not rows).';
        const r = await setKeys(projectKey, changes, 'changed by the Acceptance agent');
        return `${r.created ? 'Created' : 'Updated'} the knowledge store (${r.url}): ${changes.map(c => `${c.key}${c.value == null ? ' removed' : ''}`).join(', ')}. `
            + 'The project\'s graph is rebuilt from it; open panels pick it up in a few seconds.';
    } catch (e) {
        return `NOT SAVED: ${e.message}`;
    }
}

async function shareSessionAction_(payload) {
    try {
        const r = await shareSession(needKey(payload), String(payload?.name || ''));
        return `${r.created ? 'Shared' : 'Updated'} ${r.key} (${r.checks} check(s)) as the page "${r.title}": ${r.url}`;
    } catch (e) {
        return `Couldn't share the session: ${e.message}`;
    }
}

async function openSessionAction_(payload) {
    try {
        const issueKey = needKey(payload);
        const r = await openSession(issueKey, String(payload?.storeKey ?? payload?.key ?? '').trim());
        return `${issueKey} now has the ${r.checks} check(s) of ${r.key} ("${r.title}"). The panel shows them in a few seconds.`;
    } catch (e) {
        return `Couldn't open the session: ${e.message}`;
    }
}

// A ticket's template from the store (template.<type> = session.<name>), as the app (the trigger has no user)
async function storeTemplate(projectKey, type) {
    const asApp = async path => {
        const r = await api.asApp().requestConfluence(path, { headers: { Accept: 'application/json' } });
        if (!r.ok) throw new Error(`Confluence answered HTTP ${r.status}`);
        return r.json();
    };
    const kept = await kvs.get(`kvpage:${projectKey}`);
    if (!kept?.id) return null;
    const store = await asApp(route`/wiki/api/v2/pages/${kept.id}?body-format=storage`);
    const row = parseRows(store?.body?.storage?.value).find(r => r.key === `template.${type}`);
    if (!row) return null;
    const rows = parseRows(store.body.storage.value);
    const title = rows.find(r => r.key === row.value)?.value || sessionTitle(projectKey, row.value);
    const found = await asApp(route`/wiki/api/v2/pages?space-id=${store.spaceId}&title=${title}&status=current&body-format=storage&limit=1`);
    const text = sessionFromStorage(found?.results?.[0]?.body?.storage?.value);
    slog(projectKey, `template.${type}`, '=', row.value, text ? 'found' : 'has no session block');
    return text ? { text } : null;
}

// Every agent action logs a line: "[agent] save-session in: SHOP-1 session=3021 chars" and how it ended
function logged(name, f) {
    return async payload => {
        const t = Date.now();
        const shown = Object.entries(payload || {}).filter(([k]) => k !== 'context')
            .map(([k, v]) => `${k}=${typeof v === 'string' && v.length > 60 ? `${v.length} chars` : JSON.stringify(v)}`).join(' ');
        console.log(`[agent] ${name} in: ${shown}`);
        try {
            const out = await f(payload);
            console.log(`[agent] ${name} out (${Date.now() - t} ms): ${String(out).slice(0, 160).replace(/\n/g, ' ')}`);
            return out;
        } catch (e) {
            console.log(`[agent] ${name} THREW after ${Date.now() - t} ms: ${e.stack || e.message}`);
            throw e;
        }
    };
}

export const getIssue = logged('getIssue', getIssue_);
export const getGraph = logged('getGraph', getGraph_);
export const getSession = logged('getSession', getSession_);
export const saveSession = logged('saveSession', saveSession_);
export const getResults = logged('getResults', getResults_);
export const fileBug = logged('fileBug', fileBug_);
export const publishPage = logged('publishPage', publishPage_);
export const findPages = logged('findPages', findPages_);
export const readPage = logged('readPage', readPage_);
export const getRoutes = logged('getRoutes', getRoutes_);
export const kvList = logged('kvList', kvList_);
export const kvGet = logged('kvGet', kvGet_);
export const kvSet = logged('kvSet', kvSet_);
export const shareSessionAction = logged('shareSessionAction', shareSessionAction_);
export const openSessionAction = logged('openSessionAction', openSessionAction_);

// Last, after every resolver.define above
export const panelResolver = resolver.getDefinitions();
