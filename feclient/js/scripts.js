// The cards' scripts, in the browser instead of a one-shot docker container (runtime/docker/QueryRunner.script):
//   python      Pyodide (CPython in WebAssembly), fetched from its CDN the first time a python script runs
//   javascript  run as it is
//   java        best effort: the common java of the cards (typed declarations, System.out.println, .equals, ...)
//               rewritten to javascript; the same helpers as the server's Main.java wrapper
// Every script gets the variables so far and the previous card's result; set(...) passes variables on, run(...) is
// one execution of a query card's query. The answer is the server's: {runs, set, passed, output}.

import { IllegalArgument } from './support.js';

const PYODIDE = 'https://cdn.jsdelivr.net/pyodide/v0.26.4/full/';
const MARKER = '__SCRIPT_RESULT__';

// The server's PYTHON_WRAPPER, reading its input from globals instead of stdin
const PYTHON_WRAPPER = `
import sys, json, os, re, textwrap, builtins
_in = json.loads(_in_json)
_code = textwrap.dedent(_code_text).strip(chr(10))
vars = dict(_in.get('vars') or {})
prev = _in.get('prev')
MESSAGE = _in.get('message') or ''
TOPIC = _in.get('topic') or ''
for _k, _v in list(vars.items()) + [('MESSAGE', MESSAGE), ('TOPIC', TOPIC)]:
    if re.match(r'^[A-Za-z_]\\w*$', _k): os.environ[_k] = str(_v)
_runs, _set = [], {}
def _text(v):
    return v if isinstance(v, str) else json.dumps(v) if isinstance(v, (dict, list, bool)) or v is None else str(v)
def run(**kw):
    _runs.append({k: _text(v) for k, v in kw.items()})
def set(*args, **kw):
    if not kw and len(args) == 2 and isinstance(args[0], str):
        kw = {args[0]: args[1]}
    elif not kw and len(args) == 1 and isinstance(args[0], dict):
        kw = args[0]
    elif args or not kw:
        return builtins.set(*args)
    for k, v in kw.items():
        _set[k] = vars[k] = _text(v)
def var(name, default=None):
    return vars.get(name, default)
_ns = {'__name__': '__main__', 'run': run, 'set': set, 'var': var, 'vars': vars, 'prev': prev,
       'MESSAGE': MESSAGE, 'TOPIC': TOPIC}
_passed = None
if _in['mode'] == 'check':
    _lines = [l for l in _code.splitlines() if l.strip() and not l.strip().startswith('#')]
    _body = _code
    if len(_lines) == 1 and not re.match('[ ]*return([^A-Za-z0-9_]|$)', _lines[0]):
        _body = 'return (' + _lines[0].strip() + ')'
    exec(compile('def check(prev, vars):' + chr(10) + textwrap.indent(_body or 'return False', '    '), 'check', 'exec'), _ns)
    _passed = bool(_ns['check'](prev, vars))
else:
    exec(compile(_code, 'script', 'exec'), _ns)
print('${MARKER}' + json.dumps({'runs': _runs, 'set': _set, 'passed': _passed}))
`;

let pyodide = null;
function loadPython() {
    if (pyodide) return pyodide;
    pyodide = new Promise((resolve, reject) => {
        const tag = document.createElement('script');
        tag.src = `${PYODIDE}pyodide.js`;
        tag.onload = () => globalThis.loadPyodide({ indexURL: PYODIDE }).then(resolve, reject);
        tag.onerror = () => reject(new Error(`couldn't load Pyodide (python in the browser) from ${PYODIDE}: offline?`));
        document.head.append(tag);
    });
    pyodide.catch(() => { pyodide = null; });
    return pyodide;
}
// One python script at a time: they share the interpreter's stdout
let pythonQueue = Promise.resolve();

async function runPython(input, code) {
    const py = await loadPython();
    const job = pythonQueue.then(async () => {
        const out = [];
        py.setStdout({ batched: line => out.push(line) });
        py.setStderr({ batched: line => out.push(line) });
        const globals = py.globals.get('dict')();
        globals.set('_in_json', JSON.stringify(input));
        globals.set('_code_text', code);
        try {
            // a script's imports (requests aside) come from Pyodide's packages, loaded on demand
            await py.loadPackagesFromImports(code).catch(() => {});
            await py.runPythonAsync(PYTHON_WRAPPER, { globals });
            return { exit: 0, output: out.join('\n') };
        } catch (e) {
            const message = String(e.message || e).split('\n').filter(l => !/File "\/lib\/python|_pyodide|pyodide\.ffi|^\s*\^+\s*$/.test(l));
            return { exit: 1, output: [...out, ...message].join('\n').trim() };
        } finally {
            globals.destroy();
        }
    });
    pythonQueue = job.catch(() => {});
    return job;
}

// ---- javascript (and java, rewritten) ----
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const toText = v => (typeof v === 'string' ? v : v instanceof Map ? JSON.stringify(Object.fromEntries(v))
    : v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v));

