// job.js (Job, preflight, checklist) on the simulator with cam.js/gcode.js programs: a run, its stops, a dry run, an
// abort, a bad line, then what ends a job (a lost link, an error, a silent controller, an ALARM and a controller reset
// each end a job; a stop is held until the operator resumes it) and the checklist. Every wait runs on the
// simulator's virtual clock. GRBL behaviour is the simulator's, taken from the GRBL 1.1h documentation, not checked on
// a controller.
import {readFileSync, readdirSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setFixture} from '../fixture.js';
import {sheetsFromNames} from '../dxf.js';
import {DEFAULTS, planSheet} from '../cam.js';
import {gcode} from '../gcode.js';
import {SimGrbl} from '../sim.js';
import {connect, RT_RESET} from '../grbl.js';
import {Job, preflight, checklist, clampItem, clampsIn, swungOut, stopClamps, SPINDLE_ITEM} from '../job.js';
import {DXF_DIR} from './paths.helper.mjs';
import {PLAIN} from './plain.helper.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const st = {...DEFAULTS, ...PLAIN, stickout: 20.0};   // the clamp-stop checks: plain clamps at stick-out 20 (27.5 parks nothing)
const st23 = {...st, stickout: 23.0};
const ENDED = ['done', 'error', 'aborted'];

