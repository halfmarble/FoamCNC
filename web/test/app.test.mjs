import {DEFAULTS} from '../cam.js';
// app.js outside the browser. Keys and buttons, the clock, the connect path with PARK set, the page events,
// the wake lock, the tab lock, and TwinFeed with twin.js over whole runs of J and C on the simulator. The DOM itself and view3d.js
// are checked in Chrome, not here.
import {DRY_SPINDLE_ITEM} from '../job.js';
import {readFileSync, readdirSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setFixture} from '../fixture.js';
import {sheetsFromNames} from '../dxf.js';
import {SimGrbl} from '../sim.js';
import {connect, RT_STATUS} from '../grbl.js';
import {Session} from '../session.js';
import {Twin, homingPose} from '../twin.js';
import {previewProgram} from '../heightmap.js';
import {tickClock, Trace, connectMachine, onSerialData, holdPortLock, keyAction, wirePageEvents, wakeKeeper,
  TwinFeed, rigStore, typingIn, sourceOf, noteAction, zeroTexts, advanceSim, SPEEDS, SIM_SPEED, SIM_SLICE, fetchFile, FETCH_TRIES, FETCH_WAIT_MS,
  settingsLine, checkTitle, sheetBadge, checkRecord, settingsStore, restoreSettings, textBlocks} from '../app.js';
import {DXF_DIR} from './paths.helper.mjs';
import {PLAIN} from './plain.helper.mjs';

const here = dirname(fileURLToPath(import.meta.url));

