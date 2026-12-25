// twin.js, driven by SimGrbl with realistic: true on its virtual clock: one check per row of the twin's behaviour
// table, the no-bytes check, observers that throw, the height map against the simulator's own record of what it
// executed, a whole run of sheet C at stick-out 20 against previewProgram, a jog that cuts, a jog into a clamp, a zero
// 15 mm off. GRBL behaviour is the simulator's, taken from the GRBL 1.1h documentation, not checked on a controller.
import {readFileSync, readdirSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setFixture, railPoint, clampHeights} from '../fixture.js';
import {sheetsFromNames} from '../dxf.js';
import {planSheet} from '../cam.js';
import {gcode} from '../gcode.js';
import {HeightMap, previewProgram} from '../heightmap.js';
import {SimGrbl} from '../sim.js';
import {connect, RT_HOLD, RT_START, RT_FEED_MINUS, RT_SPINDLE_STOP} from '../grbl.js';
import {Job} from '../job.js';
import {Twin, memoryStore} from '../twin.js';
import {ON_PATH} from '../viewmodel.js';
import {DXF_DIR} from './paths.helper.mjs';
import {PLAIN} from './plain.helper.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ENDED = ['done', 'error', 'aborted'];

/** SimGrbl that records every move it queues ({seq, start, to}, machine coordinates) and tags the target, so the
 *  move it is executing, and how far along, can be read at any moment. */
class RecSim extends SimGrbl {
  constructor(opts) { super(opts); this.rec = []; }
  _exec(line) {
    const start = this._lastTarget().slice(), n = this.queue.length;
    const r = super._exec(line);
    const q = this.queue[this.queue.length - 1];
    if (this.queue.length > n && q && q[0] === 'move') {
      q[1].seq = this.rec.length;
      this.rec.push({seq: q[1].seq, start, to: q[1].slice()});
    }
    return r;
  }
  /** Moves wholly done: the seq of the first move not finished (the one running, else the first queued). */
  firstUnfinished() {
    if (this.cur && this.cur[0] === 'move') return this.cur[1].seq;
    const q = this.queue.find(e => e[0] === 'move');
    return q ? q[1].seq : this.rec.length;
  }
}

const dist2 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
function distSeg(p, a, b) {
  const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], l2 = d[0] ** 2 + d[1] ** 2 + d[2] ** 2;
  let u = l2 > 0 ? ((p[0] - a[0]) * d[0] + (p[1] - a[1]) * d[1] + (p[2] - a[2]) * d[2]) / l2 : 0;
  u = Math.max(0, Math.min(1, u));
  return Math.hypot(p[0] - a[0] - u * d[0], p[1] - a[1] - u * d[1], p[2] - a[2] - u * d[2]);
}
/** Cells of a and b, inside rect (or all), whose heights differ by more than tol; a cell `excuse(x, y, ha, hb)`
 *  accepts is counted apart. Returns {n, excused}. */
function compare(a, b, rect = null, tol = 0.05, excuse = null) {
  const r = rect ?? {i0: 0, i1: a.nx - 1, j0: 0, j1: a.ny - 1};
  let n = 0, excused = 0;
  for (let j = r.j0; j <= r.j1; j++) for (let i = r.i0; i <= r.i1; i++) {
    const c = j * a.nx + i;
    if (Math.abs(a.h[c] - b.h[c]) <= tol) continue;
    if (excuse && excuse((i + 0.5) * a.cell, (j + 0.5) * a.cell, a.h[c], b.h[c])) excused++; else n++;
  }
  return {n, excused};
}
const mismatches = (a, b, rect, tol) => compare(a, b, rect, tol).n;
const union = (a, b) => (!a ? b : !b ? a : {i0: Math.min(a.i0, b.i0), i1: Math.max(a.i1, b.i1), j0: Math.min(a.j0, b.j0),
  j1: Math.max(a.j1, b.j1)});

