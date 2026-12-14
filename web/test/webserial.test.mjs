// webserial.js: the PARK gate of makeTransport, the Web Serial transport on a FAKE port, and the worker
// feature detection. No real port is ever opened and nothing here uses a real timer.
import {readFileSync, readdirSync, mkdtempSync, mkdirSync, cpSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {PARK} from '../config.js';
import {connect} from '../grbl.js';
import {makeTransport, _makeTransportFor, WebSerialTransport, webSerialInWorker} from '../webserial.js';

const web = join(dirname(fileURLToPath(import.meta.url)), '..');
const enc = new TextEncoder();

// A navigator whose every property access throws (and is recorded).
function stubNavigator(seen) {
  const boom = op => (_t, key) => { seen.push(`${op} ${String(key)}`); throw new Error(`navigator.${String(key)} was accessed`); };
  return new Proxy({}, {get: boom('get'), has: boom('has'), ownKeys: () => { seen.push('ownKeys'); throw new Error('ownKeys'); },
    getOwnPropertyDescriptor: boom('getOwnPropertyDescriptor'), set: boom('set'), defineProperty: boom('defineProperty')});
}
async function withGlobalNavigator(nav, fn) {
  const had = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {value: nav, configurable: true, writable: true});
  try { return await fn(); }
  finally { if (had) Object.defineProperty(globalThis, 'navigator', had); else delete globalThis.navigator; }
}

function fakePort({openError} = {}) {
  const p = new EventTarget();
  p.opened = null; p.sent = []; p.closedCalled = false;
  p.readable = new ReadableStream({start(c) { p.ctl = c; }});
  p.writable = new WritableStream({write(chunk) { p.sent.push(Array.from(chunk)); }});
  p.open = async o => { if (openError) throw Object.assign(new Error('x'), {name: openError}); p.opened = o; };
  p.close = async () => { p.closedCalled = true; };
  return p;
}

