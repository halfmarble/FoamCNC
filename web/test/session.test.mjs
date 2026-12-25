// session.js on the simulator: a held jog key, the lift after Z0, the guided session driven as actions (zero, checklist,
// run), then busy, the settings guard, leaving, hide in each job state, 0x9E, freeze, banner. Time is the simulator's
// virtual clock. GRBL behaviour is the simulator's, taken from the GRBL 1.1h documentation, not checked on a
// controller.
import {readFileSync, readdirSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setFixture, obstacles, tipEnd} from '../fixture.js';
import {pathToShapeDistance} from '../geom.js';
import {sheetsFromNames} from '../dxf.js';
import {SimGrbl} from '../sim.js';
import {connect} from '../grbl.js';
import {Session, spindleIn, SIM_Z0, ZERO_ROOM, TOP_Z, NOT_HOMED_ZERO, NOT_ZEROED_HERE} from '../session.js';
import {TRAVEL, checklist, SPINDLE_ITEM, HOME_LOW} from '../job.js';
import {DEFAULTS} from '../cam.js';
import {Twin, memoryStore} from '../twin.js';
import {DXF_DIR} from './paths.helper.mjs';
import {PLAIN} from './plain.helper.mjs';

const here = dirname(fileURLToPath(import.meta.url));

export default async function (t) {
  const c = (n, ok, detail, o) => t.check(n, ok === true, {detail: String(detail ?? ''), ...o});
  const fx = setFixture(JSON.parse(readFileSync(join(here, '..', 'fixture.json'), 'utf8')));
  const src = {sheets: sheetsFromNames(readdirSync(DXF_DIR)), dxf: n => readFileSync(join(DXF_DIR, n), 'utf8'), dir: DXF_DIR};

  // A connected session; `log` holds the lines sent and received and the messages, `bytes` every byte written.
  const make = async (opts, settings = {st: {stickout: 23}}, checked = undefined) => {
    const sim = new SimGrbl(opts), log = [], bytes = [];
    const write = sim.write.bind(sim);
    sim.write = d => { for (const b of d) bytes.push(b); write(d); };
    const g = await connect(sim, sim.clock, s => log.push(s));
    const s = new Session({g, fx, src, settings: {...settings, st: {...PLAIN, ...settings.st}}, log: m => log.push(m), checked});
    const run = async (seconds, dt = 0.05) => {
      const t0 = g.clock.now();
      while (g.clock.now() - t0 < seconds - 1e-9) { await s.tick(); await g.clock.sleep(dt); }
    };
    const until = async (pred, limit = 3000) => {
      const t0 = g.clock.now();
      while (!pred() && g.clock.now() - t0 < limit) { await s.tick(); await g.clock.sleep(0.01); }
      return pred();
    };
    const key = async (a, wait = 0.4) => { const r = await s.dispatch(a); await run(wait); return r; };
    const yes = async () => { await run(0.5); return s.dispatch('yes'); };      // Yes, once the item has been up long enough
    const count = b => bytes.filter(x => x === b).length;
    const sent = line => log.filter(l => l === '> ' + line).length;
    return {sim, g, s, log, bytes, run, until, key, yes, count, sent};
  };
  // home, and put the zero where the fixture would be (job.test.mjs's link)
  const ready = async (opts, settings, checked) => {
    const m = await make(opts, settings, checked);
    await m.g.command('$H', 30);
    await m.g.command('G53 G0 X-380 Y-360 Z-1'); await m.g.waitState(x => x.startsWith('Idle'), 30);
    await m.g.command('G10 L20 P1 X-25 Y-25 Z40');
    await m.run(0.5);
    return m;
  };
  const toCheck = async (m, letter = 'J') => {
    await m.key({type: 'sheet', letter});
    await m.key('run');
    return m.s.mode === 'check';
  };
  const start = async (m, letter = 'J') => {
    await toCheck(m, letter);
    while (m.s.mode === 'check') await m.yes();
    return m.s.mode === 'run';
  };
  // a run with the spindle turning and the cutter in the first pocket
  const cutting = async (opts, settings) => {
    const m = await ready(opts, settings);
    await start(m);
    await m.until(() => m.sim.spindle > 0 && m.s.job.label.startsWith('pocket'));
    await m.run(1);
    return m;
  };
  const jog = (axis, dir) => ({type: 'jog', axis, dir});

  // ---- 4j: a held jog key ----
  {
    const m = await ready();
    await m.key('zero');
    const z0 = m.sim.mpos[2], t0 = m.g.clock.now();
    while (m.g.clock.now() - t0 < 1.0) { await m.s.dispatch(jog('z', -1)); await m.s.tick(); await m.g.clock.sleep(0.03); }
    const zRelease = m.sim.mpos[2];
    await m.run(1);
    const n = m.sim.log.filter(l => l.startsWith('$J=')).length;
    c('4j sim: held jog key: one jog at a time, stops when released',
      n >= 2 && n < 34 && Math.abs(m.sim.mpos[2] - (z0 - n)) < 1e-6 && zRelease - m.sim.mpos[2] <= 1 + 1e-6,
      `${n} jogs, Z moved ${z0 - m.sim.mpos[2]}, ${zRelease - m.sim.mpos[2]} after release`);
  }

  // ---- 4k: the lift after Z0 reads a report sent after the G10 ----
  {
    const fake = (fresh, z) => {
      const g = {homed: true, mpos: [0, 0, -5.5], sent: [], state: 'Idle', clock: {now: () => 0},
        command: async l => { g.sent.push(l); return ['ok', []]; },
        waitStopped: async () => { if (fresh) g.mpos = [0, 0, z]; return fresh; }, poll() {}, realtime() {}};
      const s = new Session({g, fx, src});
      s.mode = 'zero2';
      return {g, s};
    };
    let {g, s} = fake(true, -4.5);
    await s.dispatch('confirm');
    c('UI: Z0 after an up jog: the guard reads the fresh Z -4.5, no lift',
      g.sent.join() === 'G10 L20 P1 Z0' && s.messages.some(x => x.includes('NOT lifted') && x.includes('Z-4.5')), g.sent.join());
    ({g, s} = fake(true, -20));
    await s.dispatch('confirm');
    c('UI: Z0 20 mm below the top: lifted to the top, back to the menu',
      g.sent.join() === 'G10 L20 P1 Z0,G53 G0 Z-1' && s.mode === 'menu', g.sent.join());
    ({g, s} = fake(true, -9.5));
    await s.dispatch('confirm');
    c('UI: Z0 at machine Z-9.5: not lifted, the message names the 10 mm guard',
      ZERO_ROOM === 10 && g.sent.join() === 'G10 L20 P1 Z0' && s.messages.at(-1).includes('within 10 mm of the top of travel'),
      `${g.sent.join()} ${s.messages.at(-1).slice(0, 60)}`);
    c('UI: every message has a time stamp, HH:MM:SS, in the same order',
      s.messageTimes.length === s.messages.length && s.messageTimes.every(t => /^\d{2}:\d{2}:\d{2}$/.test(t)),
      `${s.messageTimes.length} times, ${s.messages.length} messages`);
    ({g, s} = fake(true, -4.5));
    g.state = 'Idle';
    const idleUnlock = await s.dispatch('unlockHeader');
    c('UI: header unlock from a zero screen while Idle sends nothing',
      idleUnlock === false && g.sent.length === 0 && s.messages.at(-1).includes('nothing sent'), `${idleUnlock} ${g.sent.join()}`);
    ({g, s} = fake(true, -4.5));
    g.state = 'Idle';
    s.mode = 'menu';
    const menuIdle = await s.dispatch('unlockHeader');
    c('UI: header unlock from the menu while Idle sends nothing',
      menuIdle === false && g.sent.length === 0 && s.messages.at(-1).includes('nothing sent'), `${menuIdle} ${g.sent.join()}`);
    ({g, s} = fake(true, -4.5));
    g.state = 'Alarm';
    const alarmUnlock = await s.dispatch('unlockHeader');
    c('UI: unlock from a zero screen in Alarm sends $X and stays on the screen',
      alarmUnlock === true && g.sent.join() === '$X' && s.mode === 'zero2' && s.alarmed === true, `${alarmUnlock} ${g.sent.join()} ${s.mode}`);
    ({g, s} = fake(true, -10.5));
    await s.dispatch('confirm');
    c('UI: Z0 at machine Z-10.5: lifted to the top',
      g.sent.join() === 'G10 L20 P1 Z0,G53 G0 Z-1' && s.messages.some(x => x.includes('bit lifted to the top')), g.sent.join());
    ({g, s} = fake(true, -20));
    s.mode = 'zero1';
    await s.dispatch('confirm');
    c('zero step 1 sets X/Y from ZF_AT (a negative value): G10 L20 P1 X-25 Y-25, and says "Zero seat"',
      fx.ZF_AT === -25 && g.sent.join() === 'G10 L20 P1 X-25 Y-25' && s.mode === 'zero2' &&
      s.messages.some(x => x === 'Zero seat: X/Y set to -25,-25 here: ok'), `${g.sent.join()} ${s.messages.at(-1)}`);
    {
      // the seat the button moves to must lie inside the travel at the default travel; the old centred X would not
      const tw = new Twin({fx, machine: 'sim', store: memoryStore()});
      const [cx, cy] = tw.centred, oldX = -TRAVEL[0] / 2 - fx.PX / 2;
      const inside = (x, y) => x >= -TRAVEL[0] && x <= 0 && y >= -TRAVEL[1] && y <= 0;
      c('rig: datum X, Y: the zero seat and the pocket edge inside the travel',
        Math.abs(cx + 365.75) < 1e-6 && Math.abs(cy + 292.05) < 1e-6 && cx + fx.ZF_AT > -TRAVEL[0] && cx + fx.PX < 0 &&
        Math.abs(cx - (-TRAVEL[0] / 2 - (fx.PX + fx.ZF_AT) / 2)) < 1e-9 && inside(cx + fx.ZF_AT, cy + fx.ZF_AT),
        `${cx} ${cy} seat ${cx + fx.ZF_AT},${cy + fx.ZF_AT}`);
      const items = checklist({letter: 'C', T: 6.35, st: DEFAULTS}, fx);
      c('checklist: the two zero lines name the corner seat and its bore, not the finder',
        items.some(it => it.includes("X-25 Y-25, with the bit in the seat's bore")) && items.some(it => it.includes('Down the seat')) &&
        !items.some(it => /finder/.test(it)), items.filter(it => /zero/.test(it)).join(' | '));
      c('rig position (arithmetic only): the old centred X (-TX/2 - PX/2) would put the seat outside the travel',
        !inside(oldX + fx.ZF_AT, cy + fx.ZF_AT), `${oldX + fx.ZF_AT}`);
    }
    ({g, s} = fake(false, 0));
    await s.dispatch('confirm');
    c('UI: Z0 with no fresh position from the machine: no lift, says so',
      g.sent.join() === 'G10 L20 P1 Z0' && s.mode === 'zero2' && s.messages.at(-1).includes('no fresh position'), g.sent.join());
  }

  // ---- zero before homing: refused at the zero screen and at each zero step ----
  {
    const m = await make();                       // not homed: nothing sent yet
    await m.s.dispatch('zero');
    c('zero screen opens before homing (jog stays open), no G10 sent, the say line names homing',
      m.s.mode === 'zero1' && !m.log.some(l => l.startsWith('> G10')) && m.s.messages.some(x => x.includes('not homed')), m.s.mode);
    const sent = [];
    const g = {homed: false, mpos: [0, 0, -5.5], pending: [], state: 'Idle', clock: {now: () => 0},
      command: async l => { sent.push(l); return ['ok', []]; },
      waitStopped: async () => false, poll() {}, realtime() {}};
    const s = new Session({g, fx, src});
    s.mode = 'zero1'; s.xySet = true;
    await s.dispatch('confirm');
    await s.dispatch({type: 'zOnly'});
    c('zero steps refused when not homed: no X/Y or Z0 sent, the mode stays zero1',
      sent.length === 0 && s.mode === 'zero1' && s.messages.at(-1) === NOT_HOMED_ZERO, `${sent.join()} ${s.mode}`);
    s.mode = 'zero2'; s.xySet = true;
    await s.dispatch('confirm');
    c('a zero step after an alarm dropped homed (zero2, not homed): no Z0 sent',
      sent.length === 0 && s.mode === 'zero2', `${sent.join()} ${s.mode}`);
    g.homed = true;
    await s.dispatch('confirm');
    c('the same step, once homed: Z0 is sent', sent.join() === 'G10 L20 P1 Z0', sent.join());
  }

  // ---- z0Here, driven through the zero steps: only a Z0 the controller accepts AND the lift completes counts ----
  {
    const zeroRun = (z0Answer, mz) => {
      const sent = [];
      let t = 0;                         // a second passes at every look at the clock: no press here is a double one
      const g = {homed: true, mpos: [0, 0, mz], pending: [], state: 'Idle', settings: {}, clock: {now: () => ++t},
        command: async l => { sent.push(l); return [l.startsWith('G10 L20 P1 Z0') ? z0Answer : 'ok', []]; },
        waitStopped: async () => true, poll() {}, realtime() {}};
      const s = new Session({g, fx, src, zeroFirst: true});
      s.mode = 'zero1';
      return {s, sent};
    };
    {
      const {s} = zeroRun('ok', -20);
      await s.dispatch('confirm');
      const afterXY = s.z0Here;
      await s.dispatch('confirm');
      c('zero steps: X/Y alone leaves z0Here false; Z0 answered ok and lifted sets it true',
        s.xySet === true && afterXY === false && s.z0Here === true && s.mode === 'menu', `${s.xySet} ${afterXY} ${s.z0Here} ${s.mode}`);
    }
    {
      const {s} = zeroRun('error:9', -20);
      await s.dispatch('confirm'); await s.dispatch('confirm');
      c('zero steps: a Z0 the controller refuses (error) leaves z0Here false',
        s.z0Here === false && s.xySet === true, `${s.z0Here} ${s.xySet}`);
    }
    {
      const {s} = zeroRun('ok', -5);
      await s.dispatch('confirm'); await s.dispatch('confirm');
      c('zero steps: a Z0 ok but not lifted (near the top: not the spoilboard) leaves z0Here false',
        s.z0Here === false && s.messages.some(x => x.includes('NOT lifted')), `${s.z0Here} ${s.messages.at(-1)}`);
    }
  }

  // ---- a run on a real machine needs a zero set on this connection; the simulator is not asked ----
  {
    const m = await ready();
    await toCheck(m, 'J');
    const real = new Session({g: m.g, fx, src, zeroFirst: true});       // a real machine
    real.planned = m.s.planned;
    const refused = await real._preflight();
    c('a real machine with no zero on this connection: the run is refused (_preflight false) with the zero message',
      refused === false && real.messages.some(x => x.includes(NOT_ZEROED_HERE)), `${refused} ${real.messages.at(-1)}`);
    const before = real.messages.length;
    real.xySet = true;                                  // X/Y alone is not a zero: Z0 is also needed
    const xyOnly = await real._preflight();
    c('a real machine after X/Y only (no Z0 on this connection): still refused',
      xyOnly === false && real.messages.slice(before).some(x => x.includes(NOT_ZEROED_HERE)), `${xyOnly}`);
    const after = real.messages.length;
    real.z0Here = true;
    await real._preflight();
    c('the same session after X/Y and Z0 on this connection: no zero message',
      !real.messages.slice(after).some(x => x.includes(NOT_ZEROED_HERE)), real.messages.slice(after).join(' | '));
    const sb = m.s.messages.length;
    await m.s._preflight();
    c('the simulator is not asked for a zero on this connection',
      !m.s.messages.slice(sb).some(x => x.includes(NOT_ZEROED_HERE)), m.s.messages.slice(sb).join(' | '));
  }

  // ---- the guided session ----
  {
    const m = await make();
    const {s, log, key} = m;
    await key({type: 'sheet', letter: 'A'});
    await key('home'); await key('homeYes', 3);
    await key('zero'); await key('confirm', 0.5); await key('confirm', 1.2);   // Z0 at the top of travel: no lift
    await key('back', 0.8);
    await key('zero');
    await key({type: 'step', value: 0.1}); await key(jog('x', 1), 0.6);
    await key({type: 'step', value: 1}); await key(jog('x', 1), 0.6);
    await key({type: 'step', value: 10});
    for (let i = 0; i < 3; i++) { await key(jog('x', 1), 1); await key(jog('y', 1), 1); }
    for (let i = 0; i < 4; i++) await key(jog('z', -1), 2.5);                    // 10 mm at F300 takes 2 s
    await key('confirm', 1); await key('confirm', 1.2);
    await key('zero'); await key('zOnly');
    for (let i = 0; i < 2; i++) await key(jog('z', -1), 2.5);
    await key('confirm', 1.2);
    await key({type: 'sheet', letter: 'J'}, 2); await key('run', 2);
    const six = async () => { for (let i = 0; i < 6; i++) await key('yes', 0.5); };
    await six(); await key('spindleTest', 0.5); await key('no', 0.8);
    await key('run', 2); await six(); await key('spindleTest', 0.5); await key('spindleTest', 0.5); await key('no', 0.8);
    await key('run', 2); await six(); await key('spindleTest', 0.5);
    await key('yes', 0.5); await key('yes', 0.3);
    await m.until(() => s.mode === 'end');
    const done = s.job?.state;
    await key('back', 0.5);

    const text = log.join('\n');
    const at = (x, from = 0) => text.indexOf(x, from);
    const count = x => text.split(x).length - 1;
    const top = at('# Z0 set, but NOT lifted');
    c('UI: sheet A refused (no pockets)', at('no pockets') >= 0, undefined);
    c('UI: homed, X/Y set at the zero seat, Z0 set',
      at('$H: ok') >= 0 && at('> G10 L20 P1 X-25 Y-25') >= 0 && at('> G10 L20 P1 Z0') >= 0, undefined);
    c('UI: the say line names the zero seat; no finder text, no X10 Y10 anywhere in the session log',
      at('# Zero seat: X/Y set to -25,-25 here: ok') >= 0 && at('finder') < 0 && at('X10 Y10') < 0, undefined);
    const z2 = at('> G10 L20 P1 Z0', top);
    c('UI: guided order: X/Y on the first Enter, Z0 on the second, lift to the top, then back to the menu',
      top >= 0 && z2 >= 0 && z2 < at('> G53 G0 Z-1') && at('> G53 G0 Z-1') < at('# Zero set; bit lifted to the top'), undefined);
    c('UI: Z0 set at the top of travel: no lift is sent, the step says so',
      at('> G10 L20 P1 Z0') >= 0 && at('> G10 L20 P1 Z0') < top && top < at('> G53 G0 Z-1'), undefined);
    c('UI: P, P, N: the message says only the spindle test was sent',
      at('# Checklist stopped: the spindle is off; only the spindle test was sent.') >= 0, undefined);
    c('UI: Z on step 1 (X/Y already set) sets Z0 alone',
      count('> G10 L20 P1 X-25 Y-25') === 2 && count('> G10 L20 P1 Z0') === 3, `${count('> G10 L20 P1 X-25 Y-25')} ${count('> G10 L20 P1 Z0')}`);
    const j1 = at('> $J=G91 G21 X0.1 F1000'), j2 = at('> $J=G91 G21 X1 F1000'), j3 = at('> $J=G91 G21 X10 F1000');
    c('UI: keys 1 2 3, pressed in that order, jog 0.1, 1 and 10 mm', j1 >= 0 && j1 < j2 && j2 < j3, undefined);
    const m3 = at('> M3 S'), stopped = at('# Checklist stopped: spindle off (M5)');
    c('UI: N after P on the spindle line sends M5 and says so', m3 >= 0 && at('> M5', m3) > m3 && at('> M5', m3) < stopped, undefined);
    c('UI: no alarm on the way', at('ALARM') < 0, undefined);
    const only = at('only the spindle test was sent'), m3b = at('> M3 S', only);
    c('UI: P on the checklist\'s spindle line starts it, Y on that line stops it, before the run',
      only >= 0 && m3b > only && at('> M5', m3b) > m3b && at('> M5', m3b) < at('# Spindle off (M5): ok', m3b) &&
      at('# Spindle off (M5): ok', m3b) < at('# Running sheet J'), undefined);
    c('UI: 14 jogs sent for 14 jog keys', count('> $J=') === 14, count('> $J='));
    c('UI: checklist confirmed, sheet J started', at('# Running sheet J') >= 0, undefined);
    c('UI: the program ran to its M2', done === 'done' && log.filter(l => l === '> M2').length === 1, done);
    c('UI: quit with Q', s.mode === 'menu' && s.canLeave().ok === true, s.canLeave().why);
  }

  // ---- homing asks first ----
  {
    const m = await make();
    const bytes = () => m.bytes.filter(b => b !== 0x3F).length;      // everything but the status poll
    const n = bytes();
    const asked = await m.key('home');
    const again = [await m.key('home'), await m.key('yes'), await m.key({type: 'sheet', letter: 'J'})];
    c('home on the menu only asks: nothing is sent, and a second home, a Yes or a sheet do nothing',
      asked === true && again.join() === 'false,false,false' && m.s.mode === 'home' && m.s.planned === null && bytes() === n,
      `${asked} ${again} ${m.s.mode} ${bytes() - n}`);
    const ends = [];
    for (const a of ['no', 'back', 'abort']) {
      if (m.s.mode !== 'home') await m.key('home');
      ends.push(`${await m.key(a)}:${m.s.mode}`);
    }
    c('No, back and abort close the question and send nothing', ends.join() === 'true:menu,true:menu,true:menu' &&
      bytes() === n && m.sent('$H') === 0 && m.s.messages.at(-1).includes('$H was not sent'), `${ends} ${bytes() - n}`);
    const stray = await m.key('homeYes');
    await m.key('home');
    const p = m.s.dispatch('homeYes');
    const second = await m.s.dispatch('homeYes');
    await p; await m.run(0.5);
    c('only the confirmation sends $H, once; it does nothing off the question', stray === false && second === false &&
      m.sent('$H') === 1 && m.g.homed === true && m.s.mode === 'menu', `${stray} ${second} ${m.sent('$H')}`);
  }
  {
    const m = await ready();
    await m.key('home');
    await m.g.command('G53 G0 X-100 Y-100'); await m.run(0.5);
    const was = m.g.state, homes = m.sent('$H');
    await m.s.dispatch('abort'); await m.run(0.5);
    c('abort on the question with the machine moving still stops it', was === 'Run' && m.count(0x18) === 1 &&
      m.s.mode === 'menu' && m.sent('$H') === homes, `${was} ${m.count(0x18)} ${m.s.mode}`);
  }

  // ---- busy: actions are dropped, not queued; abort gets through ----
  {
    const m = await make();
    await m.s.dispatch('home');
    const p = m.s.dispatch('homeYes');
    const r = [await m.s.dispatch('zero'), await m.s.dispatch({type: 'sheet', letter: 'J'}), m.s.locked,
      m.s.setSettings({dryRun: 3})];
    await p; await m.run(0.5);
    c('busy: while $H is awaited every action is dropped and the settings are locked',
      r.join() === 'false,false,true,false' && m.s.mode === 'menu' && m.s.planned === null && m.g.homed, r.join());
    await m.s.dispatch('home');
    const p2 = m.s.dispatch('homeYes');
    await m.s.dispatch('abort');
    await p2; await m.run(0.5);
    c('busy: abort during $H resets the controller; the machine is not homed',
      m.count(0x18) === 1 && m.g.homed === false && m.log.includes('# $H: ALARM:6'), m.log.slice(-4).join(' | '));
    c('abort during $H never says $H was not sent', !m.s.messages.some(x => x.includes('$H was not sent')), m.s.messages.slice(-4).join(' | '));
  }
  // ---- leaving while $H is awaited: GRBL sends no status then, so the last report still says Idle or Alarm ----
  for (const realistic of [false, true]) {
    for (const [from, act] of [['Alarm', 'homeYes'], ['Idle', 'homeYes'], ['Alarm', 'simSetup']]) {
      const m = from === 'Idle' ? await ready({realistic}) : await make({realistic});
      const name = `${act} from ${from}${realistic ? ', realistic' : ''}`, free = m.s.canLeave().ok;
      if (act === 'simSetup') m.s.simRig = () => [-355, -335];
      else await m.s.dispatch('home');
      const p = m.s.dispatch(act);
      await m.run(0.3);
      const homing = m.sim.state === 'Home' && m.s.busy === 'homing', leave = m.s.canLeave(), n = m.bytes.length;
      c(`${name}: the page may be left before, not while it homes, and it says why`, free && homing && !leave.ok && leave.why.includes('homing') && leave.why.includes('STOP'), `${free} ${homing} ${leave.ok} ${leave.why}`);
      m.s.freeze();
      const wrote = m.bytes.slice(n).join(), said = m.s.messages.at(-1), lines = m.log.filter(l => l.startsWith('> ')).length;
      await p;
      const at = m.sim.mpos.join(); await m.run(2);
      c(`${name}: after the freeze the page does not say that $H was ok`, !m.s.messages.includes('$H: ok'), m.s.messages.at(-1));
      c(`${name}: a freeze sends hold and reset at once, the head stops, and it is not homed`, homing && wrote === '33,24' && m.sim.state === 'Alarm' && m.sim.mpos.join() === at && !m.g.homed &&
        m.s.busy === null && m.s.mode === 'menu' && said.includes('frozen') && said.includes('e-stop'), `${wrote} ${m.sim.state} ${m.g.homed} ${m.s.busy} ${said}`);
      const quiet = m.log.filter(l => l.startsWith('> ')).length === lines, left = m.s.canLeave().ok;
      await m.s.dispatch('home'); await m.s.dispatch('homeYes');
      const just = m.g.state; await m.run(0.5);              // the last report of a homing says Home until the next one
      c(`${name}: after the freeze no line follows, the page may be left, and homing works again`, quiet && left && m.g.homed && m.s.canLeave().ok, `${quiet} ${left} ${m.g.homed} ${just} ${m.s.canLeave().why}`);
    }
  }
  {
    const m = await ready();
    await m.s.dispatch('home');
    m.sim.setSilent(true); m.g.send('G4 P0'); await m.g.clock.sleep(0.3); m.sim.setSilent(false);
    const homes = m.sent('$H'), p = m.s.dispatch('homeYes');
    await m.run(0.3);
    const held = !m.s.canLeave().ok; m.s.freeze(); await p; await m.run(1);
    c('a freeze while $H waits behind a lost ok: it is not sent', held && m.sent('$H') === homes && m.sim.state !== 'Home' && m.s.busy === null, `${held} ${m.sent('$H') - homes} ${m.sim.state}`);
    const l = await ready();
    await l.s.dispatch('home'); const q = l.s.dispatch('homeYes'); await l.run(0.3);
    const before = l.s.canLeave().ok; l.g._lose('cable pulled');
    const after = l.s.canLeave().ok; await q;
    c('the link lost while it homes: the page may be left', !before && after);
    for (const act of ['homeYes', 'simSetup']) {
      const r = await make({realistic: true}); r.s.simRig = () => [-355, -335];
      if (act === 'homeYes') await r.s.dispatch('home');
      const z = r.s.dispatch(act); await r.run(0.3);
      const on = !r.s.canLeave().ok; r.sim.injectBanner(); await r.run(0.5);
      const free = r.s.canLeave().ok, n = r.bytes.length; r.s.freeze();
      c(`${act}: the controller restarts while it homes: the page may be left, and a freeze sends nothing`, on && free && r.s.busy === 'homing' && r.bytes.length === n, `${on} ${free} ${r.s.busy}`);
      await r.s.dispatch('abort'); await z;
    }
    const e = await make({realistic: true});
    await e.s.dispatch('home'); const y = e.s.dispatch('homeYes'); await e.run(0.3);
    const heard = e.sim.write;
    e.sim.write = d => { if (d[0] !== 0x18 && d[0] !== 0x21) heard(d); };
    await e.s.dispatch('abort'); const still = e.sim.state === 'Home';
    e.sim.write = heard; await e.s.dispatch('abort'); await y;
    c('STOP while it homes, realistic, the first one lost, the second heard: the page does not say that $H was ok', still && e.sim.state === 'Alarm' && !e.g.homed && e.s.messages.some(x => x.startsWith('Stopped: reset sent')) && !e.s.messages.includes('$H: ok'), e.s.messages.slice(-2).join(' | '));
    const u = await make(); u.sim.setSilent(true);
    const w = u.s.dispatch('unlockHeader'); await u.run(0.3);
    c('another command awaited, $X: the page may be left', u.s.busy === 'unlock' && u.s.canLeave().ok, u.s.canLeave().why);
    u.sim.setSilent(false); u.sim.injectBanner(); await w;
    const b = await ready(), write = b.sim.write;
    await b.s.dispatch('home'); const h = b.s.dispatch('homeYes'); await b.run(0.3);
    b.sim.write = d => { if (d[0] !== 0x18 && d[0] !== 0x21) write(d); };
    b.s.freeze(); await h; await b.run(1);
    c('a freeze while it homes whose bytes are lost: the homing that ends does not count as homed', b.sent('$H') === 2 && b.log.includes('< ok') && b.sim.state === 'Idle' && !b.g.homed && b.g.pending.length === 0, `${b.sim.state} ${b.g.homed}`);
    const i = await ready(), k = i.bytes.length; i.s.freeze();
    c('a freeze with nothing moving sends nothing', i.bytes.length === k && i.g.homed);
  }
  {
    const m = await ready();
    await m.key('zero');
    const p = m.s.dispatch('confirm');
    const second = await m.s.dispatch('confirm');
    await p;
    c('a double Enter sets X/Y only, never Z0', second === false && m.s.mode === 'zero2' && m.sent('G10 L20 P1 Z0') === 0);
    await m.key(jog('z', -1), 1);
    m.s.step = 10; for (let i = 0; i < 2; i++) await m.key(jog('z', -1), 2.5);
    const p2 = m.s.dispatch('confirm');
    await m.s.dispatch('abort');
    await p2;
    c('abort while Z0 is being set: no lift follows', m.sent('G53 G0 Z-1') === 0 && m.sent('G10 L20 P1 Z0') === 1);
    await m.key('back');
    c('leaving the zero screens sends jog cancel', m.count(0x85) === 1 && m.s.mode === 'menu');
  }
  {
    const m = await ready();
    await toCheck(m);
    while (m.s.checkI < m.s.items.length - 1) await m.yes();
    await m.run(0.5);
    const p = m.s.dispatch('yes');
    await m.s.dispatch('abort');
    await p;
    c('abort during the last Yes: no job starts', m.s.job === null && m.s.mode !== 'run', m.s.mode);
  }
  {
    const m = await ready();
    await toCheck(m);
    while (m.s.checkI < m.s.items.length - 1) await m.yes();
    m.sim.injectBanner(); await m.run(0.5);
    await m.key('yes');
    c('a controller reset during the checklist: the run is refused at the last Yes, and the general items stay to be asked',
      m.s.job === null && m.s.mode === 'plan' && m.log.some(l => l.includes('not been homed')) && !m.s.checked.general, m.s.mode);
  }
  {
    const m = await ready();
    await toCheck(m);
    for (let i = 0; i < 6; i++) await m.yes();
    const before = m.s.messages.slice(0, m.s.checkFrom);
    await m.s.dispatch('spindleTest'); await m.run(0.5);
    const said = m.s.messages.slice(m.s.checkFrom);
    c('what the checklist says (the spindle test) is the window\'s text from checkFrom on; what came before is not',
      said.length === 1 && /^Spindle on \(M3\)/.test(said[0]) && before.length > 0 && !before.some(x => /^Spindle on/.test(x)), said.join(' | '));
    const was = [m.sim.spindle > 0, m.s.armed, m.s.canLeave().ok];
    await m.key('back');
    c('the spindle test arms the leave warning; leaving the checklist sends M5',
      was.join() === 'true,true,false' && m.sim.spindle === 0 && m.s.mode === 'plan' && m.s.canLeave().ok, was.join());
  }

  // ---- a double press of Enter on the zero screen ----
  {
    const zero = async (gap, second = 'confirm') => {
      const m = await ready();
      await m.g.command('G53 G0 Z-30'); await m.g.waitStopped(30);
      await m.key('zero');
      const n = m.sent('G10 L20 P1 Z0'), at = m.g.clock.now();
      const r = [await m.s.dispatch('confirm')];
      await m.g.clock.sleep(gap);
      r.push(await m.s.dispatch(typeof second === 'function' ? second(at) : second));
      return `${r} ${m.s.mode} Z0 ${m.sent('G10 L20 P1 Z0') - n} ${m.s.z0Here}`;
    };
    const quick = await zero(0.12), slow = await zero(0.5), late = await zero(0.6, at => ({type: 'confirm', at: at + 0.12}));
    c('two Enter 120 ms apart set X/Y and not Z0, 500 ms apart both; one pressed after 120 ms but read after 600 ms is ignored',
      quick === 'true,false zero2 Z0 0 false' && slow === 'true,true menu Z0 1 true' && late === quick, `${quick} | ${slow} | ${late}`);
    const m = await ready();
    await m.g.command('G53 G0 Z-30'); await m.g.waitStopped(30);
    m.s.xySet = true;
    await m.key('zero'); await m.s.dispatch('zOnly');
    const early = await m.s.dispatch('confirm');
    await m.g.clock.sleep(0.5);
    const then = await m.s.dispatch('confirm');
    c('after Z the Enter that sets Z0 waits as well', early === false && then === true && m.s.z0Here, `${early} ${then} ${m.s.z0Here}`);
  }
  {
    // the page's clock is real time while the simulator runs 50 times faster: the button's second zero step comes at about the wait, here just within it
    const sim = new SimGrbl(), clock = {now: () => sim.clock.now() / 50, sleep: x => sim.clock.sleep(x * 50)};
    const g = await connect(sim, clock, () => {});
    const tw = new Twin({fx, machine: 'sim', store: memoryStore()});
    const s = new Session({g, fx, src, settings: {st: {stickout: 23}}, simRig: () => tw.centred});
    await s.dispatch('simSetup');
    c('the simulator\'s set-up button sets both zeros at 50x too', s.z0Here && s.xySet && s.mode === 'menu' && s.messages.at(-1).startsWith('Zero set'), `${s.mode} ${s.messages.at(-1)}`);
  }

  // ---- a double press of Yes ----
  {
    const m = await ready(), {s, g} = m;
    await toCheck(m); await m.run(0.5);
    const press = async (...waits) => {
      const from = s.checkI, r = [await s.dispatch('yes')];
      for (const w of waits) { await g.clock.sleep(w); r.push(await s.dispatch('yes')); }
      await g.clock.sleep(0.5);
      return `${s.checkI - from} ${r}`;
    };
    const quick = await press(0.12), slow = await press(0.5), triple = await press(0.12, 0.12);
    c('two Yes 120 ms apart answer one checklist item, 500 ms apart two; three 120 ms apart one',
      quick === '1 true,false' && slow === '2 true,true' && triple === '1 true,false,false', `${quick} | ${slow} | ${triple}`);
    const from = s.checkI, now = g.clock.now();
    await s.dispatch({type: 'yes', at: now});
    await g.clock.sleep(0.6);                              // the page stood still: the second press is read late
    const late = await s.dispatch({type: 'yes', at: now + 0.12});
    c('a second Yes pressed 120 ms after the first but read 600 ms after it is ignored', late === false && s.checkI === from + 1, `${late} ${s.checkI - from}`);
    for (let i = 0; i < 8 && s.items[s.checkI] !== SPINDLE_ITEM; i++) await m.yes();      // bounded: past the spindle item it must fail, not hang
    await m.yes();
    const last = s.items.length - 1, onLast = s.checkI === last;
    await g.clock.sleep(0.12); await s.dispatch('yes');
    c('a double Yes on the spindle item stops at the last item: no job starts', onLast && s.checkI === last && s.mode === 'check' && s.job === null, `${s.checkI} ${s.mode}`);
    await m.yes();
    c('the last item answered on its own starts the run', s.mode === 'run', s.mode);
  }
  {
    const m = await ready();
    await m.key({type: 'sheet', letter: 'J'}); await m.s.dispatch('run');
    const early = await m.s.dispatch('yes'), at = m.s.checkI;
    c('a Yes at once after R does not answer the first item', m.s.mode === 'check' && early === false && at === 0, `${m.s.mode} ${early} ${at}`);
  }

  // ---- the general checks once per page, the clamps every run ----
  {
    const m = await ready();
    await toCheck(m);
    const first = m.s.items.length, lit0 = m.s.lit.join();
    await m.yes();
    const lit1 = m.s.lit;
    await m.yes();
    const lit2 = m.s.lit.join();
    const onClamps = m.s.items[1];
    c('the first run asks all 8; sheet J at stick-out 23 swings no clamp out: its clamp item says so and lights none',
      first === 8 && lit0 === '' && lit1.length === 0 && lit2 === '' && /Swung out at a stop\nNone for this sheet/.test(onClamps) &&
      !m.s.checked.general, `${first} [${lit0}] [${lit1}] [${lit2}]`);
    while (m.s.mode === 'check') await m.yes();
    const ran = m.s.mode === 'run' && m.s.checked.general;
    await m.s.dispatch('abort'); await m.run(1);
    await m.key('back');
    const absent = ['front@15', 'back@341.5'];
    m.s.setSettings({absent, st: {stickout: 20}});
    await m.g.command('$H', 30);
    await m.g.command('G53 G0 X-380 Y-360 Z-1'); await m.g.waitState(x => x.startsWith('Idle'), 30);
    await toCheck(m, 'C');
    const again = [...m.s.items], lit = m.s.lit, parks = new Set(m.s.planned.plan.pockets.flatMap(p => p.clamps));
    c('a second run (sheet C, stick-out 20) asks the clamps only, and lights exactly the clamps its stops swing out',
      ran && again.length === 1 && again[0].includes(', 8 in use') && lit.length > 0 && lit.length === parks.size &&
      lit.every(n => parks.has(n)) && !lit.some(n => absent.includes(n)) && lit.every(n => again[0].includes('\n- ' + n)),
      `${ran} ${m.s.mode} ${again.length} [${lit}] ${m.s.messages.at(-1)}`);
    await m.yes();
    c('the clamps confirmed: the second run starts', m.s.mode === 'run', m.s.messages.at(-1));
    await m.s.dispatch('abort'); await m.run(1);
    const shared = await ready(undefined, undefined, m.s.checked), fresh = await ready();
    await toCheck(shared); await toCheck(fresh);
    c('a session given the page\'s record (a reconnect) asks the clamps only; one with a new record asks all 8',
      shared.s.items.length === 1 && fresh.s.items.length === 8, `${shared.s.items.length} ${fresh.s.items.length}`);
  }
  {
    const m = await ready(undefined, {st: {stickout: 23}, dryRun: 3});
    await start(m);
    const dry = m.s.mode === 'run' && m.s.jobDryRun === 3 && !m.s.checked.general;
    await m.s.dispatch('abort'); await m.run(1);
    await m.key('back');
    m.s.setSettings({dryRun: 0});
    await m.g.command('$H', 30);
    await m.g.command('G53 G0 X-380 Y-360 Z-1'); await m.g.waitState(x => x.startsWith('Idle'), 30);
    await toCheck(m);
    const n = m.s.items.length;
    while (m.s.mode === 'check') await m.yes();
    c('a dry run confirms nothing: the first real cut after it asks all 8, and starting it sets the record',
      dry && n === 8 && m.s.mode === 'run' && m.s.jobDryRun === 0 && m.s.checked.general, `${dry} ${n} ${m.s.mode}`);
  }

  // ---- the spindle test with the bit down in the zero seat, where a dry run leaves it ----
  {
    const m = await ready();
    await m.key({type: 'sheet', letter: 'J'}); await m.key('outline');
    while (m.s.mode === 'check') await m.yes();
    await m.until(() => m.s.mode === 'end');
    const low = m.sim.mpos[2] - m.sim.wco[2];
    await m.key('back');
    await toCheck(m);
    for (let i = 0; i < 6; i++) await m.yes();
    await m.run(0.5);                    // past the wait after a new item: only the busy session drops the Yes below
    let turning = Infinity;
    const p = m.s.dispatch('spindleTest'), early = m.s.dispatch('yes');
    await m.until(() => { if (m.sim.spindle > 0) turning = Math.min(turning, m.sim.mpos[2]); return m.sim.spindle > 0; });
    await p; await early;
    c('after a dry run the bit is at Z0, and the spindle test lifts it to the top before the spindle turns; Y is dropped meanwhile',
      Math.abs(low) < 1e-6 && Math.abs(turning + 1) < 0.01 && m.s.checkI === 6 && m.s.spin, `${low} ${turning} ${m.s.checkI}`);
    await m.s.dispatch('no'); await m.run(0.5);
    await m.g.command('G90 G1 Z0 F2000'); await m.g.waitStopped(20);
    await toCheck(m);
    for (let i = 0; i < 6; i++) await m.yes();
    const starts = m.sim.spindle, q = m.s.dispatch('spindleTest');
    const stopped = await m.s.dispatch('abort'); await q; await m.run(3);
    const z = m.sim.mpos[2] - m.sim.wco[2];
    c('an abort at once after P, as the lift for the spindle test begins, stops it on its way and leaves the spindle off',
      starts === 0 && stopped && m.sim.spindle === 0 && z < 30 && m.s.mode === 'plan', `${m.sim.spindle} ${m.s.mode} ${stopped} ${z}`);
  }

  // ---- the spindle test's M5 lost: the spindle counts as on, and STOP works ----
  const testing = async () => {
    const m = await ready();
    await toCheck(m);
    for (let i = 0; i < 6; i++) await m.yes();
    await m.s.dispatch('spindleTest'); await m.run(0.5);
    const write = m.sim.write;
    m.drop = pred => { m.sim.write = d => { if (!pred(d)) write(d); }; };
    m.hear = () => { m.sim.write = write; };
    m.from = m.bytes.length;
    m.stops = () => m.bytes.slice(m.from).filter(b => b === 0x21 || b === 0x18).join();
    return m;
  };
  const isM5 = d => String.fromCharCode(...d) === 'M5\n';
  for (const [key, act] of [['P', 'spindleTest'], ['Y', 'yes'], ['N', 'no']]) {
    const e = await testing(), clean = e.sim.write;
    e.sim.write = d => clean(isM5(d) ? new TextEncoder().encode('Mx\n') : d);      // garbled on the way: error:N
    await e.s.dispatch(act);
    const err = e.s.messages.at(-1), on = e.sim.spindle > 0 && e.s.spin && e.s.mode === 'check' && e.s.checkI === 6;
    await e.s.dispatch('abort');
    c(`${key} with its M5 garbled: the spindle still counts as on, and STOP stops it`, on && /^M5 not confirmed \(error:/.test(err) && e.stops() === '33,24' && e.sim.spindle === 0, `${on} ${err} ${e.stops()}`);
    const r = await testing();
    r.drop(isM5);
    const w = r.s.dispatch(act); await r.run(0.5); r.sim.injectBanner(); await w;
    c(`${key}, the controller restarts while its M5 is awaited: the spindle does not count as on, and the message says why`, !r.s.spin && r.sim.spindle === 0 && r.s.mode === 'check' && r.s.messages.at(-1).includes('restarted'), r.s.messages.at(-1));
    const m = await testing();
    m.drop(isM5);
    const said = m.s.messages.length;
    await m.s.dispatch(act);
    const says = m.s.messages.slice(said).join(' | ');
    c(`${key} with its M5 lost: the checklist stays on the item, the message says the spindle may be on, never that it is off`,
      m.sim.spindle > 0 && m.s.spin && m.s.mode === 'check' && m.s.checkI === 6 && !m.s.canLeave().ok && says.includes('may still be on') && says.includes('STOP') &&
      says.includes('e-stop') && !/spindle (is )?off/i.test(says), `${m.s.spin} ${m.s.mode} ${m.s.checkI} ${says}`);
    await m.s.dispatch('abort'); await m.run(0.5);
    c(`${key} with its M5 lost: STOP sends hold and reset, and the spindle stops`, m.stops() === '33,24' && m.sim.spindle === 0 && !m.s.spin && m.s.mode === 'plan' && m.s.canLeave().ok, `${m.stops()} ${m.sim.spindle}`);
    const q = await testing();
    q.drop(isM5);
    const p = q.s.dispatch(act); await q.run(0.5);
    const t0 = q.g.clock.now();
    await q.s.dispatch('abort');
    const took = q.g.clock.now() - t0;
    const last = q.s.messages.at(-1), off = q.sim.spindle === 0 && q.stops() === '33,24';
    await p;
    c(`${key}, STOP while its M5 is awaited: hold and reset within a second, and nothing said after STOP's message`, off && took < 1 && last.startsWith('Stopped: reset sent') && q.s.messages.at(-1) === last && !q.s.spin && q.s.mode === 'plan',
      `${took} ${q.stops()} ${q.sim.spindle} ${q.s.messages.at(-1)}`);
  }
  {
    const m = await testing();
    m.drop(d => d[0] === 0x18 || d[0] === 0x21);          // the hold too: the state stays Idle
    await m.s.dispatch('abort');
    const on = m.sim.spindle > 0 && m.s.spin && m.s.mode === 'plan', leave = m.s.canLeave();
    m.hear(); await m.run(0.5);
    const runs = [await m.s.dispatch('run'), await m.s.dispatch('outline')].join(), said = m.s.messages.at(-1);
    const homes = m.sent('$H');
    m.s.mode = 'home'; await m.s.dispatch('homeYes');
    c('after a STOP that was not answered: no homing starts', m.sent('$H') === homes && m.s.messages.at(-1).includes('$H not sent: the spindle may still be on'), m.s.messages.at(-1));
    m.s.mode = 'plan';
    c('after a STOP that was not answered: no run or dry run starts, and leaving says to press STOP', on && !leave.ok && leave.why.includes('press STOP') && runs === 'false,false' && m.s.mode === 'plan' && said.includes('Press STOP'), `${on} ${leave.why} ${runs} ${said}`);
    m.from = m.bytes.length;
    await m.s.dispatch('abort');
    c('after a STOP that was not answered: a second STOP sends hold and reset, and the spindle stops', m.stops() === '33,24' && m.sim.spindle === 0 && !m.s.spin && m.s.messages.at(-1).startsWith('Stopped'), `${m.stops()} ${m.sim.spindle}`);
  }
  {
    const m = await testing(), was = m.s.spin;
    m.sim.injectBanner(); await m.run(0.5);
    c('the controller restarts in the spindle test: the spindle no longer counts as on', was && !m.s.spin && m.sim.spindle === 0);
    const l = await testing();
    l.g._lose('cable pulled'); const held = l.s.canLeave().ok;
    await l.s.dispatch('abort');
    c('link lost in the spindle test: after STOP the page may be left', !held && l.s.canLeave().ok && l.s.messages.at(-1).includes('e-stop'), l.s.messages.at(-1));
  }
  {
    const m = await testing();
    m.drop(d => d[0] === 0x18 || d[0] === 0x21);
    await m.s.dispatch('abort'); m.hear(); await m.run(0.5);
    m.s.mode = 'zero1'; m.s.step = 10; await m.s.dispatch(jog('x', 1)); await m.run(0.3);    // a report that says Jog
    const was = m.g.state; m.from = m.bytes.length;
    await m.s.dispatch('abort');
    c('STOP during a jog with the spindle perhaps on: hold and reset, not only the jog cancel', was.startsWith('Jog') && m.stops() === '33,24' && m.sim.spindle === 0, `${was} ${m.stops()} ${m.sim.spindle}`);
    const f = await testing();
    f.drop(d => d[0] === 0x18 || d[0] === 0x21);
    f.s.freeze(); f.hear(); await f.run(0.5);
    const on = f.sim.spindle > 0 && f.s.spin; f.from = f.bytes.length;
    await f.s.dispatch('abort');
    c('freeze whose hold and reset are lost: the spindle still counts as on, and STOP stops it', on && f.stops() === '33,24' && f.sim.spindle === 0 && !f.s.spin, `${on} ${f.stops()} ${f.sim.spindle}`);
  }
  {
    const m = await testing();
    m.drop(d => d[0] === 0x18 || d[0] === 0x21);
    m.g._readError('read error: break'); await m.run(10); m.hear(); await m.run(0.5);
    const on = m.sim.spindle > 0 && m.s.spin && !m.s.canLeave().ok, homes = m.sent('$H');
    await m.s.dispatch('back'); await m.s.dispatch('home'); await m.s.dispatch('homeYes');
    const refused = m.sent('$H') === homes; m.from = m.bytes.length;
    await m.s.dispatch('abort');
    c('read error in the spindle test, hold and reset lost: the spindle still counts as on, no homing, and STOP stops it', on && refused && m.stops() === '33,24' && m.sim.spindle === 0 && !m.s.spin, `${on} ${refused} ${m.stops()} ${m.sim.spindle}`);
    const q = await ready();
    await toCheck(q);
    for (let i = 0; i < 6; i++) await q.yes();
    const write = q.sim.write; q.sim.write = d => { if (!String.fromCharCode(...d).startsWith('M3')) write(d); };
    const p = q.s.dispatch('spindleTest'); await q.run(0.5);
    await q.s.dispatch('abort');
    const last = q.s.messages.at(-1); await p;
    c("STOP while a sent M3 is awaited: nothing said after STOP's message", q.sent('M3 S10000') === 1 && last.startsWith('Stopped') && q.s.messages.at(-1) === last, q.s.messages.at(-1));
  }
  {
    const m = await ready();
    await toCheck(m);
    for (let i = 0; i < 6; i++) await m.yes();
    await m.run(0.5);
    const write = m.sim.write; m.sim.write = d => { if (!isM5(d)) write(d); };
    const p = m.s.dispatch('yes'); await m.run(0.5);
    await m.s.dispatch('abort'); await p;
    c('Y with no spindle test, STOP while its M5 is awaited: STOP resets and says so', m.count(0x18) === 1 && m.s.mode === 'plan' && m.s.messages.at(-1).startsWith('Stopped'), `${m.count(0x18)} ${m.s.messages.at(-1)}`);
  }
  {
    const m = await ready();
    m.sim.setSilent(true); m.g.send('G4 P0'); await m.g.clock.sleep(0.3); m.sim.setSilent(false);
    m.g.state = 'Alarm';
    const p = m.s.dispatch('unlockHeader'); m.sim.injectBanner(); await p;
    c('$X that was not sent: the page does not say "Unlocked"', m.s.messages.at(-1).startsWith('$X: not sent') && !m.s.messages.at(-1).includes('Unlocked'), m.s.messages.at(-1));
  }
  // ---- STOP while a command waits behind a lost answer: nothing follows the reset ----
  for (const [line, act, wait] of [['M3 S10000', 'spindleTest', 0.5], ['M3 S10000', 'spindleTest', 9.6], ['$H', 'homeYes', 0.5]]) {
    const m = await ready();
    if (act === 'homeYes') await m.s.dispatch('home');
    else { await toCheck(m); for (let i = 0; i < 6; i++) await m.yes(); }
    m.sim.setSilent(true); m.g.send('G4 P0'); await m.g.clock.sleep(0.3); m.sim.setSilent(false);
    const n = m.sent(line), p = m.s.dispatch(act);
    await m.run(wait);
    await m.s.dispatch('abort'); const last = m.s.messages.at(-1); await p; await m.run(1);
    c(`STOP ${wait} s into the wait of ${line} behind a lost ok: it is not sent, and nothing turns or moves`, (act === 'homeYes' || m.s.messages.at(-1) === last) && m.sent(line) === n && m.sim.spindle === 0 && !/^(Home|Run)/.test(m.sim.state) && !m.s.spin && m.s.busy === null, `${m.sent(line)} ${m.sim.spindle} ${m.sim.state}`);
  }

  // ---- a job's stop that was not answered: the spindle counts as on until a banner comes, and STOP works again ----
  const deafCut = async opts => {
    const m = await cutting(opts);
    const write = m.sim.write;
    m.lose = () => { m.sim.write = d => { if (d[0] !== 0x18 && d[0] !== 0x21) write(d); }; };
    m.hear = () => { m.sim.setSilent(false); m.sim.write = write; m.from = m.bytes.length; };
    m.stops = () => m.bytes.slice(m.from).filter(b => b === 0x21 || b === 0x18).join();
    m.from = m.bytes.length;
    return m;
  };
  const ways = {
    'STOP': async m => { m.lose(); await m.s.dispatch('abort'); },
    'a refused line': async m => { m.lose(); m.s.job.items.splice(m.s.job.i, 0, ['line', 'G7 X1', 'bad']); await m.until(() => m.s.mode === 'end', 60); },
    'a silent controller': async m => { m.lose(); m.sim.setSilent(true); await m.until(() => m.s.mode === 'end', 60); },
    'a USB read error': async m => { m.lose(); m.g._readError('read error: break'); await m.until(() => m.s.mode === 'end', 60); },
    'a frozen tab': async m => { m.lose(); m.s.freeze(); },
  };
  for (const [way, stop] of Object.entries(ways)) for (const esc of [false, true]) {
    const m = await deafCut();
    await stop(m);
    const lost = m.sim.spindle > 0;
    m.hear();
    const idle = await m.until(() => m.sim.state === 'Idle' && m.g.state.startsWith('Idle'), 600);
    await m.run(0.5);
    const on = lost && idle && m.sim.spindle > 0 && m.s.spin && m.s.armed, leave = m.s.canLeave();
    let homes = m.sent('$H'), kept = true;
    if (esc) {
      await m.s.dispatch('back'); await m.s.dispatch('home'); await m.s.dispatch('homeYes');
      kept = m.s.mode === 'menu' && m.sent('$H') === homes && m.s.messages.at(-1).includes('Press STOP first');
      await m.key({type: 'sheet', letter: 'J'});
      kept = kept && !await m.s.dispatch('run') && m.s.mode === 'plan';
    }
    m.from = m.bytes.length;
    const r = await m.s.dispatch('abort'); await m.run(0.5);
    const name = `${way} in a cut, hold and reset lost, run out to Idle${esc ? ', Esc' : ''}`;
    c(`${name}: the spindle counts as on, and leaving${esc ? ', homing and a run are' : ' is'} refused`, on && !leave.ok && leave.why.includes('press STOP') && kept, `${lost} ${idle} ${m.s.spin} ${leave.why} ${kept}`);
    c(`${name}: STOP sends hold and reset, and the spindle stops`, r === true && m.stops() === '33,24' && m.sim.spindle === 0 && !m.s.spin && m.s.canLeave().ok &&
      m.s.messages.at(-1).includes('reset') && m.s.messages.at(-1).includes('(spindle off)') && !m.s.runText().join(' ').includes('did not answer'), `${r} ${m.stops()} ${m.sim.spindle} ${m.s.messages.at(-1)}`);
  }
  {
    const m = await deafCut();
    await m.s.dispatch('abort');
    await m.run(0.5);
    const first = m.stops(), off = m.sim.spindle === 0 && !m.s.spin && m.s.canLeave().ok, n = m.s.messages.length;
    m.from = m.bytes.length;
    const again = await m.s.dispatch('abort');
    c('STOP in a cut, answered: one hold and reset, the spindle does not count as on, and a second STOP sends nothing', first === '33,24' && off && again === false && m.stops() === '' && m.s.messages.length === n, `${first} ${off} ${again} ${m.stops()}`);
    const f = await deafCut();
    f.s.freeze(); await f.run(0.5);
    c('a frozen tab in a cut, answered: the spindle does not count as on', f.stops() === '33,24' && f.sim.spindle === 0 && !f.s.spin && f.s.canLeave().ok, `${f.stops()} ${f.s.spin}`);
    const b = await deafCut();
    b.lose(); await b.s.dispatch('abort'); b.hear();
    const on = b.s.spin; b.sim.injectBanner(); await b.run(0.5);
    c('STOP in a cut, not answered, then a banner: the spindle no longer counts as on', on && !b.s.spin && b.s.canLeave().ok);
    const t = await deafCut();
    t.lose(); await t.s.dispatch('abort'); await t.s.dispatch('abort');
    const still = t.s.spin; t.hear(); await t.s.dispatch('abort');
    c('STOP in a cut, not answered twice: a third still stops the spindle', still && t.stops() === '33,24' && t.sim.spindle === 0 && !t.s.spin, `${still} ${t.stops()} ${t.sim.spindle}`);
    const l = await deafCut();
    l.lose(); await l.s.dispatch('abort'); l.g._lose('cable pulled');
    const held = l.s.canLeave().ok; await l.s.dispatch('abort');
    c('STOP in a cut, not answered, then the link lost: after STOP the page may be left', !held && l.s.canLeave().ok && l.s.messages.at(-1).includes('cable pulled') && l.s.messages.at(-1).includes('e-stop'), l.s.messages.at(-1));
    for (const [how, stop] of [['STOP', ways.STOP], ['a refused line', ways['a refused line']]]) for (const idle of [false, true]) {
      const w = await deafCut();
      if (!idle) w.sim.queue.push(['move', [-300, -200, w.sim.mpos[2]], 200, false]);      // still moving when the first stop has given up
      await stop(w);
      if (idle) { w.hear(); await w.until(() => w.sim.state === 'Idle' && w.g.state.startsWith('Idle'), 600); w.lose(); }
      const was = w.g.state, p = w.s.dispatch('abort'); await w.run(1);        // the next STOP: lost too, and it waits
      w.hear(); const busy = w.s.aborting === 1 && w.sim.spindle > 0, t0 = w.g.clock.now();
      await w.s.dispatch('abort');
      const took = w.g.clock.now() - t0, off = w.sim.spindle === 0; await p; await w.run(0.5);
      c(`${how}, not answered, then a lost STOP that waits, the machine ${idle ? 'Idle' : 'moving'}: a STOP pressed meanwhile stops the spindle within a second`,
        busy && was.startsWith(idle ? 'Idle' : 'Run') && off && took < 1 && w.stops().startsWith('33,24') && !w.s.spin && w.s.canLeave().ok && !w.s.runText().join(' ').includes('did not answer'), `${was} ${busy} ${off} ${took} ${w.stops()}`);
    }
    const e = await deafCut();
    e.s.job.items.splice(e.s.job.i, 0, ['line', 'G7 X1', 'bad']); await e.until(() => e.s.mode === 'end', 60);
    const clear = !e.s.spin; e.lose(); await e.s.dispatch('abort');
    const kept = e.s.spin && !e.s.canLeave().ok; e.hear(); await e.s.dispatch('abort'); await e.run(0.5);
    c('a refused line, answered, then a STOP on the last screen that is not: STOP works again', clear && kept && e.stops() === '33,24' && !e.s.spin && e.s.canLeave().ok, `${clear} ${kept} ${e.stops()}`);
    for (const esc of [false, true]) {
      const z = await deafCut();
      z.lose(); await z.s.dispatch('abort'); z.hear();
      if (esc) await z.s.dispatch('back');
      const mode = z.s.mode; z.s.freeze(); const said = z.s.messages.at(-1); await z.run(0.5);
      c(`a frozen tab after a STOP that was not answered${esc ? ', Esc' : ''}: hold and reset, the screen stays, and nothing is said of a spindle test`, z.stops() === '33,24' && z.sim.spindle === 0 && !z.s.spin && z.s.mode === mode && !said.includes('spindle test') && said.includes('e-stop'), `${z.stops()} ${z.s.mode} ${said}`);
    }
    const d = await deafCut();
    d.lose(); d.s.freeze(); d.hear(); d.s.freeze();
    c('two freeze events in a cut, the first one\'s bytes lost: the second stops the spindle, and the run\'s last screen stays, with the e-stop in its text', d.stops() === '33,24' && d.sim.spindle === 0 && d.s.mode === 'end' && d.s.runText().join(' ').includes('e-stop') && !d.s.messages.at(-1).includes('spindle test'), `${d.stops()} ${d.s.mode}`);
    const h = await deafCut();
    h.lose(); await h.s.dispatch('abort'); h.hear(); h.sim.hardLimit(); await h.run(1);
    await h.s.dispatch('abort'); await h.run(0.5);
    c('a limit alarm after a STOP that was not answered: STOP resets with the alarm\'s words, on the screen too', h.sim.spindle === 0 && !h.s.spin && h.s.messages.at(-1).startsWith('ALARM:1: reset sent') && h.s.runText().join(' ').includes('ALARM:1: reset sent'), h.s.messages.at(-1));
    for (const act of ['unlockHeader', 'abort']) {
      const k = await deafCut(); k.s.job.homeNote = HOME_LOW;
      if (act === 'abort') { k.lose(); await k.s.dispatch('abort'); k.hear(); }
      k.sim.hardLimit(); await k.run(1); await k.s.dispatch(act); await k.run(0.5);
      c(`a limit alarm ${act === 'abort' ? 'after a STOP that was not answered, STOP' : 'in a cut, unlock'}: the screen says that the controller answers, and still how high the bit must be before homing`,
        k.s.mode === 'end' && k.s.runText().join(' ').includes('answers again') && k.s.runText().join(' ').includes(HOME_LOW.trim()), k.s.runText().join(' '));
    }
    {
      const k = await deafCut(); k.s.job.homeNote = HOME_LOW;
      k.lose(); await k.s.dispatch('abort'); k.hear(); await k.s.dispatch('abort'); await k.run(0.5);
      c('a STOP that was not answered, then one that is: the message and the screen still say how high the bit must be before homing',
        k.s.messages.at(-1) === 'Stopped: reset sent (spindle off). Re-home before a run.' + HOME_LOW && k.s.runText().includes(k.s.messages.at(-1)), k.s.messages.at(-1));
    }
    // STOP pressed again while the first one waits: for the hold (1 s on: the hold alone goes) or for the banner (6 s on: both go).
    // A press half way is lost as well, so the one that is heard is the third.
    for (const [where, before] of [['in a cut', async () => {}], ['on the last screen of a run that ended in an answered error', async m => {
      m.s.job.items.splice(m.s.job.i, 0, ['line', 'G7 X1', 'bad']); await m.until(() => m.s.mode === 'end', 60);
      m.sim.write('M3 S10000\n'); await m.until(() => m.sim.spindle > 0, 10); m.sim.queue.push(['move', [-300, -200, m.sim.mpos[2]], 200, false]); await m.run(0.5);
    }]]) for (const [at, bytes] of [[1, '33,24'], [6, '33,24']]) {
      const w = await deafCut({realistic: true}); await before(w);
      w.sim.settings[120] = w.sim.settings[121] = w.sim.settings[122] = '1000.000';                // it stands almost at once: the time is STOP's own
      w.lose(); const p = w.s.dispatch('abort'); await w.run(at / 2); const lost = w.s.dispatch('abort'); await w.run(at / 2);
      const on = w.sim.spindle > 0 && w.s.aborting === 2; w.hear();
      const t0 = w.g.clock.now(), q = w.s.dispatch('abort'), now = w.stops();
      await w.until(() => w.sim.spindle === 0, 10);
      const took = w.g.clock.now() - t0; await p; await lost; await q; await w.run(0.5);
      c(`STOP ${where}, hold and reset lost, pressed again twice, the last time ${at} s on and heard: the spindle stops within a second`,
        on && took < 1 && now === (at === 1 ? '33' : '33,24') && w.stops() === bytes && w.sim.spindle === 0 && !w.s.spin && w.s.job.state === 'aborted' && w.s.canLeave().ok &&
        w.s.runText().join(' ').includes('(spindle off)'), `${on} ${took.toFixed(2)} s ${now} | ${w.stops()} ${w.s.job.state} ${w.s.runText().join(' ')}`);
    }
    {
      const w = await deafCut({realistic: true}), alarms = w.g.alarms, slow = [];
      await w.until(() => w.sim.state === 'Run' && w.sim._slowDown()?.total > 1);
      const all = [w.s.dispatch('abort')];
      for (let i = 0; i < 3; i++) { await w.run(0.2); slow.push(Boolean(w.sim.slowing)); all.push(w.s.dispatch('abort')); }
      const early = w.stops(); await Promise.all(all); await w.run(0.5);
      c('STOP in a cut, pressed three times more while the machine slows down: only holds until it stands, then one reset, and no alarm', slow.every(Boolean) && early === '33,33,33,33' &&
        w.stops() === '33,33,33,33,24' && w.g.alarms === alarms && w.sim.state === 'Idle' && w.sim.spindle === 0, `${slow} ${early} | ${w.stops()} ${w.g.alarms - alarms} ${w.sim.state}`);
    }
    // L on the last screen: the last report is from before the lift and says Idle, at any moment between two reports
    for (const [how, end] of [['STOP, answered', async m => { await m.s.dispatch('abort'); }],
      ['a refused line, not answered, then STOP, answered', async m => { await ways['a refused line'](m); m.hear(); await m.s.dispatch('abort'); }],
      ['a refused line, answered', async m => { m.s.job.items.splice(m.s.job.i, 0, ['line', 'G7 X1', 'bad']); await m.until(() => m.s.mode === 'end', 60); }],
      ['a limit alarm, unlock', async m => { m.sim.hardLimit(); await m.run(1); await m.s.dispatch('unlockHeader'); await m.run(0.5); await m.s.dispatch('unlockHeader'); }]]) {
      const got = [];
      for (const wait of [true, false]) for (const phase of [0, 0.05, 0.1, 0.15]) {
        const m = await deafCut(); await end(m);
        m.sim.mpos = [m.sim.mpos[0], m.sim.mpos[1], -30]; await m.run(0.5);
        const seq = m.g.statusSeq; while (m.g.statusSeq === seq) { m.g.poll(); await m.g.clock.sleep(0.005); }
        await m.g.clock.sleep(phase); m.from = m.bytes.length;
        const idle = m.g.state === 'Idle', l = m.s.dispatch('lift'); if (wait) await l;      // STOP after L's answer, or in the same moment as L
        const r = await m.s.dispatch('abort'); await l; await m.run(1);
        got.push(idle && r === true && m.stops() === '33,24' && m.sim.mpos[2] < -29 && m.sim.state === 'Idle');
      }
      c(`the last screen after ${how}: STOP right after L stops the lift, before any report says that the head moves`, got.every(Boolean), got);
    }
    {
      const m = await deafCut(); await m.s.dispatch('abort');
      m.sim.mpos = [m.sim.mpos[0], m.sim.mpos[1], -30]; await m.run(0.5);
      const line = m.g._line.bind(m.g); m.g._line = l => { if (l !== 'ok') line(l); };       // L's answer is lost
      const l = m.s.dispatch('lift'); await m.run(0.3);
      const up = m.g.state === 'Run' && m.g.pending.length === 1 && m.s.busy === 'lift'; m.from = m.bytes.length;
      const p = m.s.dispatch('abort'), now = m.stops(); await p; await m.run(0.5);
      c("STOP during L, whose answer was lost: the hold goes at once, not after a wait for that answer", up && now === '33' && m.stops() === '33,24' && m.sim.state === 'Idle' && m.sim.mpos[2] < -10,
        `${up} ${now} | ${m.stops()} ${m.sim.mpos[2]}`);
      m.g._line = line; await l;
    }
    for (const alarm of [false, true]) {
      const x = await deafCut();
      await ways['a refused line'](x); x.hear();
      if (alarm) { x.sim.hardLimit(); await x.run(1); }
      await x.s.dispatch('abort'); await x.run(0.5);
      const first = x.stops(), state = x.s.job.state; x.from = x.bytes.length;
      const again = await x.s.dispatch('abort');
      c(`a refused line, not answered${alarm ? ', then a limit alarm' : ''}, then STOP, answered: the run counts as aborted, and one more STOP sends nothing`,
        first.endsWith('24') && state === 'aborted' && again === false && x.stops() === '' && x.sim.spindle === 0, `${first} ${state} ${again} ${x.stops()}`);
    }
    const u = await deafCut();
    u.lose(); await u.s.dispatch('abort'); u.hear(); await u.s.dispatch('back'); u.s.simRig = () => [-405, -385];
    const n1 = u.sent('$H'); await u.s.dispatch('simSetup');
    c("after a STOP that was not answered: the simulator's set-up sends no $H", u.sent('$H') === n1 && u.s.messages.at(-1).includes('Press STOP first'), u.s.messages.at(-1));
    for (const act of ['abort', 'freeze']) {
      const q = await deafCut();
      q.lose();
      if (act === 'freeze') { q.g._lose('cable pulled'); q.s.freeze(); }
      else { const p = q.s.dispatch('abort'); q.g._lose('cable pulled'); await p; }
      c(`the link lost at ${act === 'freeze' ? 'a freeze' : 'a STOP'} in a cut: the page may be left`, !q.s.spin && q.s.canLeave().ok, q.s.canLeave().why);
    }
  }

  // ---- STOP with no job and no answer to its reset ----
  {
    const m = await ready();
    await toCheck(m);
    for (let i = 0; i < 6; i++) await m.yes();
    await m.s.dispatch('spindleTest'); await m.run(0.5);
    const n = m.bytes.length, write = m.sim.write, hush = d => { m.bytes.push(...d); };
    m.sim.setSilent(true); m.sim.write = hush;                    // nothing gets through, nothing comes back
    await m.s.dispatch('abort');
    const said = m.s.messages.at(-1), wrote = m.bytes.slice(n).filter(b => b !== 0x3F).join();
    c('STOP in the spindle test, no answer: hold and reset sent; the message says the spindle may be on and to use the e-stop, never "spindle off"',
      m.sim.spindle > 0 && m.g.lost === null && wrote === '33,24' && !said.includes('spindle off') && said.includes('spindle may still be on') &&
      said.includes('e-stop') && m.s.mode === 'plan' && !m.g.homed && m.s.aborting === 0, `${wrote} ${m.sim.spindle} ${said}`);
    m.sim.write = write;
  }
  {
    const m = await ready();
    await toCheck(m);
    for (let i = 0; i < 6; i++) await m.yes();
    await m.s.dispatch('spindleTest'); await m.run(0.5);
    const write = m.sim.write;
    m.sim.write = d => { if (d[0] !== 0x18) write(d); };          // only the reset is lost: the reports go on
    await m.s.dispatch('abort');
    const said = m.s.messages.at(-1);
    c('STOP in the spindle test, only the reset lost: never "spindle off", though the reports still arrive',
      m.sim.spindle > 0 && m.g.stale() < 1 && !said.includes('spindle off') && said.includes('did not answer') && said.includes('e-stop'), `${m.sim.spindle} ${m.g.stale()} ${said}`);
    m.sim.write = write;
  }
  for (const homing of [false, true]) {
    const m = await ready();
    let p = null;
    if (homing) { await m.s.dispatch('home'); p = m.s.dispatch('homeYes'); }
    else await m.g.command('G53 G0 X-100 Y-100');
    await m.run(0.3);
    m.sim.setSilent(true);
    await m.s.dispatch('abort');
    const said = m.s.messages.at(-1);
    c(`STOP ${homing ? 'while homing' : 'on a move'}, no answer: never "spindle off", says to use the e-stop`,
      !said.includes('spindle off') && said.includes('did not answer') && said.includes('e-stop'), said);
    m.sim.setSilent(false); await p;
  }
  for (const homing of [false, true]) {
    const m = await ready();
    let p = null;
    if (homing) { await m.s.dispatch('home'); p = m.s.dispatch('homeYes'); }
    else await m.g.command('G53 G0 X-100 Y-100');
    await m.run(0.3);
    await m.s.dispatch('abort'); await p;
    c(`STOP ${homing ? 'while homing' : 'on a move'}, answered: the message says the spindle is off`,
      m.s.messages.includes('Stopped: reset sent (spindle off). Re-home before a run.'), m.s.messages.slice(-3).join(' | '));
  }

  // ---- an abort under way is busy ----
  {
    const m = await ready();
    await toCheck(m);
    for (let i = 0; i < 6; i++) await m.yes();
    await m.s.dispatch('spindleTest'); await m.run(0.5);
    const p = m.s.dispatch('abort');
    const n = m.sent('M5');
    const r = [await m.s.dispatch('yes'), m.s.locked, m.s.setSettings({dryRun: 3})];
    await p; await m.run(0.5);
    c('while an abort is waiting (spindle test), Yes is dropped, sends nothing and the settings are locked',
      r.join() === 'false,true,false' && m.sent('M5') === n && m.s.checkI === 6 && m.s.mode === 'plan' && m.sim.spindle === 0, r.join());
  }
  {
    const m = await ready();
    await m.g.command('G53 G0 X-100 Y-100'); await m.run(0.5);
    const homes = m.sent('$H'), was = m.g.state;
    const p = m.s.dispatch('abort');
    const r = await m.s.dispatch('home');
    await p; await m.run(0.5);
    c('while an abort is waiting (machine moving), home is dropped and no $H is sent',
      was === 'Run' && r === false && m.s.mode === 'menu' && m.sent('$H') === homes && m.s.busy === null && m.s.aborting === 0, `${was} ${r}`);
    await m.key('home'); await m.key('homeYes', 3);
    c('once the abort is over, home works again', m.g.homed === true && m.sent('$H') === homes + 1);
  }
  {
    const m = await cutting();
    const p = m.s.dispatch('abort');
    const r = await m.s.dispatch('feedPlus');              // the run screen would send it: only the abort stops it
    await p; await m.run(0.5);
    c('while a job is aborting, other actions are dropped', r === false && m.count(0x91) === 0 && m.s.mode === 'end' &&
      m.s.job.state === 'aborted', `${r} ${m.count(0x91)}`);
  }
  {
    const m = await ready();
    await toCheck(m);
    for (let i = 0; i < 6; i++) await m.yes();
    await m.s.dispatch('spindleTest'); await m.run(0.5);
    const n = m.bytes.length, on = m.sim.spindle > 0;
    m.s.freeze();
    const wrote = m.bytes.slice(n).join();
    await m.run(0.5);
    c('freeze during the spindle test: hold and reset at once, spindle off, not homed',
      on && wrote === '33,24' && m.sim.spindle === 0 && m.g.homed === false && m.s.mode === 'plan' && m.s.spin === false, wrote);
  }
  {
    const m = await ready();
    await m.key({type: 'sheet', letter: 'J'});
    m.s.settings = {...m.s.settings};                      // as if a change had not discarded the plan
    const r = await m.s.dispatch('run');
    c('a plan made under other settings cannot be run', r === false && m.s.mode === 'plan', `${r} ${m.s.mode}`);
  }
  {
    // a report that was in flight when the jog was sent still says Idle: no second jog on its strength
    const sent = [];
    const g = {pending: [], state: 'Idle', statusSeq: 5, clock: {now: () => 0}, send: l => sent.push(l), poll() {}, realtime() {}};
    const s = new Session({g, fx, src});
    s.mode = 'zero1';
    const first = await s.dispatch(jog('x', 1));
    g.state = 'Idle'; g.statusSeq = 6;
    const stale = await s.dispatch(jog('x', 1));
    g.statusSeq = 7;
    const next = await s.dispatch(jog('x', 1));
    c('a jog waits for two reports after the last one', first && !stale && next && sent.length === 2, `${first} ${stale} ${next}`);
  }

  // ---- settings guard  ----
  {
    const changes = [{dryRun: 5}, {st: {stickout: 25}}, {absent: ['left@102']}];
    const m = await ready();
    for (const ch of changes) {
      await toCheck(m);
      const before = m.s.settings;
      const refused = m.s.setSettings(ch) === false && m.s.settings === before && m.s.mode === 'check' && m.s.locked;
      await m.key('no');
      const taken = m.s.setSettings(ch) === true && m.s.planned === null && m.s.mode === 'menu';
      const ran = await m.s.dispatch('run');
      c(`settings ${JSON.stringify(ch)}: refused in the checklist; before it, the plan is discarded and Run does nothing`,
        refused && taken && ran === false && m.s.mode === 'menu' && m.s.job === null, `${refused} ${taken} ${ran}`);
    }
    const bad = [{st: {stepdown: 0}}, {st: {tab_every: 0}}, {st: {bit_d: 0}}, {st: {climb: 1}}, {st: {shoes: 1}}, {dryRun: -1}, {dryRun: NaN}, {st: {stickout: -5}}, {st: {nope: 1}}, {absent: ['left@1']}, {x: 1}];
    const before = m.s.settings;
    c('settings: a negative or unknown value is refused and changes nothing',
      bad.every(b => m.s.setSettings(b) === false) && m.s.settings === before);
  }
  {
    const m = await ready(undefined, {st: {stickout: 23}, dryRun: 5});
    await start(m);
    await m.run(2);
    const refused = [{dryRun: 0}, {st: {stickout: 25}}, {absent: ['left@102']}].every(ch => m.s.setSettings(ch) === false);
    c('settings are refused during the run; the dry-run banner is on the run screen',
      refused && m.s.runText()[0] === 'DRY RUN: cutting 5 mm in the air', m.s.runText()[0]);
    await m.until(() => m.s.job.state === 'done');
    c('the job ran with the frozen dry-run lift (final Z = Z0 + 5)',
      Math.abs(m.sim.mpos[2] - (m.sim.wco[2] + 5)) < 1e-6, m.sim.mpos[2] - m.sim.wco[2]);
    m.s.setSettings({dryRun: 0});
    c('a settings change after the run keeps that run\'s banner', m.s.dryRunBanner.includes('5 mm'), m.s.dryRunBanner);
  }

  // ---- leaving, L, feed override, pause text ----
  {
    const m = await cutting();
    const running = [m.s.canLeave().ok, m.s.armed, await m.s.dispatch('lift'), await m.s.dispatch('back')];
    c('while running: the app cannot be left; L and Esc do nothing', running.join() === 'false,true,false,false' &&
      m.sent('G53 G0 Z-1') === 0 && m.s.mode === 'run', running.join());
    const from = m.bytes.length;
    for (const a of ['feedPlus', 'feedMinus', 'feed100']) await m.s.dispatch(a);
    c('feed override goes as the realtime bytes', m.bytes.slice(from).filter(b => b >= 0x90).join() === '145,146,144', m.bytes.slice(from).join());
    await m.key('pause', 1);
    c('a pause says the spindle is still turning',
      m.s.job.state === 'holding' && m.s.runText().some(l => l.includes('SPINDLE IS STILL TURNING')), m.s.runText().join(' | '));
    await m.s.dispatch('abort'); await m.run(1);
    await m.key('lift', 2);
    c('after an abort the screen is end, and L lifts to the top',
      m.s.mode === 'end' && m.s.job.state === 'aborted' && m.sent('G53 G0 Z-1') === 1);
  }

  // ---- the feed override belongs to one run ----
  {
    // starts a run; resolves to the override the controller had when the run's first line came
    const firstLineAt = async (m, begin) => {
      const write = m.sim.write; let first = null;
      m.sim.write = d => { if (first === null && m.s.mode === 'run' && d.at(-1) === 10) first = m.sim.ovr; write(d); };
      await begin(); await m.run(1);
      m.sim.write = write;
      return first;
    };
    const m = await cutting();
    await m.until(() => m.s.mode === 'end');
    const from = m.bytes.length, said = [], ended = m.s.job.state;
    for (let i = 0; i < 5; i++) said.push(await m.s.dispatch('feedPlus'));
    await m.key('back');
    const first = await firstLineAt(m, () => start(m, 'K'));
    c('feed + pressed five times on the end screen: nothing is sent, and the next sheet starts at 100 %', ended === 'done' && said.every(x => x === false) &&
      !m.bytes.slice(from).includes(0x91) && first === 100 && m.s.job.state === 'running', `${ended} ${said} ${first} ${m.s.job.state}`);
    const works = {}, was = m.s.job.state;
    for (const state of ['running', 'stopping', 'at_stop', 'holding', 'done', 'error', 'aborted']) {
      m.s.job.state = state; works[state] = '';
      for (const [a, b] of [['feedPlus', 0x91], ['feedMinus', 0x92], ['feed100', 0x90]]) {
        const n = m.count(b), r = await m.s.dispatch(a);
        works[state] += m.count(b) === n + 1 && r !== false ? 'y' : m.count(b) === n && r === false ? 'n' : '?';
      }
    }
    m.s.job.state = was;
    c('feed keys work while a run is on, paused or at a stop, and not once it is over', JSON.stringify(works) ===
      '{"running":"yyy","stopping":"yyy","at_stop":"yyy","holding":"yyy","done":"nnn","error":"nnn","aborted":"nnn"}', JSON.stringify(works));
    for (const [name, open] of [['cut', 'run'], ['dry run', 'outline']]) {
      const d = await ready();
      for (let i = 0; i < 5; i++) d.sim.write(Uint8Array.of(0x91));     // left there by anything at all
      const left = d.sim.ovr, at = await firstLineAt(d, async () => {
        await d.key({type: 'sheet', letter: 'J'}); await d.key(open);
        while (d.s.mode === 'check') await d.yes();
      });
      c(`a ${name} starts at 100 % whatever the controller was left at: from its first line on`, left === 150 && at === 100 && d.s.dry === (open === 'outline') && d.sim.ovr === 100,
        `${left} ${at} ${d.s.dry} ${d.sim.ovr}`);
    }
  }

  // ---- Space while the machine still slows down: GRBL drops a cycle start until the hold is complete ----
  const feeding = async () => {                           // in a cutting move that takes over a second to stop
    const m = await cutting({realistic: true});
    await m.until(() => m.sim.state === 'Run' && m.sim._slowDown()?.total > 1);
    return m;
  };
  for (const [name, stop] of [['paused with Space', m => m.s.dispatch('pause')], ['hidden and shown', m => { m.s.hidden(); m.s.visible(); }]]) {
    const m = await feeding();
    const seen = [], write = m.sim.write.bind(m.sim);
    m.sim.write = d => { if (d[0] === 0x7E) seen.push(m.sim.slowing ? 'slowing' : m.sim.held ? 'stood' : 'moving'); write(d); };
    await stop(m);
    if (name !== 'hidden and shown') await m.run(0.1);
    const slowing = Boolean(m.sim.slowing);
    await m.s.dispatch('pause'); await m.run(0.5);
    c(`${name}, then Space before the machine stands: one ~, once it stands, and the machine runs on`,
      slowing && seen.join() === 'stood' && m.s.job.state === 'running' && m.sim.held === false && m.g.state === 'Run', `${slowing} ${seen} ${m.s.job.state} ${m.g.state}`);
    await m.until(() => m.s.mode === 'end');
    c(`${name}, then Space early: that run finishes`, m.s.job.state === 'done', m.s.job.message);
  }
  {
    const m = await feeding();
    await m.s.dispatch('pause');
    m.sim.settings[120] = m.sim.settings[121] = '1.000';                  // it needs far longer to stand than Space waits
    m.sim.slowing = m.sim._slowDown();
    const p = m.s.dispatch('pause'), r = await p, said = m.s.messages.at(-1);
    c('a machine that does not stand in time: no ~, the job stays held, and the page says so',
      r === false && m.count(0x7E) === 0 && m.s.job.state === 'holding' && /Hold:1.*still held/.test(said) && m.s.runText().some(l => l.startsWith('PAUSED')), `${r} ${m.count(0x7E)} ${m.s.job.state} ${said}`);
    await m.until(() => m.sim.slowing === null);
    await m.s.dispatch('pause'); await m.run(0.5);
    c('pressed again once it stands, it runs on', m.s.job.state === 'running' && m.g.state === 'Run', `${m.s.job.state} ${m.g.state}`);
  }
  {
    const m = await feeding();
    await m.s.dispatch('pause');
    const p = m.s.dispatch('pause');
    await m.run(0.3); const q = m.s.dispatch('abort');
    await p; await q; await m.run(1);
    c('STOP while Space waits: no ~, position kept, spindle off', m.count(0x7E) === 0 && m.s.job.state === 'aborted' && m.sim.spindle === 0 && m.sim.state === 'Idle', `${m.count(0x7E)} ${m.s.job.state} ${m.sim.state}`);
    const h = await feeding();
    await h.s.dispatch('pause');
    const need = h.sim.slowing.total, w = h.s.dispatch('pause'); await h.run(0.3); h.s.hidden(); await w; await h.run(need);
    c('hidden while Space waits: no ~, the job stays held', h.count(0x7E) === 0 && h.s.job.state === 'holding' && h.g.state === 'Hold:0', `${h.count(0x7E)} ${h.g.state} ${need}`);
  }
  {
    const m = await feeding();
    await m.s.dispatch('pause'); await m.run(3);
    m.sim.setSilent(true);
    const r = await m.s.dispatch('pause');
    c('no status while Space waits: no ~, still held, said', r === false && m.count(0x7E) === 0 && m.s.job.state === 'holding' && m.s.messages.at(-1) === 'No status from the machine: still held.', m.s.messages.at(-1));
  }
  {
    // resumed, paused and resumed again before the next report: the last one still says Hold:0, from the first pause
    const m = await feeding();
    await m.s.dispatch('pause'); await m.run(4);
    await m.s.dispatch('pause'); await m.s.dispatch('pause');
    const old = m.g.state, slowing = Boolean(m.sim.slowing);
    await m.s.dispatch('pause'); await m.run(0.5);
    c('a Hold:0 left from an earlier pause does not count', old === 'Hold:0' && slowing && m.s.job.state === 'running' && m.sim.held === false && m.g.state === 'Run',
      `${old} ${slowing} ${m.s.job.state} ${m.g.state}`);
  }
  {
    // GRBL may answer a `?` before it acts on a `!` it already has: reports that still say Run after the hold are no lost hold
    const m = await feeding(), write = m.sim.write.bind(m.sim);
    const run = new TextEncoder().encode(`<Run|MPos:${m.sim.mpos.map(v => v.toFixed(3)).join()}|Bf:20,254|FS:600,10000>\r\n`);
    await m.s.dispatch('pause');
    let late = 3; m.sim.write = d => { if (d[0] === 0x3F && late-- > 0) m.sim.onData(run); else write(d); };
    await m.s.dispatch('pause'); await m.run(0.5);
    c('reports that still say Run just after the hold do not send the ~ early', late < 0 && m.count(0x7E) === 1 && m.sim.held === false && m.s.job.state === 'running' && m.g.state === 'Run', `${late} ${m.g.state} ${m.s.job.state}`);
  }
  {
    // the hold was lost and then the link fell silent: an old Run releases nothing
    const m = await feeding(), write = m.sim.write.bind(m.sim);
    m.sim.write = d => { if (d[0] !== 0x21) write(d); };
    await m.s.dispatch('pause'); await m.run(0.5);
    const p = m.s.dispatch('pause'); await m.run(0.45); m.sim.setSilent(true);     // both loops move the clock: about 0.55 s into the wait
    c('a silent link after a lost feed hold: no ~, still held, said', await p === false && m.count(0x7E) === 0 && m.s.job.state === 'holding' && m.s.messages.at(-1) === 'No status from the machine: still held.', m.s.messages.at(-1));
  }
  {
    // the page hidden and shown between two looks of the wait; and what the screen says meanwhile
    const m = await feeding();
    await m.s.dispatch('pause');
    const p = m.s.dispatch('pause'); await m.run(0.3);
    const text = m.s.runText().join(' | ');
    m.s.outline = true; const dry = m.s.runText().join(' | '); m.s.outline = false;
    m.s.hidden(); m.s.visible();
    const r = await p; await m.run(4);
    c('hidden and shown at once while Space waits: no ~, the job stays held', r === false && m.count(0x7E) === 0 && m.s.job.state === 'holding' && m.g.state === 'Hold:0', `${r} ${m.g.state}`);
    c('while Space waits the screen says so', text.includes('once the machine has stopped and the spindle turns') && dry.includes('stopped: the spindle is off (dry run)') && !text.includes('Space resumes') && m.s.runText().join().includes('Space resumes'), text);
    await m.s.dispatch('pause'); await m.run(0.5);
    c('pressed again after that, it runs on', m.s.job.state === 'running' && m.g.state === 'Run');
  }
  {
    // the page's timers stall past the whole wait with the machine standing: the words do not say it still moves
    const m = await feeding();
    await m.s.dispatch('pause'); await m.run(4);
    const sleep = m.g.clock.sleep; m.g.clock.sleep = s => { m.g.clock.sleep = sleep; const r = sleep(6); m.g.poll(); return r; };     // and the page's own tick asks once
    const r = await m.s.dispatch('pause'), said = m.s.messages.at(-1);
    c('a stall as long as the wait: held and said, or run on, never "not stopped" of a machine that stands', r === true || (/still held/.test(said) && !/Hold:0/.test(said)), `${r} ${said}`);
  }
  {
    // the feed hold itself was lost: the machine runs on under a page that says PAUSED; Space must not wait for a stop
    const m = await feeding(), write = m.sim.write.bind(m.sim);
    m.sim.write = d => { if (d[0] !== 0x21) write(d); };
    await m.s.dispatch('pause'); await m.run(0.5);
    const t0 = m.sim.t; await m.s.dispatch('pause'); const took = m.sim.t - t0;
    await m.run(0.5);
    c('a feed hold that never arrived: Space puts the page back to running', m.s.job.state === 'running' && m.sim.state === 'Run' && took < 2, `${m.s.job.state} ${took}`);
  }

  // ---- hide in each job state ----
  const HOLD = 0x21, START = 0x7E, SPIN = 0x9E;
  {
    const m = await cutting();
    const h = m.count(HOLD);
    m.s.hidden(); await m.run(0.5);
    c('hidden while running: one feed hold, the job holds', m.count(HOLD) === h + 1 && m.s.job.state === 'holding');
    await m.run(28.5);
    const early = m.count(SPIN);
    c('hidden: no 0x9E before 30 s', early === 0, early);
    await m.run(2.5);
    c('hidden 31 s: 0x9E once, the spindle stopped and confirmed by a report',
      m.count(SPIN) === 1 && m.sim.accessory === false && m.s.spindleStopped === true);
    await m.run(20);
    c('reports without Ov: do not keep a stale A:S: still judged off, still one 0x9E',
      m.g.status.A === 'S' && m.s.spindleStopped === true && m.count(SPIN) === 1, `${m.g.status.A} ${m.count(SPIN)}`);
    const starts = m.count(START);
    await m.s.dispatch('pause');
    c('while hidden, Space does not release the hold', m.count(START) === starts && m.s.job.state === 'holding');
    m.s.visible();
    c('visible: says why it held and that the spindle is stopped',
      m.s.messages.at(-1) === 'Held: the window was hidden. Spindle stopped.' && m.s.runText().some(l => l.includes('spindle is stopped')), m.s.messages.at(-1));
    const spinup = m.s.job.plan.st.spinup;
    let t9e = null, tStart = null;
    const write = m.sim.write.bind(m.sim);
    m.sim.write = d => { if (d[0] === SPIN) t9e = m.sim.t; if (d[0] === START) tStart = m.sim.t; write(d); };
    await m.s.dispatch('pause');
    c('visible + Space: 0x9E restores the spindle, then ~ after the spin-up time',
      m.count(SPIN) === 2 && m.sim.accessory === true && m.s.job.state === 'running' && tStart - t9e >= spinup,
      `${m.count(SPIN)} ${tStart - t9e}`);
    await m.until(() => m.s.mode === 'end');
    c('that run finishes', m.s.job.state === 'done', m.s.job.message);
  }
  {
    const m = await cutting();
    await m.key('pause', 1);
    const h = m.count(HOLD);
    m.s.hidden(); await m.run(31);
    c('hidden in a Space hold: no second feed hold; 0x9E once after 30 s',
      m.count(HOLD) === h && m.count(SPIN) === 1 && m.s.spindleStopped && m.s.hiddenHold === false);
    // hidden again while the restart is awaited: the hold stays, and the spindle is stopped again later
    m.s.visible();
    const starts = m.count(START);
    const p = m.s.dispatch('pause');
    await m.until(() => m.count(SPIN) === 2);
    m.s.hidden();
    await p;
    c('hidden during the restart: no cycle start', m.count(START) === starts && m.s.job.state === 'holding');
    await m.run(31);
    c('and 30 s later the spindle is stopped again', m.count(SPIN) === 3 && m.sim.accessory === false);
  }
  {
    const m = await cutting({ignore9E: true});
    m.s.hidden(); await m.run(45);
    c('an ignored 0x9E: sent once, never again blind, not taken as stopped',
      m.count(SPIN) === 1 && m.s.spindleStopped === false && m.s.runText().some(l => l.includes('STILL TURNING')));
    m.s.visible();
    await m.s.dispatch('pause'); await m.run(0.5);
    c('then Space resumes with no further 0x9E', m.count(SPIN) === 1 && m.s.job.state === 'running');
  }
  {
    const m = await cutting();
    m.s.hidden(); await m.run(31);
    m.s.visible();
    m.sim.ignore9E = true;
    const starts = m.count(START);
    const r = await m.s.dispatch('pause');
    c('a restart that never shows the spindle on stays held, and says so',
      r === false && m.s.job.state === 'holding' && m.count(START) === starts && m.s.messages.at(-1).startsWith('Spindle did not restart'),
      m.s.messages.at(-1));
    m.sim.ignore9E = false;
    await m.s.dispatch('pause'); await m.run(0.5);
    c('pressed again, it restarts and resumes', m.s.job.state === 'running' && m.sim.accessory === true && m.count(START) === starts + 1);
  }
  {
    const m = await ready();
    await start(m);
    await m.s.dispatch('pause');                          // before anything was sent: the spindle is off
    m.s.hidden(); await m.run(31); m.s.visible();
    await m.s.dispatch('pause'); await m.run(0.5);
    c('a pause before the first M3: no 0x9E, plain resume', m.count(SPIN) === 0 && m.s.job.state === 'running');
    await m.until(() => m.sim.spindle > 0);
    await m.until(() => m.sim.spindle === 0);
    const state = m.s.job.state;
    await m.s.dispatch('pause'); await m.run(0.2);
    const held = m.s.job.state, starts = m.count(START);
    m.s.hidden(); await m.run(31); m.s.visible();
    await m.s.dispatch('pause'); await m.run(0.5);
    const after = m.s.job.state;
    c('a pause after the final M5: no 0x9E, plain resume', state === 'running' && held === 'holding' &&
      m.count(START) === starts + 1 && ['running', 'done'].includes(after) && m.count(SPIN) === 0, `${state} ${held} ${after}`);
  }
  {
    // stopping, at_stop and ended: nothing is sent and no M0 is released
    const m = await ready(undefined, {st: {stickout: 20}});
    await start(m, 'C');
    const quiet = async label => {
      const h = m.count(HOLD), st = m.count(START), state = m.s.job.state;
      m.s.hidden();
      const sync = [m.count(HOLD) - h, m.count(START) - st];
      return {state, h, st, sync, label};
    };
    await m.until(() => m.s.job.state === 'stopping');
    const a = await quiet('stopping');
    await m.until(() => m.s.job.state === 'at_stop');
    await m.run(35);
    c('hidden while stopping: nothing sent, it reaches the stop and stays there for 35 s',
      a.sync.join() === '0,0' && m.count(HOLD) === a.h && m.count(START) === a.st && m.count(SPIN) === 0 && m.s.job.state === 'at_stop');
    m.s.visible();
    const b = await quiet('at_stop');
    await m.run(35);
    c('hidden at a stop: nothing sent, the M0 is not released',
      m.count(HOLD) === b.h && m.count(START) === b.st && m.count(SPIN) === 0 && m.s.job.state === 'at_stop');
    // Continue, then the page is hidden before the M0 is answered
    m.s.visible();
    const p = m.s.dispatch('continue');
    m.s.hidden();
    await p; await m.run(0.5);
    c('hidden while Continue is being answered: the resumed job is held at once', m.s.job.state === 'holding' && m.s.hiddenHold);
    await m.s.dispatch('abort'); await m.run(1);
    const e = await quiet('ended');
    await m.run(35);
    c('hidden after the job ended: nothing sent', m.count(HOLD) === e.h && m.count(START) === e.st && m.count(SPIN) === 0);
  }

  {
    // each clamp stop asks in its own window and lights the clamps it names: out at a park stop, back at an unpark stop
    const m = await ready(undefined, {st: {stickout: 20}});
    await start(m, 'C');
    await m.until(() => m.s.job.state === 'at_stop');
    const p1 = m.s.job.plan.pockets.find(p => p.clamps.length), a = m.s.stopAsk, lit = m.s.lit.join();
    c('sheet C, stop 1 (park): a window names the clamps the stop swings out, lights exactly those, and asks for C',
      m.s.job.stopMsg[0] === 'park' && a !== null && a.clamps.join() === p1.clamps.join() && lit === p1.clamps.join() &&
      a.clamps.every(n => a.text.includes(n)) && /^Sheet C, stop 1 of 10: swing/.test(a.title) && /Press \*\*C\*\* once/.test(a.text),
      `${a?.title} | ${a?.text} | [${lit}]`);
    await m.s.dispatch('continue');
    await m.until(() => m.s.job.state === 'at_stop');
    const back = m.s.stopAsk;
    c('stop 2 (swing back after the pocket): its own window asks for the same clamps back square and tightened, lit',
      m.s.job.stopMsg[0] === 'unpark' && back !== null && back.key !== a.key && back.clamps.join() === p1.clamps.join() &&
      m.s.lit.join() === p1.clamps.join() && /^Sheet C, stop 2 of 10: swing clamps back$/.test(back.title) &&
      /back square to their rails and tightened\?\*\* Press \*\*C\*\* once/.test(back.text), `${back?.title} | ${back?.text}`);
    await m.s.dispatch('continue');
    await m.until(() => m.s.job.state === 'at_stop');
    const b = m.s.stopAsk;
    c('stop 3 (park before pocket 3): a new window (its own key) for clamp front@245, lit',
      b !== null && b.key !== a.key && /stop 3 of 10: swing a clamp out$/.test(b.title) && b.clamps.join() === 'front@245' &&
      m.s.lit.join() === 'front@245' && /Clamp front@245 \(lit in the view\): is it swung out/.test(b.text), `${b?.title} | ${b?.text}`);
    await m.s.dispatch('abort'); await m.run(1);
    c('after an abort no stop window is asked and nothing is lit', m.s.stopAsk === null && m.s.lit.length === 0, m.s.job.state);
  }
  {
    // tip-bolt clamps are taken off, not swung, in the stop windows of a dry run too
    const m = await ready(undefined, {st: {tipbolt: true}});
    await m.s.dispatch({type: 'sheet', letter: 'C'}); await m.s.dispatch('outline');
    while (m.s.mode === 'check') await m.yes();
    await m.until(() => m.s.job.state === 'at_stop');
    const a = m.s.stopAsk;
    await m.s.dispatch('continue');
    await m.until(() => m.s.job.state === 'at_stop');
    const b = m.s.stopAsk;
    c('sheet C, tip-bolt clamps, dry run: the stop windows say take off, then put back; none says swing or slide',
      m.s.dry && /: take (a clamp|clamps) off$/.test(a.title) && /take out the fence bolt/.test(a.text) && /off the fixture and clear of the machine\?/.test(a.text) &&
      /: put (a clamp|clamps) back$/.test(b.title) && b.text.includes(`tip ${b.clamps.map(n => m.s.job.plan.reach[n]).join(', ')} mm past`) && b.clamps.every(n => b.text.includes(`| ${n} | ${m.s.job.plan.reach[n]} |`)) && /\n- heel on the board\n/.test(b.text) && b.clamps.some(n => m.s.job.plan.reach[n] > 12) && /tightened\?/.test(b.text) && a.clamps.length > 0 &&
      !/sw[iu]ng|slid/.test(a.title + a.text + b.title + b.text),
      [a.title, a.text, b.title, b.text].join(' | '));
    await m.s.dispatch('abort'); await m.run(1);
  }
  {
    // a dry run lifts every Z: the stop window says where the head really is
    const m = await ready(undefined, {st: {stickout: 20}});
    m.s.setSettings({dryRun: 5});
    await start(m, 'C');
    await m.until(() => m.s.job.state === 'at_stop');
    const a = m.s.stopAsk;
    c(`a dry run (lift 5): the stop window gives the lifted height, Z40`, m.s.jobDryRun === 5 &&
      (a?.text ?? '').startsWith(`! Head lifted to Z40,`),
      `${m.s.jobDryRun} | ${a?.text}`);
    await m.s.dispatch('abort'); await m.run(1);
  }

  // ---- freeze and a reset the app did not send ----
  {
    const m = await ready();
    await toCheck(m);
    while (m.s.checkI < m.s.items.length - 1) await m.yes();
    await m.run(0.5);
    const p = m.s.dispatch('yes');
    m.s.freeze();
    await p;
    c('freeze during the last Yes: no job starts', m.s.job === null && m.s.mode !== 'run', m.s.mode);
  }
  for (const where of ['running', 'holding', 'at_stop']) {
    const m = where === 'at_stop' ? await ready(undefined, {st: {stickout: 20}}) : await cutting();
    if (where === 'at_stop') { await start(m, 'C'); await m.until(() => m.s.job.state === 'at_stop'); }
    if (where === 'holding') await m.key('pause', 0.5);
    const was = m.s.job.state, n = m.bytes.length;
    m.s.freeze();
    const now = [m.s.job.state, m.g.homed, m.g.pending.length, m.bytes.slice(n).join()];
    await m.run(1);
    const k = m.bytes.filter(x => x === START).length;
    await m.s.dispatch('pause'); await m.s.dispatch('continue'); await m.run(0.5);
    c(`freeze while ${where}: aborted at once (hold, then reset), Space and C do nothing, the spindle is off`,
      was === where && now.join('|') === 'aborted|false|0|33,24' && m.s.mode === 'end' && m.s.job.state === 'aborted' &&
      m.bytes.filter(x => x === START).length === k && m.sim.spindle === 0 && m.s.job.message.includes('frozen'), `${was} ${now.join('|')}`);
    await m.key('back');
    await m.key('unlock');
    await m.key({type: 'sheet', letter: where === 'at_stop' ? 'C' : 'J'});        // J cannot be planned at stick-out 20
    const mode = m.s.planned ? m.s.mode : 'none';
    await m.key('run');
    c(`freeze while ${where}: the next run is refused until $H`,
      mode === 'plan' && m.s.mode === 'plan' && m.log.some(l => l.includes('Cannot run') && l.includes('not been homed')), `${mode} ${m.s.mode}`);
  }
  {
    const m = await cutting();
    m.sim.injectBanner(); await m.run(0.5);
    c('a banner mid-run aborts the job and shows the end screen',
      m.s.mode === 'end' && m.s.job.state === 'aborted' && m.g.homed === false && m.s.messages.at(-1).includes('reset during the run'), m.s.job.state);
  }

  // ---- a limit alarm outside a run: GRBL hears only the reset, and the last state shown is the one before it ----
  for (const [last, act] of [['Jog', 'abort'], ['Idle', 'abort'], ['Jog', 'unlockHeader'], ['Idle', 'unlockHeader'], ['Idle', 'unlock']]) {
    const m = await make();
    await m.g.command('$H', 30); await m.run(0.5);
    m.s.mode = act === 'unlock' ? 'menu' : 'zero1';
    if (last === 'Jog') { m.g.send('$J=G91 G21 X50 F1000'); await m.run(0.5); }
    const before = m.g.state;
    m.sim.hardLimit(); await m.run(3);
    const what = `limit alarm, last state ${last}, ${act}`, told = m.s.messages.filter(x => x.startsWith('ALARM:1 (')).length;
    c(`${what}: said once, shown as an alarm`, before === last && m.g.state === last && told === 1 && m.s.alarmed, `${before} ${m.g.state} ${told}`);
    const n = m.count(0x18), x = m.sent('$X');
    await m.key(act);
    const unlocks = act !== 'abort';
    c(`${what}: one reset, ${unlocks ? 'then $X: Idle' : 'no $X: Alarm'}`, m.count(0x18) === n + 1 && m.sent('$X') === x + (unlocks ? 1 : 0) &&
      m.g.critical === null && m.g.state === (unlocks ? 'Idle' : 'Alarm') && m.s.busy === null, `${m.count(0x18) - n} ${m.g.state} ${m.s.messages.at(-1)}`);
    const [h] = await m.g.command('$H', 30);
    c(`${what}: $H is answered ok`, h === 'ok' && m.g.homed, h);
  }
  {
    const m = await make();
    await m.g.command('$H', 30); await m.run(0.5);
    m.sim.hardLimit(); await m.run(0.5);
    const n = m.sent('$H');
    await m.key('home'); await m.key('homeYes');
    c('limit alarm: Home is not sent, and says to press STOP', m.sent('$H') === n && m.s.busy === null && m.s.messages.at(-1).includes('Press STOP'), m.s.messages.at(-1));
    const t3 = m.g.clock.now(), said = m.s.messages.length;
    m.s.simRig = () => [-380, -360];
    await m.s.dispatch('simSetup');
    c('limit alarm: the simulator setup is refused at once', m.sent('$H') === n && m.g.clock.now() === t3 && m.s.messages.length === said + 1 && m.s.messages.at(-1).includes('Press STOP'), m.s.messages.at(-1));
    m.sim.setSilent(true);
    const x = m.sent('$X'), r = await m.s.dispatch('unlockHeader');
    c('limit alarm: no banner after the reset: no $X, says to use the e-stop, still locked', r === false && m.sent('$X') === x && m.g.critical === 1 &&
      m.s.messages.at(-1).includes('did not answer') && m.s.messages.at(-1).includes('e-stop'), m.s.messages.at(-1));
    m.sim.setSilent(false);
    await m.key('abort');
    c('limit alarm: STOP tried again gets the banner', m.g.critical === null && m.s.messages.at(-1).includes('answers again'), m.s.messages.at(-1));
    m.sim.hardLimit(); await m.run(0.5);
    c('a second limit alarm is said again', m.s.messages.filter(l => l.startsWith('ALARM:1 (')).length === 2);
    m.g.lost = 'link closed';
    await m.s.dispatch('abort');
    c('limit alarm, link lost: STOP does not say reset sent', m.s.messages.at(-1).includes('may not have reached') && !m.s.messages.at(-1).includes('reset sent'), m.s.messages.at(-1));
  }
  // GRBL drops a reset in the first half second after the alarm: a press then still gets through, within a second
  for (const [code, act, after] of [[1, 'abort', 0.05], [1, 'unlockHeader', 0.05], [1, 'abort', 0.45], [1, 'unlockHeader', 0.45], [2, 'abort', 0.1], [2, 'unlockHeader', 0.1], [2, 'abort', 3]]) {
    const m = await make();
    await m.g.command('$H', 30); await m.run(0.5);
    if (code === 1) m.sim.hardLimit(); else await m.g.command('G53 G0 X50');
    await m.run(after, 0.01);
    const was = m.g.critical, t0 = m.g.clock.now(), x = m.sent('$X');
    await m.s.dispatch(act);
    const took = m.g.clock.now() - t0;
    c(`ALARM:${code}, ${act} ${after} s after it: out of the lock within 1 s`, was === code && m.g.critical === null && !m.sim.locked && took < 1 &&
      m.sent('$X') === x + (act === 'abort' ? 0 : 1), `${was} ${took.toFixed(2)} s ${m.s.messages.at(-1)}`);
    if (act === 'abort') c(`ALARM:${code}, STOP ${after} s after it: unlock right after it is taken`, await m.s.dispatch('unlockHeader') === true && m.sent('$X') === x + 1, m.s.messages.at(-1));
  }
  {
    const m = await make();
    await m.g.command('$H', 30); await m.run(0.5);
    m.sim.hardLimit(); await m.run(0.05, 0.01);
    const x = m.sent('$X'), p = m.s.dispatch('unlockHeader');
    await m.g.clock.sleep(0.1); await m.s.dispatch('abort');
    const r = await p;
    c('limit alarm: STOP while Unlock waits for the banner: no $X, still in Alarm', r === false && m.sent('$X') === x && m.g.critical === null && m.sim.state === 'Alarm' && m.s.busy === null, `${r} ${m.sim.state}`);
    m.g.critical = 1; m.g.state = 'Jog';
    c('limit alarm: the app may be left', m.s.canLeave().ok);
  }
  for (const act of ['abort', 'unlockHeader']) {
    const m = await ready();
    await toCheck(m);
    while (m.s.mode === 'check' && m.s.items[m.s.checkI] !== SPINDLE_ITEM) await m.yes();
    await m.s.dispatch('spindleTest'); await m.run(0.5);
    const was = m.s.spin && m.sim.spindle > 0;
    m.sim.hardLimit(); await m.run(0.1);
    await m.s.dispatch(act);
    c(`limit alarm in the spindle test, ${act}: the checklist is over, the spindle off`, was && m.s.mode === 'plan' && !m.s.spin && m.sim.spindle === 0 && m.g.critical === null, `${was} ${m.s.mode} ${m.s.spin}`);
  }
  {
    const m = await ready();
    await m.g.command('G53 G0 Z-45'); await m.g.waitStopped(60);
    m.s.mode = 'zero2'; m.s.z0Here = false;
    const p = m.s.dispatch('confirm');
    await m.until(() => m.sim.mpos[2] > -40 && m.sim.state === 'Run', 30);
    const t0 = m.g.clock.now();
    m.sim.hardLimit(); await p;
    c('limit alarm in the lift after Z0: ends at once, not called lifted, the zero not taken', m.g.clock.now() - t0 < 1 && !m.s.z0Here && m.s.messages.at(-1).startsWith('Zero not finished: ALARM:1'), `${(m.g.clock.now() - t0).toFixed(1)} s ${m.s.messages.at(-1)}`);
  }
  {
    const m = await cutting();
    m.sim.hardLimit(); await m.run(0.1);
    const t0 = m.g.clock.now();
    await m.s.dispatch('abort');
    c('limit alarm in a run, STOP right after: out of the lock within 1 s', m.g.critical === null && !m.sim.locked && m.g.clock.now() - t0 < 1, `${(m.g.clock.now() - t0).toFixed(2)} s ${m.s.messages.at(-1)}`);
  }

  // ---- the simulator's setup button ----
  {
    const m = await make({realistic: true});
    const n = m.bytes.length, took = await m.s.dispatch('simSetup');
    c('simSetup without a simRig (a real machine): dropped, nothing written',
      took === false && m.bytes.length === n && m.s.mode === 'menu', `${took} ${m.bytes.length - n}`);
  }
  const rigged = async () => {
    const m = await make({realistic: true});
    const tw = new Twin({fx, machine: 'sim', store: memoryStore()}).attach(m.g);
    tw.rigAt = [-20, -30]; tw.rigFromZero = true;                 // a bad zero by hand, remembered
    m.s.simRig = () => { tw.event('rigCentred'); return tw.centred; };
    return {...m, tw};
  };
  {
    const m = await rigged();
    const took = await m.s.dispatch('simSetup'); await m.run(3); m.tw.frame(m.g.clock.now());
    const at = m.tw.centred, wco = m.g.wco;
    c('simSetup: homed, both zeros at the centred rig, lifted to the top, back on the menu',
      took === true && m.s.mode === 'menu' && m.s.busy === null && m.g.homed && m.s.xySet &&
      Math.hypot(wco[0] - at[0], wco[1] - at[1]) < 0.01 && Math.abs(wco[2] - SIM_Z0) < 0.01 && Math.abs(m.g.mpos[2] - TOP_Z) < 0.01,
      `${m.s.mode} ${wco} ${at}`);
    c('simSetup: the twin draws the rig where it is centred for the zero seat, Z known, no "rig moved"',
      m.tw.rigAt.join() === at.join() && m.tw.zKnown && m.tw.zeroOff === null, `${m.tw.rigAt} ${m.tw.zKnown}`);
    // pressed again at once, while the lift to the top may still run: the head's place is known, so no second homing
    const t0 = m.g.clock.now();
    const again = await m.s.dispatch('simSetup'), took2 = m.g.clock.now() - t0;
    await m.run(3); m.tw.frame(m.g.clock.now());
    const wco2 = m.g.wco;
    c('simSetup pressed again when homed: no second $H, the lift to the top first, under 8 s, the same zeros, at the top, on the menu',
      again === true && m.sent('$H') === 1 && m.sent('G53 G0 Z-1') === 3 && took2 < 8 && m.s.mode === 'menu' &&
      m.s.busy === null && m.g.homed && Math.hypot(wco2[0] - at[0], wco2[1] - at[1]) < 0.01 &&
      Math.abs(wco2[2] - SIM_Z0) < 0.01 && Math.abs(m.g.mpos[2] - TOP_Z) < 0.01 && m.sent('G10 L20 P1 Z0') === 2,
      `${again} $H ${m.sent('$H')} lift ${m.sent('G53 G0 Z-1')} ${took2.toFixed(2)} s ${m.s.mode} ${wco2}`);
    await m.key({type: 'sheet', letter: 'J'}); await m.key('run');
    c('simSetup: a sheet then passes the preflight', m.s.mode === 'check', m.s.messages.at(-1));
  }
  for (const [what, when] of [['homing', m => m.s.busy === 'homing' && /^Home/.test(m.sim.state)],
    ['the move to the seat', m => m.s.mode === 'zero1' && m.sim.state === 'Run'],
    ['the move down', m => m.s.mode === 'zero2' && m.sim.state === 'Run']]) {
    const m = await rigged();
    let done = false;
    const run = m.s.dispatch('simSetup').then(() => { done = true; });
    const seen = await m.until(() => done || when(m), 120) && !done;
    await m.s.dispatch('abort'); await run; await m.run(1);
    c(`simSetup, STOP during ${what}: ends on the menu, not homed, no Z0`,
      seen && m.s.mode === 'menu' && m.s.busy === null && !m.g.homed && m.sent('G10 L20 P1 Z0') === 0, `${seen} ${m.s.mode} ${m.g.homed}`);
  }

  // STOP at once after each of the setup's moves is written, before the controller has read it
  for (const line of ['G53 G0 X', 'G53 G0 Z', 'G53 G0 Z-1']) {
    const m = await rigged();
    Object.assign(m.sim.settings, {120: '10000.000', 121: '10000.000', 122: '10000.000'});     // stops at once: how soon STOP acts is what is checked
    const send = m.g.send.bind(m.g);
    let stop = null, from = null;
    m.g.send = (l, tag) => {
      const e = send(l, tag);
      if (!stop && l.startsWith(line)) { from = [...m.sim.mpos]; stop = Promise.resolve().then(() => m.s.dispatch('abort')); }
      return e;
    };
    await m.s.dispatch('simSetup');
    const took = stop && await stop; await m.run(1);
    const moved = from ? Math.hypot(...m.sim.mpos.map((v, k) => v - from[k])) : NaN;
    c(`simSetup, STOP as soon as ${line} is sent: the head is held, reset sent, not homed, on the menu`,
      took === true && moved < 2 && !m.g.homed && m.s.mode === 'menu' && m.s.busy === null && m.g.pending.length === 0,
      `${took} moved ${moved.toFixed(2)} ${m.g.homed} ${m.s.mode}`);
  }

  // ---- parking at the back and coming back to the zero corner: a real machine's offsets, the tip 21 mm over the board at the top ----
  const parkable = async (z = -22.2, st = {}) => {
    const m = await make({realistic: true}, {st: {stickout: 40, tipbolt: true, ...st}});
    await m.g.command('$H', 60);
    await m.g.command('G53 G0 X-377 Y-319 Z-12.2'); await m.g.waitStopped(60);
    await m.g.command(`G10 L20 P1 X-25 Y-25 Z${-12.2 - z}`); await m.run(1);
    m.path = [];
    const write = m.sim.write.bind(m.sim);
    m.sim.write = d => { m.path.push([...m.sim.mpos]); write(d); };        // a status request every 0.2 s samples the way
    return m;
  };
  // the least gap beside the bit, over a way in machine coordinates with the tip `tip` over the board, to what stands less than 3 mm under it
  const gapOf = (m, way, tip) => {
    const kind = m.s.settings.st.tipbolt ? 'tipbolt' : false, each = v => Object.fromEntries(fx.CLAMPS.map(([r, s]) => [`${r}@${s}`, v]));
    const line = way.map(q => [q[0] + 352, q[1] + 294]);
    let least = Infinity;
    for (const T of [6.35, 12.7]) for (let k = 0; k < (kind ? 65 : 3); k++) {
      for (const ob of obstacles(T, [], kind ? {} : each(k - 1), kind, Object.fromEntries(fx.CLAMPS.map(([r, s]) => [`${r}@${s}`, Math.min(12 + k, tipEnd(r))])))) {
        if (ob.top + (ob.kind === 'cam' ? 3 : 0) + 3 > tip) least = Math.min(least, pathToShapeDistance(line, ob.shape) - DEFAULTS.bit_d / 2);
      }
    }
    return least;
  };
  const at = (m, x, y, z) => Math.hypot(m.sim.mpos[0] - x, m.sim.mpos[1] - y, m.sim.mpos[2] - z) < 0.01;
  {
    const m = await parkable();
    const took = await m.s.dispatch('toBack');
    c('park: lifted to the top first, then at the back, 5 mm short of the travel, still homed, on the menu',
      took === true && at(m, -377, -5, -1) && m.g.homed && m.s.mode === 'menu' && m.s.busy === null && m.sent('M5') === 1 &&
      m.log.findIndex(l => l === '> G53 G0 Z-1') < m.log.findLastIndex(l => /^> G53 G0 X-3[89]/.test(l)), `${m.sim.mpos} ${m.s.messages.at(-1)}`);
    await m.key({type: 'sheet', letter: 'J'}); await m.key('run');
    c('parked, a run around the clamps is refused and names key 5', m.s.mode === 'plan' && m.s.messages.some(x => x.includes('press 5')), m.s.mode);
    await m.s.dispatch('toZero');
    c('back: from the plan screen, at the zero corner, at the top, and the plan is kept', at(m, -377, -319, -1) && m.s.mode === 'plan' && m.s.planned !== null, `${m.sim.mpos}`);
    await m.key('run');
    c('back at the zero corner the run passes the checks', m.s.mode === 'check', m.s.messages.at(-1));
    c('both ways the bit stays 3 mm or more beside every clamp and cam', m.path.length > 60 && gapOf(m, m.path, 21.2) >= 2.95,
      `${m.path.length} samples, nearest ${gapOf(m, m.path, 21.2).toFixed(2)}`);
  }
  {
    const {s} = await parkable();
    c('the cams count with their screw heads, 3 mm more: above a height of 21.2 (less 3 mm), not above 23.5',
      s._tallShapes(21.2).length - s._tallShapes(23.5).length === fx.CAMS.length, `${s._tallShapes(21.2).length} ${s._tallShapes(23.5).length}`);
  }
  {
    const m = await parkable();
    await m.g.command('G53 G0 Z-1'); await m.g.command('G53 G0 X-174 Y-194'); await m.g.waitStopped(60);
    await m.s.dispatch('toBack');
    c('park from the middle of the sheet: the shortest way leaves the travel at the back, so another is taken', at(m, -377, -5, -1), `${m.sim.mpos} ${m.s.messages.at(-1)}`);
  }
  {
    const m = await parkable();
    await m.g.command('G10 L20 P1 X-8'); await m.run(1);                    // the fixture 17 mm further left: no room beside the left clamp's tail
    const n = m.log.length;
    await m.s.dispatch('toBack');
    const xs = m.log.slice(n).map(l => /^> G53 G0 X(\S+)/.exec(l)).filter(Boolean).map(l => Number(l[1]));
    c('park with no room on the left inside the travel: no move leaves it, no alarm', xs.length > 0 && xs.every(x => x >= -400 && x <= 0) && m.g.alarms === 0 && m.g.homed, `${xs} ${m.s.messages.at(-1)}`);
  }
  for (const type of ['toBack', 'toZero']) {
    const m = await parkable();
    await m.g.command('G10 L20 P1 X0'); await m.run(1);                     // the zero corner now lies at machine X-402
    const n = m.log.length;
    await m.s.dispatch(type);
    c(`${type} refused, nothing moves: the goal is outside the travel`, !m.log.slice(n).some(l => /^> (G53|M5)/.test(l)) && at(m, -377, -319, -12.2) && m.s.messages.at(-1).includes('outside the machine'), `${m.sim.mpos} ${m.s.messages.at(-1)}`);
  }
  {
    const m = await parkable();
    await m.s.dispatch({type: 'sheet', letter: 'J'});
    c('a sheet picked with 21.2 mm of room over the zero travels around the clamps at Z21.2', m.s.planned?.plan.st.travel_z === 21.2 && m.s.planned.plan.routes?.length === 4, `${m.s.planned?.plan.st.travel_z} ${m.s.messages.at(-1)}`);
  }
  for (const [lift, z] of [[1, 20.2], [7, 14.2]]) {
    const m = await parkable();
    m.s.setSettings({dryRun: lift});
    await m.s.dispatch({type: 'sheet', letter: 'J'});
    const at0 = m.s.planned?.plan.st.travel_z;
    await m.s.dispatch('run');
    c(`a lift of ${lift} mm comes off the travel height around the clamps, so the program's top stays 1 mm under the machine's`, at0 === z && m.s.mode === 'check', `${at0} ${m.s.mode} ${m.s.messages.at(-1)}`);
  }
  {
    const m = await parkable();
    const command = m.g.command.bind(m.g);          // the simulator always answers a G92 of 0
    m.g.command = async (l, ...more) => { const [res, info] = await command(l, ...more); return [res, l === '$#' ? info.map(x => x.replace('[G92:0.000,0.000,0.000]', '[G92:0.000,0.000,2.000]')) : info]; };
    await m.s.dispatch({type: 'sheet', letter: 'J'});
    c('a G92 offset counts in the room over the zero', m.s.planned?.plan.st.travel_z === 19.2, `${m.s.planned?.plan.st.travel_z} ${m.s.messages.at(-1)}`);
  }
  {
    const m = await parkable();
    const picking = m.s.dispatch({type: 'sheet', letter: 'J'});
    await m.s.dispatch('abort');
    await picking;
    c('STOP while a sheet is being picked: no plan comes up after it', !m.s.planned && m.s.mode !== 'plan', m.s.mode);
  }
  {
    const m = await parkable(), command = m.g.command.bind(m.g);
    m.g.command = async (l, ...more) => l === '$#' ? ['error:8', []] : command(l, ...more);
    await m.s.dispatch({type: 'sheet', letter: 'J'});
    c('a sheet picked while the controller does not tell its zero: no plan, and the reason', !m.s.planned && m.s.messages.at(-1).includes('did not tell its zero'), m.s.messages.at(-1));
  }
  // from over the sheet: the clamps may stand at any reach, or (the plain ones) swung out along the rail
  for (const [what, tip, st, goes] of [['only the bolt heads too tall', 28.2, {stickout: 33}, 1], ['only the 1/2 in bolt heads too tall', 31.5, {stickout: 30}, 1],
    ['everything too tall', 21.2, {}, 1], ['plain clamps, swung or not', 17, {tipbolt: false}, 1]]) {
    let least = Infinity, went = 0;
    const m = await parkable(-1 - tip, st);
    for (const [x, y] of [[42, 37.5], [100, 60], [178, 100], [300, 160]]) for (const type of ['toBack', 'toZero']) {
      await m.g.command('G53 G0 Z-1'); await m.g.command(`G53 G0 X${x - 352} Y${y - 294}`); await m.g.waitStopped(60);
      const from = [...m.sim.mpos], n = m.log.length;
      await m.s.dispatch(type);
      const legs = m.log.slice(n).map(l => /^> G53 G0 X(\S+) Y(\S+)/.exec(l)).filter(Boolean).map(l => [Number(l[1]), Number(l[2]), -1]);
      if (legs.length) { went++; least = Math.min(least, gapOf(m, [from, ...legs], -Infinity)); }
    }
    c(`from over the sheet, ${what}: refused, or 5 mm or more beside every clamp anywhere in its slot`, went >= goes && least >= 4.95, `${went} of 8 went, nearest ${least.toFixed(2)}`);
  }
  for (const [what, prep, word, st] of [
    ['not homed', async m => { m.g.homed = false; }, 'not homed'],
    ['a real machine with no zero on this connection', async m => { m.s.zeroFirst = true; }, 'no zero set'],
    ['a zero never set', async m => { await m.g.command('G10 L20 P1 X-377 Y-319 Z-12.2'); }, 'never set'],
    ['the head against a clamp', async m => { await m.g.command('G53 G0 X-337 Y-309'); await m.g.waitStopped(60); }, 'no way'],
    ['too little room for a 1/2 in sheet', async m => { await m.g.command('G10 L20 P1 Z4'); }, 'only 15.2 mm'],
    ['a nut too low for the clamps', async () => {}, 'collet nut', {stickout: 5}]]) {
    const m = await parkable(-22.2, st);
    await prep(m); await m.run(1);
    const from = [...m.sim.mpos], n = m.log.length;
    await m.s.dispatch('toBack'); await m.run(1);
    c(`park refused, nothing moves: ${what}`, at(m, ...from) && !m.log.slice(n).some(l => l.startsWith('> G53')) && m.s.messages.at(-1).includes(word), m.s.messages.at(-1));
  }
  {
    const m = await parkable();
    const p = m.s.dispatch('toBack');
    await m.until(() => m.sim.mpos[1] > -250, 30);
    const t0 = m.g.clock.now();
    m.sim.hardLimit(); await p;
    c('park: a hard limit on the way ends it within 2 s and names the alarm', m.g.clock.now() - t0 < 2 && m.s.busy === null && m.s.messages.at(-1).includes('ALARM:1') && m.s.messages.at(-1).endsWith(HOME_LOW), `${(m.g.clock.now() - t0).toFixed(1)} s ${m.s.messages.at(-1)}`);
    const o = await parkable(), d = o.s.dispatch('toBack');
    await o.until(() => o.sim.mpos[1] > -250, 30);
    const t2 = o.g.clock.now(), stop = o.s.dispatch('abort');
    await o.g.clock.sleep(0.05); o.sim.hardLimit(); await stop; await d;
    c('park: a hard limit while STOP waits for the hold: out of the lock within 1.5 s, with the homing warning', o.g.critical === null && !o.sim.locked && o.g.clock.now() - t2 < 1.5 &&
      o.s.messages.some(x => x.startsWith('ALARM:1: reset sent') && x.endsWith(HOME_LOW)), `${(o.g.clock.now() - t2).toFixed(2)} s ${o.s.messages.at(-1)}`);
    const h = await parkable(), w = h.s.dispatch('toBack');
    await h.until(() => h.sim.mpos[1] > -250, 30);
    h.s.hidden(); await w; await h.run(1);
    c('park: the page hidden on the way ends it at the end of that leg, still homed', h.sim.mpos[1] < -200 && h.g.homed && h.s.messages.at(-1).includes('window was hidden'), `${h.sim.mpos} ${h.s.messages.at(-1)}`);
    h.s.visible(); await h.s.dispatch('toBack');
    c('park: shown again, the key goes on to the back', at(h, -377, -5, -1), `${h.sim.mpos}`);
    const u = await parkable(), v = u.s.dispatch('toBack');
    await u.until(() => u.sim.mpos[1] > -250, 30);
    const t1 = u.g.clock.now();
    u.g.stale = () => 4; await v;
    c('park: a silent controller ends the wait at once and says to use the e-stop', u.g.clock.now() - t1 < 2 && u.s.messages.at(-1).includes('no status'), u.s.messages.at(-1));
    const l = await parkable(), q = l.s.dispatch('toBack');
    await l.until(() => l.sim.mpos[1] > -250, 30);
    l.g.lost = 'link lost'; await q;
    const lostStop = await parkable(), z = lostStop.s.dispatch('toBack');
    await lostStop.until(() => lostStop.sim.mpos[1] > -250, 30);
    lostStop.g.lost = 'link lost'; await lostStop.s.dispatch('abort'); await z;
    c('park: STOP with the link lost does not say stopped', lostStop.s.messages.some(x => x.includes('may not have reached')) && !lostStop.s.messages.some(x => x.startsWith('Stopped')), lostStop.s.messages.at(-1));
    const mute = await parkable(), y = mute.s.dispatch('toBack');
    await mute.until(() => mute.sim.mpos[1] > -250, 30);
    mute.sim.setSilent(true); await mute.s.dispatch('abort'); await y;
    c('park: STOP with a silent controller does not say stopped', mute.s.messages.some(x => x.includes('did not answer') && x.includes('e-stop') && x.endsWith(HOME_LOW)) && !mute.s.messages.some(x => x.startsWith('Stopped')), mute.s.messages.at(-1));
    c('park: a link lost on the way says to use the e-stop', l.s.busy === null && l.s.messages.at(-1).includes('press the e-stop'), l.s.messages.at(-1));
  }
  for (const type of ['toBack', 'toZero']) for (const line of ['G53 G0 Z', 'G53 G0 X']) {
    const m = await parkable();
    Object.assign(m.sim.settings, {120: '10000.000', 121: '10000.000', 122: '10000.000'});     // as above
    if (type === 'toZero') await m.s.dispatch('toBack');
    const send = m.g.send.bind(m.g);
    let stop = null, from = null;
    m.g.send = (l, tag) => {
      const e = send(l, tag);
      if (!stop && l.startsWith(line)) { from = [...m.sim.mpos]; stop = Promise.resolve().then(() => m.s.dispatch('abort')); }
      return e;
    };
    await m.s.dispatch(type); await stop; await m.run(1);
    const moved = from ? Math.hypot(...m.sim.mpos.map((v, k) => v - from[k])) : NaN;
    c(`${type}, STOP as soon as ${line} is sent: held, reset sent, no further move, not homed`,
      moved < 2 && !m.g.homed && m.s.mode === 'menu' && m.s.busy === null && m.g.pending.length === 0 && m.s.messages.some(x => x.includes('Before homing')), `moved ${moved.toFixed(2)} ${m.g.homed}`);
  }

  c('spindleIn: speed from every report, A: only with Ov:',
    spindleIn({FS: '0,10000'}) === 'on' && spindleIn({FS: '0,0'}) === 'off' && spindleIn({FS: '0,0', Ov: '100,100,100'}) === 'off' &&
    spindleIn({FS: '0,10000', Ov: '1', A: 'S'}) === 'on' && spindleIn({FS: '0,10000', Ov: '1'}) === null &&
    spindleIn({FS: '0,0', Ov: '1', A: 'S'}) === null && spindleIn({}) === null);
}
