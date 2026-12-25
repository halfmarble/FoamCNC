// The page: buttons and keys become session.js actions, the 3D view draws twin.js's picture of the machine
// (TwinFeed tells it what the session did), and the
// browser part (metronome, wake lock, hidden tab, freeze/pagehide/beforeunload, one tab holds the connection).
//
// Everything above boot() runs in node too (test/app.test.mjs): it is given its document, window and navigator.
// view3d.js (three.js) is loaded by boot() only. With config.js PARK set the machine is always the simulator:
// webserial.js's makeTransport is the one place that decides, and this file reads nothing of the browser's serial.
//
// The link's clock is NOT the simulator's own (whose sleep() runs the machine at once): it is a wall clock whose
// sleeps are woken by a dedicated Worker's ticks, and the simulator is advanced from the same ticks by wall time x
// speed, so waits, the 30 s hidden-spindle delay and the 3 s watchdog for a silent controller take real time.
// A hidden tab's ticks DO stall (Chrome: gaps up to 26 s between the page's ticks and
// 35.8 s in a probe Worker's own timer, none in the first 38 s hidden). The feed hold on hiding does not wait for a tick (it is sent from the visibility event) and the spindle
// stop went out at 30.0-30.2 s in three runs, but a stall that covered the 30 s mark would delay it by its length.
import {makeTransport} from './webserial.js';
import {connect, RT_STATUS} from './grbl.js';
import {Session, STEPS} from './session.js';
import {Twin} from './twin.js';
import {SPINDLE_ITEM, TRAVEL} from './job.js';
import {DEFAULTS, passDepths} from './cam.js';
import {describe, describeDry} from './walk.js';
import {setFixture, clampName} from './fixture.js';
import {sheetsFromNames, readPolys} from './dxf.js';
import {previewProgram} from './heightmap.js';
import {routeLines, statusLines, stopPoints, toolpath, travelBox} from './viewmodel.js';

export const TICK_MS = 20;
export const SPEEDS = [1, 5, 10, 20, 50];
export const SIM_SPEED = 5;             // the sim speed the page starts at, one of SPEEDS
export const SIM_SLICE = 0.05;           // seconds of machine time the simulator runs before the sender refills it

/** Advance the simulator by `seconds` in slices of at most `slice`, calling `between` after each but the last. In one
 *  piece, a tick at a high sim speed (1 s of machine time at 50x, 0.4 s at 20x) runs the receive buffer and the planner
 *  dry before the sender can refill them, and the machine stops and reports Idle in the middle of a run. */
export function advanceSim(sim, seconds, between, slice = SIM_SLICE) {
  let left = Math.max(0, seconds);
  for (;;) {
    const h = Math.min(left, slice);
    left -= h;
    sim.advance(h);
    if (!(left > 1e-12)) return;              // NaN too: one step, as sim.advance alone
    between();
  }
}

// ---- the clock ------------------------------------------------------------------------------------------------
/** The link's clock {now, sleep} in seconds; fire() (each metronome tick) wakes the sleeps that are due. */
export function tickClock(now = () => performance.now() / 1000) {
  let waiting = [];
  return {
    now,
    sleep: s => new Promise(wake => waiting.push({at: now() + s, wake})),
    fire() {
      const t = now(), due = waiting.filter(w => w.at <= t);
      waiting = waiting.filter(w => w.at > t);
      for (const w of due) w.wake();
    },
  };
}

// ---- what was sent and when (the hidden-tab run is measured from this) -------------------------
export class Trace {
  constructor() { this.reset(); }

  reset() {
    this.polls = 0; this.pollGap = 0; this.lastPoll = null;
    this.pollTimes = [];                 // the last 4000: over 13 minutes at 5 a second
    this.tickGap = 0; this.lastTick = null;
    this.events = [];                    // [seconds, what], the last 500
  }

  note(t, what) { this.events.push([t, what]); if (this.events.length > 500) this.events.shift(); }

  write(data, t) {
    for (const b of data) {
      if (b === RT_STATUS) {
        if (this.lastPoll !== null) this.pollGap = Math.max(this.pollGap, t - this.lastPoll);
        this.lastPoll = t; this.polls++;
        this.pollTimes.push(t); if (this.pollTimes.length > 4000) this.pollTimes.shift();
      } else if (b === 0x21 || b === 0x7E || b === 0x18 || b === 0x85 || b >= 0x90) this.note(t, `0x${b.toString(16).toUpperCase()}`);
    }
  }

  tick(t) {
    if (this.lastTick !== null) this.tickGap = Math.max(this.tickGap, t - this.lastTick);
    this.lastTick = t;
  }
}

// ---- the machine ----------------------------------------------------------------------------------------------
/** The settings a run depends on, from the controller's `$$` read at connect, as one log line. */
export function settingsLine(settings, source) {
  const v = k => settings[k] ?? '?';
  const soft = settings[20] === 1 ? 'on' : settings[20] === 0 ? 'OFF: turn on ($20=1) after homing' : 'unknown';
  return `controller settings read at connect (${source}): soft limits $20=${v(20)} (${soft}), hard limits $21=${v(21)}, ` +
    `homing $22=${v(22)}, travel $130/$131/$132=${v(130)}/${v(131)}/${v(132)}`;
}

/** The app's connect path. `onTransport` is called before connect(): the simulator has to be ticking by then. If connect() fails,
 *  the transport is closed: left open, its port would refuse the next try as busy. */