export default async function (t) {
  const c = (n, ok, detail) => t.check(n, ok === true, {detail: String(detail ?? '')});

  // ---- PARK gate ----
  c('config: PARK is set', PARK === true);
  {
    const seen = [];
    const out = await withGlobalNavigator(stubNavigator(seen), async () => {
      const a = await makeTransport('serial');
      const b = await makeTransport('sim');
      const g = await connect(a.transport, a.clock);            // the app's connect path, on what makeTransport gave
      await g.command('$X');
      const w = webSerialInWorker();
      return {a, b, g, w};
    });
    c('PARK: makeTransport(serial) and the connect path read nothing of navigator (stub saw 0 accesses)', seen.length === 0, seen.join('; '));
    c('PARK: makeTransport(serial) returns the simulator, parked', out.a.kind === 'sim' && out.a.parked === true && out.a.transport.constructor.name === 'SimGrbl');
    c('PARK: makeTransport(sim) too', out.b.kind === 'sim' && out.b.parked === true);
    c('PARK: the connect path works over it (RX size 253, Alarm)', out.g.rxSize === 253 && out.g.state.startsWith('Alarm'), out.g.state);
    c('the worker feature detection reads no navigator either and answers a boolean', typeof out.w === 'boolean');
  }
  {
    // negative control: the stub does see an access when the gate is open (so a 0 above means something)
    const seen = [];
    let msg = '';
    await withGlobalNavigator(stubNavigator(seen), async () => {
      try { await _makeTransportFor(false, 'serial', {navigator: stubNavigator(seen)}); } catch (e) { msg = String(e.message); }
    });
    c('negative control: with PARK off the same stub sees the access (and its throw reaches the caller)', seen.length >= 1 && /serial was accessed/.test(msg), `${seen.join('; ')} / ${msg}`);
    const seen3 = []; let msg3 = '';
    await withGlobalNavigator(stubNavigator(seen3), async () => {
      try { await _makeTransportFor(false, 'serial'); } catch (e) { msg3 = String(e.message); }
    });
    c('PARK off, no injected navigator: the hook throws and the global stub sees 0 accesses', seen3.length === 0 && /no navigator given/.test(msg3), `${seen3.join('; ')} / ${msg3}`);
    const seen2 = [];
    const o = await withGlobalNavigator(stubNavigator(seen2), () => _makeTransportFor(false, 'sim'));
    c('PARK off, kind sim: still the simulator and still no navigator access', o.kind === 'sim' && o.parked === false && seen2.length === 0, seen2.join('; '));
  }
  {
    // the app path with PARK OFF, on a temporary copy of web/ whose config.js says false: makeTransport reaches the
    // global navigator (the stub sees the access), and sim still does not
    const tmp = mkdtempSync(join(tmpdir(), 'webpark-'));
    try {
      cpSync(web, join(tmp, 'web'), {recursive: true, filter: p => !/[\\/]test([\\/]|$)/.test(p)});
      const cfg = join(tmp, 'web', 'config.js');
      const before = readFileSync(cfg, 'utf8');
      writeFileSync(cfg, before.replace('export const PARK = true;', 'export const PARK = false;'));
      const m = await import(pathToFileURL(join(tmp, 'web', 'webserial.js')).href);
      const seen = []; let msg = '';
      await withGlobalNavigator(stubNavigator(seen), async () => {
        try { await m.makeTransport('serial'); } catch (e) { msg = String(e.message); }
      });
      c('the copy has PARK off (the temp config.js was changed)', before !== readFileSync(cfg, 'utf8') && /PARK = false/.test(readFileSync(cfg, 'utf8')));
      c('PARK off (temp copy): makeTransport("serial") reaches the global navigator.serial, as the app must', seen.length >= 1 && /serial was accessed/.test(msg), `${seen.join('; ')} / ${msg}`);
      const seen2 = [];
      const o = await withGlobalNavigator(stubNavigator(seen2), () => m.makeTransport('sim'));
      c('PARK off (temp copy): makeTransport("sim") is the simulator, not parked, no navigator access', o.kind === 'sim' && o.parked === false && seen2.length === 0, seen2.join('; '));
    } finally { rmSync(tmp, {recursive: true, force: true}); }
  }
  {
    // the caller cannot open the gate: without opts.real, makeTransport reads only config.js PARK
    const seen = [];
    const o = await withGlobalNavigator(stubNavigator(seen), async () => {
      const x = await makeTransport('serial', {park: false});
      const y = await makeTransport('serial', {park: false, navigator: {serial: {requestPort: () => { seen.push('requestPort'); throw new Error('no'); }}}});
      return [x, y];
    });
    c('makeTransport("serial", {park:false}) with PARK set still returns the simulator and sees 0 accesses (also with an injected navigator)',
      o.every(x => x.kind === 'sim' && x.parked === true) && seen.length === 0, seen.join('; '));
  }
  {
    // PARK set, but the page asks for the real controller (the local toggle): the global navigator is used, the CH340
    // filter applies, and kind 'sim' with real still never reads the browser
    const port = fakePort(); let asked = null, simReads = 0;
    const nav = {serial: {requestPort: async o => { asked = o; return port; }}};
    const r = await withGlobalNavigator(nav, () => makeTransport('serial', {real: true}));
    c('PARK set, real: makeTransport("serial", {real:true}) reaches navigator.serial with the CH340 filter, port at 115200',
      r.kind === 'serial' && r.parked === false && port.opened?.baudRate === 115200 && JSON.stringify(asked) === JSON.stringify({filters: [{usbVendorId: 0x1A86, usbProductId: 0x7523}]}),
      `${r.kind} ${JSON.stringify(asked)}`);
    const s = await withGlobalNavigator({get serial() { simReads++; return undefined; }}, () => makeTransport('sim', {real: true}));
    c('PARK set, real with kind sim: still the simulator and no navigator read', s.kind === 'sim' && s.parked === true && simReads === 0, `reads ${simReads}`);
  }
  {
    // PARK off, injected navigator: requestPort is called with the CH340 filter only, and the port is opened at 115200
    const port = fakePort(); let asked = null;
    const nav = {serial: {requestPort: async o => { asked = o; return port; }}};
    const o = await _makeTransportFor(false, 'serial', {navigator: nav});
    c('PARK off: requestPort filtered to the CH340 1A86:7523', JSON.stringify(asked) === JSON.stringify({filters: [{usbVendorId: 0x1A86, usbProductId: 0x7523}]}), JSON.stringify(asked));
    c('PARK off: the port is opened at 115200 and the transport is the serial one', port.opened?.baudRate === 115200 && o.kind === 'serial' && o.parked === false && o.transport instanceof WebSerialTransport);
    c('the serial transport brings the real clock (now/sleep)', typeof o.clock.now() === 'number' && typeof o.clock.sleep === 'function');
  }

  // ---- the transport on a fake port ----
  {
    const port = fakePort(); const tr = new WebSerialTransport(port); const got = []; let why = null;
    tr.onData = d => got.push(Array.from(d)); tr.onClose = w => { why = w; };
    await tr.open();
    await tr.write(Uint8Array.of(0x3F, 0x0A));
    c('transport: write reaches the port as bytes', JSON.stringify(port.sent) === '[[63,10]]', JSON.stringify(port.sent));
    port.ctl.enqueue(enc.encode('ok\r\n')); port.ctl.enqueue(enc.encode('<Idle>\r\n')); port.ctl.close();
    await tr.reading;
    c('transport: incoming chunks go to onData in order', JSON.stringify(got) === JSON.stringify([Array.from(enc.encode('ok\r\n')), Array.from(enc.encode('<Idle>\r\n'))]));
    c('transport: end of the read stream is onClose("closed")', why === 'closed', why);
    let threw = false; try { tr.write(Uint8Array.of(1)); } catch { threw = true; }
    c('transport: a write after close throws (the link marks itself lost)', threw);
  }
  {
    const port = fakePort(); const tr = new WebSerialTransport(port); let why = null; tr.onClose = w => { why = w; };
    await tr.open(); port.dispatchEvent(new Event('disconnect'));
    c('transport: the port disconnect event is onClose("disconnected")', why === 'disconnected', why);
    const p2 = fakePort(); const t2 = new WebSerialTransport(p2); let w2 = null; t2.onClose = w => { w2 = w; };
    await t2.open(); p2.ctl.error(new Error('boom')); await t2.reading;
    c('transport: a read error is onClose("read error: ...")', /^read error: boom/.test(w2 ?? ''), w2);
    const p3 = fakePort(); const t3 = new WebSerialTransport(p3); await t3.open(); await t3.close();
    c('transport: close closes the port', p3.closedCalled === true && t3.closed === true);
  }
  for (const name of ['InvalidStateError', 'NetworkError']) {
    const tr = new WebSerialTransport(fakePort({openError: name})); let msg = '';
    try { await tr.open(); } catch (e) { msg = String(e.message); }
    c(`transport: open() failing with ${name} says "port busy"`, /port busy/.test(msg), msg);
  }
  {
    const tr = new WebSerialTransport(fakePort({openError: 'SecurityError'})); let name = '';
    try { await tr.open(); } catch (e) { name = e.name; }
    c('transport: any other open() error passes through unchanged', name === 'SecurityError', name);
  }

  // ---- worker feature detection: by the prototype, no port ----
  {
    const W = function () {};
    c('worker detection: true when Worker and WorkerNavigator.prototype.serial exist', webSerialInWorker({Worker: W, WorkerNavigator: {prototype: {serial: 1}}}) === true);
    c('worker detection: false without WorkerNavigator, without serial, without Worker',
      webSerialInWorker({Worker: W}) === false && webSerialInWorker({Worker: W, WorkerNavigator: {prototype: {}}}) === false &&
      webSerialInWorker({WorkerNavigator: {prototype: {serial: 1}}}) === false);
    let touched = 0;
    const proto = Object.defineProperty({}, 'serial', {get() { touched++; return 1; }, enumerable: true});
    webSerialInWorker({Worker: W, WorkerNavigator: {prototype: proto}});
    c('worker detection: the serial getter is never called', touched === 0);
  }

  // ---- the one place navigator.serial is read ----
  {
    // every script or page file (.js .mjs .cjs .jsx .ts .tsx .html .htm, any case) under root, at any depth, but the top-level vendor/ (third-party) and test/ (the tests name the
    // hook on purpose); paths are relative with '/', sorted
    const scanFiles = root => {
      const out = [], walkDir = (d, rel) => {
        for (const e of readdirSync(d, {withFileTypes: true})) {
          const r = rel ? `${rel}/${e.name}` : e.name;
          if (e.isDirectory()) { if (!(rel === '' && (e.name === 'vendor' || e.name === 'test'))) walkDir(join(d, e.name), r); }
          else if (/\.(js|mjs|cjs|jsx|ts|tsx|html|htm)$/i.test(e.name)) out.push(r);
        }
      };
      walkDir(root, ''); return out.sort();
    };
    // the code of a file with comment text removed (/* */ lines, // tails, <!-- --> in html), as lines
    const codeIn = (root, f) => {
      let text = readFileSync(join(root, f), 'utf8');
      if (/\.html?$/i.test(f)) text = text.replace(/<!--[\s\S]*?-->/g, m => m.replace(/[^\n]/g, ''));
      return text.split('\n').map(ln => /^\s*(\*|\/\*)/.test(ln) ? '' : ln.replace(/\s\/\/.*$|^\s*\/\/.*$/, ''));
    };
    const namers = (root, files) => files.filter(f => f !== 'webserial.js' && /_makeTransportFor/.test(codeIn(root, f).join('\n')));
    const files = scanFiles(web), code = f => codeIn(web, f);
    // where the hook is called: 3 calls in all (the two in makeTransport's body, which holds the ONE globalThis.navigator, and the
    // definition), so a second exported caller, or makeTransport folded into one call, is seen
    const fnBody = (text, header) => { const i = text.indexOf(header); if (i < 0) return null; const j = text.indexOf('\n}', i); return j < 0 ? null : text.slice(i, j + 2); };
    const callsInPlace = text => {
      const b = fnBody(text, 'export function makeTransport(');
      return b !== null && (b.match(/_makeTransportFor\(/g) || []).length === 2 && (b.match(/globalThis\.navigator/g) || []).length === 1 &&
        (text.match(/_makeTransportFor\(/g) || []).length === 3;
    };
    c('the scan is not vacuous: it reads webserial.js, cam.js, gcode.js and more than 10 files', ['webserial.js', 'cam.js', 'gcode.js'].every(f => files.includes(f)) && files.length > 10,
      files.join(' '));
    {   // negative control: a copy of the scan's inputs with the hook named in a nested .html, a nested .mjs and a top-level .js
      const d = mkdtempSync(join(tmpdir(), 'scan-')), put = (f, x) => { const p = join(d, f); mkdirSync(dirname(p), {recursive: true}); writeFileSync(p, x); };
      try {
        put('webserial.js', 'export async function _makeTransportFor() {}');
        put('a.js', 'import {_makeTransportFor} from "./webserial.js";');
        put('dev/x.html', '<script type="module">import {_makeTransportFor} from "../webserial.js";</script>');
        put('dev/deep/y.mjs', 'import {_makeTransportFor} from "../../webserial.js";');
        put('ok1.js', '// _makeTransportFor is only named in a comment\n/* _makeTransportFor */\n * _makeTransportFor');
        put('ok2.html', '<!-- _makeTransportFor -->\n<p>none</p>');
        put('vendor/z.js', '_makeTransportFor'); put('test/q.mjs', '_makeTransportFor');
        put('dev/test/q2.mjs', '_makeTransportFor'); put('dev/vendor/z2.js', '_makeTransportFor'); put('dev/w.htm', '<script>_makeTransportFor()</script>');   // only the TOP-LEVEL vendor/ and test/ are skipped
        const got = namers(d, scanFiles(d)).join(' ');
        c('the scan finds the hook named in a top-level .js, nested .html .htm .mjs, in a nested test/ and vendor/ too, and nothing else (comments and the top-level vendor/, test/ are skipped)',
          got === 'a.js dev/deep/y.mjs dev/test/q2.mjs dev/vendor/z2.js dev/w.htm dev/x.html', got);
      } finally { rmSync(d, {recursive: true, force: true}); }
    }
    const hits = [];
    for (const f of files) code(f).forEach((ln, i) => { if (/navigator\.serial/.test(ln)) hits.push({f, i, ln}); });
    const src = readFileSync(join(web, 'webserial.js'), 'utf8');
    const start = src.indexOf('export async function _makeTransportFor'), end = src.length;
    const inside = hits.length === 1 && hits[0].f === 'webserial.js' &&
      src.split('\n').slice(0, hits[0].i).join('\n').length >= start && start >= 0 && end > start;
    c('navigator.serial appears once in web/ (every .js, .mjs, .html outside vendor/ and test/), inside makeTransport\'s implementation (_makeTransportFor)', inside, JSON.stringify(hits.map(h => `${h.f}:${h.i + 1}`)));
    c('no file in web/ but webserial.js names _makeTransportFor', namers(web, files).length === 0, namers(web, files).join(' '));
    c('webserial.js: the hook is called twice, both inside makeTransport\'s body, with the one globalThis.navigator (3 occurrences in all: the definition and those two)',
      callsInPlace(code('webserial.js').join('\n')));
    {   // negative control on text: the real shape passes; a second exported caller, and makeTransport folded into one call, do not
      const good = 'export function makeTransport(k, o) {\n  if (PARK) return _makeTransportFor(true, k, o);\n  return _makeTransportFor(false, k, {...o, navigator: globalThis.navigator});\n}\nexport async function _makeTransportFor(p, k, o) {}\n';
      const extra = good + 'export function openNow(o) { return _makeTransportFor(false, "serial", o); }\n';
      const folded = 'export function makeTransport(k, o) {\n  return openNow(k, o);\n}\nexport function openNow(k, o) { return _makeTransportFor(false, k, {...o, navigator: globalThis.navigator}); }\nexport async function _makeTransportFor(p, k, o) {}\n';
      c('the in-place check passes the real shape and fails a second exported caller and a folded makeTransport',
        callsInPlace(good) === true && callsInPlace(extra) === false && callsInPlace(folded) === false,
        [callsInPlace(good), callsInPlace(extra), callsInPlace(folded)].join(' '));
    }
    c('globalThis.navigator is read once in web/: in makeTransport', files.reduce((n, f) => n + (code(f).join('\n').match(/globalThis\.navigator/g) || []).length, 0) === 1);
    c('getPorts and a connect listener on the serial object appear nowhere in the code', !files.some(f => /getPorts|serial\.addEventListener/.test(code(f).join('\n'))));
  }
}
