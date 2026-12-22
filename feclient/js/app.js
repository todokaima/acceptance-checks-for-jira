// The page: a flow of HTTP cards on a board, kept in a session file in a folder that people (here) and agents (in the
// file) work on together. The page watches the file: an agent's edit shows up as it happens, glowing, and in the
// activity list; an edit here is written back. Each card's url goes through the knowledge graph (graph.json in the
// same folder): "shop/orders" on "local" is http://localhost:8085/orders, with the app's auth.

import { cardOf, newSession, readSession, writeSession, nextId, diffSessions, RUN_FIELDS } from './session.js';
import { Runner, firstCards, ASSERT_OPS, valueAt } from './engine.js';
import { cardElement, extractRow, assertRow, jsonTree, PLACEHOLDERS, esc } from './cards.js';
import { normalizeGraph, EMPTY_GRAPH, resolve, envNames, envLabel, routeList, findApp, loadSecrets, saveSecrets,
         forgetTokens, importOpenApi, loadAddresses, saveAddresses } from './graph.js';
import { canPick, servedFolder, pickFolder, rememberedFolder, grant, issueFolder } from './files.js';
import { store, pretty } from './support.js';

// Inside Jira (an iframe) the page takes its height from its content, and everything here is position: fixed: a
// block in the normal flow gives the panel its height, the fixed parts fill it
if (window.self !== window.top) {
    document.documentElement.classList.add('forge');
    document.body.prepend(Object.assign(document.createElement('div'), { className: 'forge-size' }));
}

const $ = (sel, root = document) => root.querySelector(sel);

// In-page questions: Forge's iframe may block confirm() and prompt(), so the panel asks in a <dialog>.
//   await ask('Sure?')                      -> true / false
//   await ask('Name:', { input: 'x' })       -> the text, or null
//   await ask('Pick:', { choices: [{label, note, value}] }) -> the value, or null
function ask(text, { input = null, choices = null } = {}) {
    const d = document.querySelector('.ask-dialog');
    return new Promise(resolve => {
        const list = choices ? `<div class="ask-choices">${choices.map((c, i) => `<button type="button" class="ask-choice" data-i="${i}"><b></b> <span class="muted"></span></button>`).join('')}</div>` : '';
        d.innerHTML = `<form method="dialog"><p class="ask-text"></p>${input != null ? '<input class="ask-input" type="text">' : ''}${list}`
            + `<div class="row">${choices ? '' : '<button value="ok" class="ask-ok">OK</button>'}<button value="cancel" class="ask-cancel">Cancel</button></div></form>`;
        d.querySelector('.ask-text').textContent = text;
        (choices || []).forEach((c, i) => {
            const b = d.querySelector(`.ask-choice[data-i="${i}"]`);
            b.querySelector('b').textContent = c.label;
            b.querySelector('span').textContent = c.note || '';
        });
        const field = d.querySelector('.ask-input');
        if (field) field.value = input;
        let picked = null;
        d.onclick = e => { const c = e.target.closest('.ask-choice'); if (c) { picked = choices[+c.dataset.i].value; d.close('picked'); } };
        d.onclose = () => {
            const ok = d.returnValue === 'ok';
            resolve(choices ? picked : field ? (ok ? field.value : null) : ok);
        };
        d.returnValue = '';
        d.showModal();
        (field || d.querySelector('.ask-ok, .ask-choice'))?.focus();
    });
}
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const params = new URLSearchParams(location.search);

// ---- state ----
let folder = null;           // where the session files are (files.js), or null: a scratch session in this browser
let fileName = null;         // the session's file in it
let session = newSession('scratch');
let base = null;             // the session as last read from / written to the file: what a merge compares with
let lastMtime = 0, lastText = '';
let readOnly = false;        // a session with cards of other kinds (an older one): opened, never written over
let graph = normalizeGraph(EMPTY_GRAPH);
let graphMtime = 0;
const varsKey = () => `fe:vars:${folder?.label || 'scratch'}/${fileName || ''}`;
let variables = {};          // what runs passed on: the page's, per session (inputs are session.variables)
const activity = [];

function showToast(text) {
    $('.toast')?.remove();
    document.body.appendChild(Object.assign(document.createElement('div'), { className: 'toast', textContent: text }));
}
const byId = id => session.cards.find(c => c.id === id);
const nodeEl = id => (id ? $(`#blocks .node[data-node="${CSS.escape(id)}"]`) : null);
const cardOfEl = el => byId(el.closest('.node')?.dataset.node);

// ---- saving: an edit goes to the file a moment later (or to this browser, for a scratch session) ----
let saveTimer = null, saving = Promise.resolve();
function persist() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 400);
    setLive();
}
function saveNow() {
    clearTimeout(saveTimer);
    saveTimer = null;
    const text = writeSession(session);
    if (!folder || !fileName) { store.set('fe:scratch', text); setLive(); return Promise.resolve(); }
    if (readOnly) { setLive(); return Promise.resolve(); }
    if (text === lastText) { setLive(); return Promise.resolve(); }
    saving = saving.then(async () => {
        try {
            lastMtime = await folder.write(fileName, text);
            lastText = text;
            base = readSession(text).session;
        } catch (e) {
            showToast(`Couldn't save ${fileName}: ${e.message}`);
        }
        setLive();
    });
    return saving;
}
const dirty = () => saveTimer !== null;
addEventListener('pagehide', () => { if (dirty()) saveNow(); });

function setLive(state) {
    const live = $('.live');
    if (!folder) { live.className = 'live off'; live.title = 'A scratch session in this browser: open a folder (Files) to work on session files with others'; return; }
    live.className = `live ${state || (readOnly ? 'ro' : dirty() ? 'dirty' : 'on')}`;
    live.title = readOnly ? 'Read only: this session has cards of other kinds (an older session); Files → Save as… to edit a copy'
        : `Watching ${fileName} in ${folder.label}: changes made there (by agents) show up here, edits here are saved there`;
}

// ---- the folder, the session file, the graph ----
async function openFolder(f, wanted) {
    folder = f;
    let files = [];
    try { files = await folder.list(); } catch (e) { showToast(`Can't list ${folder.label}: ${e.message}`); }
    const sessions = files.filter(x => !/graph/i.test(x.name));
    const remembered = store.get(`fe:last:${folder.label}`, null);
    const name = [wanted, remembered].find(n => n && files.some(x => x.name === n)) || sessions[0]?.name || null;
    if (name) await openSession(name);
    else { fileName = null; session = newSession('untitled'); await loadGraph(); renderAll(); fitIfNew(); toggleFiles(true); }
    renderFolderLabel();
}

async function openSession(name) {
    if (dirty()) await saveNow();
    const { text, mtime } = await folder.read(name);
    let parsed;
    try { parsed = readSession(text); } catch (e) { showToast(`${name} isn't a session: ${e.message}`); return; }
    fileName = name;
    session = parsed.session;
    base = readSession(text).session;
    lastText = text;
    lastMtime = mtime;
    readOnly = parsed.dropped > 0;
    if (readOnly) showToast(`${name} has ${parsed.dropped} card(s) of other kinds (SQL, Kafka, ...): opened read only. Files → Save as… to work on its HTTP cards`);
    variables = store.get(varsKey(), {});
    restoreRun();
    store.set(`fe:last:${folder.label}`, name);
    const url = new URL(location.href);
    url.searchParams.set('session', name);
    history.replaceState(null, '', url);
    activity.length = 0;
    logActivity('session', `opened ${name}`);
    await loadGraph();
    renderAll();
    fitIfNew();
}

async function loadGraph() {
    const path = session.graph || 'graph.json';
    try {
        let raw;
        if (/^https?:\/\//.test(path)) raw = await (await fetch(path, { cache: 'no-store' })).json();
        else if (folder && await folder.exists(path)) {
            const { text, mtime } = await folder.read(path);
            raw = JSON.parse(text);
            graphMtime = mtime;
        }
        if (raw) { graph = normalizeGraph(raw); store.set(`fe:graph:${path}`, raw); }
        else graph = normalizeGraph(store.get(`fe:graph:${path}`, EMPTY_GRAPH));
    } catch (e) {
        showToast(`The knowledge graph ${path} couldn't be read: ${e.message}`);
        graph = normalizeGraph(store.get(`fe:graph:${path}`, EMPTY_GRAPH));
    }
    if (!graph.environments[session.env]) session.env = envNames(graph)[0];
    renderGraphPanel();
    renderRoutes();
}

// ---- watching the file: an agent's edit, merged with what's being edited here ----
async function poll() {
    if (!folder || !fileName) return;
    try {
        const mtime = await folder.mtime(fileName);
        if (mtime !== lastMtime) {
            const { text, mtime: m } = await folder.read(fileName);
            lastMtime = m;
            if (text !== lastText) applyExternal(text);
        }
        const gpath = session.graph || 'graph.json';
        if (!/^https?:/.test(gpath) && await folder.exists(gpath)) {
            const gm = await folder.mtime(gpath);
            if (gm !== graphMtime) { await loadGraph(); renderAll(); logActivity('graph', `knowledge graph ${gpath} changed`); }
        }
        setLive();
    } catch (e) {
        setLive('error');
        $('.live').title = `Can't read ${fileName}: ${e.message}`;
    }
}
// Every second, or slower where the folder asks (inside Jira every read is a call to the app's backend)
// Inside Jira every poll is a call to the app's backend (and Forge storage reads): no polling while the tab is hidden
(function tick() {
    if (document.hidden && folder?.kind === 'issue') { setTimeout(tick, 1000); return; }
    poll().finally(() => setTimeout(tick, folder?.pollMs || 1000));
})();
document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });

function applyExternal(text) {
    let theirs;
    try { theirs = readSession(text).session; } catch (e) { logActivity('error', `${fileName} isn't valid right now (${e.message}): waiting for the next save`); return; }
    const ours = session;
    const merged = dirty() ? merge(base, ours, theirs) : theirs;
    // what a run filled in stays with the cards
    for (const card of merged.cards) {
        const mine = ours.cards.find(c => c.id === card.id);
        if (mine) for (const f of RUN_FIELDS) card[f] = mine[f];
        if (mine) card.extracts.forEach((e, i) => { e.output = mine.extracts.find(x => x.path === e.path)?.output || ''; });
    }
    const changes = diffSessions(ours, merged);
    session = merged;
    base = theirs;
    lastText = text;
    if (dirty()) persist();
    const who = theirs.by || 'the file';
    changes.forEach(c => logActivity(c.kind, c.text, who));
    rerender(changes);
}

