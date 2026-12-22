// Tests the knowledge store's format (src/kv.js) without Forge:  node scripts/test-kv.mjs
// Prints each check; exits 1 on the first failure.
import assert from 'node:assert/strict';
import defaultGraph from '../src/default-graph.js';
import { parseRows, renderRows, refuseRow, setRows, rowsToGraph, graphToRows, sessionKey, sessionFromStorage } from '../src/kv.js';

const check = (name, f) => { try { f(); console.log('ok  ', name); } catch (e) { console.log('FAIL', name, '\n', e.message); process.exit(1); } };

const rows = graphToRows(defaultGraph);
check('the graph becomes rows', () => {
    assert.ok(rows.length > 5);
    assert.ok(rows.some(r => r.key === 'app.shop.local.url' && r.value === 'http://localhost:8085'));
    assert.ok(rows.some(r => r.key.startsWith('app.shop.route.POST /orders')));
});

const page = renderRows('SHOP', rows);
check('the rows survive the page (render, then parse)', () => {
    assert.deepEqual(parseRows(page), rows.map(r => ({ key: r.key, value: r.value, note: r.note })));
});

check('a table edited in Confluence still parses (p tags, links, the header row)', () => {
    const edited = '<table><tbody><tr><th><p>Key</p></th><th><p>Value</p></th></tr>'
        + '<tr><td><p><code>app.shop.dev.url</code></p></td><td><p><a href="https://shop.dev">https://shop.dev</a></p></td><td><p>from Shop services</p></td></tr>'
        + '<tr><td><p>not a key</p></td><td>x</td></tr></tbody></table>';
    assert.deepEqual(parseRows(edited), [{ key: 'app.shop.dev.url', value: 'https://shop.dev', note: 'from Shop services' }]);
});

const back = rowsToGraph(rows);
check('the rows become the same graph', () => {
    for (const app of defaultGraph.apps) {
        const b = back.apps.find(a => a.id === app.id);
        assert.ok(b, `app ${app.id}`);
        assert.deepEqual(b.env, app.env, `${app.id} env`);
        assert.equal(b.prefix ?? null, app.prefix ?? null, `${app.id} prefix`);
        assert.deepEqual(b.routes.map(r => `${r.method} ${r.path}`), app.routes.map(r => `${r.method} ${r.path}`), `${app.id} routes`);
        for (const r of app.routes) {
            const br = b.routes.find(x => x.method === r.method && x.path === r.path);
            assert.deepEqual(br.body, r.body ?? null, `${app.id} ${r.method} ${r.path} body`);
            assert.equal(br.name, r.name || '', `${app.id} ${r.method} ${r.path} name`);
        }
    }
    assert.deepEqual(Object.keys(back.environments).sort(), Object.keys(defaultGraph.environments).sort());
    for (const [id, a] of Object.entries(defaultGraph.auth || {})) assert.deepEqual(back.auth[id].env, a.env, `auth ${id}`);
});

check('secrets are refused, ordinary keys pass', () => {
    assert.ok(refuseRow('auth.keycloak.dev.clientSecret', 'abc'));
    assert.ok(refuseRow('app.shop.dev.password', 'x'));
    assert.ok(refuseRow('app.shop.token', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.x'));
    assert.ok(refuseRow('nodots', 'x'));
    assert.equal(refuseRow('auth.keycloak.dev.tokenUrl', 'https://sso/token'), null);
    assert.equal(refuseRow('app.shop.route.GET /orders/{processingId}', ''), null);
    assert.equal(refuseRow('app.shop.route.GET /v1.2/x', ''), null);
});

check('setRows changes, adds next to its group, removes', () => {
    let r = setRows(rows, [{ key: 'app.shop.dev.url', value: 'https://shop.dev' }]);
    const i = r.findIndex(x => x.key === 'app.shop.dev.url');
    assert.ok(r[i - 1].key.startsWith('app.shop.'), 'next to the shop rows');
    r = setRows(r, [{ key: 'app.shop.dev.url', value: 'https://shop2.dev' }]);
    assert.equal(r.filter(x => x.key === 'app.shop.dev.url').length, 1);
    r = setRows(r, [{ key: 'app.shop.dev.url', value: null }]);
    assert.ok(!r.some(x => x.key === 'app.shop.dev.url'));
});

check('routes kept from before stay when the store lists none', () => {
    const noRoutes = rows.filter(r => !r.key.startsWith('app.kitchen.route.'));
    const g = rowsToGraph(noRoutes, defaultGraph);
    assert.equal(g.apps.find(a => a.id === 'kitchen').routes.length, defaultGraph.apps.find(a => a.id === 'kitchen').routes.length);
});

check('session keys and the session block', () => {
    assert.equal(sessionKey('Checkout flow!'), 'session.checkout-flow');
    const text = JSON.stringify({ name: 'x', tabs: [{ id: 'a' }] });
    const storage = `<p>hi</p><ac:structured-macro ac:name="code"><ac:parameter ac:name="language">json</ac:parameter><ac:plain-text-body><![CDATA[${text}]]></ac:plain-text-body></ac:structured-macro>`;
    assert.equal(sessionFromStorage(storage), text);
    assert.equal(sessionFromStorage('<p>no block</p>'), null);
});

console.log('\nAll knowledge store checks passed.');
