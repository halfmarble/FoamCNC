// session.js on the simulator: a held jog key, the lift after Z0, the guided session driven as actions (zero, checklist,
// run), then busy, the settings guard, leaving, hide in each job state, 0x9E, freeze, banner. Time is the simulator's
// virtual clock. GRBL behaviour is the simulator's, taken from the GRBL 1.1h documentation, not checked on a
// controller.
import {readFileSync, readdirSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setFixture} from '../fixture.js';
import {sheetsFromNames} from '../dxf.js';
import {SimGrbl} from '../sim.js';
import {connect} from '../grbl.js';
import {Session, spindleIn, SIM_Z0, ZERO_LIFT, NOT_HOMED_ZERO, NOT_ZEROED_HERE} from '../session.js';
import {TRAVEL, checklist} from '../job.js';
import {DEFAULTS} from '../cam.js';
import {Twin, memoryStore} from '../twin.js';
import {DXF_DIR} from './paths.helper.mjs';

const here = dirname(fileURLToPath(import.meta.url));

export default async function (t) {
  const c = (n, ok, detail, o) => t.check(n, ok === true, {detail: String(detail ?? ''), ...o});
  const fx = setFixture(JSON.parse(readFileSync(join(here, '..', 'fixture.json'), 'utf8')));
  const src = {sheets: sheetsFromNames(readdirSync(DXF_DIR)), dxf: n => readFileSync(join(DXF_DIR, n), 'utf8'), dir: DXF_DIR};

  // A connected session; `log` holds the lines sent and received and the messages, `bytes` every byte written.
  const make = async (opts, settings = {st: {stickout: 23}}) => {
    const sim = new SimGrbl(opts), log = [], bytes = [];
    const write = sim.write.bind(sim);
    sim.write = d => { for (const b of d) bytes.push(b); write(d); };
    const g = await connect(sim, sim.clock, s => log.push(s));
    const s = new Session({g, fx, src, settings, log: m => log.push(m)});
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
    const count = b => bytes.filter(x => x === b).length;
    const sent = line => log.filter(l => l === '> ' + line).length;
    return {sim, g, s, log, bytes, run, until, key, count, sent};
  };
  // home, and put the zero where the fixture would be (job.test.mjs's link)
  const ready = async (opts, settings) => {
    const m = await make(opts, settings);
    await m.g.command('$H', 30);
    await m.g.command('G53 G0 X-380 Y-360 Z-1'); await m.g.waitState(x => x.startsWith('Idle'), 30);
    await m.g.command('G10 L20 P1 X0 Y0 Z40');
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
    while (m.s.mode === 'check') await m.s.dispatch('yes');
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
    c('UI: Z0 20 mm below the top: lifted to Z10, back to the menu',
      g.sent.join() === 'G10 L20 P1 Z0,G90 G54 G0 Z10' && s.mode === 'menu', g.sent.join());
    ({g, s} = fake(true, -9.5));
    await s.dispatch('confirm');
    c('UI: Z0 at machine Z-9.5: not lifted, the message names the 10 mm guard',
      ZERO_LIFT === 10 && g.sent.join() === 'G10 L20 P1 Z0' && s.messages.at(-1).includes('within 10 mm of the top of travel'),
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
    c('UI: Z0 at machine Z-10.5: lifted to Z10',
      g.sent.join() === 'G10 L20 P1 Z0,G90 G54 G0 Z10' && s.messages.some(x => x.includes('bit lifted to Z10')), g.sent.join());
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
        items.some(it => it.includes('X-25 Y-25 with the bit in its bore')) && items.some(it => it.includes('down the seat')) &&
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
      const g = {homed: true, mpos: [0, 0, mz], pending: [], state: 'Idle', settings: {}, clock: {now: () => 0},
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
    await key('zero'); await key('confirm'); await key('confirm', 1.2);   // Z0 at the top of travel: no lift
    await key('back', 0.8);
    await key('zero');
    await key({type: 'step', value: 0.1}); await key(jog('x', 1), 0.6);
    await key({type: 'step', value: 1}); await key(jog('x', 1), 0.6);
    await key({type: 'step', value: 10});
    for (let i = 0; i < 3; i++) { await key(jog('x', 1), 1); await key(jog('y', 1), 1); }
    for (let i = 0; i < 4; i++) await key(jog('z', -1), 2.5);                    // 10 mm at F300 takes 2 s
    await key('confirm', 1); await key('confirm', 1.2);
    await key('zero'); await key('zOnly'); await key('confirm', 1.2);
    await key({type: 'sheet', letter: 'J'}, 2); await key('run', 2);
    const six = async () => { for (let i = 0; i < 6; i++) await key('yes', 0.3); };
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
    c('UI: guided order: X/Y on the first Enter, Z0 on the second, lift to Z10, then back to the menu',
      top >= 0 && z2 >= 0 && z2 < at('> G90 G54 G0 Z10') && at('> G90 G54 G0 Z10') < at('# Zero set; bit lifted to Z10'), undefined);
    c('UI: Z0 set at the top of travel: no lift is sent, the step says so',
      at('> G10 L20 P1 Z0') >= 0 && at('> G10 L20 P1 Z0') < top && top < at('> G90 G54 G0 Z10'), undefined);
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
    c('UI: 12 jogs sent for 12 jog keys', count('> $J=') === 12, count('> $J='));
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
    c('abort while Z0 is being set: no lift follows', m.sent('G90 G54 G0 Z10') === 0 && m.sent('G10 L20 P1 Z0') === 1);
    await m.key('back');
    c('leaving the zero screens sends jog cancel', m.count(0x85) === 1 && m.s.mode === 'menu');
  }
  {
    const m = await ready();
    await toCheck(m);
    while (m.s.checkI < m.s.items.length - 1) await m.s.dispatch('yes');
    const p = m.s.dispatch('yes');
    await m.s.dispatch('abort');
    await p;
    c('abort during the last Yes: no job starts', m.s.job === null && m.s.mode !== 'run', m.s.mode);
  }
  {
    const m = await ready();
    await toCheck(m);
    while (m.s.checkI < m.s.items.length - 1) await m.s.dispatch('yes');
    m.sim.injectBanner(); await m.run(0.5);
    await m.key('yes');
    c('a controller reset during the checklist: the run is refused at the last Yes',
      m.s.job === null && m.s.mode === 'plan' && m.log.some(l => l.includes('not been homed')), m.s.mode);
  }
  {
    const m = await ready();
    await toCheck(m);
    for (let i = 0; i < 6; i++) await m.s.dispatch('yes');
    await m.s.dispatch('spindleTest'); await m.run(0.5);
    const was = [m.sim.spindle > 0, m.s.armed, m.s.canLeave().ok];
    await m.key('back');
    c('the spindle test arms the leave warning; leaving the checklist sends M5',
      was.join() === 'true,true,false' && m.sim.spindle === 0 && m.s.mode === 'plan' && m.s.canLeave().ok, was.join());
  }

  // ---- an abort under way is busy ----
  {
    const m = await ready();
    await toCheck(m);
    for (let i = 0; i < 6; i++) await m.s.dispatch('yes');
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
    for (let i = 0; i < 6; i++) await m.s.dispatch('yes');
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
    const bad = [{st: {stepdown: 0}}, {st: {tab_every: 0}}, {st: {bit_d: 0}}, {st: {climb: 1}}, {dryRun: -1}, {dryRun: NaN}, {st: {stickout: -5}}, {st: {nope: 1}}, {absent: ['left@1']}, {x: 1}];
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
    c('the job ran with the frozen dry-run lift (final Z = clearance + 5)',
      Math.abs(m.sim.mpos[2] - (m.sim.wco[2] + 30 + 5)) < 1e-6, m.sim.mpos[2] - m.sim.wco[2]);
    m.s.setSettings({dryRun: 0});
    c('a settings change after the run keeps that run\'s banner', m.s.dryRunBanner.includes('5 mm'), m.s.dryRunBanner);
  }

  // ---- leaving, L, feed override, pause text ----
  {
    const m = await cutting();
    const running = [m.s.canLeave().ok, m.s.armed, await m.s.dispatch('lift'), await m.s.dispatch('back')];
    c('while running: the app cannot be left; L and Esc do nothing', running.join() === 'false,true,false,false' &&
      m.sent('G53 G0 Z-2') === 0 && m.s.mode === 'run', running.join());
    for (const a of ['feedPlus', 'feedMinus', 'feed100']) await m.s.dispatch(a);
    c('feed override goes as the realtime bytes', m.count(0x91) === 1 && m.count(0x92) === 1 && m.count(0x90) === 1);
    await m.key('pause', 1);
    c('a pause says the spindle is still turning',
      m.s.job.state === 'holding' && m.s.runText().some(l => l.includes('SPINDLE IS STILL TURNING')), m.s.runText().join(' | '));
    await m.s.dispatch('abort'); await m.run(1);
    await m.key('lift', 2);
    c('after an abort the screen is end, and L lifts to the top',
      m.s.mode === 'end' && m.s.job.state === 'aborted' && m.sent('G53 G0 Z-2') === 1);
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
    const m = await ready(undefined, {});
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

  // ---- freeze and a reset the app did not send ----
  {
    const m = await ready();
    await toCheck(m);
    while (m.s.checkI < m.s.items.length - 1) await m.s.dispatch('yes');
    const p = m.s.dispatch('yes');
    m.s.freeze();
    await p;
    c('freeze during the last Yes: no job starts', m.s.job === null && m.s.mode !== 'run', m.s.mode);
  }
  for (const where of ['running', 'holding', 'at_stop']) {
    const m = where === 'at_stop' ? await ready(undefined, {}) : await cutting();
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
    c('simSetup: homed, both zeros at the centred rig, lifted to Z10, back on the menu',
      took === true && m.s.mode === 'menu' && m.s.busy === null && m.g.homed && m.s.xySet &&
      Math.hypot(wco[0] - at[0], wco[1] - at[1]) < 0.01 && Math.abs(wco[2] - SIM_Z0) < 0.01 && Math.abs(m.g.wpos()[2] - 10) < 0.01,
      `${m.s.mode} ${wco} ${at}`);
    c('simSetup: the twin draws the rig where it is centred for the zero seat, Z known, no "rig moved"',
      m.tw.rigAt.join() === at.join() && m.tw.zKnown && m.tw.zeroOff === null, `${m.tw.rigAt} ${m.tw.zKnown}`);
    // pressed again at once, while the lift to Z10 may still run: the head's place is known, so no second homing
    const t0 = m.g.clock.now();
    const again = await m.s.dispatch('simSetup'), took2 = m.g.clock.now() - t0;
    await m.run(3); m.tw.frame(m.g.clock.now());
    const wco2 = m.g.wco;
    c('simSetup pressed again when homed: no second $H, the lift to the top first, under 8 s, the same zeros, Z10, on the menu',
      again === true && m.sent('$H') === 1 && m.sent('G53 G0 Z-1') === 1 && took2 < 8 && m.s.mode === 'menu' &&
      m.s.busy === null && m.g.homed && Math.hypot(wco2[0] - at[0], wco2[1] - at[1]) < 0.01 &&
      Math.abs(wco2[2] - SIM_Z0) < 0.01 && Math.abs(m.g.wpos()[2] - 10) < 0.01 && m.sent('G10 L20 P1 Z0') === 2,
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
  for (const line of ['G53 G0 X', 'G53 G0 Z', 'G90 G54 G0 Z10']) {
    const m = await rigged();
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

  c('spindleIn: speed from every report, A: only with Ov:',
    spindleIn({FS: '0,10000'}) === 'on' && spindleIn({FS: '0,0'}) === 'off' && spindleIn({FS: '0,0', Ov: '100,100,100'}) === 'off' &&
    spindleIn({FS: '0,10000', Ov: '1', A: 'S'}) === 'on' && spindleIn({FS: '0,10000', Ov: '1'}) === null &&
    spindleIn({FS: '0,0', Ov: '1', A: 'S'}) === null && spindleIn({}) === null);
}