// Three-way, per card and field: what changed here since the file was last read wins over the file only where the
// file didn't change it too
function merge(baseS, ours, theirs) {
    if (!baseS) return theirs;
    const out = structuredClone(theirs);
    const b = new Map(baseS.cards.map(c => [c.id, c])), o = new Map(ours.cards.map(c => [c.id, c]));
    for (const card of out.cards) {
        const bc = b.get(card.id), oc = o.get(card.id);
        if (!bc || !oc) continue;
        for (const k of Object.keys(card)) {
            if (RUN_FIELDS.includes(k)) continue;
            const mineChanged = JSON.stringify(oc[k]) !== JSON.stringify(bc[k]), theirsChanged = JSON.stringify(card[k]) !== JSON.stringify(bc[k]);
            if (mineChanged && !theirsChanged) card[k] = structuredClone(oc[k]);
        }
    }
    for (const oc of ours.cards) if (!b.has(oc.id) && !out.cards.some(c => c.id === oc.id)) out.cards.push(structuredClone(oc));   // added here
    const key = l => `${l.from}>${l.to}`;
    const bl = new Set(baseS.links.map(key)), tl = new Set(out.links.map(key));
    for (const l of ours.links) if (!bl.has(key(l)) && !tl.has(key(l))) out.links.push({ ...l });
    for (const f of ['env', 'headers', 'name', 'graph']) if (ours[f] !== baseS[f] && theirs[f] === baseS[f]) out[f] = ours[f];
    return out;
}

function logActivity(kind, text, who = '') {
    activity.unshift({ kind, text, who, at: Date.now() });
    activity.length = Math.min(activity.length, 200);
    renderActivity();
}

// ---- the board ----
const blocks = $('#blocks'), viewport = $('#viewport'), board = $('#board'), aside = $('aside');
const viewKey = () => `fe:view:${folder?.label || 'scratch'}/${fileName || ''}`;
const view = { x: 24, y: 80, zoom: 1 };
const MIN_ZOOM = 0.2, MAX_ZOOM = 1.5, ROOM = 1600;
const asideOpen = () => !document.body.classList.contains('aside-closed');
const visibleWidth = () => viewport.clientWidth - (asideOpen() ? aside.offsetWidth : 0);
const defaultWidth = () => 520;

function layoutOf(card) {
    const [x, y, w, h] = String(card.layout || '').split(',');
    const n = v => (v === '' || v == null || isNaN(+v) ? null : +v);
    return [n(x), n(y), n(w) || '', n(h) || ''];
}
const resizes = new ResizeObserver(entries => {
    for (const { target } of entries) {
        if (!target.isConnected || !target.style.width) continue;
        const card = cardOfEl(target);
        if (!card) continue;
        const [x, y] = layoutOf(card);
        const layout = [x ?? target.offsetLeft, y ?? target.offsetTop, Math.round(parseFloat(target.style.width)) || '', Math.round(parseFloat(target.style.height)) || ''].join(',');
        if (layout !== card.layout && target.dataset.userSized) { card.layout = layout; persist(); }
    }
    drawWires();
});
blocks.addEventListener('pointerdown', e => { const n = e.target.closest('.node'); if (n) n.dataset.userSized = '1'; }, true);

function buildCard(card) {
    const el = cardElement(card);
    fillCard(el, card);
    const [x, y, w, h] = layoutOf(card);
    el.style.left = `${x ?? 0}px`;
    el.style.top = `${y ?? 0}px`;
    el.style.width = `${w || defaultWidth()}px`;
    if (h) el.style.height = `${h}px`;
    return el;
}

function fillCard(el, card) {
    for (const input of $$('[data-f]', el)) {
        const v = card[input.dataset.f];
        if (input.tagName === 'SELECT' && input.classList.contains('auth-select')) continue;
        input.value = v ?? '';
    }
    for (const io of $$('[data-hide-f]', el)) io.classList.toggle('py-hidden', !!card[io.dataset.hideF]);
    for (const d of $$('[data-open-f]', el)) d.open = !card[d.dataset.openF];
    $('.more', el).open = !!(card.headers || card.auth || card.note);
    const authSelect = $('.auth-select', el);
    authSelect.innerHTML = `<option value="">the app's (knowledge graph)</option><option value="none">none</option>`
        + Object.keys(graph.auth).map(id => `<option value="${esc(id)}">${esc(id)} (${esc(graph.auth[id].type || 'oauth2')})</option>`).join('');
    authSelect.value = card.auth || '';
    $('.extracts', el).innerHTML = card.extracts.map(extractRow).join('');
    $$('.extract-row', el).forEach((row, j) => { $('.x-path', row).value = card.extracts[j].path; $('.x-out', row).value = card.extracts[j].output; });
    $('.assert-rows', el).innerHTML = card.asserts.map(assertRow).join('');
    $$('.assert-row', el).forEach((row, j) => {
        $('.a-path', row).value = card.asserts[j].path;
        $('.a-op', row).value = ASSERT_OPS.includes(card.asserts[j].op) ? card.asserts[j].op : '==';
        $('.a-expected', row).value = card.asserts[j].expected;
    });
    $$('select.lang', el).forEach(setPlaceholder);
    renderWhere(el, card);
    renderResults(el, card);
}

function setPlaceholder(select) {
    const box = select.closest('.io')?.querySelector('.py');
    if (box) box.placeholder = PLACEHOLDERS[select.dataset.ctx]?.[select.value] || '';
}

// The environment chips, and where the url goes in the first of them
function renderWhere(el, card) {
    const chips = $('.env-chips', el);
    chips.innerHTML = envNames(graph).map(env => {
        const on = card.envs.includes(env), dflt = !card.envs.length && env === session.env;
        return `<button type="button" class="chip${on ? ' on' : ''}${dflt ? ' default' : ''}" data-env="${esc(env)}" title="${on ? 'Sent here' : dflt ? 'The session\'s environment (no environment ticked)' : 'Click to also send here'}">${esc(envLabel(graph, env))}</button>`;
    }).join('');
    const resolved = $('.resolved', el), example = $('.example', el);
    const env = card.envs[0] || session.env;
    example.hidden = true;
    if (!card.url.trim()) { resolved.textContent = ''; return; }
    try {
        const where = resolve(graph, card.url.replace(/\$\((\w+)\)/g, (m, n) => ({ ...session.variables, ...variables })[n] ?? m), env, card.method);
        const auth = card.auth || where.auth;
        resolved.className = 'resolved ok';
        resolved.textContent = `→ ${where.url}${where.app ? ` · ${where.app.name}` : ''}${auth && auth !== 'none' ? ` · 🔑 ${auth}` : ''}${where.route?.name ? ` · ${where.route.name}` : ''}`;
        resolved.title = `On ${envLabel(graph, env)}`;
        example.hidden = !(where.route && where.route.body != null);
    } catch (e) {
        resolved.className = 'resolved bad';
        resolved.textContent = e.message;
    }
}

function renderResults(el, card) {
    const tabs = $('.result-tabs', el), viewBox = $('.json-view', el), out = $('textarea.out[data-f="output"]', el), line = $('.summary-line', el);
    const state = $('.card-state', el);
    state.textContent = card.ok === true ? '✓' : card.ok === false ? '✗' : '';
    state.className = `card-state ${card.ok === true ? 'pass' : card.ok === false ? 'fail' : ''}`;
    el.classList.toggle('passed', card.ok === true);
    el.classList.toggle('failed', card.ok === false);
    const results = card.results || [];
    tabs.innerHTML = results.length > 1 ? results.map((r, i) => `<button type="button" class="rtab ${r.pass ? 'pass' : 'fail'}${i === (card._sel || 0) ? ' on' : ''}" data-r="${i}"
        title="${esc(r.url)}${r.variantVars && Object.keys(r.variantVars).length ? `\n${esc(JSON.stringify(r.variantVars))}` : ''}">${r.pass ? '✓' : '✗'} ${esc(envLabel(graph, r.env))}${r.variant ? ` · v${r.variant}` : ''} ${r.error ? 'error' : r.status}</button>`).join('') : '';
    const r = results[card._sel || 0];
    line.textContent = r ? `${r.error ? 'error' : `HTTP ${r.status} · ${r.ms} ms`}${results.length > 1 ? ` · ${results.filter(x => x.pass).length}/${results.length} passed` : ''}` : '';
    if (r && !r.error && r.json !== null && r.json !== undefined) {
        viewBox.innerHTML = `<div class="jtop"><span class="jv number" data-path="status" data-value="${r.status}" title="assert the status">status ${r.status}</span></div>${jsonTree(r.json)}`;
        viewBox.hidden = false;
    } else viewBox.hidden = true;
    out.value = r && card._sel ? (r.error || r.output) : card.output || '';
    // each assertion: passed or not, per response
    $$('.assert-row', el).forEach((row, j) => {
        const marks = results.map(res => res.asserts?.[j]).filter(Boolean);
        const cell = $('.a-result', row);
        if (!marks.length) { cell.textContent = ''; cell.className = 'a-result'; return; }
        const all = marks.every(m => m.pass);
        cell.className = `a-result ${all ? 'pass' : 'fail'}`;
        cell.textContent = marks.map(m => (m.pass ? '✓' : '✗')).join('');
        cell.title = results.map((res, i) => `${envLabel(graph, res.env)}${res.variant ? ` v${res.variant}` : ''}: ${res.asserts?.[j]?.pass ? 'passed' : 'failed'}`
            + ` (actual: ${res.asserts?.[j] ? short(res.asserts[j].actual) : 'no response'})${res.asserts?.[j]?.why ? ` ${res.asserts[j].why}` : ''}`).join('\n');
    });
    $('textarea.out[data-f="extractorOutput"]', el).value = card.extractorOutput || '';
    $$('.extract-row', el).forEach((row, j) => { $('.x-out', row).value = card.extracts[j]?.output || ''; });
    $('textarea.out.env', el).value = card.env || '';
}
const short = v => { const t = v === undefined ? 'nothing there' : JSON.stringify(v); return t.length > 80 ? `${t.slice(0, 80)}…` : t; };

function renderAll() {
    $$('.node', blocks).forEach(el => resizes.unobserve(el));
    blocks.replaceChildren(...session.cards.map(buildCard));
    placeUnplaced();
    $$('.node', blocks).forEach(el => resizes.observe(el));
    $('.session-name').value = session.name;
    $('.session-file').textContent = fileName ? fileName : '(scratch)';
    renderEnvSelect();
    sizeBoard();
    drawWires();
    renderGraphPanel();
    setLive();
}