export async function connectMachine({clock, trace, log, onTransport = () => {}, sim, real = false}) {
  const {kind, transport, parked} = await makeTransport('serial', {sim, real});  // PARK set: the simulator unless real is asked
  if (trace) {
    const write = transport.write.bind(transport);
    transport.write = data => { trace.write(data, clock.now()); return write(data); };
  }
  onTransport(kind, transport);
  try {
    const g = await connect(transport, clock, log);
    return {kind, transport, parked, g};
  } catch (e) { await transport.close(); throw e; }
}

/** Calls `then` soon after each chunk of serial data. Deferred: the simulator answers `?` inside write(), and a tick
 *  run from there would re-enter the pump. */
export function onSerialData(transport, then) {
  const feed = transport.onData;
  let queued = false;
  transport.onData = data => {
    feed(data);
    if (queued) return;
    queued = true;
    queueMicrotask(() => { queued = false; then(); });
  };
}

/** Takes the one-tab connection lock and keeps it while the page lives. Resolves false if another tab holds it. */
export function holdPortLock(locks) {
  if (!locks?.request) return Promise.resolve(false);
  return new Promise((resolve, reject) => {
    locks.request('foamcnc-port', {ifAvailable: true}, lock => {
      resolve(lock !== null);
      return lock === null ? undefined : new Promise(() => {});
    }).catch(reject);
  });
}

// ---- keys -----------------------------------------------------------------------------------------------------
const jog = (axis, dir) => ({type: 'jog', axis, dir});
const ZERO_KEYS = {
  ArrowLeft: jog('x', -1), ArrowRight: jog('x', 1), ArrowUp: jog('y', 1), ArrowDown: jog('y', -1),
  PageUp: jog('z', 1), ']': jog('z', 1), PageDown: jog('z', -1), '[': jog('z', -1),
  1: {type: 'step', value: STEPS[0]}, 2: {type: 'step', value: STEPS[1]}, 3: {type: 'step', value: STEPS[2]},
  Enter: {type: 'confirm'}, z: {type: 'zOnly'}, Escape: {type: 'back'}, a: {type: 'abort'},
};
const RUN_KEYS = {
  ' ': {type: 'pause'}, c: {type: 'continue'}, '+': {type: 'feedPlus'}, '=': {type: 'feedPlus'}, '-': {type: 'feedMinus'},
  0: {type: 'feed100'}, a: {type: 'abort'}, l: {type: 'lift'}, Escape: {type: 'back'},
};
const KEYS = {
  menu: {1: {type: 'zero'}, 2: {type: 'home'}, 3: {type: 'simSetup'}, 4: {type: 'toBack'}, 5: {type: 'toZero'}, a: {type: 'abort'}, Escape: {type: 'abort'}},
  home: {y: {type: 'homeYes'}, n: {type: 'no'}, Escape: {type: 'back'}, a: {type: 'abort'}},
  zero1: ZERO_KEYS, zero2: ZERO_KEYS,
  plan: {r: {type: 'run'}, d: {type: 'outline'}, 4: {type: 'toBack'}, 5: {type: 'toZero'}, a: {type: 'abort'}, Escape: {type: 'back'}},
  check: {y: {type: 'yes'}, n: {type: 'no'}, p: {type: 'spindleTest'}, Escape: {type: 'no'}, a: {type: 'abort'}},
  run: RUN_KEYS, end: RUN_KEYS,
};

/** The page's record of the checklist's general items for a machine kind: one object per kind, kept in `records`
 *  for the page's life, so a reconnect keeps it and the first run on another kind asks every item. */
export function checkRecord(records, kind) {
  records[kind] ??= {general: false};
  return records[kind];
}

/** The checklist window's title: the item's number, or, after the page's first run, that only the clamps are asked. */
export function checkTitle(sheet, i, n, dry = false) {
  const what = dry ? 'the dry run of' : 'cutting';
  return n === 1 ? `Before ${what} sheet ${sheet}: the clamps`
    : `Before ${what} sheet ${sheet}: check ${i + 1} of ${n}`;
}

/** A text with the marks job.js names, as blocks: {kind: 'h' | 'p' | 'warn', text}, {kind: 'list', items}, {kind: 'table' | 'values',
 *  rows: [[cell, ...], ...]} (a table's first row is its head). */
export function textBlocks(text) {
  const out = [];
  const add = (kind, key, v) => { const last = out.at(-1); if (last?.kind === kind) last[key].push(v); else out.push({kind, [key]: [v]}); };
  for (const line of text.split('\n')) {
    const mark = line.slice(0, 2), rest = line.slice(2);
    const cells = s => s.split(' | ').map(c => c.trim());
    if (mark === '# ') out.push({kind: 'h', text: rest});
    else if (mark === '! ') out.push({kind: 'warn', text: rest});
    else if (mark === '- ') add('list', 'items', rest);
    else if (mark === '| ') add('table', 'rows', cells(rest.replace(/ \|$/, '')));
    else if (mark === ': ') add('values', 'rows', cells(rest));
    else if (line.trim()) out.push({kind: 'p', text: line});
  }
  return out;
}

/** Puts a text with those marks into `el`, unless it holds it already. */
function layOut(el, text) {
  if (el.laidOut === text) return;
  el.laidOut = text;
  const make = (tag, kids, cls = '') => { const e = document.createElement(tag); if (cls) e.className = cls; e.append(...kids); return e; };
  const words = s => s.split('**').map((w, i) => i % 2 ? make('strong', [w]) : w);
  const row = (tag, cells) => make('tr', cells.map((c, i) => make(tag ?? (i ? 'td' : 'th'), words(c))));
  el.replaceChildren(...textBlocks(text).map(b => b.kind === 'list' ? make('ul', b.items.map(i => make('li', words(i))))
    : b.kind === 'table' ? make('table', b.rows.map((r, i) => row(i ? 'td' : 'th', r)), 'grid')
    : b.kind === 'values' ? make('table', b.rows.map(r => row(null, r)), 'values')
    : make(b.kind === 'h' ? 'h3' : 'p', words(b.text), b.kind === 'warn' ? 'warnBox' : '')));
}