export default async function (t) {
  const c = (n, ok, detail) => t.check(n, ok === true, {detail: String(detail ?? '')});
  const fx = setFixture(JSON.parse(readFileSync(join(here, '..', 'fixture.json'), 'utf8')));
  const src = {sheets: sheetsFromNames(readdirSync(DXF_DIR)), dxf: n => readFileSync(join(DXF_DIR, n), 'utf8'), dir: DXF_DIR};
  {
    const kept = new Map(), store = settingsStore({getItem: k => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v)});
    store.save({...DEFAULTS, stickout: 40, climb: true});
    c('the settings kept between visits are those that differ from the defaults', JSON.stringify(store.load()) === '{"stickout":40,"climb":true}', JSON.stringify(store.load()));
    const said = [], as = ok => ({setSettings: v => { said.push(v); return ok; }, say: x => said.push(x)});
    restoreSettings(as(true), store.load()); restoreSettings(as(false), {feed: -1}); restoreSettings(as(true), {}); restoreSettings(as(true), {safe_z: 28, around: false});
    c('restoring says what was kept; a refused or empty one, or one of settings that are gone, says nothing', said.length === 3 && said[0].st.stickout === 40 && said[1] === 'Settings kept from the last visit: stickout 40, climb true.' && said[2].st.feed === -1, JSON.stringify(said));
    kept.set('foamcnc.settings', '{bad'); const bad = store.load(), blocked = settingsStore({getItem() { throw new Error('no'); }, setItem() { throw new Error('no'); }});
    blocked.save(DEFAULTS);
    c('a damaged or blocked store gives the defaults', JSON.stringify([bad, blocked.load()]) === '[{},{}]', JSON.stringify([bad, blocked.load()]));
  }
  const key = (mode, k, more = {}) => JSON.stringify(keyAction(mode, {key: k, ...more}));
  const is = (mode, k, want, more) => key(mode, k, more) === JSON.stringify(want);
  const off = settingsLine({20: 0, 21: 1, 22: 1, 130: 401, 131: 381, 132: 56}, 'CNC');
  c('the connect log line is exact with soft limits OFF: each key from its own value, the source named',
    off === 'controller settings read at connect (CNC): soft limits $20=0 (OFF: turn on ($20=1) after homing), hard limits $21=1, ' +
      'homing $22=1, travel $130/$131/$132=401/381/56', off);
  const on = settingsLine({20: 1, 21: 0, 22: 3, 130: 400, 131: 380, 132: 55}, 'simulator');
  c('the connect log line is exact with soft limits on: $20=1 (on), $21 and $22 from their own keys',
    on === 'controller settings read at connect (simulator): soft limits $20=1 (on), hard limits $21=0, ' +
      'homing $22=3, travel $130/$131/$132=400/380/55', on);
  c('the connect log line says unknown when $20 was not read', settingsLine({}, 'simulator').includes('soft limits $20=? (unknown)'), settingsLine({}, 'simulator'));
  const callSite = readFileSync(join(here, '..', 'app.js'), 'utf8');
  c('the connect log line is written right after the session is created, with its source',
    callSite.includes("checked: checkRecord(checked, m.kind)});\n      session.say(settingsLine(m.g.settings, m.kind === 'sim' ? 'simulator' : 'CNC'));"), 'app.js call site');

  {
    const badge = (letter, layer, T, n) => JSON.stringify(sheetBadge(letter && {letter, layer, T, pockets: Array(n)}));
    c('the badge names the loaded sheet, its layer, thickness and pockets, or says that none is loaded',
      badge('J', 10, 6.35, 3) === '{"name":"Sheet J","note":"layer 10, 6.35 mm, 3 pockets"}' && badge('C', 3, 12.7, 1).endsWith('layer 3, 12.70 mm, 1 pocket"}') &&
      badge(undefined) === '{"name":"No sheet loaded","note":""}', badge('J', 10, 6.35, 3));
  }

  // ---- keys ---------------------------------------------------------------------------------------------------
  c('menu keys: 1 zero, 2 home, 3 home and set the zero, c picks sheet C', is('menu', '1', {type: 'zero'}) && is('menu', '2', {type: 'home'}) &&
    is('menu', '3', {type: 'simSetup'}) && ['menu', 'plan'].every(s => is(s, '4', {type: 'toBack'}) && is(s, '5', {type: 'toZero'})) && is('menu', 'c', {type: 'sheet', letter: 'C'}), key('menu', 'c'));
  c('home question keys: Y homes, N and Esc cancel; 2, Enter, Space and a held Y do not confirm',
    is('home', 'y', {type: 'homeYes'}) && is('home', 'n', {type: 'no'}) && is('home', 'Escape', {type: 'back'}) &&
    ['2', 'Enter', ' '].every(k => keyAction('home', {key: k}) === null) && keyAction('home', {key: 'y', repeat: true}) === null);
  c('zero keys: arrows and PageUp jog, 1-3 set the step, Enter confirms',
    is('zero1', 'ArrowLeft', {type: 'jog', axis: 'x', dir: -1}) && is('zero2', 'PageUp', {type: 'jog', axis: 'z', dir: 1}) &&
    is('zero1', '3', {type: 'step', value: 10}) && is('zero2', 'Enter', {type: 'confirm'}));
  c('check keys: Y yes, N and Esc stop, P spindle test', is('check', 'Y', {type: 'yes'}) && is('check', 'n', {type: 'no'}) &&
    is('check', 'Escape', {type: 'no'}) && is('check', 'p', {type: 'spindleTest'}));
  c('run keys: Space, C, + - 0, A, L', ['pause', 'continue', 'feedPlus', 'feedMinus', 'feed100', 'abort', 'lift']
    .every((type, i) => is('run', [' ', 'c', '+', '-', '0', 'a', 'l'][i], {type})));
  c('a held Enter, Y, C or Space does nothing more; a held arrow still jogs',
    keyAction('zero2', {key: 'Enter', repeat: true}) === null && keyAction('check', {key: 'y', repeat: true}) === null &&
    keyAction('run', {key: 'c', repeat: true}) === null && keyAction('run', {key: ' ', repeat: true}) === null &&
    keyAction('zero1', {key: 'ArrowUp', repeat: true})?.type === 'jog');
  c('a key with Cmd, Ctrl or Alt is the browser\'s', ['metaKey', 'ctrlKey', 'altKey'].every(m => keyAction('plan', {key: 'r', [m]: true}) === null));
  c('keys of one screen mean nothing on another', keyAction('menu', {key: 'y'}) === null && keyAction('plan', {key: ' '}) === null);

  // ---- the zero screen's words (drawPanel runs only in the browser; zeroTexts is what it draws) ---------------------
  {
    const one = zeroTexts('zero1', fx), two = zeroTexts('zero2', fx);
    c('zero step 1 words: Enter line names the bore and X-25 Y-25; the title says step 1 of 2, the cone and the bore',
      one.confirm === 'Enter: the bit is in the bore, set X-25 Y-25 here' && one.title.includes('step 1 of 2') &&
      one.title.includes('cone on the front-left corner') && one.title.includes('bore'), `${one.title} | ${one.confirm}`);
    c('zero step 2 words: Enter line sets Z0 and lifts to the top; the title says step 2 of 2 and the spoilboard',
      two.confirm === 'Enter: the bit touches the spoilboard, set Z0 here, then lift to the top' &&
      two.title.includes('step 2 of 2') && two.title.includes('touches the spoilboard'), `${two.title} | ${two.confirm}`);
    const moved = zeroTexts('zero1', {...fx, ZF_AT: -30}).confirm;
    c('zero step 1 numbers come from the fixture, not from the words', moved.includes('X-30 Y-30'), moved);
    const page = readFileSync(join(here, '..', 'app.js'), 'utf8');
    // the real port is requested only from the Connect click or the header switch turned ON: the gate term, those calls, and the boot call
    c('the real-CNC gate: only the Connect click or the confirmed header switch passes true, boot passes false, OFF is refused by canLeave',
      page.includes('const real = fromButton === true && localToggle && $(\'realCnc\').checked;') &&
      page.includes("$('connect').addEventListener('click', () => connectNow(true));") &&
      page.includes('await connectNow(false);') && page.includes("$('realBtn').addEventListener('click'") && page.includes('window.confirm(') && page.includes('session?.canLeave()') && (page.match(/connectNow\(/g) || []).length === 4);
    c('every click and key gives the session the time it was pressed, on the link\'s clock (performance.now in seconds)',
      page.includes('value: value && Number(value), at: e.timeStamp / 1000}, sourceOf(e));') &&
      page.includes('act({...action, at: e.timeStamp / 1000}, sourceOf(e));') && page.includes('now = () => performance.now() / 1000'));
    const words = page.split("'SET THE ZERO, step 1 of 2").length - 1;
    c('the page draws zeroTexts, and the zero words live only there',
      page.includes('const z = zeroTexts(mode, fx);') && page.includes("text('zeroTitle', z.title)") &&
      page.includes("text('confirm', z.confirm)") && words === 1,
      `call ${page.includes('const z = zeroTexts(mode, fx);')}, title call ${page.includes("text('zeroTitle', z.title)")}, confirm call ${page.includes("text('confirm', z.confirm)")}, step-1 literals ${words}`);
  }

  {
    const el = (kind, disabled = false) => ({disabled, matches: sel => sel.split(', ').includes(kind)});
    c('only a field being typed in keeps the keys: not a checkbox, the speed list, a disabled field or the page',
      typingIn(el('input[type=number]')) === true && typingIn(el('input[type=checkbox]')) === false &&
      typingIn(el('select')) === false && typingIn(el('input[type=number]', true)) === false && typingIn({}) === false);
    c('A aborts on every screen', ['menu', 'home', 'zero1', 'zero2', 'plan', 'check', 'run', 'end']
      .every(m => keyAction(m, {key: 'a'})?.type === 'abort'));
  }

  {
    const button = dataset => ({type: 'click', target: {closest: () => ({dataset})}});
    c('an action\'s source is the key or the button', sourceOf({type: 'keydown', key: '2'}) === 'key 2' &&
      sourceOf({type: 'keydown', key: ' '}) === 'key Space' && sourceOf(button({a: 'home'})) === 'button home' &&
      sourceOf(button({a: 'sheet', letter: 'C'})) === 'button C');
    const trace = new Trace(), said = [];
    noteAction(trace, 1, {type: 'home'}, 'key 2', m => said.push(m));
    noteAction(trace, 2, {type: 'jog'}, 'key ArrowUp', m => said.push(m));
    const asked = [];
    noteAction(new Trace(), 3, {type: 'homeYes'}, 'key y', m => asked.push(m));
    c('the confirmation that moves the machine is said on the page', asked.join() === 'homeYes: asked by key y', asked.join());
    c('every action goes in the trace with its source; home is also said on the page, a jog is not',
      JSON.stringify(trace.events) === JSON.stringify([[1, 'act home <- key 2'], [2, 'act jog <- key ArrowUp']]) &&
      JSON.stringify(said) === JSON.stringify(['home: asked by key 2']), JSON.stringify([trace.events, said]));
  }

  const html = readFileSync(join(here, '..', 'index.html'), 'utf8');
  const css = readFileSync(join(here, '..', 'app.css'), 'utf8');
  c('the banner is drawn below the controls, so showing it moves none of them', /#banner \{[^}]*\border: 1;/.test(css));
  const buttons = new Set([...html.matchAll(/data-a="(\w+)"/g)].map(m => m[1]));
  const fromKeys = new Set();
  for (const mode of ['menu', 'home', 'zero1', 'zero2', 'plan', 'check', 'run', 'end']) {
    for (const k of ['1', '2', '3', '4', '5', 'r', 'd', 'y', 'n', 'p', ' ', 'c', '+', '-', '0', 'a', 'l', 'z', 'Enter', 'Escape', 'ArrowUp', 'u']) {
      const a = keyAction(mode, {key: k});
      if (a && a.type !== 'sheet') fromKeys.add(a.type);          // the sheet buttons are made by the page
    }
  }
  const dlg = html.match(/<dialog id="checkDialog"[^>]*>([\s\S]*?)<\/dialog>/);
  c('the checklist is a window that is not modal, holding Yes, Stop and the spindle test; STOP stays in the header',
    Boolean(dlg) && /data-screen="check"/.test(dlg[0]) && ['yes', 'no', 'spindleTest'].every(a => dlg[1].includes(`data-a="${a}"`)) &&
    !/showModal/.test(readFileSync(join(here, '..', 'app.js'), 'utf8')) && /<header>[\s\S]*id="stop" data-a="abort"[\s\S]*<\/header>/.test(html));
  const stopDlg = html.match(/<dialog id="stopDialog"[^>]*>([\s\S]*?)<\/dialog>/);
  c('a stop that swings clamps out has its own window on the run screen, holding Continue and Abort, opened by show()',
    Boolean(stopDlg) && /data-screen="run"/.test(stopDlg[0]) && ['continue', 'abort'].every(a => stopDlg[1].includes(`data-a="${a}"`)) &&
    /stopDlg\.show\(\);\n\s*if \(stopDlg\.contains\(document\.activeElement\)\) document\.activeElement\.blur\(\);/.test(readFileSync(join(here, '..', 'app.js'), 'utf8')));
  {
    // the window closes when its stop is left: shownStop follows stopAsk's key, and a change closes the open window first
    const app = readFileSync(join(here, '..', 'app.js'), 'utf8');
    c('the stop window closes when the stop is left (or the screen changes) before any new one opens',
      /stopKey = screen === 'run' \? s\.stopAsk\?\.key \?\? null : null;\n\s*if \(stopKey !== shownStop\) \{\n\s*shownStop = stopKey;\n\s*if \(stopDlg\.open\) stopDlg\.close\(\);/.test(app));
  }
  c('opening a checklist window leaves no button focused (keys stay the page\'s)',
    /dlg\.show\(\);\n\s*if \(dlg\.contains\(document\.activeElement\)\) document\.activeElement\.blur\(\);/.test(readFileSync(join(here, '..', 'app.js'), 'utf8')));
  {
    const recs = {}, sim1 = checkRecord(recs, 'sim');
    sim1.general = true;
    const sim2 = checkRecord(recs, 'sim'), cnc = checkRecord(recs, 'serial');
    c('the checklist record: a reconnect of the same kind gets the same record; the real controller its own, unset',
      sim2 === sim1 && sim2.general === true && cnc !== sim1 && cnc.general === false && Object.keys(recs).join() === 'sim,serial');
  }
  c('the checklist title counts the items; a clamps-only list says so, and the page why the rest is not asked',
    checkTitle('J', 1, 8) === 'Before cutting sheet J: check 2 of 8' &&
    checkTitle('J', 1, 8, true) === 'Before the dry run of sheet J: check 2 of 8' && checkTitle('C', 0, 1) === 'Before cutting sheet C: the clamps' &&
    /id="checkNote" hidden>The other checks were confirmed/.test(html) && /show\('checkNote', s\.items\.length === 1\)/.test(readFileSync(join(here, '..', 'app.js'), 'utf8')));
  {
    const js = readFileSync(join(here, '..', 'app.js'), 'utf8');
    c('each window opens at the top of its text, after it is shown', /\bdlg\.show\(\);\n.*\n\s*\$\('checkText'\)\.scrollTop = 0;/.test(js) && /stopDlg\.show\(\);\n.*\n\s*\$\('stopText'\)\.scrollTop = 0;/.test(js));
    const page = readFileSync(join(here, '..', 'index.html'), 'utf8'), css = readFileSync(join(here, '..', 'app.css'), 'utf8');
    const pinned = name => /<div class="pinned">([\s\S]*?)\n      <\/div>/.exec(page.slice(page.indexOf(`<section data-screen="${name}"`)))?.[1] ?? '';
    c('the buttons of the plan and of the run stay in view while the panel is scrolled; a new screen starts at its top',
      ['run', 'outline', 'toZero'].every(a => pinned('plan').includes(`data-a="${a}"`)) && ['pause', 'abort', 'lift'].every(a => pinned('run').includes(`data-a="${a}"`)) &&
      /\.pinned \{ position: sticky; top: -8px;/.test(css) && /progress \{ width: 100%; flex: none; \}/.test(css) && /section\[data-screen=plan\], section\[data-screen=run\] \{ display: contents; \}/.test(css) && js.includes("$('app').scrollTop = 0;"));
    c('only a cut, from its start to its end screen, draws its path as the bit goes', /view\.growPath\(s\.job && !s\.dry && \(s\.mode === 'run' \|\| s\.mode === 'end'\)\n/.test(js));
  }
  {
    const b = textBlocks('# Head\n- one **two**\n- three\n! mind\n| A | B |\n| 1 | 2 |\n: name | 3 mm\n\nplain | text');
    c('textBlocks: headings, lists, warnings, tables and named values, each run of lines one block', JSON.stringify(b) === JSON.stringify([
      {kind: 'h', text: 'Head'}, {kind: 'list', items: ['one **two**', 'three']}, {kind: 'warn', text: 'mind'},
      {kind: 'table', rows: [['A', 'B'], ['1', '2']]}, {kind: 'values', rows: [['name', '3 mm']]}, {kind: 'p', text: 'plain | text'}]), JSON.stringify(b));
  }
  const missing = [...fromKeys].filter(a => !buttons.has(a)), extra = [...buttons].filter(a => !fromKeys.has(a));
  c('every keyed action has a button and every button a key', fromKeys.size >= 18 && !missing.length && !extra.length,
    `${fromKeys.size} actions; no button: ${missing}; no key: ${extra}`);

  // ---- the clock ----------------------------------------------------------------------------------------------
  {
    let now = 0, woke = 0;
    const clock = tickClock(() => now);
    clock.sleep(0.5).then(() => woke++);
    now = 0.4; clock.fire(); await null;
    const early = woke;
    now = 0.5; clock.fire(); await null;
    c('a sleep ends at the first tick at or after its time, not before', early === 0 && woke === 1, `${early} ${woke}`);
  }

  // ---- the page's data files: a dropped request is sent again ----------------------------------------------------
  {
    // answers: 'reset' rejects as a dropped connection does in the browser; a number is an answer with that status
    const net = answers => {
      const calls = [], waits = [];
      const fetch = async (url, opts) => {
        calls.push(`${url} ${opts?.cache}`);
        const a = answers[Math.min(calls.length, answers.length) - 1];
        if (a === 'reset') throw new TypeError('Failed to fetch');
        return {ok: a === 200, status: a, text: async () => 'body', json: async () => JSON.parse('{')};
      };
      return {calls, waits, opts: {fetch, wait: async ms => { waits.push(ms); }}};
    };
    const err = async p => { try { await p; return null; } catch (e) { return e; } };
    let n = net(['reset', 200]);
    const got = await fetchFile('../sheets/a.dxf', 'text', n.opts);
    c('a request dropped once is sent again, after a wait, and its file returned', got === 'body' && n.calls.length === 2 &&
      n.calls.every(s => s === '../sheets/a.dxf no-store') && JSON.stringify(n.waits) === JSON.stringify([FETCH_WAIT_MS]),
      `${got} ${n.calls} waits ${n.waits}`);
    n = net(['reset']);
    let e = await err(fetchFile('../sheets/a.dxf', 'text', n.opts));
    c(`a request dropped every time is sent ${FETCH_TRIES} times, then the error names the file`,
      FETCH_TRIES === 3 && n.calls.length === FETCH_TRIES && JSON.stringify(n.waits) === JSON.stringify([FETCH_WAIT_MS, 2 * FETCH_WAIT_MS]) &&
      /^\.\.\/sheets\/a\.dxf did not load \(Failed to fetch\) in 3 tries: reload the page$/.test(e?.message),
      `${n.calls.length} waits ${n.waits} ${e?.message}`);
    n = net([404]);
    e = await err(fetchFile('../sheets/a.dxf', 'text', n.opts));
    c('a 404 is not sent again', n.calls.length === 1 && e?.message === '../sheets/a.dxf: 404', `${n.calls.length} ${e?.message}`);
    n = net([200]);
    e = await err(fetchFile('sheets.json', 'json', n.opts));
    c('a file that does not parse is not sent again', n.calls.length === 1 && e instanceof SyntaxError, `${n.calls.length} ${e}`);
    // loadData runs only in the browser: its source is read to see that every file it loads goes through fetchFile
    const code = readFileSync(join(here, '..', 'app.js'), 'utf8');
    const body = /\nasync function loadData\(\) \{\n([\s\S]*?)\n\}\n/.exec(code)?.[1] ?? '';
    const through = body.match(/\bfetchFile\(/g)?.length ?? 0, raw = body.match(/\bfetch\(/g)?.length ?? 0;
    c('loadData loads its four kinds of file through fetchFile and calls fetch itself nowhere', through === 4 && raw === 0,
      `${through} fetchFile, ${raw} fetch, body ${body.length} chars`);
    // a real machine's session needs a zero on this connection (session.js _preflight); the option is set once, in its Session
    const zf = code.split("zeroFirst: m.kind !== 'sim'").length - 1;
    const inSession = /new Session\(\{[^}]*zeroFirst: m\.kind !== 'sim'/.test(code);
    c('app.js gives the session zeroFirst for a real machine only, in its one new Session(...) call', zf === 1 && inSession,
      `${zf} occurrences, in new Session: ${inSession}`);
  }

  // ---- the connect path, PARK set ------------------------------------------------------------
  {
    const was = Object.getOwnPropertyDescriptor(globalThis, 'navigator'), seen = [];
    Object.defineProperty(globalThis, 'navigator', {configurable: true, get() { seen.push('navigator'); throw new Error('navigator was read'); }});
    let now = 0, sim = null, m = null, err = '';
    const clock = tickClock(() => now), trace = new Trace();
    try {
      connectMachine({clock, trace, onTransport: (kind, tr) => { sim = tr; }}).then(r => { m = r; }, e => { err = e.message; });
      for (let i = 0; i < 2000 && !m && !err; i++) {
        now += 0.02; sim?.advance(0.02); clock.fire();
        await new Promise(r => setTimeout(r));
      }
    } finally {
      if (was) Object.defineProperty(globalThis, 'navigator', was); else delete globalThis.navigator;
    }
    c('the app\'s connect path reaches the simulator and never reads the browser\'s navigator',
      m?.kind === 'sim' && m.parked === true && m.transport instanceof SimGrbl && seen.length === 0, `${err} ${seen.length}`);
    c('the trace saw the status polls the link sent', trace.polls > 0, trace.polls);

    // a tick that polls, run from serial data: deferred, so the simulator's reply inside write() cannot re-enter it
    let ticks = 0, depth = 0, deepest = 0;
    if (m) {
      onSerialData(m.transport, () => {
        ticks++; depth++; deepest = Math.max(deepest, depth);
        if (ticks < 50) m.g.realtime(RT_STATUS);
        depth--;
      });
      m.g.realtime(RT_STATUS);
      await new Promise(r => setTimeout(r));
    }
    c('serial data ticks the session after the read, never inside it', ticks === 50 && deepest === 1, `${ticks} ${deepest}`);
  }

  // ---- page events --------------------------------------------------------------------------------------------
  {
    const doc = Object.assign(new EventTarget(), {visibilityState: 'visible'}), win = new EventTarget(), calls = [];
    let leave = true, session = null;
    wirePageEvents(doc, win, () => session);
    const unload = () => { const e = new Event('beforeunload', {cancelable: true}); win.dispatchEvent(e); return e.defaultPrevented; };
    const flip = state => { doc.visibilityState = state; doc.dispatchEvent(new Event('visibilitychange')); };
    flip('hidden'); doc.dispatchEvent(new Event('freeze'));
    const none = unload();
    session = {hidden: () => calls.push('hidden'), visible: () => calls.push('visible'), freeze: () => calls.push('freeze'),
      canLeave: () => ({ok: leave})};
    flip('hidden'); flip('visible'); doc.dispatchEvent(new Event('freeze')); win.dispatchEvent(new Event('pagehide'));
    c('hidden, visible, freeze and pagehide reach the session', calls.join() === 'hidden,visible,freeze,freeze' && !none, calls.join());
    const free = unload(); leave = false; const held = unload();
    c('beforeunload warns only while the session may not be left', free === false && held === true);
  }

  // ---- wake lock and tab lock ---------------------------------------------------------------------------------
  {
    const doc = {visibilityState: 'visible'}, locks = [], said = [];
    let refuse = false;
    const nav = {wakeLock: {request: async () => {
      if (refuse) throw new Error('not allowed');
      const l = Object.assign(new EventTarget(), {released: false, release: async () => { l.released = true; }});
      locks.push(l);
      return l;
    }}};
    const keep = wakeKeeper(nav, doc, m => said.push(m));
    await keep(true); await keep(true);
    const once = locks.length;
    locks[0].dispatchEvent(new Event('release'));                // the browser drops it when the page is hidden
    doc.visibilityState = 'hidden'; await keep(true);
    const hidden = locks.length;
    doc.visibilityState = 'visible'; await keep(true);
    c('the wake lock is taken once, and again after the page was hidden', once === 1 && hidden === 1 && locks.length === 2, `${once} ${hidden} ${locks.length}`);
    await keep(false);
    c('the wake lock is released when the job is over', locks[1].released === true);
    refuse = true; await keep(true); await keep(true);
    c('a refused wake lock is said once', said.length === 1, said.length);

    let taken = false;
    const web = {request: async (name, opts, fn) => { if (taken) return fn(null); taken = true; fn({name}); }};
    c('the first tab gets the connection lock, a second does not, and no Web Locks means no',
      await holdPortLock(web) === true && await holdPortLock(web) === false && await holdPortLock(undefined) === false);
  }

  // ---- whole runs through TwinFeed --------------------------------------------------------------------------
  const link = async settings => {   // plain clamps, unless called with no settings: then the defaults
    const sim = new SimGrbl(), g = await connect(sim, sim.clock);
    const se = new Session({g, fx, src, settings: settings && {...settings, st: {...PLAIN, ...settings.st}}});
    const twin = new Twin({fx}).attach(g), feed = new TwinFeed(twin);
    const events = [], send = twin.event.bind(twin);
    twin.event = (name, data) => { events.push([name, data]); send(name, data); };
    const step = async () => {
      await se.tick(); feed.update(se);
      const state = twin.frame(g.clock.now());
      await g.clock.sleep(0.1);
      return state;
    };
    const act = async a => { await se.dispatch(a); await step(); };
    await g.command('$H', 30);
    await g.command('G53 G0 X-380 Y-360 Z-1'); await g.waitState(x => x.startsWith('Idle'), 30);
    await g.command('G10 L20 P1 X-25 Y-25 Z40');
    for (let i = 0; i < 5; i++) await step();
    return {se, g, sim, twin, feed, events, step, act};
  };
  const start = async (l, letter) => {
    await l.act({type: 'sheet', letter});
    await l.act('run');
    while (l.se.mode === 'check') await l.act('yes');
    if (l.se.mode !== 'run') throw new Error(`${letter} did not start (${l.se.mode}): ${l.se.messages.join(' | ')}`);
  };
  const run = async (letter, settings) => {
    const l = await link(settings), {se, twin, step, act} = l;
    await start(l, letter);
    const {plan, lines} = se.planned;
    const stops = [];
    let lastLine = 0, cutMid = 0;
    for (let i = 0; i < 200000 && se.mode === 'run'; i++) {
      await step();
      if (se.job.state === 'at_stop') {
        const kind = se.job.stopMsg[0], before = Object.keys(twin.parked).sort().join();
        await act('continue');
        stops.push({before, parked: Object.keys(twin.parked).sort().join(), kind, reached: twin.job.cursor.stopsReached});
      } else if (se.job.state === 'running') lastLine = twin.job.cursor.line;
      if (!cutMid && twin.job.cursor.line > lines.length / 2) {
        cutMid = twin.map.h.some(h => h < Math.fround(plan.T)) ? 1 : -1;
      }
    }
    await step();
    return {...l, plan, lines, map: twin.map, cursor: twin.job.cursor, stops, lastLine, cutMid};
  };
  {
    const r = await run('J', {st: {stickout: 23}});
    const {plan, lines, map} = r;
    const want = previewProgram(lines, {T: plan.T, sx: fx.BLANK_X, sy: fx.BLANK_Y, bitD: plan.st.bit_d}).h;
    c('J at 23: the run ends, no stops', r.se.job.state === 'done' && r.stops.length === 0, `${r.se.job.state} ${r.stops.length}`);
    c('J at 23: the reports alone carried the view to the last tenth of the program', r.lastLine > 0.9 * lines.length, `${r.lastLine} of ${lines.length}`);
    c('J at 23: foam was cut on screen by half way', r.cutMid === 1, r.cutMid);
    c('J at 23: the stock at the end is the whole program\'s', map.h.every((h, i) => Math.abs(h - want[i]) < 0.05));
  }
  {
    const r = await run('J');
    c('J at the defaults: tip-bolt clamps, the run ends, no stops, the cut at 600 mm/min', r.se.job.state === 'done' && r.stops.length === 0 &&
      r.plan.st.tipbolt && r.lines.some(l => / F600$/.test(l)), `${r.se.job.state} ${r.stops.length}`);
  }
  {
    const r = await run('C', {st: {stickout: 20}});
    const {plan, cursor} = r;
    c('C at 20: the run stops 10 times and ends', r.se.job.state === 'done' && r.stops.length === 10, `${r.se.job.state} ${r.stops.length}`);
    const wanted = cursor.stops.map(s => s.kind === 'park' ? Object.keys(plan.pockets[s.pocket - 1].park).sort().join() : '');
    const opts = {T: plan.T, sx: fx.BLANK_X, sy: fx.BLANK_Y, bitD: plan.st.bit_d};
    const times = [0, 1, 2].map(() => { const t0 = performance.now(); previewProgram(r.lines, opts); return performance.now() - t0; });
    const h = previewProgram(r.lines, opts).h, near = z => h.reduce((n, v) => n + (Math.abs(v - z) < 1e-4 ? 1 : 0), 0);
    c('the page\'s program of C previews within 50 ms, cut to the last pass depth with tabs left at tab_h',
      Math.min(...times) <= 50 && near(-plan.st.overcut) > 1000 && near(plan.st.tab_h) > 100,
      `${Math.min(...times).toFixed(1)} ms, ${near(-plan.st.overcut)} through, ${near(plan.st.tab_h)} at tab height`);
    c('C at 20: once a stop is confirmed the view shows that stop\'s clamps parked, and none after an unpark',
      r.stops.length === 10 && r.stops.every((s, i) => s.parked === wanted[i] && s.before === (wanted[i - 1] ?? '') && s.reached === i + 1) && wanted.some(Boolean),
      r.stops.map((s, i) => `${i}:${s.kind}:${s.parked}`).join(' '));
  }
  {
    const r = await run('J', {st: {stickout: 23}, dryRun: 5});
    c('a dry run cuts nothing on screen and still follows the program',
      r.se.job.state === 'done' && r.map.h.every(h => h === Math.fround(r.plan.T)) && r.lastLine > 0.9 * r.lines.length,
      `${r.se.job.state} ${r.lastLine} of ${r.lines.length}`);
    const names = r.events.map(e => e[0]).join();
    c('a dry run\'s events: the sheet, the job\'s start, its end', names === 'sheet,jobStart,jobEnd' && r.events[1][1].dryRun === 5 &&
      r.events[2][1].completed === true, names);
    await r.act('back'); await start(r, 'J'); await r.act('abort');
    c('after a finished DRY run the next job keeps the blank', !r.events.some(e => e[0] === 'newBlank'), r.events.map(e => e[0]).join());
  }
  {
    const l = await link({st: {tipbolt: true, stickout: 33}}), {se, sim, twin, events, step, act} = l;
    await act({type: 'sheet', letter: 'J'});
    const cutShown = se.program === se.planned.lines;
    await act('outline');
    const asked = se.mode === 'check' && se.dry && se.items.length === 8 && se.program === se.planned.dryLines;
    while (se.mode === 'check') await act('yes');
    let rpm = 0, low = Infinity, warned = 0, seat = Infinity;
    for (let i = 0; i < 200000 && se.mode === 'run'; i++) {
      await step();
      rpm = Math.max(rpm, sim.spindle);
      const w = twin.frame(sim.clock.now());
      warned += w.warnings.length;
      if (w.program?.line > 5 && w.tip) {
        if (Math.hypot(w.tip[0] - sim.wco[0] + 25, w.tip[1] - sim.wco[1] + 25) < 5) seat = Math.min(seat, w.tip[2]);
        else low = Math.min(low, w.tip[2]);
      }
    }
    await step();
    c('J, tip-bolt clamps, D: the dry run is asked about in its own words, runs to its end with the spindle at 0 rpm and cuts nothing',
      cutShown && asked && se.job.state === 'done' && rpm === 0 && twin.map.h.every(h => h === Math.fround(6.35)) && !se.checked.general &&
      se.runText().some(x => x.includes('nothing was cut')), `${se.job.state} ${rpm} ${se.runText().join(' | ')}`);
    c('J, dry run: the 3D view\'s own collision check says nothing, and the bit stays at the height it travels at but for Z0 in the zero corner',
      warned === 0 && Math.abs(low - 40) < 0.01 && Math.abs(seat) < 0.01, `${warned} ${low} ${seat}`);
    c('J, dry run: the banner says spindle off and the height', se.dryRunBanner === 'DRY RUN: spindle off, bit at Z40, 33.65 mm over the foam', se.dryRunBanner);
    c('J, dry run: the end line says how much lower the cut rides', se.runText().some(x => x.includes('40.3 mm lower')));
    await act('back');
    c('after the dry run the plan is the cut again', !se.dry && se.program === se.planned.lines);
    se.checked.general = true;                       // as after a real cut
    await act({type: 'sheet', letter: 'J'});
    await act('outline');
    c('a dry run after a cut still asks that the spindle is off', se.items.length === 3 && se.items[1] === DRY_SPINDLE_ITEM, se.items.length);
    while (se.mode === 'check') await act('yes');
    await step();
    c('a second job after a dry run keeps the blank', se.mode === 'run' && !events.some(e => e[0] === 'newBlank'));
    se.jobDryRun = 5;
    c('the banner tells the lift too', se.dryRunBanner === 'DRY RUN: spindle off, bit at Z45, 38.65 mm over the foam', se.dryRunBanner);
    for (let i = 0; i < 200000 && se.mode === 'run'; i++) await step();
    c('the end line counts the lift', se.runText().some(x => x.includes('45.3 mm lower')), se.runText().join(' | '));
  }
  {
    const l = await link({st: {stickout: 23}}), {se, twin, events, step, act} = l;
    const zero = () => events.filter(e => e[0] === 'zeroStep').map(e => e[1].step).join();
    await act('zero'); await act('confirm'); await act('back');
    c('the zero screens send zeroStep 1, 2 and 0', zero() === '1,2,0', zero());
    await start(l, 'J');
    for (let i = 0; i < 4000 && !(twin.job.cursor.line > se.planned.lines.length / 2); i++) await step();
    const cut = () => twin.map.h.reduce((n, h) => n + (h < Math.fround(twin.map.T) ? 1 : 0), 0);
    await act('abort');
    const aborted = cut(), map = twin.map;
    c('an aborted job tells the view once, as not completed', events.filter(e => e[0] === 'jobEnd').length === 1 &&
      events.find(e => e[0] === 'jobEnd')[1].completed === false && aborted > 0, `${aborted} cells`);
    await act('back'); await act('home'); await act('homeYes');
    for (let i = 0; i < 20; i++) await step();
    await act('toZero');
    await start(l, 'J');
    c('a re-run after an abort keeps the blank and its cuts', twin.map === map && cut() >= aborted, `${cut()} of ${aborted}`);
    for (let i = 0; i < 200000 && se.mode === 'run'; i++) await step();
    await act('back'); await start(l, 'J');
    c('the job after a finished one gets a fresh blank', twin.map !== map && events.some(e => e[0] === 'newBlank'), se.job.state);
  }
  {
    const kept = new Map();
    const store = rigStore({getItem: k => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v)});
    store.set('a', {at: [-1, -2], fromZero: true});
    kept.set('b', '{"at":[1,"x"]}');
    kept.set('c', 'not json');
    const warn = console.warn;
    console.warn = () => {};
    const got = [store.get('a')?.at.join(), store.get('b'), store.get('c'), store.get('d')];
    console.warn = warn;
    c('the rig\'s place is kept and read back; a damaged one is not used', got[0] === '-1,-2' && got.slice(1).every(v => v === null), JSON.stringify(got));
    const g = await (async () => { const sim = new SimGrbl({realistic: true}); return connect(sim, sim.clock); })();
    const twin = new Twin({fx}).attach(g);
    twin.frame(g.clock.now());
    twin._homeStart(0);
    const from = twin.homing.from;
    const at = rate => { twin.rate = rate; return JSON.stringify(twin._homePredicted(3)); };
    const want = seconds => JSON.stringify(homingPose(from, seconds, g.settings).m);
    c('a sped-up simulator speeds the drawn homing', at(1) === want(3) && at(10) === want(30) && want(3) !== want(30), `${at(1)} ${at(10)}`);
  }

  c('the page starts at 5x, a speed in the list', SIM_SPEED === 5 && SPEEDS.includes(SIM_SPEED) &&
    /speed = SIM_SPEED,[\s\S]*new Option\(`\$\{v\}x`, v, v === SIM_SPEED, v === SIM_SPEED\)/.test(readFileSync(join(here, '..', 'app.js'), 'utf8')), `${SIM_SPEED} of ${SPEEDS}`);

  // ---- the simulator at 50x: a tick's machine time in slices keeps the buffer fed ---------------------------------
  {
    let steps = 0;
    advanceSim({advance: () => steps++}, NaN, () => {});
    c('advanceSim given NaN seconds returns after one step', steps === 1, `${steps} steps`);
    const slices = [];
    advanceSim({advance: h => slices.push(h)}, 0.12, () => slices.push('between'), 0.05);
    c('advanceSim gives 0.12 s as 0.05, 0.05, 0.02 with the sender served between them, not after the last',
      JSON.stringify(slices.map(x => typeof x === 'number' ? +x.toFixed(6) : x)) === '[0.05,"between",0.05,"between",0.02]', JSON.stringify(slices));
    // the page at 50x: 20 ms a tick, 1 s of machine time; 'dry' counts the looks at which the machine is Idle while the
    // job is running with lines still to send
    const fifty = async sliced => {
      const l = await link({}), {se, sim} = l;
      await start(l, 'E');
      const job = se.job;
      let dry = 0, ticks = 0;
      const look = () => { if (job.state === 'running' && job.i < job.items.length && sim.state === 'Idle') dry++; };
      for (; ticks < 5000 && se.mode === 'run'; ticks++) {
        if (sliced) advanceSim(sim, 1.0, () => { look(); se.feed(); });
        else sim.advance(1.0);
        look();
        await se.tick();
      }
      return {dry, ticks, state: job.state, sent: `${job.sent}/${job.items.length}`};
    };
    const before = await fifty(false), after = await fifty(true);
    c(`E at 50x: one advance a tick runs the machine dry mid-run; slices of ${SIM_SLICE} s keep it running to the end`,
      before.dry > 0 && after.dry === 0 && before.state === 'done' && after.state === 'done',
      `one advance ${JSON.stringify(before)}; slices ${JSON.stringify(after)}`);
  }
  {
    const l = await link({}), {se, sim, step} = l;
    await start(l, 'E');
    for (let i = 0; i < 5; i++) await step();
    se.hidden();
    const sent = se.job.sent;
    advanceSim(sim, 1.0, () => se.feed());
    c('a hidden page streams nothing between the slices', se.job.sent === sent, `${sent} -> ${se.job.sent}`);
  }
  {
    const l = await link({}), {se, sim, g, step} = l;
    await start(l, 'E');
    for (let i = 0; i < 2000 && se.job.sent < 200; i++) await step();      // past the spindle's spin-up dwell
    const ctl = se.job.sent;
    advanceSim(sim, 1.0, () => se.feed());
    const fed = se.job.sent - ctl, before = se.job.sent;
    g.errors.push(['G1 X0', 20]);
    advanceSim(sim, 1.0, () => se.feed());
    c('running, the slices send lines; after a refused line they send none (pump handles it)', fed > 0 && se.job.sent === before,
      `${fed} sent running; ${before} -> ${se.job.sent} after the error`);
  }
}