// The cards an agent changed: rebuilt one by one (the one being typed in keeps its caret), then glowing
function rerender(changes) {
    const focused = document.activeElement?.closest?.('.node') ? {
        id: document.activeElement.closest('.node').dataset.node, f: document.activeElement.dataset.f,
        start: document.activeElement.selectionStart, end: document.activeElement.selectionEnd } : null;
    const present = new Set(session.cards.map(c => c.id));
    $$('.node', blocks).forEach(el => { if (!present.has(el.dataset.node)) el.remove(); });
    for (const card of session.cards) {
        const el = nodeEl(card.id);
        const change = changes.find(c => c.id === card.id);
        if (el && !change) continue;
        const fresh = buildCard(card);
        if (el) { resizes.unobserve(el); el.replaceWith(fresh); } else blocks.appendChild(fresh);
        resizes.observe(fresh);
        if (change) {
            fresh.classList.add(change.kind === 'added' ? 'agent-new' : 'agent-edit');
            const badge = Object.assign(document.createElement('div'), { className: 'agent-badge',
                textContent: change.kind === 'added' ? `+ ${session.by || 'added'}` : `✎ ${change.fields?.filter(f => f !== 'layout').join(', ') || 'moved'}` });
            fresh.appendChild(badge);
            setTimeout(() => { fresh.classList.remove('agent-new', 'agent-edit'); badge.remove(); }, 6000);
        }
    }
    placeUnplaced();
    if (focused) {
        const input = $(`[data-f="${focused.f}"]`, nodeEl(focused.id) || document.createElement('div'));
        if (input && document.activeElement !== input) { input.focus({ preventScroll: true }); try { input.setSelectionRange(focused.start, focused.end); } catch {} }
    }
    for (const c of changes.filter(x => x.kind === 'link')) setTimeout(() => { const [f, t] = c.id.split('>'); pulse(f, t, false, 'agent'); }, 50);
    $('.session-name').value = session.name;
    renderEnvSelect();
    sizeBoard();
    drawWires();
}

// Cards without a place (written by an agent without a layout): in a row after the others
function placeUnplaced() {
    const placed = session.cards.filter(c => layoutOf(c)[0] !== null);
    let x = placed.length ? Math.max(...placed.map(c => layoutOf(c)[0] + (layoutOf(c)[2] || defaultWidth()))) + 80 : 40;
    const y = placed.length ? Math.min(...placed.map(c => layoutOf(c)[1])) : 40;
    for (const card of session.cards) {
        if (layoutOf(card)[0] !== null) continue;
        const el = nodeEl(card.id);
        if (el) { el.style.left = `${x}px`; el.style.top = `${y}px`; }
        x += defaultWidth() + 80;
    }
}

// ---- card edits ----
blocks.addEventListener('input', onEdit);
blocks.addEventListener('change', onEdit);
function onEdit(e) {
    const t = e.target, card = cardOfEl(t);
    if (!card) return;
    const el = t.closest('.node');
    if (t.dataset.f) {
        card[t.dataset.f] = t.value;
        if (t.matches('select.lang')) setPlaceholder(t);
        if (t.dataset.f === 'url' && e.type === 'change') fromRoute(el, card);
        if (['url', 'method', 'auth'].includes(t.dataset.f)) renderWhere(el, card);
    } else if (t.dataset.xf) {
        const row = t.closest('.extract-row');
        card.extracts[$$('.extract-row', el).indexOf(row)].path = t.value;
    } else if (t.dataset.af) {
        const row = t.closest('.assert-row');
        card.asserts[$$('.assert-row', el).indexOf(row)][t.dataset.af] = t.value;
    } else return;
    persist();
}
// A url picked from the graph's routes: its method, and its example payload when the body is empty
function fromRoute(el, card) {
    const matches = routeList(graph).filter(r => r.uri === card.url.trim());
    if (matches.length !== 1) return;
    const { route } = matches[0];
    card.method = route.method;
    $('[data-f="method"]', el).value = route.method;
    if (!card.body.trim() && route.body != null) { card.body = pretty(JSON.stringify(route.body)); $('[data-f="body"]', el).value = card.body; }
    if (!card.label && route.name) { card.label = route.name; $('[data-f="label"]', el).value = card.label; }
}

blocks.addEventListener('toggle', e => {
    const d = e.target;
    if (!d.dataset?.openF) return;
    const card = cardOfEl(d);
    if (card && card[d.dataset.openF] !== !d.open) { card[d.dataset.openF] = !d.open; persist(); }
}, true);

blocks.addEventListener('click', e => {
    const jv = e.target.closest('.jv, .jk, .jb[data-len]');
    if (jv) return assertFromView(jv);
    const t = e.target.closest('button');
    if (!t) return;
    const el = t.closest('.node'), card = cardOfEl(t);
    if (!el || !card) return;
    if (t.classList.contains('py-toggle')) {
        const io = t.closest('.io');
        card[io.dataset.hideF] = io.classList.toggle('py-hidden');
        persist();
    } else if (t.dataset.act === 'run') startRun([card.id], t);
    else if (t.dataset.act === 'example') {
        try {
            const where = resolve(graph, card.url, card.envs[0] || session.env, card.method);
            card.body = pretty(JSON.stringify(where.route.body));
            $('[data-f="body"]', el).value = card.body;
            persist();
        } catch {}
    } else if (t.dataset.env) {
        const env = t.dataset.env;
        card.envs = card.envs.includes(env) ? card.envs.filter(x => x !== env) : [...card.envs, env].sort((a, b) => envNames(graph).indexOf(a) - envNames(graph).indexOf(b));
        renderWhere(el, card);
        persist();
    } else if (t.dataset.r) {
        card._sel = +t.dataset.r;
        renderResults(el, card);
    } else if (t.classList.contains('a-add')) {
        card.asserts.push({ path: card.asserts.length ? '' : 'status', op: '==', expected: card.asserts.length ? '' : '200' });
        fillCard(el, card);
        $$('.a-path', el).at(-1).focus();
        persist();
    } else if (t.classList.contains('a-remove')) {
        card.asserts.splice($$('.assert-row', el).indexOf(t.closest('.assert-row')), 1);
        fillCard(el, card);
        persist();
    } else if (t.classList.contains('x-add')) {
        card.extracts.push({ path: '', output: '' });
        $('.extracts', el).insertAdjacentHTML('beforeend', extractRow());
        $$('.x-path', el).at(-1).focus();
        persist();
    } else if (t.classList.contains('x-remove')) {
        card.extracts.splice($$('.extract-row', el).indexOf(t.closest('.extract-row')), 1);
        t.closest('.extract-row').remove();
        persist();
    } else if (t.classList.contains('add') && t.closest('.mini')) duplicateCard(card);
    else if (t.classList.contains('remove') && t.closest('.mini')) removeCard(card);
    else if (t.classList.contains('env-btn')) {
        const box = $('.out.env', el);
        if (box.hidden && !box.value) {
            const now = Object.entries({ ...session.variables, ...variables }).map(([k, v]) => `  ${k} = ${v}`).sort();
            box.placeholder = `Not run yet. The variables a run starts from (${now.length}):\n${now.join('\n') || '  (none)'}`;
        }
        box.hidden = !box.hidden;
        t.classList.toggle('on', !box.hidden);
    }
});

// Click a value in the response: an assertion that it stays that ("data.state == \"created\""); a key: that it exists;
// a bracket: the length
function assertFromView(node) {
    const el = node.closest('.node'), card = cardOfEl(node);
    const path = node.dataset.path || 'body';
    let a;
    if (node.classList.contains('jk')) a = { path, op: 'exists', expected: '' };
    else if (node.classList.contains('jb')) a = { path: `${path ? `${path}.` : ''}length`, op: '==', expected: node.dataset.len };
    else a = { path, op: '==', expected: node.dataset.value };
    const existing = card.asserts.findIndex(x => x.path === a.path);
    if (existing >= 0) card.asserts[existing] = a; else card.asserts.push(a);
    fillCard(el, card);
    const row = $$('.assert-row', el)[existing >= 0 ? existing : card.asserts.length - 1];
    row?.classList.add('just-added');
    setTimeout(() => row?.classList.remove('just-added'), 1200);
    persist();
}

// The assertion path suggestions: this card's last response, as paths
blocks.addEventListener('focusin', e => {
    if (!e.target.matches('.a-path')) return;
    const card = cardOfEl(e.target), list = $('#assert-paths');
    const r = card?.results?.[card._sel || 0];
    const paths = ['status', 'body', 'ms', ...Object.keys(r?.headers || {}).map(h => `headers.${h}`)];
    (function walk(v, p) {
        if (paths.length > 300) return;
        if (v && typeof v === 'object') {
            if (Array.isArray(v)) { paths.push(`${p ? `${p}.` : ''}length`); v.slice(0, 3).forEach((x, i) => walk(x, `${p}[${i}]`)); }
            else Object.entries(v).forEach(([k, x]) => { const q = p ? `${p}.${k}` : k; paths.push(q); walk(x, q); });
        }
    })(r?.json, '');
    list.innerHTML = [...new Set(paths)].map(p => `<option value="${esc(p)}">${esc(short(valueAt(r || {}, p)))}</option>`).join('');
});

blocks.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.target.tagName !== 'INPUT' || e.target.readOnly || e.target.closest('.assert-row, .extract-row')) return;
    e.preventDefault();
    const card = cardOfEl(e.target);
    if (card) startRun([card.id], $('[data-act="run"]', nodeEl(card.id)));
});

function addCard(values = {}) {
    const card = cardOf({ ...values, id: nextId(session) });
    const spot = freeSpot(defaultWidth());
    card.layout = [spot.x, spot.y, defaultWidth(), ''].join(',');
    session.cards.push(card);
    const el = buildCard(card);
    blocks.appendChild(el);
    resizes.observe(el);
    sizeBoard();
    drawWires();
    persist();
    $('.uri', el).focus();
    return card;
}
function duplicateCard(original) {
    const copy = cardOf({ ...structuredClone(original), id: nextId(session) });
    const [x, y, w, h] = layoutOf(original);
    copy.layout = [(x ?? 0) + 60, (y ?? 0) + 60, w, h].join(',');
    session.cards.splice(session.cards.indexOf(original) + 1, 0, copy);
    for (const l of [...session.links]) {
        if (l.from === original.id) session.links.push({ ...l, from: copy.id });
        if (l.to === original.id) session.links.push({ ...l, to: copy.id });
    }
    renderAll();
    persist();
}
function removeCard(card) {
    session.cards = session.cards.filter(c => c !== card);
    session.links = session.links.filter(l => l.from !== card.id && l.to !== card.id);
    nodeEl(card.id)?.remove();
    sizeBoard();
    drawWires();
    persist();
}

function freeSpot(w, h = 520) {
    const cx = (visibleWidth() / 2 - view.x) / view.zoom - w / 2, cy = (viewport.clientHeight / 2 - view.y) / view.zoom - h / 2;
    const boxes = $$('.node', blocks).map(n => ({ l: n.offsetLeft, t: n.offsetTop, r: n.offsetLeft + n.offsetWidth, b: n.offsetTop + n.offsetHeight }));
    const spots = [];
    for (let i = -14; i <= 14; i++) for (let j = -14; j <= 14; j++) spots.push([cx + i * 40, cy + j * 40]);
    spots.sort((a, b) => Math.hypot(a[0] - cx, a[1] - cy) - Math.hypot(b[0] - cx, b[1] - cy));
    const free = spots.map(([x, y]) => [Math.max(0, Math.round(x)), Math.max(0, Math.round(y))])
        .find(([x, y]) => !boxes.some(o => x < o.r + 30 && x + w > o.l - 30 && y < o.b + 30 && y + h > o.t - 30));
    const [x, y] = free || [Math.max(0, Math.round(cx)), Math.max(0, Math.round(cy))];
    return { x, y };
}