export default async function (t) {
  const c = (n, ok, detail) => t.check(`twin: ${n}`, ok === true, {detail: String(detail ?? '')});
  const fx = setFixture(JSON.parse(readFileSync(join(here, '..', 'fixture.json'), 'utf8')));
  const src = {sheets: sheetsFromNames(readdirSync(DXF_DIR)), dxf: n => readFileSync(join(DXF_DIR, n), 'utf8')};
  const plans = {};
  const program = (letter, stickout) => {
    const k = letter + stickout;
    if (!plans[k]) { const plan = planSheet(letter, {...PLAIN, stickout}, [], src); plans[k] = {plan, lines: gcode(plan)}; }
    return plans[k];
  };

  // A realistic simulator, its link, and (unless twin is false) a twin attached at connect.
  const make = async ({twin = true, sim = null} = {}) => {
    const s = sim ?? new RecSim({realistic: true}), bytes = [];
    const write = s.write.bind(s);
    s.write = d => { for (const b of (typeof d === 'string' ? new TextEncoder().encode(d) : d)) bytes.push(b); write(d); };
    const g = await connect(s, s.clock);
    const tw = twin ? new Twin({fx, store: memoryStore()}).attach(g) : null;
    const f = () => tw.frame(g.clock.now());
    const wait = async (seconds, every = null) => {
      const t0 = g.clock.now();
      while (g.clock.now() - t0 < seconds - 1e-9) { g.poll(); await g.clock.sleep(0.05); if (every) every(); }
    };
    const idle = async () => { await wait(0.3); await g.waitState(x => x.startsWith('Idle'), 60); await wait(0.3); };
    return {sim: s, g, tw, f, bytes, wait, idle};
  };
  // homed, the datum at machine -380,-360 and work Z0 40 mm below machine Z -1 (job.test.mjs's link)
  const ready = async opts => {
    const m = await make(opts);
    await m.g.command('$H', 60);
    await m.g.command('G53 G0 X-380 Y-360 Z-1'); await m.idle();
    await m.g.command('G10 L20 P1 X-25 Y-25 Z40'); await m.wait(0.5);
    return m;
  };
  // Streams a program with job.js; stops are held and confirmed. onTick runs after each pump.
  const runJob = async (m, {plan, lines}, {dry = 0, events = true, onTick = null} = {}) => {
    const job = new Job(plan, lines, dry);
    job.start(m.g);
    if (events && m.tw) m.tw.event('jobStart', {lines, dryRun: dry, plan});
    const t0 = m.g.clock.now();
    while (!ENDED.includes(job.state) && m.g.clock.now() - t0 < 3600) {
      await job.pump(m.g);
      if (job.state === 'at_stop') {
        const i = job.stopsDone;
        if (events && m.tw) m.tw.event('jobStop', {i});
        if (onTick) onTick(job);
        await job.resumeStop(m.g);
        if (events && m.tw) m.tw.event('clampConfirmed', {i});
      }
      if (onTick) onTick(job);
      await m.g.clock.sleep(0.05);
    }
    if (events && m.tw) m.tw.event('jobEnd', {completed: job.state === 'done', message: job.message});
    return job;
  };

  // ---- row "Power-up, alarm, reset, $X" ----
  {
    const m = await make();
    const s0 = m.f();
    await m.g.command('$X'); await m.wait(0.3);
    const x0 = m.f().tip[0];
    await m.g.command('$J=G91 G21 X-10 F1000'); await m.idle();
    const s1 = m.f();
    await m.g.command('$H', 60); await m.wait(0.5);
    const s2 = m.f();
    m.sim.injectBanner(); await m.wait(0.5);
    const s3 = m.f();
    c('row power-up/alarm/reset/$X: unknown at power-up; after $X a jog moves it 10 mm, still unknown; known after the ' +
      '$H ok; unknown again after a reset banner',
      s0.confidence === 'unknown' && /home/.test(s0.reason) && s1.confidence === 'unknown' &&
      Math.abs(s1.tip[0] - (x0 - 10)) < 1e-6 && s2.confidence === 'reported' && s2.reason === '' &&
      s3.confidence === 'unknown' && /reset/.test(s3.reason),
      `${s0.confidence} ${s1.confidence} ${s1.tip[0] - x0} ${s2.confidence} ${s3.confidence} ${s3.reason}`);
  }

  // ---- row "Homing" ----
  {
    const m = await make();
    await m.g.command('$H', 60);
    await m.g.command('G53 G0 X-200 Y-190 Z-30'); await m.idle();
    const start = m.f().mpos;
    m.g.send('$H');
    const seen = [];
    while (m.g.pending.length && seen.length < 2000) {
      m.g.poll(); await m.g.clock.sleep(0.05);
      const s = m.f();
      if (s.homing) seen.push({m: s.mpos, conf: s.confidence, sim: m.sim.mpos.slice()});
    }
    const end = m.f();
    const zFirst = seen.findIndex(p => p.m[2] > -1.5);              // Z reaches its switch region
    const xyMoved = seen.findIndex(p => Math.abs(p.m[0] - start[0]) > 0.01 || Math.abs(p.m[1] - start[1]) > 0.01);
    const off = Math.max(...seen.map(p => Math.hypot(p.m[0] - p.sim[0], p.m[1] - p.sim[1], p.m[2] - p.sim[2])));
    c('row homing: no reports, so predicted and marked estimated; Z rises to the top before X or Y moves; X and Y end ' +
      'at their min ends; the prediction stays within 0.5 mm of the simulator; the ok snaps to -399,-379,-1',
      seen.length > 20 && seen.every(p => p.conf === 'estimated') && zFirst >= 0 && xyMoved > zFirst &&
      off < 0.5 && end.mpos.join() === '-399,-379,-1' && !end.homing && end.confidence !== 'unknown',
      `${seen.length} frames, z at ${zFirst}, xy at ${xyMoved}, off ${off.toFixed(3)}, end ${end.mpos} ${end.confidence}`);
    // $H sent while the head still moves: the reports that come before the cycle begins must not end the prediction
    {
      const m2 = await make();
      await m2.g.command('$H', 60);
      await m2.g.command('G53 G0 X-200 Y-190 Z-30'); await m2.idle();
      m2.g.send('G53 G0 X-180 Y-170 Z-40'); m2.g.send('$H');
      const home = [];
      while (m2.g.pending.length && home.length < 4000) {
        m2.g.poll(); await m2.g.clock.sleep(0.05);
        const s = m2.f();
        if (m2.sim.state === 'Home') home.push({m: s.mpos, conf: s.confidence, sim: m2.sim.mpos.slice()});
      }
      const far = Math.max(...home.map(p => Math.hypot(p.m[0] - p.sim[0], p.m[1] - p.sim[1], p.m[2] - p.sim[2])));
      let still = 0, longest = 0;
      home.forEach((p, i) => { still = i && p.m.join() === home[i - 1].m.join() ? still + 1 : 0; longest = Math.max(longest, still); });
      const end2 = m2.f();
      c('row homing: $H sent while a move still runs: the drawn head keeps moving through the cycle (never still for ' +
        '3 s), within 15 mm of the simulator (it starts from the last report before the cycle, up to one report of a ' +
        'rapid behind), and the ok snaps to -399,-379,-1',
        home.length > 100 && longest * 0.05 < 3 && far < 15 && end2.mpos.join() === '-399,-379,-1' && !end2.homing,
        `${home.length} frames, still ${(longest * 0.05).toFixed(2)} s, off ${far.toFixed(2)}, end ${end2.mpos}`);
    }
    // a failed $H: ALARM:9 freezes it as unknown
    await m.g.command('G53 G0 X-200 Y-190 Z-30'); await m.idle();
    m.sim.failHoming(9);
    const [res] = await m.g.command('$H', 60);
    const a = m.f(); await m.wait(1); const b = m.f();
    c('row homing: ALARM:9 freezes it as unknown, the reason names the alarm, the ok after it is not a homing',
      res === 'ALARM:9' && a.confidence === 'unknown' && /ALARM:9/.test(a.reason) && !a.homing &&
      b.confidence === 'unknown' && m.g.homed === false, `${res} ${a.confidence} ${a.reason} ${b.confidence}`);
    // from an unknown position: a generic sweep, marked unknown
    await m.g.command('$X');
    m.g.send('$H');
    const confs = new Set();
    while (m.g.pending.length) { m.g.poll(); await m.g.clock.sleep(0.05); const s = m.f(); if (s.homing) confs.add(s.confidence); }
    c('row homing: from an unknown start the sweep is marked unknown; the ok then makes it known',
      [...confs].join() === 'unknown' && m.f().confidence !== 'unknown', [...confs].join());
  }

  // ---- row "Jogging": one report behind, never ahead ----
  {
    const m = await make();
    await m.g.command('$H', 60); await m.wait(0.5);
    const reports = [];
    m.g.observe({status: s => { reports.push({t: s.t, m: s.mpos}); }});
    await m.g.command('$J=G91 G21 X100 Y50 F1000');
    let bad = 0, n = 0, atReport = 0, atReportBad = 0;
    for (let k = 0; k < 150; k++) {
      const before = reports.length;
      if (k % 4 === 0) m.g.poll();
      const fresh = reports.length > before;
      const s = m.f();
      const L = reports.length;
      if (L >= 2) {
        const a = reports[L - 2].m, b = reports[L - 1].m;
        n++;
        if (distSeg(s.mpos, a, b) > 1e-6) bad++;
        if (fresh) { atReport++; if (dist2(s.mpos, a) > 1e-6) atReportBad++; }
      }
      await m.g.clock.sleep(0.05);
    }
    c('row jogging: every frame lies between the last two reports (never past the last), and at a report it is at the ' +
      'one before', n > 100 && bad === 0 && atReport > 20 && atReportBad === 0, `${bad} of ${n}, ${atReportBad} of ${atReport}`);
  }

  // ---- rows "Zero X/Y" and "Zero Z", and a zero 15 mm off ----
  {
    const m = await make();
    await m.g.command('$H', 60);
    await m.g.command('G53 G0 X-380 Y-360 Z-1'); await m.idle();
    const before = m.f();
    await m.g.command('G10 L20 P1 X0 Y0'); await m.wait(0.5);
    const first = m.f();
    await m.g.command('$J=G91 G21 X1 F1000'); await m.idle();
    await m.g.command('G10 L20 P1 X0 Y0'); await m.wait(0.5);
    const near = m.f();
    c('row zero X/Y: the first zero places the rig; a later one 1 mm off moves the datum, not the rig, and asks nothing',
      first.rigFromZero && first.rigAt.join() === '-380,-360' && near.datum.join() === '-379,-360' &&
      near.rigAt.join() === '-380,-360' && near.zeroOff === null && !near.warnings.some(w => w.kind === 'zeroOff'),
      `${first.rigAt} ${near.datum} ${near.rigAt}`);
    c('row zero Z: before G10 Z the height is nominal (MPos Z + $132) and not known; after it, work Z',
      !before.zKnown && Math.abs(before.tip[2] - 54) < 1e-6 && !near.zKnown, `${before.tip[2]} ${near.zKnown}`);
    await m.g.command('$J=G91 G21 Z-20 F300'); await m.idle();
    await m.g.command('G10 L20 P1 Z0'); await m.wait(0.5);
    const z0 = m.f();
    await m.g.command('$J=G91 G21 Z5 F300'); await m.idle();
    const z5 = m.f();
    c('row zero Z: after G10 L20 P1 Z0 the tip is at 0, and a 5 mm jog up puts it at 5',
      z0.zKnown && Math.abs(z0.tip[2]) < 1e-6 && Math.abs(z5.tip[2] - 5) < 1e-6, `${z0.zKnown} ${z0.tip[2]} ${z5.tip[2]}`);
    await m.g.command('$J=G91 G21 X14 F1000'); await m.idle();
    await m.g.command('G10 L20 P1 X0 Y0'); await m.wait(0.5);
    const off = m.f();
    const w = off.warnings.find(x => x.kind === 'zeroOff');
    c('zero 15 mm off warns: "zero is 15.0 mm from where the rig was", naming the rig; the rig stays put',
      Boolean(w) && w.part === 'rig' && /zero is 15\.0 mm from where the rig was: did the rig move/.test(w.text) &&
      off.rigAt.join() === '-380,-360', w?.text);
    m.tw.event('rigMoved');
    const moved = m.f();
    c('"the rig moved" accepted: rigAt takes the zero, the warning goes',
      moved.rigAt.join() === '-365,-360' && moved.zeroOff === null && !moved.warnings.some(x => x.kind === 'zeroOff'),
      moved.rigAt);
  }

  // ---- row "Cutting", the per-report height map, "an observer call only queues", rows "Park / unpark", and the
  //      whole run of C at stick-out 20 against previewProgram ----
  {
    const m = await ready({sim: new RecSim({realistic: true})});
    const P = program('C', 20), T = P.plan.T;
    m.tw.event('sheet', {letter: 'C', T, absent: [], st: P.plan.st});
    m.f();
    const rigAt = m.f().rigAt;
    const ref = new HeightMap({T, sx: fx.BLANK_X, sy: fx.BLANK_Y});
    const rig = p => [p[0] - rigAt[0], p[1] - rigAt[1], p[2] - m.sim.wco[2]];
    const MPOS_ROUND = 0.0005 * Math.SQRT2;
    let edge = 0, rounded = 0, recording = false, refSeq = 0, refLast = null, reports = 0, badReports = 0, worst = 0, firstBad = '';
    let queued = 0, queueChecks = 0, queueBad = 0, snap = null;
    const cuts = [];
    const stopsParked = [];
    m.g.observe({status: s => {
      if (!recording) return;
      // the twin's own observer ran first: it may only have queued
      if (snap) {
        queueChecks++;
        if (!(m.tw.queue.length > 0 && m.tw.map.h.every((v, i) => v === snap[i]))) queueBad++;
        snap = null;
      }
      const sim = m.sim, upto = sim.firstUnfinished();
      for (; refSeq < upto; refSeq++) { const mv = sim.rec[refSeq]; ref.stamp(rig(refLast), rig(mv.to)); refLast = mv.to; }
      if (sim.cur && sim.cur[0] === 'move') { ref.stamp(rig(refLast), rig(sim.mpos)); refLast = sim.mpos.slice(); }
      const st = m.tw.frame(s.t);
      reports++;
      // follow() leaves up to ON_PATH (0.05 mm) of a move just begun uncut (viewmodel.js): a cell the reference has
      // cut and the twin not yet, lying within that much of the cutter's edge where the simulator has the tip, is
      // counted apart, not as equal. The twin reads MPos as reported, to 0.001 mm; a cell within that rounding of the
      // cutter's edge (0.0005 mm on each axis) may be cut by one and not the other, either way: counted apart too
      const tip = rig(m.sim.mpos);
      let r0 = 0;
      const {n, excused} = compare(st.stock, ref, union(st.stockDirty, ref.dirty), 0.05, (x, y, hTwin, hRef) => {
        const d = Math.abs(Math.hypot(x - tip[0], y - tip[1]) - ref.r);
        if (hTwin > hRef && d <= ON_PATH) return true;
        if (d <= MPOS_ROUND) { r0++; return true; }
        return false;
      });
      edge += excused - r0; rounded += r0;
      ref.clearDirty();
      if (n) { badReports++; worst = Math.max(worst, n); if (!firstBad) firstBad = `report ${reports}: ${n} cells`; }
      if (reports % 400 === 0) cuts.push(st.stock.h.filter(v => v < Math.fround(T)).length);
      if (reports > 200 && queueChecks < 20 && st.stock.h.some(v => v < Math.fround(T))) { snap = Float32Array.from(st.stock.h); queued++; }
    }});
    const job0 = m.sim.rec.length;
    refSeq = job0; refLast = m.sim.mpos.slice(); recording = true;
    let lastStop = -1;
    const job = await runJob(m, P, {onTick: j => {
      if (j.state === 'at_stop' && j.stopsDone !== lastStop) {
        lastStop = j.stopsDone;
        const s = m.f();
        if (snap) snap = Float32Array.from(s.stock.h);
        stopsParked.push({kind: j.stopMsg[0], msg: j.stopMsg[1], parked: Object.keys(s.parked).sort().join(',')});
      }
    }});
    recording = false;
    const end = m.f();
    const full = previewProgram(P.lines, {T});
    const off = mismatches(end.stock, full);
    c('a whole simulated run of C at stick-out 20 leaves a height map equal to previewProgram, cell for cell within 0.05 mm',
      job.state === 'done' && off === 0 && full.h.some(v => v < 0), `${job.state}: ${off} cells differ`);
    c('after each report of the run, the height map equals the program cut up to where the simulator says the machine is',
      reports > 1000 && badReports === 0,
      `${reports} reports, ${badReports} differ (worst ${worst} cells; ${firstBad}); ${edge} cells within ON_PATH of the edge, ${rounded} within MPos rounding`);
    c('after each report, cells left uncut at the cutter\'s leading edge (follow\'s ON_PATH) are few: under 1 per 50 reports',
      edge < reports / 50, `${edge} cells over ${reports} reports`);
    c('after each report, cells excused for MPos rounding at the cutter\'s edge are rare: under 1 per 500 reports',
      rounded < reports / 500, `${rounded} cells over ${reports} reports`);
    c('row cutting: the stock is removed along the program as it runs (the cut grows between reports, short of the end)',
      cuts.length > 3 && cuts.every((v, k) => k === 0 || v >= cuts[k - 1]) && cuts[1] > cuts[0] &&
      cuts[0] < full.h.filter(v => v < Math.fround(T)).length, cuts.join(','));
    c('an observer call only queues: the twin\'s queue has grown and the map is unchanged when it returns',
      queueChecks === 20 && queueBad === 0, `${queueBad} of ${queueChecks}`);
    // at a park stop nothing is parked yet (the operator has not confirmed it); at the unpark stop after it, the
    // clamps the park stop's message names are drawn parked; once that unpark is confirmed they are back
    const named = msg => [...msg.matchAll(/\b(?:front|back|left|right)@[\d.]+/g)].map(x => x[0]).sort().join(',');
    const ok7 = stopsParked.every((p, k) => (p.kind === 'park' ? p.parked === ''
      : k > 0 && stopsParked[k - 1].kind === 'park' && p.parked !== '' && p.parked === named(stopsParked[k - 1].msg)));
    c('row park/unpark: the named clamps swing when the park stop is confirmed and come back when the unpark one is',
      stopsParked.length === 10 && ok7 && Object.keys(end.parked).length === 0, JSON.stringify(stopsParked));
    // a twin attached mid-job replays the stops in order
    const late = new Twin({fx, store: memoryStore()}).attach(m.g);
    late.event('sheet', {letter: 'C', T, st: P.plan.st});
    late.event('jobStart', {lines: P.lines, plan: P.plan, stopsDone: 3});
    const ls = late.frame(m.g.clock.now());
    c('a twin attached mid-job holds at stops 0, 1, 2 in order: 3 reached, the clamps of stop 2 parked',
      ls.program.stopsReached === 3 && Object.keys(ls.parked).length > 0, `${ls.program.stopsReached} ${Object.keys(ls.parked)}`);
    late.detach();
  }

  // ---- a run that starts where the last one ended, at Z0 in the zero seat ----
  {
    const m = await ready();
    const P = program('J', 23), z = P.plan.st.travel_z;
    m.tw.event('sheet', {letter: 'J', T: P.plan.T, st: P.plan.st});
    m.f();
    await runJob(m, P, {dry: 5});
    const low = m.f().tip[2];
    let early = 0, jump = 0, before = 0;
    const job = await runJob(m, P, {onTick: () => {
      const s = m.f();
      if (s.program.line - before > 40) jump = s.program.line;
      before = s.program.line;
      if (m.sim.spindle === 0 && before < 30) early = Math.max(early, s.stock.h.filter(v => v < Math.fround(P.plan.T)).length);
    }});
    c('a second run from Z0 in the zero seat is followed from its start: nothing is cut on screen before the spindle turns, no jump ahead',
      low < z - 10 && job.state === 'done' && early === 0 && jump === 0, `${low} ${job.state} early ${early} jump ${jump}`);
  }

  // ---- row "Dry run" ----
  {
    const m = await ready();
    const P = program('I', 23);
    m.tw.event('sheet', {letter: 'I', T: P.plan.T, st: P.plan.st});
    m.f();
    let mid = null;
    const job = await runJob(m, P, {dry: 5, onTick: () => { const s = m.f(); if (!mid && s.program.line > 30) mid = s.program; }});
    const s = m.f();
    const cut = s.stock.h.filter(v => v < Math.fround(P.plan.T)).length;
    c('row dry run: the program is followed in the air (the lift subtracted) and nothing is cut',
      job.state === 'done' && mid !== null && mid.cutting === false && mid.following && mid.drawn.at.length === 3 && mid.drawn.line <= mid.line && s.program.done && cut === 0,
      `${job.state} ${mid?.line} cut ${cut}`);
  }

  // ---- rows "Pause, feed override" and "Spindle test, M3, M5, 0x9E" ----
  {
    const m = await ready();
    m.tw.event('sheet', {letter: 'I', T: 6.35});
    await m.g.command('M3 S10000'); await m.wait(0.5);
    const on = m.f();
    await m.g.command('G1 X200 F1000'); await m.wait(1);
    const speed = (async () => { const a = m.f().mpos[0]; await m.wait(1); return m.f().mpos[0] - a; });
    const full = await speed();
    for (let k = 0; k < 5; k++) m.g.realtime(RT_FEED_MINUS);
    await m.wait(0.5);
    const slow = await speed();
    m.g.realtime(RT_HOLD); await m.wait(1.5);
    const h1 = m.f(); await m.wait(1); const h2 = m.f();
    c('row pause, feed override: at 50 % the head moves about half as far per second; in a hold it stands, spindle on',
      full > 15 && Math.abs(slow / full - 0.5) < 0.1 && h1.mpos.join() === h2.mpos.join() && h2.spindle.on &&
      /^Hold/.test(h2.state), `${full.toFixed(2)} ${slow.toFixed(2)} ${h2.state} ${h2.spindle.on}`);
    m.g.realtime(RT_SPINDLE_STOP); await m.wait(0.5);
    const stopped = m.f();
    m.g.realtime(RT_SPINDLE_STOP); await m.wait(0.5);
    const back = m.f();
    m.g.realtime(RT_START); await m.idle();
    await m.g.command('M5'); await m.wait(0.5);
    const off = m.f();
    c('row spindle: M3 shows it turning at 10000 (A:C), 0x9E in the hold stops it and again restores it, M5 stops it',
      on.spindle.on && on.spindle.speed === 10000 && !stopped.spindle.on && back.spindle.on && !off.spindle.on,
      `${on.spindle.on} ${stopped.spindle.on} ${back.spindle.on} ${off.spindle.on}`);
    // A:S, as the plain simulator reports it
    const p = await make({sim: new RecSim()});
    await p.g.command('$X'); await p.g.command('M3 S8000'); await p.wait(0.5);
    const ps = p.f();
    c('row spindle: A:S is read as on too, with the FS speed', ps.spindle.on && ps.spindle.speed === 8000 &&
      p.g.status.A === 'S', `${JSON.stringify(ps.spindle)} A:${p.g.status.A}`);
  }

  // ---- row "Abort, ALARM, e-stop, link lost" ----
  {
    const m = await ready();
    await m.g.command('$J=G91 G21 X100 F1000'); await m.wait(1);
    m.sim.hardLimit(); await m.wait(0.1);
    const a = m.f(); await m.wait(1); const b = m.f();
    const lastReport = m.g.mpos;
    c('row ALARM: the head freezes where last reported, unknown, the reason names ALARM:1',
      a.confidence === 'unknown' && /ALARM:1/.test(a.reason) && a.mpos.join() === lastReport.join() &&
      b.mpos.join() === a.mpos.join(), `${a.confidence} ${a.reason} ${a.mpos} ${lastReport}`);
    const n = await ready();
    await n.g.command('$J=G91 G21 X100 F1000'); await n.wait(1);
    n.sim.setSilent(true); await n.wait(2);
    const quiet = n.f();
    const tLast = n.tw.last.t;
    n.g.transport.onClose('USB unplugged');
    const gone = n.f();
    c('row link lost: a silent link shows stale since its last report; a lost one freezes there with the reason',
      quiet.staleSince === tLast && gone.staleSince === tLast && /link lost: USB unplugged/.test(gone.reason) &&
      gone.mpos.join() === n.g.mpos.join(), `${quiet.staleSince} ${tLast} ${gone.reason}`);
    const k = await ready();
    const P = program('I', 23);
    k.tw.event('sheet', {letter: 'I', T: P.plan.T, st: P.plan.st});
    const job = new Job(P.plan, P.lines);
    job.start(k.g); k.tw.event('jobStart', {lines: P.lines, plan: P.plan});
    while (k.f().program.line < 40) { await job.pump(k.g); await k.g.clock.sleep(0.05); }
    await job.abort(k.g);
    k.tw.event('jobEnd', {completed: false, message: job.message});
    const ab = k.f(), lineAt = ab.program.line, cells = ab.stock.h.filter(v => v < Math.fround(P.plan.T)).length;
    await k.wait(1);
    const ab2 = k.f();
    c('row abort: the run stops cutting where it was, the head frozen, the reason given, the program not run to its end',
      job.state === 'aborted' && /Aborted/.test(ab.reason) && !ab.program.done && !ab.program.following &&
      ab2.program.line === lineAt && ab2.stock.h.filter(v => v < Math.fround(P.plan.T)).length === cells &&
      ab2.mpos.join() === ab.mpos.join(), `${job.state} ${ab.reason} ${lineAt}`);
  }

  // ---- a jog with the spindle on cuts along its line only; a jog into a clamp names it ----
  {
    const m = await ready();
    m.tw.event('sheet', {letter: 'I', T: 6.35});
    await m.g.command('$J=G90 G21 X100 Y100 Z10 F2000'); await m.idle();
    await m.g.command('M3 S10000'); await m.wait(0.5);
    await m.g.command('$J=G90 G21 Z3 F300'); await m.idle();
    await m.g.command('$J=G90 G21 X150 F1000'); await m.idle();
    const s = m.f(), map = s.stock, r = map.r, top = Math.fround(6.35);
    let along = 0, stray = 0, deep = 0;
    for (let j = 0; j < map.ny; j++) for (let i = 0; i < map.nx; i++) {
      const h = map.h[j * map.nx + i];
      if (h >= top) continue;
      const x = (i + 0.5) * map.cell, y = (j + 0.5) * map.cell;
      const d = distSeg([x, y, 0], [100, 100, 0], [150, 100, 0]);
      if (d > r + 1e-9) stray++; else along++;
      if (Math.abs(h - 3) > 0.05) deep++;
    }
    c('a jog with the spindle on cuts along its line only, to the bit\'s height',
      along > 600 && stray === 0 && deep === 0 && map.at(125, 100) !== null && Math.abs(map.at(125, 100) - 3) < 0.05,
      `${along} cut, ${stray} off the line, ${deep} at another depth`);
    await m.g.command('M5'); await m.wait(0.5);
    await m.g.command('$J=G90 G21 Z10 F1200'); await m.idle();
    await m.g.command('$J=G90 G21 X111 Y30 F2000'); await m.idle();
    await m.g.command('$J=G90 G21 Z4 F300'); await m.idle();
    await m.g.command('$J=G90 G21 Y5 F1000'); await m.idle();
    const w = m.f().warnings;
    const clamp = w.find(x => x.kind === 'collision' && x.part === 'front@111');
    c('a jog into a clamp names that clamp ("bit meets front@111 (spindle off)")',
      Boolean(clamp) && /^bit meets front@111 \(spindle off\)$/.test(clamp.text) &&
      !w.some(x => x.kind === 'collision' && !x.part.startsWith('front@111')), JSON.stringify(w));
    c('row cutting off the program: the bit in the stock with the spindle off is named (stock)',
      w.some(x => x.kind === 'spindleOff' && x.part === 'stock'), JSON.stringify(w));
  }

  // ---- shoes: the clamp's bolt head stands 24.10 mm high, not 17.75, so a collet nut at 23 mm over it is a hit ----
  {
    const [bx, by] = railPoint('front', 111, setFixture(fx).CLAMP_SET);
    const nutHit = async shoes => {
      const m = await ready();
      m.tw.event('sheet', {letter: 'I', T: 6.35, st: {...PLAIN, shoes, stickout: 20}});
      await m.g.command('$J=G90 G21 X111 Y30 Z10 F2000'); await m.idle();
      await m.g.command('$J=G90 G21 Z3 F300'); await m.idle();       // the nut's bottom is then at 3 + stick-out 20 = 23 mm
      await m.g.command(`$J=G90 G21 X${bx} Y${by} F1000`); await m.idle();
      const w = m.f().warnings;
      return {hit: w.some(x => x.kind === 'collision' && x.part === 'front@111 bolt' && /^collet nut/.test(x.text)),
        state: m.f().shoes, text: JSON.stringify(w)};
    };
    const off = await nutHit(false), on = await nutHit(true);
    c('shoes: a collet nut at 23 mm over a front clamp bolt is a hit with shoes and not without (bolt head 24.10 vs 17.75)',
      on.hit && !off.hit && clampHeights(6.35, true)[1] > 23 && clampHeights(6.35)[1] < 23, `${off.text} | ${on.text}`);
    c('shoes: the state carries the setting', on.state === true && off.state === false);
  }

  // ---- tipbolt: the 1/4 in sheet's fence bolt head stands 26.1 mm high, not 17.75: a collet nut at 18.5 mm is a hit --
  {
    const [bx, by] = railPoint('front', 111, setFixture(fx).CLAMP_SET);
    const nutHit = async st => {
      const m = await ready();
      m.tw.event('sheet', {letter: 'I', T: 6.35, st: {...PLAIN, ...st, stickout: 20}});
      await m.g.command('$J=G90 G21 X111 Y30 Z10 F2000'); await m.idle();
      await m.g.command('$J=G90 G21 Z-1.5 F300'); await m.idle();
      await m.g.command(`$J=G90 G21 X${bx} Y${by} F1000`); await m.idle();
      return {hit: m.f().warnings.some(x => x.kind === 'collision' && x.part === 'front@111 bolt' && /^collet nut/.test(x.text)), state: m.f().shoes};
    };
    const off = await nutHit({}), on = await nutHit({tipbolt: true});
    c('tipbolt: a collet nut at 18.5 mm over a front clamp bolt is a hit with tip-bolt clamps and not with the plain ones',
      on.hit && !off.hit, JSON.stringify([off, on]));
    c('tipbolt: the state names the kind the view draws', on.state === 'tipbolt' && off.state === false);
  }

  // ---- a link driven by hand: the twin's observers fed directly (sim.js cannot refuse $H) ----
  const handLink = () => {
    const h = {t: 0, homed: true, mpos: [-380, -360, -1], wco: [-380, -360, -41], state: 'Idle', lost: null, pending: [],
      settings: {}, o: null};
    h.clock = {now: () => h.t};
    h.observe = o => { h.o = o; return () => { h.o = null; }; };
    h.report = (mpos, extra = {}) => {
      h.mpos = mpos;
      h.o.status({t: h.t, state: 'Idle', report: {MPos: mpos.join(','), FS: '0,0', ...extra}, mpos: [...mpos], wco: [...h.wco]});
    };
    return h;
  };
  {
    const h = handLink(), tw = new Twin({fx, store: memoryStore()}).attach(h);
    h.report(h.mpos); tw.frame(h.t);
    h.o.sent('$H'); h.t = 0.5;
    h.o.reply('error:9', '$H');
    const s0 = tw.frame(h.t);
    const P = program('I', 23);
    tw.event('sheet', {letter: 'I', T: P.plan.T, st: P.plan.st});
    tw.event('jobStart', {lines: P.lines, plan: P.plan});
    tw.frame(h.t);
    // reports along the program's first moves, in machine coordinates
    const steps = tw.job.cursor.steps.slice(0, 12);
    for (const st of steps) { h.t += 0.2; h.report(st.b.map((v, k) => v + h.wco[k])); }
    const s1 = tw.frame(h.t);
    h.t += 2;
    const s2 = tw.frame(h.t);
    c('an error:N to $H ends the homing where the last report has it: a later job\'s reports are followed, ' +
      'staleSince is set again after silence, and the next report clears the "$H refused" reason',
      !s0.homing && s0.mpos.join() === '-380,-360,-1' && /\$H refused: error:9/.test(s0.reason) &&
      s1.program.line >= steps[steps.length - 1].line && s1.staleSince === null && s2.staleSince === h.t - 2 &&
      s1.reason === '',
      `${s0.homing} ${s0.mpos} ${s0.reason} -> '${s1.reason}' line ${s1.program.line}/${steps[steps.length - 1].line} stale ${s1.staleSince} ${s2.staleSince}`);
  }
  {
    // two reports that disagree on the spindle: it changed somewhere between them, so their segment through the
    // stock is not called spindle-off; two reports that both have it off still are
    const h = handLink(), z = new Twin({fx, store: memoryStore()}).attach(h);
    z.frame(0);
    h.o.sent('G10 L20 P1 X-25 Y-25 Z0'); h.o.reply('ok', 'G10 L20 P1 X-25 Y-25 Z0');
    h.t += 1; h.report(h.mpos, {WCO: h.wco.join(',')}); z.frame(h.t);
    z.event('sheet', {letter: 'I', T: 6.35});
    const at = (x, y, zz) => [h.wco[0] + x, h.wco[1] + y, h.wco[2] + zz];
    const offIn = () => z.frame(h.t).warnings.some(x => x.kind === 'spindleOff' && x.part === 'stock');
    h.t += 0.2; h.report(at(100, 100, 30), {FS: '0,10000'}); const w0 = offIn();
    h.t += 0.2; h.report(at(100, 100, 3), {FS: '1200,10000'}); const w1 = offIn();
    h.t += 0.2; h.report(at(150, 150, 30), {FS: '0,0'}); const w2 = offIn();
    h.t += 0.2; h.report(at(100, 100, 3), {FS: '0,0'}); const w3 = offIn();
    h.t += 0.2; h.report(at(200, 200, 30), {FS: '0,10000'}); const w4 = offIn();
    h.t += 0.2; h.report(at(200, 200, 3), {FS: '0,0'}); const w5 = offIn();
    c('a segment from a report in the stock with the spindle on to one above it with the spindle off is not called ' +
      'spindle-off; one ending in the stock with both reports off is', !w0 && !w1 && !w2 && w3, `${w0} ${w1} ${w2} ${w3}`);
    c('a report in the stock with the spindle off is called spindle-off at once, after a report with it on',
      !w4 && w5, `${w4} ${w5}`);
  }
  {
    // a re-zero less than 2 mm from rigAt still asks when it puts the real bore outside the twin's seat (radius
    // ZF_HOLE / 2); the real zero is set with the bit in the bore: datum = the bit's machine X/Y - ZF_AT
    const setup = () => {
      const h = handLink(), z = new Twin({fx, store: memoryStore()}).attach(h);
      z.frame(0);
      const zero = dx => {
        h.wco = [-380 + dx, -360, -41];
        h.o.sent('G10 L20 P1 X-25 Y-25 Z0'); h.o.reply('ok', 'G10 L20 P1 X-25 Y-25 Z0');
        h.t += 1; h.report(h.mpos, {WCO: h.wco.join(',')});
        return z.frame(h.t);
      };
      const lowInBore = () => {                                          // the real bore, tip 0.5 above the board
        const m = [h.wco[0] + fx.ZF_AT, h.wco[1] + fx.ZF_AT, 0.5 + h.wco[2]];
        h.t += 1; h.report(m); z.frame(h.t); h.t += 1; h.report(m);
        return z.frame(h.t).warnings;
      };
      return {h, z, zero, lowInBore};
    };
    const lug = w => w.some(x => x.kind === 'collision' && x.part === 'zero seat lug');
    const a = setup();
    a.zero(0);
    const s18 = a.zero(1.8), w18 = s18.warnings.find(x => x.kind === 'zeroOff');
    c('a re-zero 1.8 mm from rigAt (inside ZERO_OFF_MM, outside the bore radius) asks: zeroOff 1.8 mm, a warning, rigAt stays',
      s18.zKnown && s18.zeroOff !== null && Math.abs(s18.zeroOff.mm - 1.8) < 1e-9 && Boolean(w18) &&
      /zero is 1\.8 mm from where the rig was/.test(w18.text) && s18.rigAt.join() === '-380,-360',
      `${s18.zKnown} ${JSON.stringify(s18.zeroOff)} ${w18?.text} ${s18.rigAt}`);
    const w18low = a.lowInBore();
    c('... and the bit low in the real bore is then over the twin\'s lug (what the question is for)',
      lug(w18low), JSON.stringify(w18low));
    a.z.event('rigMoved');
    const sm = a.z.frame(a.h.t), wm = a.lowInBore();
    c('... "the rig moved" accepted: rigAt is the new zero, the question goes, the bit low in the real bore gets no lug warning',
      Math.abs(sm.rigAt[0] + 378.2) < 1e-9 && sm.rigAt[1] === -360 && sm.zeroOff === null && !sm.warnings.some(x => x.kind === 'zeroOff') && !lug(wm),
      `${sm.rigAt} ${JSON.stringify(sm.zeroOff)} ${JSON.stringify(wm)}`);
    const b = setup();
    b.zero(0);
    const s16 = b.zero(1.6), w16 = b.lowInBore();
    c('a re-zero 1.6 mm from rigAt (inside the bore radius) asks nothing, and the bit low in the real bore gets no lug warning',
      s16.zeroOff === null && !s16.warnings.some(x => x.kind === 'zeroOff') && !lug(w16) && s16.rigAt.join() === '-380,-360',
      `${JSON.stringify(s16.zeroOff)} ${JSON.stringify(w16)} ${s16.rigAt}`);
  }
  {
    // a place remembered by the simulator that leaves the zero seat outside the travel is not used; a serial one is
    const mk = (machine, at) => {
      const store = memoryStore();
      store.set(`twin.rigAt.${machine}`, {at, fromZero: true});
      return new Twin({fx, store, machine});
    };
    const near = (p, q) => p.every((v, k) => Math.abs(v - q[k]) < 1e-9);
    const stale = mk('sim', [-378.25, -292.05]);
    const centre = stale.centred;
    const before = [...stale.rigAt], fromZeroBefore = stale.rigFromZero;
    stale.attach(handLink());
    const s = stale.frame(0);
    c('a simulator place remembered from an older fixture (seat at X-403.25, outside the travel) is not used: rigAt is ' +
      'the centred place, rigFromZero false, before and after attach and a frame',
      near(before, centre) && near(s.rigAt, centre) && near(centre, [-365.75, -292.05]) && !fromZeroBefore && !s.rigFromZero,
      `${before} ${s.rigAt} centred ${centre} ${fromZeroBefore} ${s.rigFromZero}`);
    const cur = mk('sim', [-365.75, -292.05]), edge = mk('sim', [-375, -355]);
    c('a simulator place with the seat inside the travel is used, the travel\'s edge (X-400 Y-380) included',
      near(cur.rigAt, [-365.75, -292.05]) && cur.rigFromZero && near(edge.rigAt, [-375, -355]) && edge.rigFromZero,
      `${cur.rigAt} ${cur.rigFromZero} ${edge.rigAt} ${edge.rigFromZero}`);
    const lowY = mk('sim', [-365.75, -360]), right = mk('sim', [30, -292.05]);       // seat at Y-385; seat at X+5
    c('a simulator place with the seat past the travel in Y, or past machine zero in X, is not used either',
      near(lowY.rigAt, centre) && !lowY.rigFromZero && near(right.rigAt, centre) && !right.rigFromZero,
      `${lowY.rigAt} ${lowY.rigFromZero} ${right.rigAt} ${right.rigFromZero}`);
    const ser = mk('serial', [-378.25, -292.05]);
    ser.attach(handLink());
    const serF = ser.frame(0);
    c('a serial machine\'s remembered place is not used on connect: rigAt is the centred place, rigFromZero false, ' +
      'before and after attach and a frame',
      near(ser.rigAt, centre) && !ser.rigFromZero && near(serF.rigAt, centre) && !serF.rigFromZero,
      `${ser.rigAt} ${ser.rigFromZero} ${serF.rigAt}`);
  }
  {
    const h = handLink();
    h.homed = false;
    const tw = new Twin({fx, store: memoryStore()}).attach(h);
    h.report(h.mpos); h.o.sent('$H'); h.t = 0.5; h.o.reply('error:9', '$H'); h.t = 0.7; h.report(h.mpos);
    const s = tw.frame(h.t);
    c('an error:N to $H with the position unknown: after the next report it still says to home, and is unknown',
      /home/.test(s.reason) && s.confidence === 'unknown', `${s.reason} ${s.confidence}`);
  }
  {
    const h = handLink();
    h.wco = null;                                                // no zero: the program is stamped where it says
    const tw = new Twin({fx, store: memoryStore()}).attach(h);
    tw.frame(h.t);
    tw.event('jobStart', {lines: ['G0 Z1']});                    // no sheet yet: this one throws
    tw.event('zeroStep', {step: 1});
    let threw = null;
    try { tw.frame(h.t); } catch (e) { threw = e.message; }
    const s = tw.frame(h.t);
    c('frame(): an item that throws does not drop the later items of its batch; the first error is rethrown',
      /jobStart before a sheet/.test(String(threw)) && s.state !== undefined && tw.zeroStep === 1, `${threw} zeroStep ${tw.zeroStep}`);
    {
      // the zero steps swing no clamp: the zero seat is in the fence, the clamps stay square on every screen
      const z = new Twin({fx, store: memoryStore()}).attach(handLink());
      const at = step => { z.event('zeroStep', {step}); return z.frame(0); };
      const s0 = at(0), s1 = at(1), s2 = at(2), s3 = at(0);
      z.event('sheet', {letter: 'I', T: 12.7, absent: [], st: PLAIN}); z.event('zeroStep', {step: 1}); z.frame(0);
      const bar = () => z._obstacles().filter(o => o.name === 'front@15').map(o => o.box.join()).join(';');
      c('zero steps 1 and 2 swing no clamp: parked stays empty and the bar stays square (X 8..22, Y -15..11)',
        [s0, s1, s2, s3].every(x => JSON.stringify(x.parked) === '{}') && bar() === '8,-15,22,11' && !('zeroFinder' in s1),
        `${JSON.stringify([s0.parked, s1.parked, s2.parked, s3.parked])} ${bar()}`);
    }
    {
      // the zero seat: the lug is a fence obstacle; the bit is warned over it, not inside the seat's bore or cone
      const h = handLink(), z = new Twin({fx, store: memoryStore()}).attach(h);
      const rigAt = z.frame(0).rigAt, [L0, L1] = fx.ZF_LUG;
      const lug = z._obstacles().find(o => o.name === 'zero seat lug');
      c('the zero seat\'s lug is an obstacle: a square from ZF_LUG[0] to ZF_LUG[1], as high as the rails',
        lug && lug.box.join() === `${L0},${L0},${L1},${L1}` && lug.top === fx.RH, JSON.stringify(lug?.box));
      const warns = (dx, dy, zz) => {
        const m = [rigAt[0] + fx.ZF_AT + dx, rigAt[1] + fx.ZF_AT + dy, zz - 41];
        h.t += 1; h.report(m); z.frame(h.t); h.t += 1; h.report(m);        // twice: the segment is a point, not a move
        return z.frame(h.t).warnings.filter(x => x.kind === 'collision').map(x => x.part);
      };
      h.o.sent('G10 L20 P1 Z0'); h.o.reply('ok', 'G10 L20 P1 Z0');       // Z known: the tip's height is read
      h.t += 1; h.report(h.mpos, {WCO: h.wco.join(',')});
      c('the seat check has Z known before it judges the tip', warns(0, 0, 30).length === 0 && z.frame(h.t).zKnown);
      const r = fx.ZF_HOLE / 2;
      const res = {bore: warns(0, 0, 0), boreEdge: warns(r, 0, 1), coneIn: warns(r + 2.5, 0, 5), coneOut: warns(r + 4, 0, 5),
        lowOut: warns(r + 1, 0, 1), lugFar: warns(10, 0, 1), above: warns(10, 0, fx.RH + 1)};
      c('the bit in the bore and inside the cone (45 degrees from ZF_FLOOR) gets no warning; outside it, low over the lug, it does',
        res.bore.length === 0 && res.boreEdge.length === 0 && res.coneIn.length === 0 &&
        res.coneOut.includes('zero seat lug') && res.lowOut.includes('zero seat lug') && res.lugFar.includes('zero seat lug') &&
        res.above.length === 0, JSON.stringify(res));
    }
    const P = program('I', 23);
    tw.event('sheet', {letter: 'I', T: P.plan.T, st: P.plan.st});
    tw.event('jobStart', {lines: P.lines, plan: P.plan});
    tw.event('jobEnd', {completed: true});
    const e = tw.frame(h.t);
    const full = previewProgram(P.lines, {T: P.plan.T});
    c('a completed job runs the program to its end (advance(Infinity)): the map equals previewProgram',
      e.program.done && mismatches(e.stock, full) === 0 && full.h.some(v => v < Math.fround(P.plan.T)),
      `${e.program.done} ${mismatches(e.stock, full)}`);
  }
  {
    const m = await make();
    await m.g.command('$H', 60);
    await m.g.command('G53 G0 X-200 Y-190 Z-30'); await m.idle();
    await m.wait(0.5);
    const tReport = m.g.statusT;
    m.g.send('$H');
    for (let k = 0; k < 20; k++) { await m.g.clock.sleep(0.05); m.f(); }
    m.g.transport.onClose('USB unplugged');
    const a = m.f();
    c('a link lost while homing: the frozen prediction is marked estimated, and staleSince is the last real report',
      a.confidence === 'estimated' && a.staleSince === tReport && tReport < m.g.clock.now() - 0.5,
      `${a.confidence} ${a.staleSince} ${tReport}`);
    await m.g.clock.sleep(3);
    const b = m.f();
    c('a link lost while homing ends the homing: the head stays where it was last predicted, no sweep afterwards',
      !a.homing && !b.homing && a.mpos.join() === b.mpos.join() && /link lost/.test(b.reason) &&
      a.mpos.join() !== '-200,-190,-30', `${a.homing} ${a.mpos} ${b.mpos} ${b.reason}`);
  }

  // ---- attach: "stale since" is the last report's time, not the attach time ----
  {
    const m = await make({twin: false});
    await m.wait(0.5);
    const lastReport = m.g.statusT;
    m.sim.setSilent(true);
    await m.wait(3);
    const late = new Twin({fx, store: memoryStore()}).attach(m.g);
    const st = late.frame(m.g.clock.now());
    c('a twin attached to a silent link shows stale since the last report, not since the attach',
      st.staleSince === lastReport && st.t - st.staleSince >= 2.9, `${st.staleSince} ${lastReport} ${st.t}`);
  }

  // ---- the view adds 0 bytes; observers that throw change nothing ----
  {
    const session = async variant => {
      const sim = new RecSim({realistic: true});
      const m = await make({twin: variant === 'twin', sim});
      let throws = 0, stops = 0, capped = 0;
      if (variant === 'throw') {
        // re-attached from stopped(), so they throw for the whole run; capped at 10 attached, so a thrower that is
        // not detached fails the check below instead of multiplying without end
        const thrower = () => {
          if (m.g.observers.length >= 10) { capped++; return; }
          const boom = () => { throws++; throw new Error('observer test throw'); };
          m.g.observe({status: boom, sent: boom, reply: boom, lost: boom,
            stopped: () => { stops++; thrower(); throw new Error('stopped throws too'); }});
        };
        for (let k = 0; k < 3; k++) thrower();
      }
      const tick = variant === 'twin' ? () => m.f() : null;
      sim.failHoming(9);
      await m.g.command('$H', 60);
      await m.g.command('$X');
      await m.g.command('$H', 60);
      await m.g.command('G53 G0 X-380 Y-360 Z-1'); await m.idle();
      await m.g.command('G10 L20 P1 X-25 Y-25 Z40'); await m.wait(0.5, tick);
      if (m.tw) { const P = program('I', 23); m.tw.event('sheet', {letter: 'I', T: P.plan.T, st: P.plan.st}); }
      await m.g.command('$J=G91 G21 X5 F1000'); await m.wait(1, tick);
      const job = await runJob(m, program('I', 23), {onTick: tick});
      await m.wait(1, tick);
      m.g.transport.onClose('unplugged');
      if (tick) tick();
      return {g: m.g, bytes: m.bytes, throws, stops, capped, job: job.state, twin: m.tw ? m.f() : null};
    };
    const none = await session('none'), twin = await session('twin'), thr = await session('throw');
    const same = (a, b) => a.g.acked === b.g.acked && a.g.replies.join('\n') === b.g.replies.join('\n') &&
      a.g.homed === b.g.homed && a.g.alarms === b.g.alarms && a.g.lost === b.g.lost &&
      a.bytes.length === b.bytes.length && a.bytes.every((x, i) => x === b.bytes[i]);
    c('no bytes: over a whole simulated session the view\'s attachment adds 0 bytes at the transport, and lost stays ' +
      'null until the link is closed', same(none, twin) && twin.twin.program.done && twin.g.lost === 'unplugged' &&
      none.job === 'done', `bytes ${none.bytes.length} vs ${twin.bytes.length}, job ${twin.job}`);
    c('observers that throw on every call: the run ends with the same acked, replies, homed, alarms, lost and bytes',
      same(none, thr) && thr.throws > 1000 && thr.stops === thr.throws && thr.capped === 0 && thr.job === 'done' && thr.g.alarms === 1 &&
      thr.g.lost === 'unplugged',
      `throws ${thr.throws} stops ${thr.stops} capped ${thr.capped} acked ${none.g.acked}/${thr.g.acked} bytes ${none.bytes.length}/${thr.bytes.length}`);
  }
}