// What java's String / List / Map methods the cards use most, on javascript's own types (not enumerable)
const JAVA_METHODS = {
    String: {
        equals(o) { return String(this) === String(o); }, equalsIgnoreCase(o) { return String(this).toLowerCase() === String(o).toLowerCase(); },
        contains(s) { return this.includes(s); }, isEmpty() { return this.length === 0; }, isBlank() { return !this.trim(); },
        strip() { return this.trim(); }, charAt(i) { return String.prototype.at.call(this, i); },
        matches(r) { return new RegExp(`^(?:${r})$`).test(this); }, compareTo(o) { return this < o ? -1 : this > o ? 1 : 0; },
    },
    Array: { size() { return this.length; }, isEmpty() { return this.length === 0; }, get(i) { return this[i]; },
             add(v) { this.push(v); return true; }, contains(v) { return this.includes(v); }, stream() { return this; } },
    Map: { getOrDefault(k, d) { return this.has(k) ? this.get(k) : d; }, containsKey(k) { return this.has(k); },
           put(k, v) { this.set(k, v); }, isEmpty() { return this.size === 0; } },
};
let javaMethodsOn = false;
function addJavaMethods() {
    if (javaMethodsOn) return;
    javaMethodsOn = true;
    for (const [type, methods] of Object.entries(JAVA_METHODS)) {
        const proto = globalThis[type].prototype;
        for (const [name, fn] of Object.entries(methods)) {
            if (!(name in proto)) Object.defineProperty(proto, name, { value: fn, configurable: true, writable: true });
        }
    }
}