// ---- pan, zoom, drag ----
function toBoard(clientX, clientY) {
    const b = board.getBoundingClientRect();
    return { x: (clientX - b.left) / view.zoom, y: (clientY - b.top) / view.zoom };
}
function sizeBoard() {
    const els = $$('.node', blocks);
    const right = Math.max(0, ...els.map(n => n.offsetLeft + n.offsetWidth)), bottom = Math.max(0, ...els.map(n => n.offsetTop + n.offsetHeight));
    board.style.width = `${Math.max(right + ROOM, visibleWidth() / view.zoom)}px`;
    board.style.height = `${Math.max(bottom + ROOM, viewport.clientHeight / view.zoom)}px`;
}
function applyView() {
    view.zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, view.zoom));
    const bw = board.offsetWidth * view.zoom, bh = board.offsetHeight * view.zoom;
    view.x = Math.min(120, Math.max(visibleWidth() - bw - 80, view.x));
    view.y = Math.min(120, Math.max(viewport.clientHeight - bh - 80, view.y));
    board.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`;
    $('.zoom .level').textContent = `${Math.round(view.zoom * 100)}%`;
    store.set(viewKey(), view);
    drawWires();
}
function zoomAt(cx, cy, zoom) {
    zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
    view.x = cx - (cx - view.x) * zoom / view.zoom;
    view.y = cy - (cy - view.y) * zoom / view.zoom;
    view.zoom = zoom;
    sizeBoard();
    applyView();
}
const zoomBy = f => zoomAt(visibleWidth() / 2, viewport.clientHeight / 2, view.zoom * f);
function fit() {
    const els = $$('.node', blocks);
    if (!els.length) { sizeBoard(); applyView(); return; }
    const l = Math.min(...els.map(n => n.offsetLeft)), t = Math.min(...els.map(n => n.offsetTop));
    const r = Math.max(...els.map(n => n.offsetLeft + n.offsetWidth)), b = Math.max(...els.map(n => n.offsetTop + n.offsetHeight));
    view.zoom = Math.min(1, Math.max(MIN_ZOOM, Math.min(visibleWidth() / (r - l + 80), (viewport.clientHeight - 100) / (b - t + 80))));
    view.x = (visibleWidth() - (l + r) * view.zoom) / 2;
    view.y = (viewport.clientHeight - (t + b) * view.zoom) / 2 + 30;
    sizeBoard();
    applyView();
}
function fitIfNew() {
    const saved = store.get(viewKey(), null);
    if (saved) { Object.assign(view, saved); sizeBoard(); applyView(); } else fit();
}
$('.zoom').addEventListener('click', e => {
    const a = e.target.closest('button')?.dataset.zoom;
    if (a === 'in') zoomBy(1.2);
    if (a === 'out') zoomBy(1 / 1.2);
    if (a === 'reset') zoomBy(1 / view.zoom);
    if (a === 'fit') fit();
});
let spaceDown = false;
const typing = el => !!el.closest?.('input, textarea, select, [contenteditable]');
addEventListener('keydown', e => { if (e.code === 'Space' && !typing(e.target)) { e.preventDefault(); spaceDown = true; viewport.classList.add('grab'); } });
addEventListener('keyup', e => { if (e.code === 'Space') { spaceDown = false; viewport.classList.remove('grab'); } });
viewport.addEventListener('pointerdown', e => {
    const empty = !e.target.closest('.node, .wire-label, path.hit, .stop-controls');
    if (!(e.button === 1 || (e.button === 0 && (spaceDown || empty)))) return;
    e.preventDefault();
    e.stopPropagation();
    const sx = e.clientX - view.x, sy = e.clientY - view.y;
    viewport.classList.add('panning');
    const move = ev => { view.x = ev.clientX - sx; view.y = ev.clientY - sy; applyView(); };
    const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); viewport.classList.remove('panning'); };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
}, true);
viewport.addEventListener('wheel', e => {
    const unit = e.deltaMode === 1 ? 16 : 1;
    if (e.ctrlKey || e.metaKey) { e.preventDefault(); zoomAt(e.clientX, e.clientY, view.zoom * Math.exp(-e.deltaY * unit * 0.002)); return; }
    const box = e.target.closest('textarea, .json-view, .movable');
    const canScroll = box && box.scrollHeight > box.clientHeight + 1 && (e.deltaY < 0 ? box.scrollTop > 0 : box.scrollTop + box.clientHeight < box.scrollHeight - 1);
    if (canScroll) return;
    e.preventDefault();
    const sideways = e.shiftKey && !e.deltaX;
    view.x -= (sideways ? e.deltaY : e.deltaX) * unit;
    view.y -= (sideways ? 0 : e.deltaY) * unit;
    applyView();
}, { passive: false });
viewport.addEventListener('scroll', () => {
    if (!viewport.scrollLeft && !viewport.scrollTop) return;
    view.x -= viewport.scrollLeft; view.y -= viewport.scrollTop;
    viewport.scrollLeft = viewport.scrollTop = 0;
    applyView();
});
addEventListener('resize', () => { sizeBoard(); applyView(); });

const guideX = $('.guide-x'), guideY = $('.guide-y'), SNAP = 8;
blocks.addEventListener('pointerdown', e => {
    const handle = e.target.closest('.handle');
    if (!handle || e.button !== 0) return;
    const el = handle.closest('.node'), card = cardOfEl(el);
    const sx = e.clientX, sy = e.clientY, fx = el.offsetLeft, fy = el.offsetTop;
    let moved = false;
    const others = $$('.node', blocks).filter(n => n !== el).map(n => ({ xs: [n.offsetLeft, n.offsetLeft + n.offsetWidth], ys: [n.offsetTop, n.offsetTop + n.offsetHeight] }));
    const move = ev => {
        if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 4) return;
        moved = true;
        el.classList.add('dragging');
        let x = Math.max(0, fx + (ev.clientX - sx) / view.zoom), y = Math.max(0, fy + (ev.clientY - sy) / view.zoom);
        guideX.classList.remove('show'); guideY.classList.remove('show');
        if (!ev.altKey) {
            const near = (mine, theirs) => {
                let best = null;
                for (const m of mine) for (const t of theirs) { const d = t - m; if (Math.abs(d) * view.zoom <= SNAP && (!best || Math.abs(d) < Math.abs(best.d))) best = { d, at: t }; }
                return best;
            };
            const bx = near([x, x + el.offsetWidth], others.flatMap(o => o.xs)), by = near([y, y + el.offsetHeight], others.flatMap(o => o.ys));
            const b = board.getBoundingClientRect();
            if (bx) { x += bx.d; guideX.style.left = `${b.left + bx.at * view.zoom}px`; guideX.classList.add('show'); }
            if (by) { y += by.d; guideY.style.top = `${b.top + by.at * view.zoom}px`; guideY.classList.add('show'); }
        }
        el.style.left = `${Math.round(x)}px`;
        el.style.top = `${Math.round(y)}px`;
        drawWires();
    };
    const up = () => {
        removeEventListener('pointermove', move);
        removeEventListener('pointerup', up);
        el.classList.remove('dragging');
        guideX.classList.remove('show'); guideY.classList.remove('show');
        if (!moved) return;
        const [, , w, h] = layoutOf(card);
        card.layout = [el.offsetLeft, el.offsetTop, w || Math.round(el.offsetWidth), h].join(',');
        sizeBoard();
        applyView();
        persist();
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
});
blocks.addEventListener('dblclick', e => {
    const handle = e.target.closest('.handle');
    if (!handle) return;
    const el = handle.closest('.node'), card = cardOfEl(el);
    el.style.width = `${defaultWidth()}px`;
    el.style.height = '';
    card.layout = [el.offsetLeft, el.offsetTop, defaultWidth(), ''].join(',');
    persist();
    drawWires();
});

// ---- links ----
const wires = $('#wires'), wiresBack = $('#wires-back'), labels = $('#wire-labels'), pulses = $('#wires-pulse');
const SVG = 'http://www.w3.org/2000/svg';
const ranLinks = new Map();
let waitingLink = null;
function center(el) { const r = el.getBoundingClientRect(); return toBoard(r.left + r.width / 2, r.top + r.height / 2); }
function curve(a, b) { const bend = Math.max(40, Math.abs(b.y - a.y) / 2); return `M${a.x},${a.y} C${a.x},${a.y + bend} ${b.x},${b.y - bend} ${b.x},${b.y}`; }
function path(d, cls, layer = wires) {
    const p = document.createElementNS(SVG, 'path');
    p.setAttribute('d', d);
    if (cls) p.setAttribute('class', cls);
    layer.appendChild(p);
    return p;
}
let wiresQueued = false;
function drawWires() {
    if (wiresQueued) return;
    wiresQueued = true;
    requestAnimationFrame(() => { wiresQueued = false; redrawWires(); });
}
function redrawWires() {
    wires.replaceChildren();
    wiresBack.replaceChildren();
    labels.replaceChildren();
    $$('.port', blocks).forEach(p => p.classList.remove('linked'));
    for (const link of session.links) {
        const from = nodeEl(link.from), to = nodeEl(link.to);
        if (!from || !to) continue;
        const out = $('.port-out', from), into = $('.port-in', to);
        out.classList.add('linked');
        into.classList.add('linked');
        const a = center(out), b = center(into), d = curve(a, b);
        const hit = path(d, 'hit', wiresBack);
        hit.addEventListener('pointerdown', ev => { if (ev.button !== 0) return; ev.preventDefault(); ev.stopPropagation(); editLink(link, ev); });
        hit.appendChild(document.createElementNS(SVG, 'title')).textContent = 'Click to add a condition or unlink';
        const key = `${link.from}>${link.to}`, code = String(link.when || '').trim();
        const wire = path(d, `from-http ${code ? 'when' : ''} ${link.stop ? 'stop' : ''}`.replace(/\s+/g, ' ').trim(), wiresBack);
        wire.dataset.link = key;
        if (ranLinks.has(key)) wire.classList.add(ranLinks.get(key));
        if (waitingLink === key) wire.classList.add('waiting');
        if (code || link.stop) {
            const label = Object.assign(document.createElement('div'), { className: `wire-label${link.stop ? ' stop' : ''}`,
                textContent: (link.stop ? '⏸ ' : '') + (code ? `if ${code}` : 'stop'),
                title: `${link.stop ? 'Manual stop: the run waits here until you press Continue.\n' : ''}${code ? `Runs only if ${code}` : ''} (click to edit)` });
            label.style.left = `${(a.x + b.x) / 2}px`;
            label.style.top = `${(a.y + b.y) / 2}px`;
            label.addEventListener('pointerdown', ev => { if (ev.button !== 0) return; ev.preventDefault(); ev.stopPropagation(); editLink(link, ev); });
            labels.appendChild(label);
        }
    }
}
const loops = (from, to) => {
    const seen = new Set(), todo = [to];
    while (todo.length) {
        const n = todo.pop();
        if (n === from) return true;
        if (seen.has(n)) continue;
        seen.add(n);
        session.links.filter(l => l.from === n).forEach(l => todo.push(l.to));
    }
    return false;
};
document.addEventListener('pointerdown', e => {
    const port = e.target.closest('.port-out');
    if (!port || e.button !== 0) return;
    e.preventDefault();
    const from = port.closest('.node'), fromId = from.dataset.node;
    const start = center(port), temp = path(curve(start, start), 'temp');
    let target = null;
    const move = ev => {
        temp.setAttribute('d', curve(start, toBoard(ev.clientX, ev.clientY)));
        const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.node');
        const id = over?.dataset.node;
        const ok = over && over !== from && !session.links.some(l => l.from === fromId && l.to === id) && !loops(fromId, id) ? over : null;
        if (ok !== target) { target?.classList.remove('drop-target'); ok?.classList.add('drop-target'); target = ok; }
    };
    const up = () => {
        removeEventListener('pointermove', move);
        removeEventListener('pointerup', up);
        temp.remove();
        target?.classList.remove('drop-target');
        if (target) { session.links.push({ from: fromId, to: target.dataset.node }); persist(); drawWires(); }
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
});
blocks.addEventListener('click', e => {
    const port = e.target.closest('.port-in');
    if (!port) return;
    const id = port.closest('.node').dataset.node;
    session.links = session.links.filter(l => l.to !== id);
    persist();
    drawWires();
});

function knownVariables() {
    const names = new Set(['ok', 'status', ...Object.keys(session.variables), ...Object.keys(variables)]);
    for (const card of session.cards) {
        for (const p of [card.extractor, ...card.extracts.map(x => x.path)]) {
            const t = String(p || '').trim();
            if (!t) continue;
            const alias = /^\s*([A-Za-z_][\w-]*)\s*=/.exec(t);
            const last = t.replace(/\[(\d+)\]/g, '.$1').split('.').filter(s => s && !/^\d+$/.test(s)).pop();
            if (alias || last) names.add(alias ? alias[1] : last);
        }
        for (const code of [card.before, card.after]) for (const m of String(code || '').matchAll(/set\(\s*["'](\w+)["']/g)) names.add(m[1]);
    }
    return [...names].sort();
}

function editLink(link, ev) {
    $('.wire-edit')?.remove();
    const el = (tag, props = {}) => Object.assign(document.createElement(tag), props);
    const box = el('div', { className: 'wire-edit' });
    let mode = link.when ? 'if' : 'always';
    const title = el('span', { textContent: `${link.from} → ${link.to}` });
    const modes = el('div', { className: 'modes' });
    const buttons = {};
    for (const [value, label, tip] of [['always', 'always', 'The next card always runs'], ['if', 'if (variables)', 'Only when a condition on the variables holds']]) {
        const b = el('button', { type: 'button', textContent: label, title: tip });
        b.addEventListener('click', () => { mode = value; show(); });
        buttons[value] = b;
        modes.append(b);
    }
    const ifPart = el('div');
    const cond = el('textarea', { value: link.when || '', spellcheck: false, placeholder: 'ok && exists processingId   ·   status == 201   ·   state == "done"' });
    const chips = el('div', { className: 'vars', title: 'Click to put it in the condition' });
    knownVariables().forEach(name => {
        const chip = el('button', { type: 'button', textContent: name });
        chip.addEventListener('click', () => { cond.setRangeText(name, cond.selectionStart, cond.selectionEnd, 'end'); cond.focus(); });
        chips.append(chip);
    });
    ifPart.append(cond, chips);
    const foot = el('div', { className: 'foot' });
    const stopBox = el('label', { className: 'stop-box', title: 'Manual stop: the run waits here until you press Continue' });
    const stopCheck = el('input', { type: 'checkbox', checked: !!link.stop });
    stopBox.append(stopCheck, document.createTextNode(' ⏸ stop here'));
    const remove = el('button', { type: 'button', textContent: 'Unlink' });
    const save = el('button', { type: 'button', className: 'save', textContent: 'Save' });
    foot.append(stopBox, remove, save);
    box.append(title, modes, ifPart, foot);
    const show = () => {
        Object.entries(buttons).forEach(([v, b]) => b.classList.toggle('on', v === mode));
        ifPart.hidden = mode !== 'if';
        (mode === 'if' ? cond : save).focus();
    };
    const close = () => { box.remove(); removeEventListener('pointerdown', outside, true); drawWires(); };
    const commit = () => {
        const text = mode === 'if' ? cond.value.trim() : '';
        if (text) link.when = text; else delete link.when;
        if (stopCheck.checked) link.stop = true; else delete link.stop;
        persist();
        close();
    };
    const outside = e => { if (!box.contains(e.target)) commit(); };
    save.addEventListener('click', commit);
    remove.addEventListener('click', () => { session.links = session.links.filter(l => l !== link); persist(); close(); });
    box.addEventListener('keydown', e => {
        if (e.key === 'Escape') { e.preventDefault(); close(); }
        else if (e.key === 'Enter' && !(e.target.tagName === 'TEXTAREA' && e.shiftKey)) { e.preventDefault(); commit(); }
    });
    box.addEventListener('pointerdown', e => e.stopPropagation());
    document.body.appendChild(box);
    box.style.left = `${Math.max(8, Math.min(ev.clientX, innerWidth - box.offsetWidth - 8))}px`;
    box.style.top = `${Math.max(8, Math.min(ev.clientY, innerHeight - box.offsetHeight - 8))}px`;
    show();
    setTimeout(() => addEventListener('pointerdown', outside, true));
}

// ---- runs ----
function pulse(from, to, skipped, kind = '') {
    const key = `${from}>${to}`;
    if (kind !== 'agent') ranLinks.set(key, skipped ? 'skipped' : 'ran');
    const wire = wiresBack.querySelector(`path[data-link="${CSS.escape(key)}"]`);
    if (!wire) return 0;
    if (kind !== 'agent') wire.classList.add(skipped ? 'skipped' : 'ran');
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return 0;
    const len = wire.getTotalLength(), seg = Math.max(24, Math.min(80, len * 0.3));
    const light = path(wire.getAttribute('d'), skipped ? 'skip' : kind, pulses);
    if (!skipped) light.style.setProperty('--glow', kind === 'agent' ? 'var(--yellow)' : getComputedStyle(wire).stroke);
    light.style.strokeDasharray = `${seg} ${len + seg}`;
    const duration = Math.min(1500, 500 + len * 0.7);
    const anim = light.animate([{ strokeDashoffset: seg }, { strokeDashoffset: -len }], { duration, easing: 'cubic-bezier(.45,0,.25,1)', iterations: kind === 'agent' ? 2 : 1 });
    anim.onfinish = anim.oncancel = () => light.remove();
    return duration;
}
function waitAtStop(from, to) {
    return new Promise(resolveGo => {
        hideStop();
        waitingLink = `${from}>${to}`;
        const wire = wiresBack.querySelector(`path[data-link="${CSS.escape(waitingLink)}"]`);
        wire?.classList.add('waiting');
        const at = wire ? wire.getPointAtLength(wire.getTotalLength() / 2) : null;
        const box = Object.assign(document.createElement('div'), { className: 'stop-controls' });
        const go = Object.assign(document.createElement('button'), { type: 'button', className: 'go', textContent: 'Continue' });
        const halt = Object.assign(document.createElement('button'), { type: 'button', className: 'halt', textContent: 'Stop' });
        const timer = setTimeout(() => answer(false), 30 * 60_000);
        const answer = yes => { clearTimeout(timer); hideStop(); resolveGo(yes); };
        go.addEventListener('click', () => answer(true));
        halt.addEventListener('click', () => answer(false));
        box.append(Object.assign(document.createElement('span'), { textContent: `⏸ before ${to}` }), go, halt);
        if (at) { box.style.left = `${at.x}px`; box.style.top = `${at.y}px`; board.appendChild(box); }
        else { box.style.position = 'fixed'; box.style.left = '50%'; box.style.top = '80px'; document.body.appendChild(box); }
        go.focus({ preventScroll: true });
    });
}
function hideStop() {
    $$('.stop-controls').forEach(b => b.remove());
    $$('path.waiting', wiresBack).forEach(p => p.classList.remove('waiting'));
    waitingLink = null;
}

let currentRun = null;
async function startRun(starts, button) {
    await saveNow();
    button?.classList.add('busy');
    if (button) button.disabled = true;
    ranLinks.clear();
    $$('path.ran, path.skipped', wiresBack).forEach(p => p.classList.remove('ran', 'skipped'));
    const pause = ms => new Promise(r => setTimeout(r, ms));
    let playing = Promise.resolve();
    const runVars = { ...session.variables, ...variables };
    const runner = new Runner(session, graph, runVars, {
        start: id => nodeEl(id)?.classList.add('running'),
        progress: id => { const el = nodeEl(id), card = byId(id); if (el && card) renderResults(el, card); },
        done: id => {
            const el = nodeEl(id), card = byId(id);
            if (!el || !card) return;
            card._sel = 0;
            renderResults(el, card);
            el.classList.remove('running', 'just-done');
            void el.offsetWidth;
            el.classList.add('just-done');
        },
        link: (from, to, skipped) => { playing = playing.then(() => pause(pulse(from, to, skipped) * 0.3)); },
        waitForGo: (from, to) => waitAtStop(from, to),
    });
    currentRun = runner;
    $('.run-stop').hidden = false;
    try {
        for (const s of starts) await runner.runChain(s);
        await playing;
        for (const [k, v] of Object.entries(runVars)) if (session.variables[k] !== v) variables[k] = v;
        store.set(varsKey(), variables);
        const steps = runner.run.steps, failed = steps.filter(s => !s.ok).length;
        showToast(`${runner.run.id}: ${steps.length} card(s), ${failed ? `${failed} failed` : 'all passed'}${runner.stopped ? ' (stopped)' : ''}`);
        logActivity(failed ? 'fail' : 'pass', `run ${runner.run.id}: ${steps.length - failed}/${steps.length} passed`, 'you');
        saveRun(runner.run);
    } catch (e) {
        showToast(`Failed: ${e.message}`);
    } finally {
        currentRun = null;
        $('.run-stop').hidden = true;
        $$('.node.running').forEach(n => n.classList.remove('running'));
        hideStop();
        button?.classList.remove('busy');
        if (button) button.disabled = false;
    }
}
// Inside Jira: the issue's checks and last run as a Confluence page, with the files attached (forge/src/index.js)
$('.publish-btn').addEventListener('click', async e => {
    const button = e.currentTarget;
    if (folder?.kind !== 'issue') return;
    button.disabled = true;
    try {
        if (dirty()) await saveNow();
        const r = await folder.bridge.invoke('publish');
        if (r?.error) throw new Error(r.error);
        showToast(`${r.created ? 'Published' : 'Updated'} "${r.title}" in Confluence: ${r.url}${r.failed?.length ? ` (couldn't attach: ${r.failed.join('; ')})` : ''}`);
        logActivity('session', `published to Confluence: ${r.url}`);
    } catch (err) {
        showToast(`Couldn't publish to Confluence: ${err.message}`);
    } finally {
        button.disabled = false;
    }
});
$('.run-stop').addEventListener('click', () => { if (currentRun) { currentRun.stopped = true; hideStop(); } });