export default async function (t) {
  const c = (n, ok, detail, o) => t.check(n, ok === true, {detail: String(detail ?? ''), ...o});
  const fx = setFixture(JSON.parse(readFileSync(join(here, '..', 'fixture.json'), 'utf8')));
  const sheets = sheetsFromNames(readdirSync(DXF_DIR));
  const src = {sheets, dxf: n => readFileSync(join(DXF_DIR, n), 'utf8'), dir: DXF_DIR};
  const idle = s => s.startsWith('Idle');

  // sim_link: connect, home, park the machine at the far end, zero at X0 Y0 Z40 
  const link = async (opts, {home = true} = {}) => {
    const sim = new SimGrbl(opts), g = await connect(sim, sim.clock);
    let res = null;
    if (home) {
      [res] = await g.command('$H', 30);
      await g.command('G53 G0 X-380 Y-360 Z-1'); await g.waitState(idle, 30);
      await g.command('G10 L20 P1 X-25 Y-25 Z40');
    }
    return {sim, g, res};
  };
  // run_job: pump until the job ends; `onStop` (default: resume) handles each stop
  const runJob = async (g, job, onStop, limitS = 3000) => {
    job.start(g);
    const t0 = g.clock.now(), seen = [];
    while (!ENDED.includes(job.state) && g.clock.now() - t0 < limitS) {
      await job.pump(g);
      if (job.state === 'at_stop') {
        seen.push({msg: job.stopMsg, state: g.state, fs: g.status.FS, pend: g.pending.map(p => p.line)});
        await (onStop ?? (() => job.resumeStop(g)))();
      }
      await g.clock.sleep(0.01);
    }
    return seen;
  };
  const pumpUntil = async (g, job, pred, limitS = 3000) => {
    const t0 = g.clock.now();
    while (!pred() && !ENDED.includes(job.state) && g.clock.now() - t0 < limitS) { await job.pump(g); await g.clock.sleep(0.01); }
  };
  const planJ = () => { const plan = planSheet('J', st23, [], src); return {plan, lines: gcode(plan)}; };

  // ---- 4a: a whole sheet, line for line, on the simulator ----
  {
    const {sim, g, res} = await link();
    c('4a: $H ok, RX buffer from $I 254 bytes (rxSize 253)', res === 'ok' && g.rxSize === 253, `${res} ${g.rxSize}`);
    const {plan, lines} = planJ();
    const pf = await preflight(g, plan, lines);
    c('4a: preflight allows J with the zero set', pf.length === 0, pf.join(' | '));
    const job = new Job(plan, lines);
    await runJob(g, job);
    const sent = sim.log.filter(ln => !ln.startsWith('$') && !ln.startsWith('G53') && !ln.startsWith('G10'));
    c('4a: J ran to done, every line answered ok', job.state === 'done' && job.doneLines(g) === job.nLines, `${job.state} ${job.doneLines(g)} of ${job.nLines}: ${job.message}`);
    c('4a: the controller received the program line for line', sent.length === job.nLines && sent.join('\n') === job.programLines().join('\n'), `${sent.length} of ${job.nLines}`);
    c('4a: the RX buffer never overflowed (character counting)', sim.overflow === false, undefined);
    c('4a: ends with the spindle off and the bit at Z0 in the zero corner', sim.spindle === 0 && [fx.ZF_AT, fx.ZF_AT, 0].every((v, k) => Math.abs(sim.mpos[k] - sim.wco[k] - v) < 1e-6), `spindle ${sim.spindle}, machine Z ${sim.mpos[2]}`);
  }

  // ---- 4b: stops in a run: held, lifted and the spindle off at each one ----
  {
    const {sim, g} = await link();
    const plan = planSheet('H', st, [], src), lines = gcode(plan);
    const nStops = lines.filter(l => l.startsWith('(@STOP')).length;
    const job = new Job(plan, lines);
    const seen = await runJob(g, job);
    c('4b: H at stick-out 20 ran done through every stop', nStops > 0 && seen.length === nStops && job.stopsDone === nStops && job.state === 'done', `${job.state} ${seen.length} of ${nStops} stops, done ${job.stopsDone}: ${job.message}`);
    c('4b: at every stop the controller was in Hold', seen.every(s => s.state.startsWith('Hold')), seen.map(s => s.state).join(','));
    c('4b: at every stop the spindle was off (FS speed 0)', seen.length > 0 && seen.every(s => s.fs && s.fs.split(',')[1] === '0'), seen.map(s => s.fs).join(' '));
    c('4b: at every stop M0 was the one line still unanswered', seen.length > 0 && seen.every(s => s.pend.length === 1 && s.pend[0] === 'M0'), seen.map(s => s.pend.join('+')).join(' '));
    c('4b: a stop leaves the job at the stop until it is resumed (M0 the one pending line, spindle off, nothing sent behind it)', await (async () => {
      const k = await link();
      const j2 = new Job(plan, lines);
      j2.start(k.g);
      await pumpUntil(k.g, j2, () => j2.state === 'at_stop');
      const at = j2.state, n0 = k.g.acked;
      for (let i = 0; i < 600; i++) { await j2.pump(k.g); await k.g.clock.sleep(0.01); }   // 6 s of virtual time
      return at === 'at_stop' && j2.state === 'at_stop' && k.sim.m0 === true && k.sim.spindle === 0 && k.g.acked === n0 && k.g.pending.length === 1;
    })());
  }

  // ---- 4c: preflight refuses: no zero, and a zero that puts the path outside the travel ----
  {
    const sim = new SimGrbl(), g = await connect(sim, sim.clock);
    await g.command('$H', 30);
    const {plan, lines} = planJ();
    let p = await preflight(g, plan, lines);
    c('4c: with the zero at home preflight refuses: never set, and outside the travel', p.some(x => x.includes('never set')) && p.some(x => x.includes('outside the travel')), p.length);
    await g.command('G53 G0 X-30 Y-30'); await g.waitState(idle, 30);
    await g.command('G10 L20 P1 X-25 Y-25 Z40');
    p = await preflight(g, plan, lines);
    c('4c: a zero 30 mm from the travel\'s far end: X and Y refused', p.some(x => x.startsWith('X')) && p.some(x => x.startsWith('Y')), p.join(' | '));
  }

  // ---- 4d: abort mid-run: hold, then reset: spindle off, position kept (no alarm) ----
  {
    const {sim, g} = await link();
    const {plan, lines} = planJ();
    const job = new Job(plan, lines);
    job.start(g);
    await pumpUntil(g, job, () => job.doneLines(g) >= 200);
    const was = job.doneLines(g);
    await job.abort(g);
    await g.waitState(s => s !== '?', 1);
    await g.clock.sleep(0.1); g.poll();
    c('4d: abort mid-run: aborted, spindle off, Idle, no alarm, not homed', job.state === 'aborted' && sim.spindle === 0 && sim.state === 'Idle' && g.alarms === 0 && g.homed === false, `at line ${was}: ${job.state}, spindle ${sim.spindle}, ${sim.state}, alarms ${g.alarms}, homed ${g.homed}`);
    const pos = [...sim.mpos];
    await g.clock.sleep(1.0);
    c('4d: the position is kept (nothing moves after the reset)', pos.every((v, i) => Math.abs(v - sim.mpos[i]) < 1e-9), pos.join(','));
    const [r] = await g.command('G53 G0 Z-1'); await g.waitStopped(10);
    c('4d: the lift after an abort works (G53 G0 Z-1)', r === 'ok' && Math.abs(sim.mpos[2] + 1) < 1e-6, `${r} machine Z ${sim.mpos[2]}`);
    c('4d: an abort leaves the pending list empty', g.pending.length === 0);
  }

  // ---- 4e: a G-code error mid-run holds the machine and ends the job ----
  {
    const {sim, g} = await link();
    const {plan, lines} = planJ();
    const bad = [...lines.slice(0, 40), 'G7 X1', ...lines.slice(40)];
    const job = new Job(plan, bad);
    await runJob(g, job);
    c('4e: a bad line stops the job: error:20, spindle off, planner empty, Idle, no alarm', job.state === 'error' && job.message.includes('error:20') && sim.spindle === 0 && sim.queue.length === 0 && sim.state === 'Idle' && g.alarms === 0, `${job.state} spindle ${sim.spindle} ${sim.state} alarms ${g.alarms}: ${job.message.slice(0, 80)}`);
    c('4e: the message names the line and says the position is kept', job.message.includes('"G7 X1"') && job.message.includes('position kept'), job.message);
  }

  // ---- 4f: dry run: every Z raised; preflight sees the raised Z ----
  {
    const {g} = await link();
    const {plan, lines} = planJ();
    const job = new Job(plan, lines, 11.35);
    const zs = job.programLines().flatMap(ln => ln.split(' ').filter(w => w.startsWith('Z')).map(w => parseFloat(w.slice(1))));
    c('4f: dry run +11.35: the lowest Z is the sheet top + 5 - overcut', Math.abs(Math.min(...zs) - (plan.T + 5 - st.overcut)) < 1e-9, Math.min(...zs));
    const p = await preflight(g, plan, lines, 30);
    c('4f: dry run +30: preflight refuses Z beyond the travel', p.some(x => x.startsWith('Z')), p.join(' | '));
    const p0 = await preflight(g, plan, lines, 0);
    c('4f: the same run without the lift passes (so the refusal is the lift\'s)', p0.length === 0, p0.join(' | '));
  }

  // ---- 4h: a run needs $H in this session: unlocking is not enough ----
  {
    const sim = new SimGrbl(), g = await connect(sim, sim.clock);
    await g.command('$X');
    await g.command('G53 G0 X-380 Y-360 Z-1'); await g.waitState(idle, 30);
    await g.command('G10 L20 P1 X-25 Y-25 Z40');
    const {plan, lines} = planJ();
    const p = await preflight(g, plan, lines);
    c('4h: unlocked but not homed: refused, one problem', p.length === 1 && p[0].includes('not been homed'), p.join(' | '));
  }

  // ---- 4i: the position lost mid-session (a reset during motion, ALARM:3), then unlocked: the run is refused ----
  {
    const {sim, g} = await link();
    c('4i: homed after $H', g.homed === true, undefined);
    g.send('G53 G1 X-100 F2000');
    const t0 = sim.clock.now();
    while (sim.state !== 'Run' && sim.clock.now() - t0 < 5) { g.poll(); await sim.clock.sleep(0.01); }
    g.realtime(RT_RESET);
    await g.waitState(s => s.startsWith('Alarm'), 5); await g.command('$X');
    const {plan, lines} = planJ();
    const p = await preflight(g, plan, lines);
    c('4i: ALARM mid-session then $X: refused, not homed', g.alarms >= 1 && g.homed === false && p.some(x => x.includes('not been homed')), `ALARM:${g.alarm} homed ${g.homed}: ${p.join(' | ')}`);
  }

  // ---- what ends a job ----
  {   // a controller reset during the run, whoever caused it (the e-stop, a power blip, a freeze handler)
    const {sim, g} = await link();
    const {plan, lines} = planJ();
    const job = new Job(plan, lines);
    job.start(g);
    await pumpUntil(g, job, () => job.doneLines(g) >= 100);
    sim.injectBanner();
    await job.pump(g);
    c('banner mid-run: the job ends aborted, not homed, pending cleared, and says why', job.state === 'aborted' && g.homed === false && g.pending.length === 0 && /reset/.test(job.message), `${job.state} homed ${g.homed}: ${job.message}`);
    const n = g.pending.length;
    for (let i = 0; i < 50; i++) { await job.pump(g); await g.clock.sleep(0.01); }
    c('banner mid-run: an ended job sends nothing more', job.state === 'aborted' && g.pending.length === n);
  }
  {   // the job's own abort is not read as a foreign reset: it ends 'aborted' with its own message
    const {g} = await link();
    const {plan, lines} = planJ();
    const job = new Job(plan, lines);
    job.start(g);
    await pumpUntil(g, job, () => job.doneLines(g) >= 50);
    await job.abort(g); await job.pump(g);
    c('abort: the own reset leaves the abort message, not the banner one', job.state === 'aborted' && job.message.startsWith('Aborted: feed hold'), job.message);
  }
  {   // a lost link: the e-stop advice
    const {sim, g} = await link();
    const {plan, lines} = planJ();
    const job = new Job(plan, lines);
    job.start(g);
    await pumpUntil(g, job, () => job.doneLines(g) >= 50);
    sim.onClose('cable pulled');
    await job.pump(g);
    c('lost link: the job ends in error with the e-stop advice', job.state === 'error' && job.message.includes('cable pulled') && job.message.includes('e-stop'), job.message);
  }
  {   // no status for more than 3 s while running: feed hold at 3 s of silence, then reset; no banner ever comes back
    const {sim, g} = await link();
    const {plan, lines} = planJ();
    const job = new Job(plan, lines);
    job.start(g);
    await pumpUntil(g, job, () => job.doneLines(g) >= 50);
    const homedBefore = g.homed, pendBefore = g.pending.length;
    const lastStatus = g.statusT;
    sim.setSilent(true);
    let tHold = null;
    const rt = g.realtime.bind(g);
    g.realtime = b => { if (tHold === null && b === 0x21) tHold = g.clock.now(); rt(b); };
    await pumpUntil(g, job, () => false, 8);
    const gap = tHold === null ? null : tHold - lastStatus;
    c('silent controller: the job aborts with the e-stop advice and the spindle is stopped', job.state === 'error' && job.message.includes('no status') && job.message.includes('e-stop') && sim.spindle === 0, `${job.state} spindle ${sim.spindle}: ${job.message}`);
    c('silent controller: the feed hold goes out 3.0 to 3.4 s after the last status (the 3 s threshold), and the message says 3 s', gap !== null && gap >= 3.0 && gap <= 3.4 && /for 3 s/.test(job.message), `gap ${gap}: ${job.message.slice(0, 60)}`);
    c('silent controller: with no banner the abort itself clears homed and the pending lines', homedBefore === true && pendBefore > 0 && g.homed === false && g.pending.length === 0, `homed ${homedBefore}->${g.homed}, pending ${pendBefore}->${g.pending.length}`);
  }
  {   // the page's thread stalls in a run: nothing is asked or heard meanwhile. Replies come a tick late, and the first tick after a
      // stall runs before the page hears what waited. `open`: whether the stall begins with a `?` not answered yet; `deaf`: seconds after
      // the stall in which the page still hears nothing
    const stall = async (secs, open, {silent = false, every = 0.05, deaf = 0} = {}) => {
      const {sim, g} = await link(), {plan, lines} = planJ(), job = new Job(plan, lines);
      const hear = sim.onData, write = sim.write.bind(sim), late = [];
      let asked = false, woke = null, stop = null;
      sim.onData = d => late.push(d);
      sim.write = d => {
        if (d[0] === 0x3F) asked = true;
        if (woke !== null && stop === null && (d[0] === 0x21 || d[0] === 0x18)) stop = sim.t - woke;
        write(d);
      };
      const tick = async s => {
        let n = late.length;
        await job.pump(g);
        if (woke !== null && sim.t - woke < deaf) n = 0;
        for (const d of late.splice(0, n)) { if (d.includes(0x3C)) asked = false; hear(d); }     // 0x3C: the < of a report
        await g.clock.sleep(s);
      };
      job.start(g);
      while (!ENDED.includes(job.state) && sim.t < 3000 && (job.doneLines(g) < 50 || asked !== open)) await tick(0.05);
      const done = job.doneLines(g);
      sim.setSilent(silent);
      await g.clock.sleep(secs);
      woke = sim.t;
      while (sim.t - woke < 20 && stop === null) await tick(every);
      return {stop, state: job.state, on: job.doneLines(g) - done, message: job.message};
    };
    for (const secs of [4, 60]) for (const open of [false, true]) {
      const r = await stall(secs, open);
      c(`the page stalls for ${secs} s ${open ? 'with a ? on its way' : 'with every ? answered'}: no feed hold, no reset, the run goes on`,
        r.stop === null && r.state === 'running' && r.on > 20, JSON.stringify(r));
    }
    const deaf = await stall(4, true, {deaf: 0.5});
    c('the answer that waited is heard only 0.5 s after the page is back: no feed hold, no reset, the run goes on', deaf.stop === null && deaf.state === 'running' && deaf.on > 20, JSON.stringify(deaf));
    for (const open of [false, true]) {
      const r = await stall(4, open, {silent: true});
      c(`the controller falls silent during a stall ${open ? 'with a ? on its way' : 'with every ? answered'}: the feed hold goes out within 3.4 s of the page's return`,
        r.stop !== null && r.stop <= 3.4 && r.state === 'error' && r.message.includes('no status'), JSON.stringify(r));
    }
    const slow = await stall(0, false, {silent: true, every: 1});
    c('a silent controller under a page that ticks once a second: the feed hold goes out within 6 s', slow.stop !== null && slow.stop <= 6 && slow.state === 'error', JSON.stringify(slow));
  }
  {   // an ALARM ends the run
    const {sim, g} = await link();
    const {plan, lines} = planJ();
    const job = new Job(plan, lines);
    job.start(g);
    await pumpUntil(g, job, () => job.doneLines(g) >= 50);
    sim.hardLimit();
    await job.pump(g);
    c('ALARM mid-run: the job ends in error naming the alarm, and the machine is not homed', job.state === 'error' && job.message.includes('ALARM:1') && g.homed === false, job.message);
  }
  {   // pause and resume with the space bar: ! then ~, state running <-> holding
    const {sim, g} = await link();
    const {plan, lines} = planJ();
    const job = new Job(plan, lines);
    job.start(g);
    await pumpUntil(g, job, () => job.doneLines(g) >= 50);
    job.hold(g);
    const held = job.state === 'holding' && sim.held === true;
    for (let i = 0; i < 20; i++) { await job.pump(g); await g.clock.sleep(0.01); }
    const still = job.state === 'holding';
    await job.resume(g);
    c('pause: ! holds the machine and the job stays holding; ~ resumes it', held && still && job.state === 'running' && sim.held === false, `${held} ${still} ${job.state}`);
    const wrote = [], rt = g.realtime.bind(g);
    g.realtime = b => { wrote.push(b); rt(b); };
    job.hold(g);
    const freed = job.resume(g); sim.onReadError('framing');
    c('resume: a read error while it waits: no ~, the job stays held', await freed === false && !wrote.includes(0x7E) && job.state === 'holding' && sim.held === true, wrote.join(','));
    g.readError = null;
    job.state = 'ready'; job.hold(g);
    c('pause: hold and resume do nothing outside running and holding', job.state === 'ready' && await job.resume(g) === false && job.state === 'ready');
  }

  // ---- the abort is one thing at a time, and nothing releases it ----
  {
    const {sim, g} = await link();
    const {plan, lines} = planJ();
    const job = new Job(plan, lines);
    job.start(g);
    await pumpUntil(g, job, () => job.doneLines(g) >= 50);
    const writes = [], rt = g.realtime.bind(g);
    g.realtime = b => { writes.push(b); rt(b); };
    const sent0 = job.sent, banners0 = g.resetSeen;
    const p1 = job.abort(g), p2 = job.abort(g);                // the operator and the pump both abort
    job.hold(g); const freed = job.resume(g);                  // Space twice while the hold waits for a stopped report
    for (let i = 0; i < 100; i++) { await job.pump(g); await g.clock.sleep(0.01); }
    await Promise.all([p1, p2, freed]);
    c('abort: two calls at once are one abort (same promise, one reset written, the second call\'s hold too)', p1 === p2 && writes.filter(b => b === 0x18).length === 1 && writes.filter(b => b === 0x21).length === 2, writes.join(','));
    c('abort: Space during it sends no ~ (and no ! of its own), and the pump sends no program line', writes.filter(b => b === 0x7E).length === 0 && writes.filter(b => b === 0x21).length === 2 && job.sent === sent0, `${writes.join(',')} sent ${sent0} -> ${job.sent}`);
    c('abort: exactly one banner follows, the job ends aborted and the machine is held, not in motion', g.resetSeen === banners0 + 1 && job.state === 'aborted' && sim.state === 'Idle', `${g.resetSeen - banners0} banners, ${job.state}, ${sim.state}`);
  }
  {   // the pump's own abort (error:N): the same guard, and a link lost while it runs keeps the e-stop advice
    const {sim, g} = await link();
    const {plan, lines} = planJ();
    const bad = [...lines.slice(0, 40), 'G7 X1', ...lines.slice(40)];
    const job = new Job(plan, bad);
    const writes = [], rt = g.realtime.bind(g);
    g.realtime = b => { writes.push(b); if (b === 0x18) sim.onClose('cable pulled'); else rt(b); };
    job.start(g);
    let pumper = null;
    const t0 = g.clock.now();
    while (!ENDED.includes(job.state) && g.clock.now() - t0 < 3000) {
      pumper = job.pump(g);
      if (job.message === '' && g.errors.length > job.errBase) { job.hold(g); job.resume(g); }   // Space as the error abort starts
      await pumper; await g.clock.sleep(0.01);
    }
    c('error abort, link lost as the reset goes out: the job ends in error with the e-stop advice, not "spindle off"', job.state === 'error' && job.message.includes('cable pulled') && job.message.includes('e-stop') && !job.message.includes('position kept'), job.message);
    c('error abort: Space during it released nothing (no ~ written)', writes.filter(b => b === 0x7E).length === 0, writes.join(','));
  }
  {   // an operator abort with the link lost as the reset goes out: the same advice
    const {sim, g} = await link();
    const {plan, lines} = planJ();
    const job = new Job(plan, lines);
    job.start(g);
    await pumpUntil(g, job, () => job.doneLines(g) >= 50);
    const rt = g.realtime.bind(g);
    g.realtime = b => { if (b === 0x18) sim.onClose('cable pulled'); else rt(b); };
    await job.abort(g);
    c('operator abort, link lost as the reset goes out: error with the e-stop advice', job.state === 'error' && job.message.includes('e-stop'), job.message);
  }
  {   // STOP with a silent controller on a link that is still open: no banner, so nothing says the spindle is off
    const {sim, g} = await link();
    const {plan, lines} = planJ();
    const job = new Job(plan, lines);
    job.homeNote = ' HOME NOTE';
    job.start(g);
    await pumpUntil(g, job, () => job.doneLines(g) >= 50 && sim.spindle > 0);
    const write = sim.write.bind(sim), sent = [], banners = g.resetSeen;
    sim.setSilent(true); sim.write = d => { sent.push(...d); };             // nothing gets through, nothing comes back
    const ok = await job.abort(g);
    c('operator abort, no answer: the message says the spindle may be on and to use the e-stop, never "spindle off"',
      ok === false && sim.spindle > 0 && g.lost === null && g.resetSeen === banners && job.state === 'aborted' && !job.message.includes('spindle off') &&
      job.message.includes('may still be moving and the spindle may still be on') && job.message.includes('e-stop') && job.message.endsWith(' HOME NOTE'), `${ok} ${sim.spindle} ${job.state} ${job.message}`);
    c('operator abort, no answer: hold and reset went out, homed and pending are cleared',
      sent.filter(b => b !== 0x3F).join() === '33,24' && !g.homed && g.pending.length === 0, sent.filter(b => b !== 0x3F).join());
    sim.write = write; sim.setSilent(false);
    const again = await job.abort(g);
    c('operator abort once the controller answers again: the message says the spindle is off', again === true && sim.spindle === 0 &&
      job.message === 'Aborted: feed hold, then reset (spindle off). Lift Z with L; home (key 2) before the next run.' + job.homeNote, `${again} ${job.message}`);
  }
  {   // a refused line, then silence
    const {sim, g} = await link();
    const {plan, lines} = planJ();
    const job = new Job(plan, [...lines.slice(0, 40), 'G7 X1', ...lines.slice(40)]);
    job.homeNote = ' HOME NOTE';
    job.start(g);
    await pumpUntil(g, job, () => { if (g.errors.length > job.errBase) { sim.setSilent(true); sim.write = () => {}; return true; } return ENDED.includes(job.state); });
    await pumpUntil(g, job, () => ENDED.includes(job.state));
    c('error abort, no answer: the message names the line, says the spindle may be on and to use the e-stop, never "spindle off"',
      job.state === 'error' && sim.spindle > 0 && g.lost === null && /^error:20 .*"G7 X1"/.test(job.message) && !job.message.includes('spindle off') &&
      !job.message.includes('position kept') && job.message.includes('may still be moving and the spindle may still be on') && job.message.includes('e-stop') && job.message.endsWith(' HOME NOTE'), `${job.state} ${sim.spindle} ${job.message}`);
  }
  {   // a resume that waits while the job ends keeps the end state
    const {sim, g} = await link();
    const plan = planSheet('H', st, [], src), lines = gcode(plan);
    const job = new Job(plan, lines);
    job.start(g);
    await pumpUntil(g, job, () => job.state === 'at_stop');
    const rt = g.realtime.bind(g);
    g.realtime = b => { if (b !== 0x7E) rt(b); };               // the ~ is lost, so the M0 stays pending and the wait runs
    const rs = job.resumeStop(g);
    sim.injectBanner();
    await job.pump(g);
    await rs;
    c('resumeStop: a banner while it waits leaves the job aborted, not running', job.state === 'aborted', job.state);
  }
  {   // the banner guard holds at a stop too
    const {sim, g} = await link();
    const plan = planSheet('H', st, [], src), lines = gcode(plan);
    const job = new Job(plan, lines);
    job.start(g);
    await pumpUntil(g, job, () => job.state === 'at_stop');
    sim.injectBanner();
    await job.pump(g);
    c('banner at a stop: the job ends aborted, not homed', job.state === 'aborted' && g.homed === false, job.state);
  }

  // ---- the checklist ----
  {
    const planJ23 = planSheet('J', st23, [], src);
    const cl = checklist(planJ23, fx);
    c('checklist: 8 items, the blank line names the sheet, its thickness and the blank size', cl.length === 8 && /^# Blank for sheet J, \d/.test(cl[0]) && cl[0].includes(`${fx.BLANK_X} x ${fx.BLANK_Y}`), cl[0]);
    c('checklist: the spindle item is the seventh and the last asks for the e-stop', cl[6] === SPINDLE_ITEM && cl[7].includes('e-stop'));
    c('checklist: the bit line carries the sheet\'s stick-out (23 for J here)', cl[2].includes('at least 23 mm'), cl[2]);
    const kinds = Object.keys(sheets).map(L => { try { const p = planSheet(L, st23, [], src); return [p.T, checklist(p, fx)[1].includes('1/4 in (M5x12)')]; } catch { return null; } }).filter(Boolean);
    c('checklist: clamp kind is 1/4 in below 9 mm and 1/2 in from 9 mm up', kinds.length > 0 && kinds.every(([T, q]) => q === (T < 9)), JSON.stringify(kinds));
    const all = clampsIn(fx), less = clampsIn(fx, ['front@111', 'right@102']);
    c('clampsIn: all 10 stations by name; the absent ones left out', all.length === 10 && all[0] === 'front@15' &&
      all.at(-1) === 'right@102' && less.length === 8 && !less.includes('front@111') && !less.includes('right@102'), less.join());
    const planC20 = planSheet('C', st, [], src), outC = swungOut(planC20, fx);
    const inPlan = new Set(planC20.pockets.flatMap(p => p.clamps));
    c('swungOut: the clamps the plan parks at its stops, in fixture order (sheet C at stick-out 20: 6); none for J at 23',
      outC.join() === 'front@111,front@245,front@341.5,back@245,left@102,right@102' && outC.length === inPlan.size &&
      outC.every(n => inPlan.has(n)) && swungOut(planJ23, fx).length === 0, outC.join());
    {
      const stops = gcode(planC20).filter(ln => ln.startsWith('(@STOP')).map(ln => /^\(@STOP (\w+): (.*)\)$/.exec(ln));
      const named = stops.map(([, kind, msg]) => `${kind}:${stopClamps(planC20, msg).join('+')}`);
      c('stopClamps: each stop of sheet C at stick-out 20 names its pocket\'s clamps, park and unpark alike (stop 3: front@245)',
        stops.length === 10 && named[2] === 'park:front@245' && named[3] === 'unpark:front@245' &&
        named.every(x => !x.endsWith(':')) && stopClamps(planC20, 'no pocket here').length === 0, named.join(' '));
    }
    const ci = clampItem(planC20, fx), lines = ci.split('\n');
    c('clampItem: the checklist\'s second item; the count in use, then one line per clamp swung out',
      checklist(planC20, fx)[1] === ci && lines[0].includes(', 10 in use') &&
      lines[3] === '# Swung out at this sheet\'s stops, lit in the view (6)' && lines.slice(4).join() === outC.map(n => `- ${n}`).join(), ci);
    const cj = clampItem(planJ23, fx, ['back@15']);
    c('clampItem: with no clamp swung out it says so and names none; the absent ones leave the count',
      cl[1] === clampItem(planJ23, fx) && checklist(planJ23, fx, ['back@15'])[1] === cj && cj.includes(', 9 in use') && cj.includes('\n! **Not fitted: back@15**') && !cl[1].includes('ot fitted') &&
      cj.endsWith('\n# Swung out at a stop\nNone for this sheet: none is lit.'), cj);
  }
  {
    // shoes: a 1/4 in sheet gets the 1/2 in clamps wearing their shoes; a 1/2 in sheet is unchanged
    const base = planSheet('J', st23, [], src);
    const q = {...base, T: 6.35, st: {...base.st, shoes: false}}, qs = {...q, st: {...q.st, shoes: true}};
    const h = {...base, T: 12.7, st: {...base.st, shoes: false}}, hs = {...h, st: {...h.st, shoes: true}};
    const ciS = clampItem(qs, fx), clS = checklist(qs, fx)[5];
    c('clampItem: shoes on a 1/4 in sheet names the 1/2 in (M5x18) clamps and the shoe, not M5x12',
      ciS.includes('M5x18') && ciS.includes('shoe') && !ciS.includes('M5x12') && checklist(qs, fx)[1] === ciS, ciS);
    c('checklist: shoes on a 1/4 in sheet gives the shoe heights (24 mm, tops 20.5 mm)',
      clS.includes('allowed | 24 mm') && clS.includes('Clamp tops | 20.5 mm') && checklist(q, fx)[5] !== clS, clS);
    c('checklist and clampItem: unchanged without shoes, and for a 1/2 in sheet with shoes',
      clampItem(q, fx).includes('M5x12') && clampItem(hs, fx) === clampItem(h, fx) &&
      checklist(hs, fx).join('\n') === checklist(h, fx).join('\n'));
  }
  c('the dry-run lift raises every Z word by exactly the lift and changes nothing else', (() => {
    const {plan, lines} = planJ();
    const a = new Job(plan, lines, 0).programLines(), b = new Job(plan, lines, 3).programLines();
    const zRe = /Z(-?[\d.]+)/g;
    let nz = 0;
    const ok = a.length === b.length && a.every((ln, i) => {
      const za = [...ln.matchAll(zRe)].map(m => parseFloat(m[1])), zb = [...b[i].matchAll(zRe)].map(m => parseFloat(m[1]));
      nz += za.length;
      return za.length === zb.length && za.every((z, k) => Math.abs(zb[k] - z - 3) < 1e-9) &&
        ln.replace(zRe, 'Z') === b[i].replace(zRe, 'Z');
    });
    return ok && nz > 40;
  })());
}