/** The badge over the view: the sheet whose plan is loaded, or none (a changed setting drops the plan, though the view still
 *  shows its paths). */
export function sheetBadge(plan) {
  if (!plan) return {name: 'No sheet loaded', note: ''};
  const n = plan.pockets.length;
  return {name: `Sheet ${plan.letter}`, note: `layer ${plan.layer}, ${plan.T.toFixed(2)} mm, ${n} pocket${n === 1 ? '' : 's'}`};
}

/** The action a keydown means on this screen, or null. A held key repeats only for jogging. */
export function keyAction(mode, e) {
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const map = KEYS[mode];
  if (!map) return null;
  let action = Object.hasOwn(map, key) ? map[key] : null;
  if (!action && mode === 'menu' && /^[b-k]$/.test(key)) action = {type: 'sheet', letter: key.toUpperCase()};
  if (!action && key === 'u') action = {type: 'unlockHeader'};          // the header Unlock button, on every screen
  if (!action || (e.repeat && action.type !== 'jog')) return null;
  return action;
}

/** Whether a keydown on `target` is typing into a field. Only an enabled number or text field is: a checkbox or the
 *  speed list must not swallow Space, A or Esc. */
export function typingIn(target) {
  return Boolean(target?.matches?.('input[type=number], input[type=text], textarea') && !target.disabled);
}

/** What started an action, for the record: the key pressed or the button clicked. */
export function sourceOf(e) {
  if (e.type === 'keydown') return `key ${e.key === ' ' ? 'Space' : e.key}`;
  const b = e.target.closest('button');
  return `button ${b.dataset.letter ?? b.dataset.a}`;
}

/** Records every action with its source in the trace. Home and its confirmation, zero and unlock are also said on the
 *  page, so an unexpected move names the key or button that asked for it. */
export function noteAction(trace, t, action, source, say) {
  trace.note(t, `act ${action.type} <- ${source}`);
  if (['home', 'homeYes', 'zero', 'unlock', 'unlockHeader', 'simSetup', 'toBack', 'toZero'].includes(action.type)) say(`${action.type}: asked by ${source}`);
}

// ---- page events ----------------------------------------------------------------------------------------------
/** Hidden/visible, freeze and pagehide, beforeunload. `get()` is the session, or null. */
export function wirePageEvents(doc, win, get, note = () => {}) {
  doc.addEventListener('visibilitychange', () => {
    note(doc.visibilityState);
    const s = get();
    if (!s) return;
    if (doc.visibilityState === 'hidden') s.hidden(); else s.visible();
  });
  const stop = name => () => { note(name); get()?.freeze(); };
  doc.addEventListener('freeze', stop('freeze'));
  win.addEventListener('pagehide', stop('pagehide'));
  win.addEventListener('beforeunload', e => {
    const s = get();
    if (!s || s.canLeave().ok) return;
    e.preventDefault();
    e.returnValue = '';
  });
}

/** keep(want): holds a screen wake lock while `want`. The browser drops it when the page is hidden; the next call with
 *  the page visible takes it again. A refusal is said once and asked again only after the page was hidden or the job
 *  was over. */
export function wakeKeeper(nav, doc, say = () => {}) {
  let lock = null, asking = false, refused = false;
  return async function keep(want) {
    if (!want) {
      refused = false;
      const held = lock;
      lock = null;
      await held?.release();
      return;
    }
    if (doc.visibilityState !== 'visible') { refused = false; return; }
    if (lock || asking || refused) return;
    asking = true;
    try {
      const l = await nav.wakeLock.request('screen');
      lock = l;
      l.addEventListener('release', () => { if (lock === l) lock = null; });
    } catch (e) {
      refused = true;
      say(`No screen wake lock (${e.message}): keep the display awake by hand (caffeinate -d).`);
    } finally {
      asking = false;
    }
  };
}

// ---- what the view is told -------------------------------------------------------------------------------------
const ENDED = ['done', 'error', 'aborted'];

/** Tells the twin (twin.js) what the session did, by comparing the session with what it last saw: the machine itself
 *  the twin hears from the link. Call update() after every session tick. */
export class TwinFeed {
  constructor(twin) {
    this.twin = twin;
    this.planned = null;
    this.bitD = null;
    this.zero = 0;
    this.job = null;
    this.spent = false;                  // the blank was cut by a whole program: the next job gets a fresh one
  }