// What the last run gave: in this browser, and next to the session as "<name>.run.json" for agents to read
function saveRun(run) {
    const cards = Object.fromEntries(session.cards.map(c => [c.id, {
        ok: c.ok, output: c.output, extractorOutput: c.extractorOutput, env: c.env,
        results: (c.results || []).map(r => ({ env: r.env, variant: r.variant, variantVars: r.variantVars, url: r.url, status: r.status, ms: r.ms, pass: r.pass,
                                              error: r.error, asserts: r.asserts.map(a => ({ path: a.path, op: a.op, expected: a.expected, actual: a.actual, pass: a.pass })),
                                              body: String(r.body || '').slice(0, 20000), json: String(r.body || '').length <= 20000 ? r.json : null,
                                              headers: r.headers, output: String(r.output || '').slice(0, 20000) })),
    }]));
    const record = { session: fileName, run: run.id, at: new Date().toISOString(), env: session.env, passed: run.steps.every(s => s.ok), steps: run.steps, cards };
    store.set(`fe:run:${varsKey()}`, record);
    if (folder && fileName && !readOnly) folder.write(fileName.replace(/\.json$/, '.run.json'), `${JSON.stringify(record, null, 2)}\n`).catch(() => {});
}
function restoreRun() {
    const record = store.get(`fe:run:${varsKey()}`, null);
    if (!record) return;
    for (const card of session.cards) {
        const r = record.cards?.[card.id];
        if (!r) continue;
        Object.assign(card, { ok: r.ok, output: r.output, extractorOutput: r.extractorOutput, env: r.env, results: r.results || [] });
    }
}

