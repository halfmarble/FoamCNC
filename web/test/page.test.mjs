// The page's own start and connect code (boot() in app.js), run on a stub page and a stub serial port with virtual time: what a
// connect that fails leaves behind. It runs on a temporary copy of web/ that has a local.js, so the Connect CNC button is there.
// Nothing is drawn (the 3D view is a stub), and no real port is ever opened.
import {readFileSync, mkdtempSync, cpSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {setImmediate} from 'node:timers';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {SimGrbl} from '../sim.js';

const web = join(dirname(fileURLToPath(import.meta.url)), '..');
const PANEL = '#settings input, #clamps input';
const LIFT = 'dry run: lift all Z by, mm', STICKOUT = 'bit stick-out, mm (stickout)';

class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, {tag, textContent: '', value: '', checked: false, disabled: false, hidden: false, dataset: {}, children: []});
    this.classList = {toggle() {}};
  }
  append(...c) { this.children.push(...c); }
  add(c) { this.children.push(c); }
  blur() {}
}

/** A serial port with the simulator behind it, which answers only if `answers`. */
function serialPort(answers) {
  const p = new EventTarget(), sim = new SimGrbl();
  let ctl;
  p.sim = sim;
  sim.setSilent(!answers);
  p.open = async () => {
    p.readable = new ReadableStream({start(c) { ctl = c; }});
    p.writable = new WritableStream({write(chunk) { sim.write(chunk); }});
    sim.onData = d => ctl.enqueue(d);
  };
  p.close = async () => { sim.onData = () => {}; };
  return p;
}

/** Loads the page from the copy of web/ in `dir` and waits for its own connect. `storage` is a Map, or null for a browser that
 *  blocks it. */
async function loadPage(dir, storage, n) {
  const ids = new Map(), $ = id => { if (!ids.has(id)) ids.set(id, new El()); return ids.get(id); };
  const doc = new EventTarget(), win = new EventTarget();
  const inputs = () => ['settings', 'clamps'].flatMap(id => $(id).children.flatMap(l => l.children)).filter(e => e.tag === 'input');
  let now = 0, tick = null, frame = null, pick = null, port = null;
  Object.assign(doc, {visibilityState: 'visible', getElementById: $, createElement: tag => new El(tag), querySelectorAll: q => (q === PANEL ? inputs() : [])});
  win.confirm = () => true;
  const globals = {
    document: doc, window: win, performance: {now: () => now * 1000}, requestAnimationFrame(f) { frame = f; },
    ResizeObserver: class { observe() {} }, Option: class extends El {},
    Worker: class { set onmessage(f) { tick = f; } },
    fetch: async url => new Response(readFileSync(join(web, url))),
    navigator: {locks: {request: async (_name, _opts, take) => take({})}, serial: {requestPort: async () => { port = await pick(); return port; }}},
  };
  for (const [k, value] of Object.entries(globals)) Object.defineProperty(globalThis, k, {value, configurable: true, writable: true});
  Object.defineProperty(globalThis, 'localStorage', {configurable: true, get() {
    if (!storage) throw new Error('storage is blocked');
    return {getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v)};
  }});
  /** Runs the page's metronome until `done()`, for at most 60 s of its time, or 10 s of real time if that is longer. */
  async function until(done) {
    for (const end = now + 60, real = Date.now() + 10000; (now < end || Date.now() < real) && !done();) {
      now += 0.02;
      port?.sim.advance(0.02);
      tick?.();
      await new Promise(r => setImmediate(r));
    }
    if (!done()) throw new Error(`the page did not get there: "${$('connectInfo').textContent}"`);
  }
  const settled = async () => { await until(() => !$('connect').disabled); frame(now * 1000); };
  const input = (box, label) => $(box).children.find(l => l.children?.[0]?.textContent === label).children[1];
  delete globalThis.foamcnc;             // the page before this one
  await import(`${pathToFileURL(join(dir, 'app.js')).href}?page=${n}`);
  await until(() => globalThis.foamcnc?.session);
  await settled();
  const page = globalThis.foamcnc;
  return {
    get session() { return page.session; },
    get clamps() { return $('clamps').children.length; },
    get machine() { return $('machine').textContent; },
    get info() { return $('connectInfo').textContent; },
    get panel() { return {lift: input('settings', LIFT).value, stickout: input('settings', STICKOUT).value, absent: $('clamps').children.map(l => l.children[1]).filter(i => i.checked).map(i => i.value)}; },
    /** How many of the panel's plan settings and clamps can be changed, of how many; and whether "back to the defaults" can be pressed. */
    get open() { return `${inputs().filter(i => !i.disabled).length} of ${inputs().length} ${!$('settings').children.find(e => e.tag === 'button').disabled}`; },
    // as in the browser, a disabled input takes no change
    set(label, value) { const i = input('settings', label); if (!i.disabled) { i.value = String(value); i.dispatchEvent(new Event('change')); } },
    absent(k, on = true) { const i = $('clamps').children[k].children[1]; if (!i.disabled) { i.checked = on; i.dispatchEvent(new Event('change')); } return i.value; },
    /** The Connect button: the simulator. */
    connect() { $('connect').dispatchEvent(new Event('click')); return settled(); },
    /** The Connect CNC button; `choose` is the port picker. */
    connectCnc(choose) { pick = choose; $('realBtn').dispatchEvent(new Event('click')); return settled(); },
  };
}
const cancelled = async () => { throw new Error('No port selected by the user.'); };