  update(session) {
    const t = this.twin, planned = session.planned, job = session.job;
    const step = session.mode === 'zero1' ? 1 : session.mode === 'zero2' ? 2 : 0;
    if (step !== this.zero) { this.zero = step; t.event('zeroStep', {step}); }
    if (planned && planned !== this.planned) {
      const {plan} = planned, was = this.planned?.plan, bitD = this.bitD;
      this.planned = planned; this.bitD = plan.st.bit_d;
      if (!was || was.letter !== plan.letter || was.T !== plan.T) this.spent = false;
      t.event('sheet', {letter: plan.letter, T: plan.T, absent: plan.absent, st: plan.st, reach: plan.reach});
      if (bitD !== null && bitD !== plan.st.bit_d) this.newBlank();
    }
    if (!job) return;
    if (job !== this.job) {
      if (this.spent) this.newBlank();
      this.job = job; this.stop = -1; this.confirmed = 0; this.ended = false;
      const outline = Boolean(session.outline);
      this.dryRun = session.jobDryRun || outline;          // nothing is cut: the blank stays for the next job
      t.event('jobStart', {lines: outline ? this.planned.dryLines : this.planned.lines, dryRun: session.jobDryRun, outline,
        plan: this.planned.plan});
    }
    while (this.confirmed < job.stopsDone) t.event('clampConfirmed', {i: this.confirmed++});
    if (job.state === 'at_stop' && this.stop !== job.stopsDone) {
      this.stop = job.stopsDone;
      t.event('jobStop', {i: this.stop});
    }
    if (!this.ended && ENDED.includes(job.state)) {
      this.ended = true;
      const completed = job.state === 'done';
      if (completed && !this.dryRun) this.spent = true;
      t.event('jobEnd', {completed, message: job.message});
    }
  }

  newBlank() { this.spent = false; this.twin.event('newBlank'); }
}

/** The Plan settings that differ from DEFAULTS, kept between visits over a Storage. The dry-run lift and the clamps not fitted
 *  are asked anew each time: an old one of those could lift a cut off the foam or hide a clamp that is there. */
const SETTINGS_KEY = 'foamcnc.settings';
export function settingsStore(storage) {
  return {
    load() { try { const v = JSON.parse(storage.getItem(SETTINGS_KEY)); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; } },
    save(st) {
      try { storage.setItem(SETTINGS_KEY, JSON.stringify(Object.fromEntries(Object.entries(st).filter(([k, v]) => v !== DEFAULTS[k])))); } catch { /* storage blocked: this visit only */ }
    },
  };
}

/** Puts the saved settings in a new session, and says which; one it refuses leaves them all at their defaults. A setting this
 *  version no longer has is left out. */
export function restoreSettings(session, kept) {
  const saved = Object.fromEntries(Object.entries(kept).filter(([k]) => Object.hasOwn(DEFAULTS, k)));
  if (Object.keys(saved).length && session.setSettings({st: saved})) {
    session.say(`Settings kept from the last visit: ${Object.entries(saved).map(([k, v]) => `${k} ${v}`).join(', ')}.`);
  }
}

/** Where the twin keeps the rig's place between visits, over a Storage (localStorage). */
export function rigStore(storage) {
  return {
    get(key) {
      try {
        const v = JSON.parse(storage.getItem(key));
        return Array.isArray(v?.at) && v.at.length === 2 && v.at.every(Number.isFinite) ? v : null;
      } catch (e) { console.warn(`the rig's place was not read: ${e.message}`); return null; }
    },
    set(key, value) {
      try { storage.setItem(key, JSON.stringify(value)); } catch (e) { console.warn(`the rig's place was not kept: ${e.message}`); }
    },
  };
}

/** The zero screen's title and its Enter line for mode zero1 or zero2, the numbers from the fixture. */
export function zeroTexts(mode, fx) {
  const one = mode === 'zero1';
  return {
    title: one ? 'SET THE ZERO, step 1 of 2: lower the bit (spindle off) slowly into the cone on the front-left corner, '
      + 'until it slides into the bore (the four grooves point at it)'
      : 'SET THE ZERO, step 2 of 2: with the bit in the bore, lower it until it touches the spoilboard (by feel or sound: '
      + 'the tip cannot be seen)',
    confirm: one ? `Enter: the bit is in the bore, set X${fx.ZF_AT} Y${fx.ZF_AT} here`
      : `Enter: the bit touches the spoilboard, set Z0 here, then lift to the top`,
  };
}

// ---- the page -------------------------------------------------------------------------------------------------
const SETTING_NOTE = {
  bit_d: 'bit diameter, mm', feed: 'feed, mm/min', plunge: 'plunge, mm/min', stepdown: 'mm per pass', rpm: 'spindle rpm',
  overcut: 'below Z0, mm', tab_w: 'tab length, mm', tab_h: 'tab height, mm',
  tab_every: 'tabs at most this far apart, mm', stickout: 'bit stick-out, mm', nut_d: 'collet nut, mm', body_d: 'spindle body, mm',
  body_z: 'body above nut, mm', clear: 'gap, plan view, mm', clear_z: 'gap, height, mm', climb: 'climb cut',
  spinup: 'spin-up dwell, s', dry_speed: 'dry run: times the feed',
  tipbolt: 'tip-bolt clamps, every station', tip_max: 'tip-bolt clamps: furthest reach, mm', shoes: '1/2 in clamps with shoes on 1/4 in sheets',
};
const DXF_DIR = '../sheets/';
const BUILDER = '../fixture/build_cnc_foam_fixture.py';

export const FETCH_TRIES = 3, FETCH_WAIT_MS = 250;

/** One data file. A request the network drops (a reset connection: fetch or the body read rejects with a TypeError)
 * is sent again, FETCH_TRIES times in all, the waits growing; an answer that is not ok (a 404) or does not parse is
 * not. The final error names the file. */
export async function fetchFile(url, as = 'text', {fetch = globalThis.fetch, wait = ms => new Promise(r => setTimeout(r, ms))} = {}) {
  for (let i = 1; ; i++) {
    let r, body;
    try {
      r = await fetch(url, {cache: 'no-store'});
      if (r.ok) body = await r[as]();
    } catch (e) {
      if (!(e instanceof TypeError)) throw e;
      if (i >= FETCH_TRIES) throw new Error(`${url} did not load (${e.message}) in ${i} tries: reload the page`);
      await wait(FETCH_WAIT_MS * i);
      continue;
    }
    if (!r.ok) throw new Error(`${url}: ${r.status}`);
    return body;
  }
}