// ---- top bar ----
function renderEnvSelect() {
    const select = $('.env-select');
    select.innerHTML = envNames(graph).map(e => `<option value="${esc(e)}">${esc(envLabel(graph, e))}</option>`).join('');
    select.value = session.env;
}
$('.env-select').addEventListener('change', e => {
    session.env = e.target.value;
    $$('.node', blocks).forEach(el => renderWhere(el, cardOfEl(el)));
    persist();
});
$('.session-name').addEventListener('input', e => { session.name = e.target.value; persist(); });
$('.top').addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.add === 'http') addCard();
    if (b.classList.contains('run-flow')) {
        const starts = firstCards(session);
        if (!starts.length) showToast(session.cards.length ? 'Nothing to run: every card has a link into it' : 'No cards yet: + HTTP');
        else startRun(starts, b);
    }
    if (b.classList.contains('graph-btn')) showGraph();
});

// ---- side panel: environments, apps and routes, auth, activity ----
function renderGraphPanel() {
    const box = $('#project');
    const apps = graph.apps;
    box.innerHTML = `
        <summary>${esc(graph.name || 'Knowledge graph')} <span class="muted">· ${apps.length} app(s) · ${esc(session.graph || 'graph.json')}</span></summary>
        ${apps.length ? '' : `<p class="muted">No knowledge graph yet: put a <b>graph.json</b> next to the sessions (see AGENTS.md), or name one in the session's "graph". Until then, write full http:// urls.</p>`}
        <div class="apps">${apps.map(app => `
            <details class="app">
                <summary><b>${esc(app.id)}</b> <span class="muted">${esc(app.name !== app.id ? app.name : '')}${app.aliases.length ? ` · ${esc(app.aliases.join(', '))}` : ''}</span></summary>
                <div class="app-envs">${envNames(graph).map(env => { let u; try { u = resolve(graph, `${app.id}/`, env).url; } catch (e) { u = '—'; } return `<div><span class="muted">${esc(envLabel(graph, env))}</span> ${esc(u)}</div>`; }).join('')}
                    ${app.auth ? `<div><span class="muted">auth</span> 🔑 ${esc(app.auth)}</div>` : ''}</div>
                <div class="routes">${app.routes.map((r, i) => `<button type="button" class="route" data-app="${esc(app.id)}" data-route="${i}" title="${esc(r.description || 'Add a card for it')}"><span class="m ${r.method}">${r.method}</span> ${esc(r.path)} <span class="muted">${esc(r.name)}</span></button>`).join('') || '<span class="muted">no routes yet</span>'}</div>
                <button type="button" class="openapi" data-app="${esc(app.id)}" title="Read the app's routes from its running service (${esc(app.openapi || '/v3/api-docs')}) on the session's environment">routes from OpenAPI</button>
            </details>`).join('')}</div>`;
    box.insertAdjacentHTML('beforeend', `<div class="graph-confluence jira-only">
        <div class="source muted">Knowledge store: …</div>
        <div class="row store-buttons"></div></div>`);
    renderGraphSource();
    renderAuthPanel(); renderAddresses();
}
// The project's knowledge store (a Confluence page of keys and values) under the graph (inside Jira). Asked at most
// once a minute unless forced: every ask is a Confluence call, and it rebuilds the graph when the page changed
let storeSeen = 0, storeView = null;
async function renderGraphSource(force = false) {
    const line = $('#project .graph-confluence .source');
    const row = $('#project .graph-confluence .store-buttons');
    if (!line || folder?.kind !== 'issue') return;
    const show = v => { line.innerHTML = v.line; row.innerHTML = v.buttons; };
    if (!force && storeView && Date.now() - storeSeen < 60000) { show(storeView); return; }
    try {
        const s = await folder.bridge.invoke('storeInfo');
        if (s?.error) storeView = { line: `Knowledge store: ${esc(s.error)}`, buttons: '<button type="button" class="store-reload">&#10227; Try again</button>' };
        else if (!s.exists) storeView = { line: `No knowledge store yet (a Confluence page "${esc(s.title)}").`,
            buttons: '<button type="button" class="store-create" title="A Confluence page with this graph as Key | Value rows; the project reads it from then on">+ Create the knowledge store</button>' };
        else storeView = { line: `Knowledge store: <a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.title)}</a> <span class="muted">· ${esc(s.rows)} key(s) · ${esc(s.sessions.length)} shared session(s) · version ${esc(s.version)}</span>`,
            buttons: '<button type="button" class="store-reload" title="Read the page again (after editing it in Confluence)">&#10227; Reload from the store</button>'
                + '<button type="button" class="store-save" title="Write this graph\'s apps, environments, auth and routes to the page (sessions and templates on it stay)">&#8679; Save the graph to the store</button>' };
        storeSeen = Date.now();
        show(storeView);
    } catch (e) { line.textContent = `Knowledge store: ${e.message}`; }
}
$('#project').addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.closest('.graph-confluence')) { await graphConfluence(b); return; }
    const app = findApp(graph, b.dataset.app);
    if (b.classList.contains('route')) {
        const r = app.routes[+b.dataset.route];
        addCard({ method: r.method, url: `${app.id}${r.path}`, label: r.name, body: r.body != null ? pretty(JSON.stringify(r.body)) : '' });
    } else if (b.classList.contains('openapi')) {
        try {
            const r = await importOpenApi(graph, app, session.env);
            showToast(`${app.id}: ${r.found} route(s) in ${r.docs}, ${r.added} new`);
            await saveGraph();
            renderGraphPanel();
            renderRoutes();
        } catch (err) { showToast(`Couldn't read ${app.id}'s OpenAPI: ${err.message}`); }
    }
});
async function graphConfluence(b) {
    if (folder?.kind !== 'issue') return;
    b.disabled = true;
    try {
        if (b.classList.contains('store-create')) {
            const r = await folder.bridge.invoke('storeCreate');
            if (r?.error) throw new Error(r.error);
            showToast(`${r.created ? 'Created' : 'Found'} the knowledge store (${r.rows} key(s)): ${r.url}`);
            logActivity('graph', 'knowledge store created in Confluence');
        } else if (b.classList.contains('store-save')) {
            if (!b.dataset.sure && !await ask('Write this graph (apps, environments, auth, routes) to the knowledge store page? Shared sessions and templates on it stay.')) return;
            const r = await folder.bridge.invoke('storeSaveGraph');
            if (r?.error) throw new Error(r.error);
            showToast(`Saved ${r.rows} key(s) to the knowledge store: ${r.url}`);
            logActivity('graph', 'graph saved to the knowledge store');
        }
        // store-reload: storeInfo (below) reads the page and rebuilds the graph if it changed
        await renderGraphSource(true);
        await loadGraph();
        renderAll();
    } catch (err) {
        showToast(`Knowledge store: ${err.message}`);
    } finally {
        b.disabled = false;
    }
}

// The addresses typed here, added to the graph as an environment of their own (e.g. a developer's tunnels)
async function appendAddresses() {
    const typed = Object.entries(loadAddresses());
    if (!typed.length) { showToast('Type an address first (an app, an environment)'); return; }
    const raw = await ask('Name of the environment these addresses make (yours, e.g. local-teo):', { input: 'local-me' });
    if (raw == null) return;
    const name = raw.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    if (!name) return;
    if (graph.environments[name] && !await ask(`"${name}" is in the graph already: replace its addresses?`)) return;
    graph.environments[name] = { ...(graph.environments[name] || {}), label: graph.environments[name]?.label || name };
    // local first, so another environment's address for the same app wins only when there's no local one
    typed.sort(([a], [b]) => (a.endsWith('|local') ? 1 : 0) - (b.endsWith('|local') ? 1 : 0));
    let n = 0;
    for (const [key, url] of typed) {
        const [appId, env] = key.split('|');
        const app = graph.apps.find(a => a.id === appId);
        if (!app) continue;
        app.env = app.env || {};
        app.env[name] = { ...(app.env[env] || {}), baseUrl: url };
        n++;
    }
    await saveGraph();
    renderAll();
    logActivity('graph', `environment ${name} added: ${n} app address(es)`);
    if (folder?.kind === 'issue' && await ask(`Environment "${name}" added to the project's graph (${n} app(s)). Save it to the knowledge store in Confluence now?`)) {
        const b = Object.assign(document.createElement('button'), { className: 'store-save' });
        b.dataset.sure = '1';
        await graphConfluence(b);
    } else showToast(`Environment "${name}" added to the graph (${n} app(s)): pick it in "env", or tick it on a card`);
}