// java -> javascript, for the kind of code the cards hold. Not a compiler: anything fancier fails, and says so
export function javaToJs(code) {
    const TYPE = '(?:final\\s+)?(?:int|long|double|float|short|byte|char|boolean|var|String|Object|Integer|Long|Double|Boolean|Number'
        + '|(?:java\\.util\\.)?(?:Map|HashMap|LinkedHashMap|List|ArrayList|Set|HashSet)(?:<[^;=()]*?>)?)(?:\\[\\])?';
    return code
        .split('\n').filter(line => !/^\s*import\s+[\w.*]+\s*;\s*$/.test(line)).join('\n')
        .replace(/System\.(out|err)\.(println|print|printf)\s*\(/g, 'print(')
        .replace(/(?:java\.util\.)?UUID\.randomUUID\(\)\.toString\(\)/g, 'crypto.randomUUID()')
        .replace(/(?:java\.util\.)?UUID\.randomUUID\(\)/g, 'crypto.randomUUID()')
        .replace(/System\.currentTimeMillis\(\)/g, 'Date.now()')
        .replace(/System\.getenv\(/g, 'var(')
        .replace(/Integer\.parseInt\(|Long\.parseLong\(/g, 'parseInt(')
        .replace(/Double\.parseDouble\(/g, 'parseFloat(')
        .replace(/String\.valueOf\(/g, 'String(')
        .replace(/String\.format\(/g, 'format(')
        .replace(/new\s+(?:java\.util\.)?(?:Hash|LinkedHash)Map<[^>]*>\(\)/g, 'new Map()')
        .replace(/new\s+(?:java\.util\.)?(?:Array|Linked)List<[^>]*>\(\)/g, '[]')
        .replace(/(?:List|Set)\.of\(/g, 'listOf(')
        .replace(/Map\.of\(/g, 'mapOf(')
        .replace(/\bfor\s*\(\s*(?:final\s+)?[\w<>,.\s]+?\s+(\w+)\s*:\s*/g, 'for (let $1 of ')
        .replace(new RegExp(`(^|[\\s;(){}])${TYPE}\\s+([A-Za-z_]\\w*)\\s*(?=[=;:])`, 'g'), '$1let $2 ')
        .replace(/\((?:int|long|double|float|short|byte|String)\)\s*/g, '')
        .replace(/\.length\(\)/g, '.length')
        .replace(/(\d+)[LlDdFf]\b/g, '$1');
}

function scriptHelpers(input, said, runs, set) {
    const vars = { ...(input.vars || {}) };
    const VARS = new Map(Object.entries(vars));
    const prevObj = input.prev ?? null;
    const print = (...parts) => { said.push(parts.map(p => (typeof p === 'string' ? p : toText(p))).join(' ')); };
    const setOne = (name, value) => { const text = toText(value); set[name] = text; vars[name] = text; VARS.set(name, text); };
    const helpers = {
        vars, VARS, prev: prevObj, PREV: prevObj, MESSAGE: input.message || '', TOPIC: input.topic || '', print,
        console: { log: print, info: print, warn: print, error: print },
        // "var" is a javascript keyword: var("x") in a script calls this (see runJs)
        __var: (name, fallback = null) => (Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : fallback),
        set: (...args) => {
            if (args.length === 1 && args[0] && typeof args[0] === 'object') {
                const entries = args[0] instanceof Map ? [...args[0]] : Object.entries(args[0]);
                entries.forEach(([k, v]) => setOne(k, v));
            } else if (args.length === 2) setOne(String(args[0]), args[1]);
            else throw new IllegalArgument('set(...) takes (name, value) or an object of them');
        },
        run: (...args) => {
            const one = {};
            if (args.length === 1 && args[0] && typeof args[0] === 'object') {
                (args[0] instanceof Map ? [...args[0]] : Object.entries(args[0])).forEach(([k, v]) => { one[k] = String(v); });
            } else {
                if (args.length % 2) throw new IllegalArgument('run(...) takes name, value pairs: run(name1, value1, name2, value2, ...)');
                for (let i = 0; i < args.length; i += 2) one[String(args[i])] = String(args[i + 1]);
            }
            runs.push(one);
        },
        listOf: (...items) => items,
        mapOf: (...kv) => { const m = new Map(); for (let i = 0; i < kv.length; i += 2) m.set(kv[i], kv[i + 1]); return m; },
        format: (f, ...a) => { let i = 0; return String(f).replace(/%[sdfn%]/g, t => (t === '%n' ? '\n' : t === '%%' ? '%' : String(a[i++]))); },
    };
    // The previous card's result by path, as the java wrapper's prev(...): "status", "json.items[0].id", or "state" for json.state
    const prevAt = path => {
        let node = prevObj;
        const parts = String(path).replace(/\[/g, '.').replace(/\]/g, '').split('.');
        if (parts.length && node && typeof node === 'object' && !(parts[0] in node)) node = node.json;
        for (const part of parts) {
            if (!part) continue;
            if (part === 'length' && (Array.isArray(node) || typeof node === 'string')) node = node.length;
            else if (Array.isArray(node) && /^\d+$/.test(part)) node = +part < node.length ? node[+part] : null;
            else if (node && typeof node === 'object' && !Array.isArray(node)) node = node[part] ?? null;
            else return null;
        }
        return node ?? null;
    };
    Object.assign(helpers, {
        prevAt,
        has: p => prevAt(p) !== null,
        str: p => { const v = prevAt(p); return v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v); },
        num: p => { const v = prevAt(p); return typeof v === 'number' ? v : (v === null || String(v).trim() === '' ? NaN : Number(String(v).trim())); },
        bool: p => { const v = prevAt(p); return typeof v === 'boolean' ? v : String(v).toLowerCase() === 'true'; },
    });
    return helpers;
}

async function runJs(input, code, java) {
    const said = [], runs = [], set = {};
    if (java) addJavaMethods();
    const helpers = scriptHelpers(input, said, runs, set);
    let body = (java ? javaToJs(code) : code).replace(/(^|[^\w$.])var\s*\(/g, '$1__var(');
    if (input.mode === 'check') {
        const comment = java ? /^\s*\/\// : /^\s*\/\//;
        const lines = body.split('\n').filter(l => l.trim() && !comment.test(l));
        if (!lines.length) body = 'return false;';
        else if (lines.length === 1 && !/^\s*return\b/.test(lines[0])) body = `return (${lines[0].trim().replace(/;\s*$/, '')});`;
    }
    const names = Object.keys(helpers);
    let fn;
    try {
        fn = new AsyncFunction(...names, `"use strict";\n${body}`);
    } catch (e) {
        return { exit: 1, output: `${java ? 'java (rewritten to javascript in the browser, best effort): ' : ''}${e.name}: ${e.message}`
            + (java ? `\n-- as javascript --\n${body}` : '') };
    }
    try {
        const passed = await fn(...names.map(n => helpers[n]));
        return { exit: 0, output: said.join('\n'), result: { runs, set, passed: input.mode === 'check' ? !!passed : null } };
    } catch (e) {
        return { exit: 1, output: [...said, `${e.name}: ${e.message}`].join('\n') };
    }
}

/**
 * One script. mode: "runs" (a query card's, its run(...) calls), "set" (the others), "check" (true / false).
 * extra: {message, topic}. Throws IllegalArgument when it fails, with what it printed, as the server does.
 */
export async function runScript(language, mode, vars, prev, extra, code) {
    const input = { mode, vars, prev: prev ?? null, ...extra };
    let ran;
    if (language === 'python') {
        ran = await runPython(input, code);
        if (ran.exit === 0) {
            const marker = ran.output.lastIndexOf(MARKER);
            if (marker < 0) ran.exit = 1;
            else {
                ran.result = JSON.parse(ran.output.substring(marker + MARKER.length).trim());
                ran.output = ran.output.substring(0, marker).trim();
            }
        }
    } else {
        ran = await runJs(input, code, language === 'java');
    }
    if (ran.exit !== 0) {
        const name = language === 'java' ? 'java' : language === 'python' ? 'python' : 'javascript';
        throw new IllegalArgument(`${name} failed (exit ${ran.exit}):\n${ran.output}`);
    }
    return { runs: ran.result.runs || [], set: ran.result.set || {}, passed: !!ran.result.passed, output: ran.output.trim() };
}

// What it printed, then a "-> name = value" line per variable it set (QueryRunner.Script.describe)
export function describeScript(script) {
    let out = script.output;
    for (const [name, value] of Object.entries(script.set)) out += `${out ? '\n' : ''}-> ${name} = ${value}`;
    return out;
}
