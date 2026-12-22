// The folder the sessions (and the knowledge graph) live in, where agents edit them too. Two ways to reach it:
//   picked  a folder chosen in the browser (File System Access API: Chrome, Edge, Opera): read and write, no server
//   served  the folder serve.py shares under /files/ (any browser): read and write through it
// Both answer the same: list(), read(name) -> {text, mtime}, write(name, text), mtime(name).

const DB = 'feclient', STORE = 'handles';

function idb(mode, fn) {
    return new Promise((resolve, reject) => {
        const open = indexedDB.open(DB, 1);
        open.onupgradeneeded = () => open.result.createObjectStore(STORE);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
            const tx = open.result.transaction(STORE, mode);
            const req = fn(tx.objectStore(STORE));
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        };
    });
}

export const canPick = () => typeof window.showDirectoryPicker === 'function' && window.self === window.top;

class PickedFolder {
    constructor(handle) { this.handle = handle; this.kind = 'picked'; this.label = handle.name; }
    async file(name) {
        let dir = this.handle;
        const parts = name.split('/');
        for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p);
        return dir.getFileHandle(parts.at(-1), { create: false });
    }
    async list() {
        const out = [];
        for await (const [name, h] of this.handle.entries()) {
            if (h.kind === 'file' && name.endsWith('.json') && !name.endsWith('.run.json')) {
                const f = await h.getFile();
                out.push({ name, mtime: f.lastModified, size: f.size });
            }
        }
        return out.sort((a, b) => a.name.localeCompare(b.name));
    }
    async read(name) { const f = await (await this.file(name)).getFile(); return { text: await f.text(), mtime: f.lastModified }; }
    async mtime(name) { return (await (await this.file(name)).getFile()).lastModified; }
    async write(name, text) {
        const h = await this.handle.getFileHandle(name, { create: true });
        const w = await h.createWritable();
        await w.write(text);
        await w.close();
        return (await h.getFile()).lastModified;
    }
    async exists(name) { try { await this.file(name); return true; } catch { return false; } }
}

class ServedFolder {
    constructor(base, label) { this.base = base; this.kind = 'served'; this.label = label || 'served folder'; }
    url(name) { return `${this.base}${name.split('/').map(encodeURIComponent).join('/')}`; }
    async list() {
        const r = await fetch(`${this.base}?list`, { cache: 'no-store' });
        if (!r.ok) throw new Error(`HTTP ${r.status} listing ${this.base}`);
        const { files, folder } = await r.json();
        if (folder) this.label = folder;
        return files.filter(f => !f.name.endsWith('.run.json'));
    }
    async read(name) {
        const r = await fetch(this.url(name), { cache: 'no-store' });
        if (!r.ok) throw new Error(`HTTP ${r.status} reading ${name}`);
        return { text: await r.text(), mtime: Number(r.headers.get('X-Mtime')) || Date.parse(r.headers.get('Last-Modified')) || 0 };
    }
    async mtime(name) {
        const r = await fetch(this.url(name), { method: 'HEAD', cache: 'no-store' });
        if (!r.ok) throw new Error(`HTTP ${r.status} for ${name}`);
        return Number(r.headers.get('X-Mtime')) || 0;
    }
    async write(name, text) {
        const r = await fetch(this.url(name), { method: 'PUT', body: text, headers: { 'Content-Type': 'application/json' } });
        if (!r.ok) throw new Error(`HTTP ${r.status} writing ${name}: ${await r.text()}`);
        return Number(r.headers.get('X-Mtime')) || Date.now();
    }
    async exists(name) { try { await this.mtime(name); return true; } catch { return false; } }
}

// serve.py answers /files/?list; a plain static server doesn't
export async function servedFolder() {
    try {
        const r = await fetch('files/?list', { cache: 'no-store' });
        if (!r.ok) return null;
        const body = await r.json();
        return Array.isArray(body.files) ? new ServedFolder('files/', body.folder) : null;
    } catch { return null; }
}

export async function pickFolder() {
    const handle = await window.showDirectoryPicker({ id: 'feclient-sessions', mode: 'readwrite' });
    await idb('readwrite', s => s.put(handle, 'folder'));
    return new PickedFolder(handle);
}

// The folder picked last time: {folder, needsPermission} (the browser asks again after a reload, on a click)
export async function rememberedFolder() {
    if (!canPick()) return null;
    try {
        const handle = await idb('readonly', s => s.get('folder'));
        if (!handle) return null;
        const state = await handle.queryPermission({ mode: 'readwrite' });
        return { folder: new PickedFolder(handle), needsPermission: state !== 'granted' };
    } catch { return null; }
}

export async function grant(folder) {
    return (await folder.handle.requestPermission({ mode: 'readwrite' })) === 'granted';
}

// ---- Inside Jira (the Forge issue panel): the issue is the folder ----
// session.json is the issue's acceptance session (an issue property), session.run.json the last run's results and
// graph.json the project's knowledge graph (both in the app's storage). The panel's resolver (forge/src/index.js) does
// the reading and writing; bridge.js is @forge/bridge, bundled by forge/scripts/build-panel.sh.
class IssueFolder {
    constructor(bridge, info) {
        this.bridge = bridge;
        this.kind = 'issue';
        this.label = info.issueKey;
        this.info = info;
        this.pollMs = 3000;   // every poll is a call to the app's backend: not every second
        this.stats = null;
    }
    async stat() {
        if (!this.stats || Date.now() - this.stats.at > 500) this.stats = { at: Date.now(), value: this.bridge.invoke('stat') };
        return this.stats.value;
    }
    async list() { return [{ name: 'session.json', mtime: (await this.stat())['session.json'] || 0, size: 0 }]; }
    async read(name) {
        const r = await this.bridge.invoke('read', { name });
        if (r.error) throw new Error(r.error);
        return { text: r.text, mtime: r.mtime };
    }
    async mtime(name) {
        const m = (await this.stat())[name];
        if (m === undefined) throw new Error(`${name} isn't there`);
        return m;
    }
    async write(name, text) {
        const r = await this.bridge.invoke('write', { name, text });
        if (r.error) throw new Error(r.error);
        this.stats = null;
        return r.mtime;
    }
    async exists(name) { return (await this.stat())[name] !== undefined; }
}

export async function issueFolder() {
    if (window.self === window.top) return null;
    try {
        const bridge = await import('./bridge.js');
        const info = await bridge.invoke('info');
        if (!info?.issueKey) throw new Error(`the app's backend didn't say which issue this is (${JSON.stringify(info)})`);
        document.documentElement.classList.add('forge');
        return new IssueFolder(bridge, info);
    } catch (e) {
        console.error('[acceptance panel] could not connect to the issue:', e);
        return { error: e?.message || String(e) };
    }
}