async function saveGraph() {
    const path = session.graph || 'graph.json';
    const raw = { ...graph, apps: graph.apps };
    store.set(`fe:graph:${path}`, raw);
    if (folder && !/^https?:/.test(path)) {
        try { graphMtime = await folder.write(path, `${JSON.stringify(raw, null, 2)}\n`); } catch (e) { showToast(`Couldn't save ${path}: ${e.message}`); }
    }
}
function renderRoutes() {
    $('#routes').innerHTML = routeList(graph).map(r => `<option value="${esc(r.uri)}">${esc(`${r.route.method} ${r.route.name || ''}`)}</option>`).join('')
        + graph.apps.map(a => `<option value="${esc(a.id)}/">${esc(a.name)}</option>`).join('');
}

// Secrets (client secrets, passwords, tokens) are typed here, per auth and environment, and stay in this browser
const AUTH_FIELDS = { oauth2: ['tokenUrl', 'clientId', 'clientSecret', 'scope', 'username', 'password'], bearer: ['token'], basic: ['username', 'password'], header: ['name', 'value'] };
const SECRET = /secret|password|token|value/i;
// The apps' addresses in this browser (over the graph's): inside Jira, a local service's tunnel
function renderAddresses() {
    const box = $('#addresses');
    const typed = loadAddresses();
    const inJira = document.documentElement.classList.contains('forge');
    box.innerHTML = `<summary>Addresses <span class="muted">· in this browser, over the graph's</span></summary>
        ${inJira ? '<p class="muted">Inside Jira the panel can\'t call localhost: run <code>cloudflared tunnel --url http://localhost:PORT</code> per service and paste its https address for Local.</p>' : ''}
        ${graph.apps.map(app => `<fieldset><legend>${esc(app.name || app.id)}</legend>${envNames(graph).map(env => {
            const fromGraph = app.env?.[env]?.baseUrl || (graph.environments[env]?.gateway ? `${graph.environments[env].gateway.replace(/\/+$/, '')}${app.prefix ?? `/${app.id}`}` : '');
            return `<label><span>${esc(envLabel(graph, env))}</span><input data-address="${esc(app.id)}|${esc(env)}" value="${esc(typed[`${app.id}|${env}`] || '')}" placeholder="${esc(fromGraph)}"></label>`;
        }).join('')}</fieldset>`).join('')}
        <button type="button" class="append-env" title="Add these addresses to the project's graph as an environment of their own, which others can use (and, inside Jira, publish to Confluence)">+ Append as an environment&hellip;</button>`;
}
$('#addresses').addEventListener('click', e => { if (e.target.closest('.append-env')) appendAddresses(); });
$('#addresses').addEventListener('change', e => {
    const key = e.target.dataset.address;
    if (!key) return;
    const a = loadAddresses();
    const value = e.target.value.trim().replace(/\/+$/, '');
    if (value) a[key] = value; else delete a[key];
    saveAddresses(a);
    renderAll();
});

function renderAuthPanel() {
    const box = $('#auth');
    const ids = Object.keys(graph.auth);
    const secrets = loadSecrets();
    box.hidden = !ids.length;
    box.innerHTML = `<summary>Auth <span class="muted">· typed values stay in this browser</span></summary>${ids.map(id => {
        const a = graph.auth[id], type = a.type || 'oauth2';
        return `<fieldset><legend>🔑 ${esc(id)} · ${esc(type)}${type === 'oauth2' ? ` · ${esc(a.grant || 'client_credentials')}` : ''}</legend>${envNames(graph).map(env => `
            <div class="auth-env"><span class="muted">${esc(envLabel(graph, env))}</span>${(AUTH_FIELDS[type] || []).map(f => {
                const fromGraph = a.env?.[env]?.[f] ?? '';
                const typed = secrets[id]?.[env]?.[f] ?? '';
                return `<label><span>${esc(f)}</span><input data-auth="${esc(id)}" data-env="${esc(env)}" data-k="${esc(f)}" ${SECRET.test(f) ? 'type="password"' : ''}
                    value="${esc(typed)}" placeholder="${esc(fromGraph ? (SECRET.test(f) ? '(from the graph)' : fromGraph) : '')}"></label>`;
            }).join('')}</div>`).join('')}</fieldset>`;
    }).join('')}`;
}
$('#auth').addEventListener('input', e => {
    const t = e.target;
    if (!t.dataset.auth) return;
    const s = loadSecrets();
    ((s[t.dataset.auth] ||= {})[t.dataset.env] ||= {})[t.dataset.k] = t.value;
    saveSecrets(s);
    forgetTokens();
});

function renderActivity() {
    const box = $('#activity .feed');
    if (!box) return;
    const ago = t => { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : new Date(t).toLocaleTimeString(); };
    box.innerHTML = activity.length ? activity.slice(0, 80).map(a => `<div class="act ${esc(a.kind)}" data-id="${esc(a.kind === 'link' || a.kind === 'unlink' ? '' : a.text.split(' ')[1] || '')}">
        <span class="when">${ago(a.at)}</span>${a.who ? `<span class="who">${esc(a.who)}</span>` : ''}<span class="what">${esc(a.text)}</span></div>`).join('')
        : '<p class="muted">Changes to the session file (by agents or anyone) show up here as they happen.</p>';
    $('#activity summary .count').textContent = activity.length ? `· ${activity.length}` : '';
}
setInterval(renderActivity, 10_000);
$('#activity').addEventListener('click', e => {
    const card = byId(e.target.closest('.act')?.dataset.id);
    const el = card && nodeEl(card.id);
    if (!el) return;
    view.x = visibleWidth() / 2 - (el.offsetLeft + el.offsetWidth / 2) * view.zoom;
    view.y = viewport.clientHeight / 2 - (el.offsetTop + 200) * view.zoom;
    applyView();
    el.classList.remove('agent-edit'); void el.offsetWidth; el.classList.add('agent-edit');
});

// ---- the knowledge graph, drawn: apps, who calls whom, and the ones this session uses ----
const graphDialog = $('.graph-dialog');
$('.close', graphDialog).addEventListener('click', () => graphDialog.close());
graphDialog.addEventListener('click', e => { if (e.target === graphDialog) graphDialog.close(); });
function showGraph() {
    const apps = graph.apps, body = $('.body', graphDialog);
    if (!apps.length) { body.innerHTML = '<p class="muted">No apps in the knowledge graph yet.</p>'; graphDialog.showModal(); return; }
    const used = new Map();
    for (const card of session.cards) {
        try { const w = resolve(graph, card.url, card.envs[0] || session.env, card.method); if (w.app) used.set(w.app.id, (used.get(w.app.id) || 0) + 1); } catch {}
    }
    const W = 900, H = 560, cx = W / 2, cy = H / 2, R = Math.min(W, H) / 2 - 90;
    const pos = Object.fromEntries(apps.map((a, i) => [a.id, { x: cx + R * Math.cos((2 * Math.PI * i) / apps.length - Math.PI / 2), y: cy + R * Math.sin((2 * Math.PI * i) / apps.length - Math.PI / 2) }]));
    // edges to things that aren't apps (a topic, a database): their own small nodes, outside the circle
    const extras = [...new Set(graph.edges.flatMap(e => [e.from, e.to]).filter(n => !pos[n]))];
    extras.forEach((n, i) => { pos[n] = { x: 60 + (i * (W - 120)) / Math.max(1, extras.length - 1 || 1), y: H - 30 }; });
    const edges = graph.edges.map(e => {
        const a = pos[e.from], b = pos[e.to];
        if (!a || !b) return '';
        const mx = (a.x + b.x) / 2 + (b.y - a.y) * 0.15, my = (a.y + b.y) / 2 - (b.x - a.x) * 0.15;
        return `<path class="edge" d="M${a.x},${a.y} Q${mx},${my} ${b.x},${b.y}" marker-end="url(#arrow)"><title>${esc(`${e.from} → ${e.to}${e.label ? `: ${e.label}` : ''}`)}</title></path>
            ${e.label ? `<text class="elabel" x="${mx}" y="${my}">${esc(e.label)}</text>` : ''}`;
    }).join('');
    const nodes = apps.map(a => {
        const p = pos[a.id], n = used.get(a.id) || 0;
        const env = envNames(graph).map(x => { try { return `${envLabel(graph, x)}: ${resolve(graph, `${a.id}/`, x).url}`; } catch { return `${envLabel(graph, x)}: —`; } }).join('\n');
        return `<g class="gnode${n ? ' used' : ''}" transform="translate(${p.x},${p.y})"><title>${esc(`${a.name}\n${env}${a.auth ? `\nauth: ${a.auth}` : ''}\n${a.routes.length} route(s)`)}</title>
            <circle r="${34 + Math.min(16, a.routes.length * 2)}"/><text class="name" y="-2">${esc(a.id)}</text>
            <text class="sub" y="14">${a.routes.length} route(s)${n ? ` · ${n} card(s)` : ''}</text></g>`;
    }).join('') + extras.map(n => `<g class="gnode extra" transform="translate(${pos[n].x},${pos[n].y})"><rect x="-60" y="-14" width="120" height="28" rx="6"/><text class="sub" y="4">${esc(n)}</text></g>`).join('');
    body.innerHTML = `<svg class="kgraph" viewBox="0 0 ${W} ${H}"><defs><marker id="arrow" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#7a8090"/></marker></defs>${edges}${nodes}</svg>
        <p class="muted">${apps.length} app(s), ${graph.edges.length} connection(s), environments: ${envNames(graph).map(e => esc(envLabel(graph, e))).join(', ')}. Highlighted: the apps this session calls.</p>`;
    $('.title', graphDialog).textContent = `Knowledge graph · ${graph.name || session.graph}`;
    graphDialog.showModal();
}