/** The staleness guard, then the sheets and their DXFs. */
async function loadData() {
  const fx = setFixture(await fetchFile('fixture.json', 'json'));
  const bytes = await fetchFile(BUILDER, 'arrayBuffer');
  const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
  if (sha !== fx.builder_sha256) throw new Error('the fixture changed: regenerate fixture.json');
  const sheets = sheetsFromNames((await fetchFile('sheets.json', 'json')).map(s => s.file));
  const dxf = {};
  await Promise.all(Object.values(sheets).map(async s => { dxf[s.name] = await fetchFile(DXF_DIR + s.name); }));
  return {fx, src: {sheets, dxf, dir: DXF_DIR}};
}

function metronome(onTick) {
  const url = URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${TICK_MS});`], {type: 'text/javascript'}));
  const w = new Worker(url);
  w.onmessage = onTick;
  return w;
}

async function boot() {
  const $ = id => document.getElementById(id);
  const text = (id, s) => { const el = $(id); if (el.textContent !== s) el.textContent = s; };
  const clock = tickClock(), trace = new Trace(), messages = [];
  let session = null, sim = null, port = null, twin = null, feed = null, view = null, speed = SIM_SPEED, last = clock.now();
  const checked = {};                 // per machine kind, for the page's life: the checklist's general items were confirmed
  let shown = {};                        // what the view was last given
  const say = m => { if (session) session.say(m); else messages.push(m); };
  const wake = wakeKeeper(navigator, document, say);
  const fail = e => { say(`Error: ${e?.message ?? e}`); console.error(e); };

  const tick = async () => {
    if (!session) return;
    try {
      await session.tick();
      feed.update(session);
      // no animation frames then: the twin's queue is still emptied (it grows without bound otherwise)
      if (!view || document.visibilityState === 'hidden') {
        try { drawTwin(false); } catch (e) { console.error(e); }     // the picture never stops what follows
      }
      await wake(session.jobActive);
    } catch (e) { fail(e); }
  };
  metronome(() => {
    const now = clock.now(), dt = now - last;
    last = now;
    trace.tick(now);
    if (sim) advanceSim(sim, Math.min(dt, 60) * speed, () => session?.feed());   // a stall is made up at once, up to 60 s of it
    clock.fire();
    tick();
  });

  let data;
  try { data = await loadData(); } catch (e) {
    text('connectInfo', `The page cannot plan: ${e.message}`);
    throw e;
  }
  const {fx, src} = data;

  try {
    const {View3D} = await import('./view3d.js');
    view = new View3D($('view'));
  } catch (e) { fail(new Error(`no 3D view: ${e.message}`)); }

  wirePageEvents(document, window, () => session, what => trace.note(clock.now(), what));

  // ---- connect ------------------------------------------------------------------------------------------------
  // web/local.js exists only in a working copy (gitignored, left out of the bundle). Without it, or
  // without REAL_CNC_TOGGLE true, the Connect button stays hidden and the page is the simulator, as in the hosted build.
  const localToggle = await import('./local.js').then(m => m.REAL_CNC_TOGGLE === true, () => false);
  let locked = false, connecting = false, onRealCnc = false;
  let settings;                       // the last session's, for the next one: a connect that fails leaves no session to read them from
  // the header button reads what the link is: a real port connected, or the simulator (the button then asks to connect)
  function syncRealBtn() {
    const b = $('realBtn');
    b.hidden = !localToggle;
    b.textContent = onRealCnc ? 'Disconnect CNC' : 'Connect CNC (over USB)';
    b.disabled = connecting;
  }
  syncRealBtn();
  async function connectNow(fromButton) {
    if (connecting) return;
    connecting = true;
    syncRealBtn();
    $('connect').disabled = true;
    text('connectInfo', 'Connecting...');
    try {
      locked = locked || await holdPortLock(navigator.locks);
      if (!locked) throw new Error('another tab of this app holds the connection: close it first');
      settings = session?.settings ?? settings;
      session = null; sim = null;
      await port?.close?.();             // a link lost to an error can leave the port open ("port busy")
      port = null;
      // the real port only from a press of Connect (confirmed), in a copy with the toggle on; the page's own connect at boot (fromButton not true) is always the simulator
      const real = fromButton === true && localToggle && $('realCnc').checked;
      const m = await connectMachine({clock, trace, sim: {realistic: true}, real,
        onTransport: (kind, t) => { sim = kind === 'sim' ? t : null; }});
      port = m.transport;
      // read inside rigStore's try: a browser that blocks storage throws on the name itself
      const storage = {getItem: k => localStorage.getItem(k), setItem: (k, v) => localStorage.setItem(k, v)};
      twin = new Twin({fx, machine: m.kind, store: rigStore(storage)}).attach(m.g);
      feed = new TwinFeed(twin);
      shown = {};
      view?.setGhost(null);
      const t = twin;
      const simRig = m.kind === 'sim' ? () => { t.event('rigCentred'); return t.centred; } : null;
      session = new Session({g: m.g, fx, src, settings, simRig, zeroFirst: m.kind !== 'sim', checked: checkRecord(checked, m.kind)});
      session.say(settingsLine(m.g.settings, m.kind === 'sim' ? 'simulator' : 'CNC'));
      if (!settings) restoreSettings(session, settingsStore(storage).load());
      for (const s of messages.splice(0)) session.say(s);
      onSerialData(m.transport, tick);
      if (document.visibilityState === 'hidden') session.hidden();
      text('machine', m.kind === 'sim' ? 'SIMULATOR' : 'CNC');
      onRealCnc = m.kind !== 'sim';
      $('speedBox').hidden = m.kind !== 'sim';
      syncSettings();
      text('connectInfo', '');
    } catch (e) {
      text('connectInfo', `Not connected: ${e.message}`);
    } finally {
      connecting = false;
      $('realCnc').checked = false;      // the request is spent: a later Connect press is the simulator
      syncRealBtn();
      $('connect').disabled = false;
    }
  }

  // ---- actions ------------------------------------------------------------------------------------------------
  async function act(action, source) {
    if (!session || (action.type === 'simSetup' && !session.simRig)) return;
    noteAction(trace, clock.now(), action, source, say);
    try { await session.dispatch(action); await tick(); } catch (e) { fail(e); }
  }

  for (const [letter, s] of Object.entries(src.sheets).sort((a, b) => a[1].layer - b[1].layer)) {
    const b = document.createElement('button');
    const n = readPolys(src.dxf[s.name]).length - 1;
    b.textContent = `${letter}  layer ${s.layer}  ${s.thickness.toFixed(2)} mm  ${n ? `${n} pockets` : 'no CNC'}`;
    b.dataset.a = 'sheet'; b.dataset.letter = letter;
    $('sheets').append(b);
  }
  // keys stay the page's: a button never takes the focus, pressing one leaves a field, and a changed control lets go
  document.addEventListener('mousedown', e => {
    if (!e.target.closest('button')) return;
    e.preventDefault();
    document.activeElement?.blur?.();
  });
  document.addEventListener('change', e => e.target.blur?.());
  document.addEventListener('click', e => {
    const b = e.target.closest('button[data-a]');
    if (!b) return;
    b.blur();
    const {a, letter, axis, dir, value} = b.dataset;
    act({type: a, letter, axis, dir: dir && Number(dir), value: value && Number(value), at: e.timeStamp / 1000}, sourceOf(e));
  });
  document.addEventListener('keydown', e => {
    if (!session || typingIn(e.target)) return;
    const action = keyAction(session.mode, e);
    if (action || (e.key === 'Enter' || e.key === ' ')) e.preventDefault();      // never also work a focused control
    if (action) act({...action, at: e.timeStamp / 1000}, sourceOf(e));
  });
  $('connect').addEventListener('click', () => connectNow(true));
  // the header button: "Connect" asks once, then connects the real port; "Disconnect" reloads, so the page starts parked again
  $('realBtn').addEventListener('click', async () => {
    if (!onRealCnc) {
      if (!localToggle || !window.confirm('Connect to the real CNC over USB? Only if you have checked docs/safety.md. The machine can move.')) return;
      $('realCnc').checked = true;
      await connectNow(true);
      return;
    }
    // a job, the spindle test, a stop that was not answered, a moving machine, or a command still running (homing sends no status while it runs) keeps the real link
    const can = session?.canLeave();
    if (session && (session.busy !== null || (can && !can.ok))) {
      say(can?.why || 'A command is still running: wait for it to finish, or press STOP.');
      return;
    }
    location.reload();
  });
  for (const v of SPEEDS) $('speed').add(new Option(`${v}x`, v, v === SIM_SPEED, v === SIM_SPEED));
  $('speed').addEventListener('change', () => { speed = Number($('speed').value); });
  for (const b of document.querySelectorAll('button[data-view]')) b.addEventListener('click', () => view?.setCamera(b.dataset.view));
  $('show3d').addEventListener('change', () => view?.showMachine($('show3d').checked));
  $('ghost').addEventListener('change', () => view?.setGhost($('ghost').checked ? shown.ghost ?? null : null));
  $('rigMoved').addEventListener('click', () => twin?.event('rigMoved'));

  // ---- settings: every DEFAULTS key, the dry-run lift, the absent clamps  -------------------
  const field = (label, input) => {
    const l = document.createElement('label');
    l.append(Object.assign(document.createElement('span'), {textContent: label}), input);
    return l;
  };
  const inputs = {};
  const change = patch => { if (!session) return;
    if (session.setSettings(patch) && patch.st) settingsStore({setItem: (k, v) => localStorage.setItem(k, v)}).save(session.settings.st);
    syncSettings(); };
  for (const [k, v] of Object.entries(DEFAULTS)) {
    const i = Object.assign(document.createElement('input'), {type: typeof v === 'boolean' ? 'checkbox' : 'number', step: 'any'});
    i.addEventListener('change', () => change({st: {[k]: typeof v === 'boolean' ? i.checked : (i.value === '' ? NaN : Number(i.value))}}));
    inputs[k] = i;
    $('settings').append(field(`${SETTING_NOTE[k] ?? k} (${k})`, i));
  }
  const defaults = Object.assign(document.createElement('button'), {type: 'button', textContent: 'back to the defaults'});
  defaults.addEventListener('click', () => { change({st: {...DEFAULTS}}); defaults.blur(); });
  $('settings').append(defaults);
  const dry = Object.assign(document.createElement('input'), {type: 'number', step: 'any'});
  dry.addEventListener('change', () => change({dryRun: dry.value === '' ? NaN : Number(dry.value)}));
  $('settings').append(field('dry run: lift all Z by, mm', dry));
  const clamps = fx.CLAMPS.map(([r, s]) => {
    const name = clampName(r, s);
    const i = Object.assign(document.createElement('input'), {type: 'checkbox', value: name});
    i.addEventListener('change', () => change({absent: clamps.filter(c => c.checked).map(c => c.value)}));
    $('clamps').append(field(name, i));
    return i;
  });
  function syncSettings() {
    const s = session?.settings;
    if (!s) return;
    for (const [k, i] of Object.entries(inputs)) if (i.type === 'checkbox') i.checked = s.st[k]; else i.value = s.st[k];
    dry.value = s.dryRun;
    for (const c of clamps) c.checked = s.absent.includes(c.value);
  }

  // ---- drawing ------------------------------------------------------------------------------------------------
  let shownCheck = null, shownStop = null, described = null, frames = 0, since = performance.now(), fps = 0, minFps = null, logged = -1, loggedFor = null;
  const show = (id, on) => { $(id).hidden = !on; };

  function drawPanel() {
    const s = session;
    show('connectBox', !s || Boolean(s.g.lost && !s.jobActive));
    show('app', Boolean(s));
    const badge = sheetBadge(s?.planned?.plan);
    text('sheetName', badge.name);
    text('sheetNote', badge.note);
    $('sheetNow').classList.toggle('none', !s?.planned);
    // with no session a change would be lost, and the next connect would bring back what it changed
    for (const el of document.querySelectorAll('#settings input, #clamps input')) el.disabled = !s || s.locked;
    defaults.disabled = !s;
    if (!s) return;
    show('simSetup', Boolean(s.simRig));
    const g = s.g, j = s.job, mode = s.mode;
    const stale = g.stale();
    const w = g.wpos(), fs = (g.status.FS ?? '0,0').split(',');
    const homing = s.busy === 'homing';  // GRBL answers no status query while it homes
    const alarm = s.alarmed;
    text('state', g.lost ? 'LINK LOST' : homing && stale >= 1 ? `HOMING ${stale.toFixed(0)} s` : g.critical ? '!ALARM!' : stale < 2 ? (alarm ? '!ALARM!' : g.state) : `NO STATUS ${stale.toFixed(0)} s`);
    $('state').dataset.kind = homing && !g.lost ? 'wait' : g.critical ? 'bad' : /^(Idle|Run|Jog)/.test(g.state) ? 'ok' : /^(Hold|Home)/.test(g.state) ? 'wait' : 'bad';
    text('readout', `work ${w ? `X ${w[0].toFixed(2)} Y ${w[1].toFixed(2)} Z ${w[2].toFixed(2)}` : '?'}   ` +
      `feed ${fs[0]} mm/min   spindle ${fs[1] ?? 0} rpm   override ${(g.status.Ov ?? '100').split(',')[0]}%`);
    const warn = [g.lost ? `${g.lost}: press the e-stop if the machine still runs.` : '', s.dryRunBanner].filter(Boolean).join('  ');
    text('banner', warn);
    show('banner', Boolean(warn));

    const screen = mode === 'zero1' || mode === 'zero2' ? 'zero' : mode === 'end' ? 'run' : mode;
    for (const el of document.querySelectorAll('[data-screen]')) el.hidden = el.dataset.screen !== screen;
    if ($('app').dataset.shows !== screen) { $('app').dataset.shows = screen; $('app').scrollTop = 0; }   // a new screen starts at its top
    const busy = s.busy !== null || s.aborting > 0;
    for (const b of document.querySelectorAll('[data-screen] button[data-a]')) b.disabled = busy;
    const enable = (a, on) => { for (const b of document.querySelectorAll(`[data-screen] button[data-a="${a}"]`)) b.disabled = busy || !on; };

    if (screen === 'zero') {
      const one = mode === 'zero1';
      const z = zeroTexts(mode, fx);
      text('zeroTitle', z.title);
      text('confirm', z.confirm);
      show('zOnly', one && s.xySet);
      for (const b of document.querySelectorAll('button[data-a="step"]')) b.classList.toggle('on', Number(b.dataset.value) === s.step);
    } else if (screen === 'plan' && s.planned) {
      if (described !== s.planned) {
        described = s.planned;
        layOut($('planText'), describe(s.planned.plan, s.planned.lines, {passDepths, clamps: fx.CLAMPS}, s.settings.dryRun)
          .concat(describeDry(s.planned.plan, s.planned.dryLines, s.planned.settings.dryRun)).join('\n'));
      }
    } else if (screen === 'check') {
      text('checkTitle', checkTitle(s.sheet, s.checkI, s.items.length, s.outline));
      show('checkNote', s.items.length === 1);
      layOut($('checkText'), s.items[s.checkI]);
      const onSpindle = s.items[s.checkI] === SPINDLE_ITEM;
      // the window covers the message log: what the checklist itself has said is shown in it, newest last
      text('checkSaid', s.messages.slice(s.checkFrom).slice(-3).join('\n'));
      enable('spindleTest', onSpindle);
      text('spindleTest', s.spin ? 'P: spindle off' : 'P: spindle test');
    } else if (screen === 'run' && j) {
      layOut($('runText'), s.runText().join('\n'));
      $('progress').value = j.nLines ? j.doneLines(g) / j.nLines : 0;
      enable('pause', j.state === 'running' || j.state === 'holding');
      enable('continue', j.state === 'at_stop');
      for (const a of ['feedPlus', 'feedMinus', 'feed100']) enable(a, s.jobActive);
      enable('lift', j.state === 'error' || j.state === 'aborted');
      enable('back', !s.jobActive);
      const ask = s.stopAsk;
      if (ask) { text('stopTitle', ask.title); layOut($('stopText'), ask.text); }
    }
    // each question is a window of its own: shown anew for every item, closed on leaving the checklist
    const dlg = $('checkDialog'), asking = screen === 'check' ? `${s.sheet} ${s.checkI} ${s.items.length}` : null;
    if (asking !== shownCheck) {
      shownCheck = asking;
      if (dlg.open) dlg.close();
      if (asking) {
        dlg.show();
        if (dlg.contains(document.activeElement)) document.activeElement.blur();   // show() focuses Y: keys stay the page's
        $('checkText').scrollTop = 0;       // it keeps the last item's place: the clamps' numbers stand at the top
      }
    }
    // a clamp stop asks in a window of its own, opened anew at each stop
    const stopDlg = $('stopDialog'), stopKey = screen === 'run' ? s.stopAsk?.key ?? null : null;
    if (stopKey !== shownStop) {
      shownStop = stopKey;
      if (stopDlg.open) stopDlg.close();
      if (stopKey) {
        stopDlg.show();
        if (stopDlg.contains(document.activeElement)) document.activeElement.blur();
        $('stopText').scrollTop = 0;
      }
    }
    $('unlockTop').disabled = busy;      // enabled unless busy: outside Alarm a press says so and sends no $X (session._unlockHere)
    if (logged !== s.messages.length || loggedFor !== s) {      // a new session (a switch to the CNC) redraws its own lines
      logged = s.messages.length;
      loggedFor = s;
      $('messages').textContent = s.messages.map((m, i) => `${s.messageTimes[i]} ${m}`).slice(-12).reverse().join('\n');
    }
  }

  /** The twin's state goes to the view; render false keeps both current without drawing. */
  function drawTwin(render) {
    if (!session) return;
    const s = session, planned = s.planned;
    twin.rate = sim ? speed : 1;
    const state = twin.frame(clock.now());
    if (!view) return;
    const st = planned?.plan.st ?? s.settings.st;
    const spindleKey = [st.bit_d, st.stickout, st.nut_d, st.body_d, st.body_z].join();
    if (shown.spindleKey !== spindleKey) {
      shown.spindleKey = spindleKey;
      view.setSpindle(st);
      view.setMachine({travel: twin.travel, settings: st});
      view.showMachine($('show3d').checked);
    }
    view.setLit(s.lit);
    view.apply(state, fx);
    if (!shown.camera) { shown.camera = true; view.setCamera('photo'); }
    if (planned && shown.planned !== planned) {
      const {plan, lines} = planned;
      shown.planned = planned;
      shown.ghost = previewProgram(lines, {T: plan.T, sx: fx.BLANK_X, sy: fx.BLANK_Y, bitD: plan.st.bit_d}).h;
      view.setGhost($('ghost').checked ? shown.ghost : null);
    }
    // the path drawn is the program asked for: the cut's, or from its checklist to its end the dry run's
    if (planned && shown.program !== s.program) {
      shown.program = s.program;
      const {T, st: pst} = planned.plan, up = planned.settings.dryRun;
      view.setPlan(toolpath(s.program, passDepths(T, pst), T, up), stopPoints(s.program));
      view.setRoute(routeLines(s.program, T, [fx.ZF_AT, fx.ZF_AT], up));
    }
    // a cut draws its path as the bit goes; the plan, and the dry run, show all of it. Until the twin has heard of the job, none
    const p = feed.job === s.job ? state.program?.drawn : null;
    view.growPath(s.job && !s.dry && (s.mode === 'run' || s.mode === 'end')
      ? {line: p?.line ?? 0, at: p ? [p.at[0], p.at[1], p.at[2] + s.jobDryRun] : [0, 0, 0]} : null);
    const g = s.g;
    const travel = $('travel').checked && g.wco ? TRAVEL.map((t, k) => g.settings[130 + k] ?? t) : null;
    const travelKey = travel ? JSON.stringify([travel, g.wco]) : '';
    if (shown.travelKey !== travelKey) { shown.travelKey = travelKey; view.setTravel(travel ? travelBox(travel, g.wco) : null); }
    view.showPath(Boolean(shown.planned) && $('path').checked);
    text('twinInfo', statusLines(state).join('\n'));
    show('rigMoved', Boolean(state.zeroOff) && !s.jobActive);
    if (render) view.render();
  }

  function frame(now) {
    frames++;
    if (now - since >= 1000) {
      fps = frames * 1000 / (now - since);
      frames = 0; since = now;
      if (session?.job?.state === 'running') minFps = minFps === null ? fps : Math.min(minFps, fps);
      text('fps', `${fps.toFixed(0)} fps`);
    }
    try { drawPanel(); } catch (e) { console.error(e); }
    if (view) { try { drawTwin(true); } catch (e) { console.error(e); } }
    requestAnimationFrame(frame);
  }
  if (view) new ResizeObserver(() => view.resize()).observe($('view'));   // the panels beside it change its size
  requestAnimationFrame(frame);

  // for checks from the console
  globalThis.foamcnc = {
    get session() { return session; }, get twin() { return twin; }, get view() { return view; }, get sim() { return sim; },
    get fps() { return {now: fps, minWhileRunning: minFps}; }, trace, clock,
    resetStats() { trace.reset(); minFps = null; },
  };
  await connectNow(false);            // the page's own connect at load: always the simulator
}

if (typeof document !== 'undefined') boot().catch(e => console.error(e));