export default async function (t) {
  const c = (n, ok, detail) => t.check(n, ok === true, {detail: String(detail ?? '')});
  const names = ['document', 'window', 'performance', 'requestAnimationFrame', 'ResizeObserver', 'Option', 'Worker', 'fetch', 'navigator', 'localStorage', 'foamcnc'];
  const had = names.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  const warn = console.warn, tmp = mkdtempSync(join(tmpdir(), 'webpage-')), dir = join(tmp, 'web');
  try {
    cpSync(web, dir, {recursive: true, filter: p => !/[\\/](test|rig|three)$/.test(p)});
    writeFileSync(join(dir, 'local.js'), 'export const REAL_CNC_TOGGLE = true;\n');
    writeFileSync(join(dir, 'view3d.js'), 'export class View3D { constructor() { return new Proxy({}, {get: () => () => {}}); } }\n');
    const kept = (p, lift, absent, stickout) => {
      const s = p.session?.settings, shown = p.panel;
      return [s?.dryRun === lift && s.absent.join() === absent && s.st.stickout === stickout && shown.lift === lift && shown.stickout === stickout && shown.absent.join() === absent,
        `${p.machine} ${p.info} settings ${JSON.stringify([s?.dryRun, s?.absent, s?.st.stickout])} panel ${JSON.stringify(shown)}`];
    };

    const storage = new Map();
    let p = await loadPage(dir, storage, 1);
    c('the page starts on the simulator, with no lift and every clamp fitted', p.machine === 'SIMULATOR' && kept(p, 0, '', p.session.settings.st.stickout)[0], kept(p, 0, '', 0)[1]);
    const all = Object.keys(p.session.settings.st).length + 1 + p.clamps;
    p.set(LIFT, 20); p.set(STICKOUT, 41);
    const gone = p.absent(2);
    await p.connect();
    c('a connect that works at once keeps the lift, the clamps not fitted and the other settings', ...kept(p, 20, gone, 41));

    await p.connectCnc(cancelled);
    c('a cancelled port picker: not connected, and the page says so', p.session === null && /^Not connected: No port selected/.test(p.info), p.info);
    p.set(LIFT, 0); p.absent(2, false);
    c('while nothing is connected the plan settings and the clamps cannot be changed, and show what the next connect brings back',
      p.open === `0 of ${all} false` && p.panel.lift === 20 && p.panel.absent.join() === gone, `${p.open} ${JSON.stringify(p.panel)}`);
    await p.connect();
    c('once connected they can be changed again', p.open === `${all} of ${all} true`, p.open);
    c('after a cancelled port picker, the next connect keeps the lift, the clamps not fitted and the other settings', ...kept(p, 20, gone, 41));

    await p.connectCnc(cancelled);
    await p.connectCnc(async () => serialPort(false));
    c('a controller that does not answer: not connected', p.session === null && /^Not connected: \$I answered timeout/.test(p.info), p.info);
    await p.connectCnc(async () => serialPort(true));
    c('after two connects that failed, the CNC connects with all of them kept', p.machine === 'CNC' && kept(p, 20, gone, 41)[0], kept(p, 20, gone, 41)[1]);

    p = await loadPage(dir, storage, 2);
    c('a page loaded anew starts with no lift and every clamp fitted, and with the stored settings', ...kept(p, 0, '', 41));
    p.set(LIFT, 20);
    await p.connectCnc(cancelled);
    await p.connect();
    p.set(LIFT, 5);
    await p.connectCnc(cancelled);
    await p.connect();
    c('what is kept is the last lift set, not the one of an earlier failed connect', ...kept(p, 5, '', 41));

    console.warn = () => {};             // the page says there that the rig's place is not kept
    p = await loadPage(dir, null, 3);
    p.set(LIFT, 20); p.set(STICKOUT, 42);
    await p.connectCnc(cancelled);
    await p.connect();
    c('with the browser\'s storage blocked, a failed connect loses no setting either', ...kept(p, 20, '', 42));
  } finally {
    console.warn = warn;
    for (const [k, d] of had) if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k];
    rmSync(tmp, {recursive: true, force: true});
  }
}