// ---- files: the folder, its sessions, new / save as / load / download ----
const filesMenu = $('.session-menu');
function renderFolderLabel() {
    $('.folder-name').textContent = folder ? folder.label : 'no folder: a scratch session in this browser';
}
async function renderFilesMenu() {
    renderFolderLabel();
    $('[data-action="pick"]', filesMenu).hidden = !canPick();
    $('[data-action="served"]', filesMenu).hidden = !servedAvailable;
    const list = $('.session-list', filesMenu);
    if (!folder) { list.innerHTML = '<div class="empty">Open a folder to see its sessions</div>'; return; }
    try {
        const files = await folder.list();
        list.innerHTML = files.map(f => {
            const isGraph = /graph/i.test(f.name);
            return `<div class="row"><button type="button" class="menu-item${f.name === fileName ? ' current' : ''}" data-open="${esc(f.name)}" ${isGraph ? 'disabled title="The knowledge graph"' : ''}>
                <span class="name">${isGraph ? '◈ ' : ''}${esc(f.name)}</span><span class="when">${esc(new Date(f.mtime).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))}</span></button>
                ${isGraph ? '' : `<a class="del" href="?session=${encodeURIComponent(f.name)}" target="_blank" title="Open in a new tab">↗</a>`}</div>`;
        }).join('') + '<div class="empty">No session files in this folder yet</div>';
    } catch (e) {
        list.innerHTML = `<div class="empty">Can't list it: ${esc(e.message)}</div>`;
    }
}
function toggleFiles(open = filesMenu.hidden) {
    filesMenu.hidden = !open;
    if (open) renderFilesMenu();
}
document.addEventListener('pointerdown', e => { if (!filesMenu.hidden && !e.target.closest('.session-menu, .pin.sessions')) toggleFiles(false); }, true);
addEventListener('keydown', e => { if (e.key === 'Escape' && !filesMenu.hidden) toggleFiles(false); });

const askName = async (text, value) => {
    const name = await ask(text, { input: value });
    if (name == null) return null;
    const clean = name.trim().replace(/\.json$/i, '').replace(/[^\w .-]/g, '_');
    return clean ? `${clean}.json` : null;
};
filesMenu.addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (!b) return;
    try {
        if (b.dataset.open) { toggleFiles(false); await openSession(b.dataset.open); }
        else if (b.dataset.action === 'pick') { toggleFiles(false); await openFolder(await pickFolder()); }
        else if (b.dataset.action === 'served') { toggleFiles(false); await openFolder(await servedFolder()); }
        else if (b.dataset.action === 'new') {
            if (!folder) { showToast('Open a folder first'); return; }
            const name = await askName('New session (a file in the folder):', 'acceptance');
            if (!name) return;
            if (await folder.exists(name)) { showToast(`${name} is there already`); return; }
            const fresh = newSession(name.replace(/\.json$/, ''));
            fresh.graph = session.graph || 'graph.json';
            fresh.env = session.env;
            await folder.write(name, writeSession(fresh));
            toggleFiles(false);
            await openSession(name);
        } else if (b.dataset.action === 'save-as') {
            if (!folder) { showToast('Open a folder first'); return; }
            const name = await askName('Save this session as:', `${(fileName || 'session').replace(/\.json$/, '')} copy`);
            if (!name) return;
            await folder.write(name, writeSession(session));
            toggleFiles(false);
            await openSession(name);
        } else if (b.dataset.action === 'download') {
            const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([writeSession(session)], { type: 'application/json' })), download: fileName || 'session.json' });
            document.body.append(a); a.click(); a.remove();
        } else if (b.dataset.action === 'load-file') $('#session-file').click();
        else if (b.dataset.action === 'template-save' && folder?.kind === 'issue') {
            if (!await ask(`New tickets in this project will start with these ${session.cards.length} check(s) (a copy each, named after the ticket). Go on?`)) return;
            const r = await folder.bridge.invoke('saveTemplate', { text: writeSession(session) });
            if (r?.error) throw new Error(r.error);
            toggleFiles(false);
            showToast(`Template saved: new ${r.types.join(', ')} tickets start with these checks`);
        } else if (b.dataset.action === 'store-share' && folder?.kind === 'issue') {
            toggleFiles(false);
            if (!session.cards.length) { showToast('No checks to share yet'); return; }
            const name = await ask('Share these checks to the knowledge store as (a short name, e.g. checkout flow):', { input: session.name || folder.label || '' });
            if (!name || !name.trim()) return;
            showToast('Sharing to the knowledge store…');
            const r = await folder.bridge.invoke('storeShare', { name: name.trim() });
            if (r?.error) throw new Error(r.error);
            showToast(`${r.created ? 'Shared' : 'Updated'} ${r.key} (${r.checks} check(s)): ${r.url}`);
            logActivity('session', `shared to the knowledge store as ${r.key}`);
            storeSeen = 0;
        } else if (b.dataset.action === 'store-open' && folder?.kind === 'issue') {
            toggleFiles(false);
            const s = await folder.bridge.invoke('storeInfo');
            if (s?.error) throw new Error(s.error);
            if (!s.exists) { showToast('No knowledge store yet: ☰ → Create the knowledge store'); return; }
            if (!s.sessions.length) { showToast('No shared sessions yet: Files → Share to the knowledge store'); return; }
            const key = await ask(`Open which shared session? It replaces this issue's ${session.cards.length} check(s).`,
                { choices: s.sessions.map(x => ({ label: x.key, note: x.note, value: x.key })) });
            if (!key) return;
            const r = await folder.bridge.invoke('storeOpen', { key });
            if (r?.error) throw new Error(r.error);
            await openSession('session.json');
            showToast(`Opened ${r.key}: ${r.checks} check(s)`);
            logActivity('session', `opened ${r.key} from the knowledge store`);
        } else if (b.dataset.action === 'template-clear' && folder?.kind === 'issue') {
            await folder.bridge.invoke('clearTemplate');
            toggleFiles(false);
            showToast('No template: new tickets start with no checks');
        }
    } catch (err) {
        showToast(`Failed: ${err.message}`);
    }
});
$('#session-file').addEventListener('change', async e => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    toggleFiles(false);
    try {
        const text = await file.text();
        const parsed = readSession(text);
        if (!folder) { session = parsed.session; readOnly = false; renderAll(); fit(); persist(); return; }
        // On a Jira issue there's one session: the file replaces it
        const onIssue = folder.kind === 'issue';
        const name = onIssue ? 'session.json' : file.name.replace(/[^\w .-]/g, '_');
        if (onIssue && session.cards.length && !await ask(`Replace ${folder.label}'s ${session.cards.length} check(s) with ${file.name}?`)) return;
        if (!onIssue && await folder.exists(name) && !await ask(`${name} is in the folder already: overwrite it?`)) return;
        await folder.write(name, parsed.dropped ? writeSession(parsed.session) : text);
        await openSession(name);
    } catch (err) { showToast(`Couldn't load ${file.name}: ${err.message}`); }
});
$('.folder-reconnect').addEventListener('click', async () => {
    const r = await rememberedFolder();
    if (r && await grant(r.folder)) { $('.folder-reconnect').hidden = true; await openFolder(r.folder, params.get('session')); }
});

// ---- variables ----
const varsDialog = $('.vars-dialog');
$('.close', varsDialog).addEventListener('click', () => varsDialog.close());
varsDialog.addEventListener('click', e => { if (e.target === varsDialog) varsDialog.close(); });
function showVariables() {
    const body = $('.body', varsDialog);
    const inputs = Object.keys(session.variables).sort(), passed = Object.keys(variables).sort();
    body.innerHTML = `<h3>Inputs <span class="muted">· saved in the session, $(name) in any card</span></h3>
        <table>${inputs.map(n => `<tr><td>${esc(n)}</td><td><input data-input="${esc(n)}"></td><td><button type="button" data-del="${esc(n)}">&minus;</button></td></tr>`).join('')}</table>
        <div class="add-row"><input class="new-name" placeholder="name"><input class="new-value" placeholder="value"><button type="button" class="add-var">Add</button></div>
        <h3>Passed on by the runs <span class="muted">· in this browser; the next run starts from them</span></h3>
        <table>${passed.map(n => `<tr><td>${esc(n)}</td><td class="val">${esc(variables[n])}</td><td><button type="button" data-forget="${esc(n)}">&minus;</button></td></tr>`).join('') || '<tr><td class="muted">none yet</td></tr>'}</table>
        ${passed.length ? '<button type="button" class="clear">Forget them all</button>' : ''}`;
    $$('input[data-input]', body).forEach(i => { i.value = session.variables[i.dataset.input]; });
    if (!varsDialog.open) varsDialog.showModal();
}
varsDialog.addEventListener('input', e => { if (e.target.dataset.input) { session.variables[e.target.dataset.input] = e.target.value; persist(); } });
varsDialog.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.del) { delete session.variables[b.dataset.del]; persist(); showVariables(); }
    if (b.dataset.forget) { delete variables[b.dataset.forget]; store.set(varsKey(), variables); showVariables(); }
    if (b.classList.contains('clear')) { variables = {}; store.set(varsKey(), variables); showVariables(); }
    if (b.classList.contains('add-var')) {
        const name = $('.new-name', varsDialog).value.trim();
        if (!/^\w+$/.test(name)) { showToast('A name is letters, digits or underscores, as in $(name)'); return; }
        session.variables[name] = $('.new-value', varsDialog).value;
        persist();
        showVariables();
    }
});

$('.pins.left').addEventListener('click', e => {
    const a = e.target.closest('button')?.dataset.action;
    if (a === 'sessions') toggleFiles();
    if (a === 'variables') showVariables();
});
$('.aside-toggle').addEventListener('click', () => { document.body.classList.toggle('aside-closed'); store.set('fe:aside-closed', document.body.classList.contains('aside-closed')); sizeBoard(); applyView(); });
if (store.get('fe:aside-closed', false)) document.body.classList.add('aside-closed');

// ---- start: the folder served next to the page, or the one picked last time, or a scratch session ----
let servedAvailable = false;
(async function start() {
    const issue = await issueFolder();
    if (issue?.error) {
        // Inside Jira, but the issue can't be reached: say so (a scratch board would hide it)
        showToast(`Can't reach this issue's acceptance session: ${issue.error}`);
        await loadGraph(); renderAll(); fitIfNew(); renderFolderLabel(); renderActivity();
        return;
    }
    if (issue) {
        // One session per issue: no other folders, new files or copies here; loading a file replaces the issue's
        for (const a of ['pick', 'served', 'new', 'save-as']) $$(`.session-menu [data-action="${a}"]`).forEach(b => { b.style.display = "none"; });
        await openFolder(issue, 'session.json');
        $('.publish-btn').hidden = false;
        renderActivity();
        return;
    }
    const served = await servedFolder();
    servedAvailable = !!served;
    const remembered = await rememberedFolder();
    const wanted = params.get('session');
    if (params.get('folder') === 'picked' && remembered && !remembered.needsPermission) await openFolder(remembered.folder, wanted);
    else if (served) await openFolder(served, wanted);
    else if (remembered && !remembered.needsPermission) await openFolder(remembered.folder, wanted);
    else {
        if (remembered) $('.folder-reconnect').hidden = false;
        const scratch = store.get('fe:scratch', null);
        if (scratch) { try { session = readSession(scratch).session; } catch {} }
        await loadGraph();
        renderAll();
        fitIfNew();
        renderFolderLabel();
    }
    renderActivity();
})();
window.feclient = { get session() { return session; }, get graph() { return graph; }, get variables() { return variables; } };
