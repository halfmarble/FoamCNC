// viewmodel.js: the program cursor (against previewProgram), follow() on sampled reports, parked clamps, fixture
// solids, stock arrays, toolpath passes and the travel box.
import {readFileSync, readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {setFixture, clampHeights} from '../fixture.js';
import {planSheet, passDepths} from '../cam.js';
import {PLAIN} from './plain.helper.mjs';
import {gcode} from '../gcode.js';
import {sheetsFromNames} from '../dxf.js';
import {HeightMap, previewProgram} from '../heightmap.js';
import {
  ProgramCursor, fillStock, fixtureSolids, parkedAt, stockArrays, stockColor, stopPoints, toolpath, routeLines, reached, travelBox, statusLines, turnBy, warnedParts, litParts, workAt,
} from '../viewmodel.js';

const read = p => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const DXF = '../../sheets/';
const diff = (a, b) => { let n = 0; for (let i = 0; i < a.h.length; i++) if (a.h[i] !== b.h[i]) n++; return n; };
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
/** mm travelled along the program by a cursor (running totals kept per cursor: it only moves forward). */
const totals = new WeakMap();
const travelled = c => {
  const t = totals.get(c) ?? {k: 0, s: 0};
  while (t.k < c.k) { t.s += dist(c.steps[t.k].a, c.steps[t.k].b); t.k++; }
  totals.set(c, t);
  return c.done ? t.s : t.s + c.u * dist(c.steps[c.k].a, c.steps[c.k].b);
};

export default async function (t) {
  const F = setFixture(JSON.parse(read('../fixture.json')));
  const sheets = sheetsFromNames(readdirSync(fileURLToPath(new URL(DXF, import.meta.url))));
  const plan = planSheet('C', {...PLAIN, stickout: 20}, [], {sheets, dxf: name => read(DXF + name)});
  const lines = gcode(plan);
  const T = plan.T, top = Math.fround(T);
  const full = previewProgram(lines, {T});

  // --- the cursor on its own timing ---
  const map = new HeightMap({T});
  const cur = new ProgramCursor(lines, map);
  let frames = 0;
  while (!cur.done && frames < 100000) { cur.advance(0.37); frames++; }
  t.check('viewmodel: advance() in 0.37 s frames ends with the same height map as the whole program, cell for cell',
    cur.done && diff(map, full) === 0 && full.h.some(v => v < top), {detail: `${diff(map, full)} cells differ`});
  t.check('viewmodel: at the end the cursor is past the last line and its time is the program\'s',
    cur.line === lines.length && Math.abs(cur.elapsed - cur.seconds) < 1e-6 && cur.seconds > 60);
  const half = new HeightMap({T});
  const h = new ProgramCursor(lines, half);
  h.advance(h.seconds / 2);
  const cutHalf = half.h.filter(v => v < top).length, cutFull = full.h.filter(v => v < top).length;
  t.check('viewmodel: half the time has cut some of the stock and not all of it', cutHalf > 0 && cutHalf < cutFull,
    {detail: `${cutHalf} of ${cutFull}`});

  const stops = stopPoints(lines);
  const [sx, sy] = plan.pockets[0].path[0];
  const first = stops[0], second = stops[1];
  t.check('viewmodel: a stop before any X/Y move is marked at the zero corner, a later one where the cutter stands',
    first.pos[0] === -25 && first.pos[1] === -25 && first.pos[2] === plan.st.travel_z &&
    Math.abs(second.pos[0] - sx) < 0.001 && Math.abs(second.pos[1] - sy) < 0.001 &&
    stops.every(s => s.pos[0] !== 0 || s.pos[1] !== 0), {detail: JSON.stringify([first.pos, second.pos])});
  const p = new ProgramCursor(lines, new HeightMap({T}));
  const seen = [];
  for (let n = 0; n < 100 && !p.done; n++) {
    const s = p.advance(1e9, {pauseAtStops: true});
    if (!s) break;
    seen.push({s, line: p.line, parked: parkedAt(plan, stops, p.stopsReached)});
  }
  t.check('viewmodel: pauseAtStops halts at each of sheet C\'s 10 stops in turn, before any line after it runs',
    seen.length === 10 && stops.length === 10 && seen.every((e, i) => e.s.line === stops[i].line &&
      e.line > e.s.line && (i === 9 || e.line < stops[i + 1].line)), {detail: `${seen.length} halts`});
  t.check('viewmodel: parkedAt() holds the pocket\'s clamps at a park stop and none at its unpark stop',
    seen.every(({s, parked}) => s.kind === 'park'
      ? JSON.stringify(parked) === JSON.stringify(plan.pockets[s.pocket - 1].park) && Object.keys(parked).length > 0
      : Object.keys(parked).length === 0) && Object.keys(parkedAt(plan, stops, 0)).length === 0);
  const park = i => JSON.stringify(parkedAt(plan, stops, i));

  // --- follow() and holdAt(): reports sampled along the true path, rounded as GRBL reports them; at each stop the
  // machine stands still (10 equal reports), then the app says which stop its job is held at ---
  const report = c => c.position.map(v => Math.round(v * 1000) / 1000);
  for (const every of [0.2, 0.037]) {
    const truth = new ProgramCursor(lines, new HeightMap({T}));
    const m = new HeightMap({T});
    const f = new ProgramCursor(lines, m);
    let ahead = 0, off = 0, missed = 0, n = 0, early = 0, holds = 0, goodHolds = 0;
    const compare = () => {
      const w = report(truth);
      if (!f.follow(w) && !f.done) missed++;
      n++;
      ahead = Math.max(ahead, travelled(f) - travelled(truth));
      if (dist(f.position, w) > 0.06) off++;
      // a line or a stop claimed that the machine has not reached: allowed only where the cutter is within 0.01 mm of
      // the end of the move it is on (rounding)
      const atEnd = !truth.done && dist(truth.position, truth.steps[truth.k].b) < 0.01;
      if (f.stopsReached > truth.stopsReached || (f.line > truth.line && !atEnd)) early++;
    };
    let held = 0;
    while (!truth.done) {
      const stop = truth.advance(every, {pauseAtStops: true});
      if (!stop) { compare(); continue; }
      for (let r = 0; r < 10; r++) {
        f.follow(report(truth));
        if (f.stopsReached !== held || f.line > truth.line) early++;
      }
      f.holdAt(held);
      for (let r = 0; r < 10; r++) f.follow(report(truth));
      holds++;
      held++;
      if (f.stopsReached === held && f.line === truth.line && JSON.stringify(parkedAt(plan, stops, f.stopsReached)) === park(held)) goodHolds++;
    }
    t.check(`viewmodel: follow() every ${every} s never runs ahead of the cutter, in mm, lines or stops (sheet C)`,
      n > 1000 && ahead < 0.05 && early === 0, {detail: `${n} reports, most ahead ${ahead.toFixed(4)} mm, early ${early}`});
    t.check(`viewmodel: held at each of the 10 stops, holdAt() gives that stop's line and clamps (every ${every} s)`,
      holds === 10 && goodHolds === 10, {detail: `${goodHolds} of ${holds}`});
    t.check(`viewmodel: follow() every ${every} s stays on the reported point and ends with the whole sheet cut`,
      missed === 0 && off === 0 && diff(m, full) <= 20,
      {detail: `missed ${missed}, off ${off} of ${n}, ${diff(m, full)} cells differ`});
  }
  const lagMap = new HeightMap({T});
  const lag = new ProgramCursor(lines, lagMap);
  const walker = new ProgramCursor(lines, new HeightMap({T}));
  while (!walker.done) { walker.advance(0.2); lag.follow(report(walker)); }
  t.check('viewmodel: without holdAt() follow() never passes the first stop, though the reports walk the whole program',
    lag.line < stops[0].line && lagMap.h.every(v => v === top), {detail: `line ${lag.line}`});

  // --- WINDOW, ON_PATH, cutting part-way along a move ---
  const zig = ['G0 Z30', 'G0 X10 Y10', 'G1 Z5 F300'];
  for (let k = 1; k <= 300; k++) zig.push(`G1 X${10 + k} Y${10 + (k % 2)} F1200`);
  const w1 = new ProgramCursor(zig, new HeightMap({T: 12.7}));
  w1.follow([10, 10, 30]);
  w1.follow([10, 10, 5]);
  const beside = w1.follow([260, 10.2, 5]);                     // 250 lines ahead, 0.14 mm off the path
  const inside = w1.follow([160, 10, 5]);
  t.check('viewmodel: follow() takes a report 150 lines ahead; beyond WINDOW one 0.14 mm off the path moves nothing',
    beside === false && inside === true && Math.abs(w1.position[0] - 160) < 1e-9, {detail: `${beside} ${inside}`});

  // --- far behind (a sheet with no stops has no holdAt() to catch up with) ---
  const long = ['G0 Z30', 'G0 X10 Y10', 'G1 Z5 F300'];
  for (let k = 1; k <= 600; k++) long.push(`G1 X${10 + k * 0.5} Y${10 + (k % 2)} F1200`);
  long.push('G0 Z30', 'G0 X10 Y50');
  const lateMap = new HeightMap({T: 12.7});
  const late = new ProgramCursor(long, lateMap);
  late.follow([10, 10, 30]);
  late.follow([10, 10, 5]);
  const caught = late.follow([260, 10, 5]);                     // the end of the 500th cutting line
  const upTo = new HeightMap({T: 12.7});
  upTo.cutProgram(long, 0, 502);
  t.check('viewmodel: follow() catches up with a cutting report 500 lines ahead, cutting everything up to it',
    caught === true && Math.abs(late.position[0] - 260) < 1e-9 && late.line >= 502 && late.line <= 503 &&
    diff(lateMap, upTo) === 0, {detail: `${caught}, line ${late.line}, ${diff(lateMap, upTo)} cells differ`});
  const am = new HeightMap({T: 12.7});
  const air = new ProgramCursor(long, am);
  air.follow([10, 10, 30]);
  const crossed = air.follow([160, 30, 30]);                    // on the last rapid back, above the stock
  t.check('viewmodel: far ahead and above the stock is not trusted: nothing moves or cuts',
    crossed === false && air.line < 3 && am.h.every(v => v === Math.fround(12.7)), {detail: `${crossed}, line ${air.line}`});
  const held = [...long.slice(0, 300), '(@STOP park: pocket 1)', ...long.slice(300)];
  const bar2 = new ProgramCursor(held, new HeightMap({T: 12.7}));
  bar2.follow([10, 10, 30]);
  bar2.follow([10, 10, 5]);
  t.check('viewmodel: catching up never passes a stop', bar2.follow([260, 10, 5]) === false && bar2.line < 300 &&
    bar2.stopsReached === 0, {detail: `line ${bar2.line}`});

  const twice = [...long.slice(0, -2), 'G1 X310 Y100', 'G1 X330 Y100', 'G1 X330 Y110', 'G1 X330 Y100.04', 'G1 X310 Y100.04'];
  const first2 = new ProgramCursor(twice, new HeightMap({T: 12.7}));
  first2.follow([10, 10, 30]);
  first2.follow([10, 10, 5]);
  first2.follow([320, 100.03, 5]);                              // 0.03 from the first pass, 0.01 from the way back
  t.check('viewmodel: catching up takes the first move the report is on, not a nearer one later',
    dist(first2.position, [320, 100, 5]) < 1e-9, {detail: JSON.stringify(first2.position)});

  // --- holdAt() takes the next stop or the last one again ---
  const hm = new HeightMap({T});
  const hc = new ProgramCursor(lines, hm);
  const refused = [hc.holdAt(1), hc.holdAt(9), hc.holdAt(-1), hc.holdAt(0.5)];
  const untouched = hm.h.every(v => v === top);
  const took = [hc.holdAt(0), hc.holdAt(0), hc.holdAt(1)];
  const back = hc.holdAt(0), skip = hc.holdAt(3);
  t.check('viewmodel: holdAt() refuses a wrong index and takes the next stop or the one last reached',
    refused.every(v => v === false) && untouched && took.every(v => v === true) && back === false && skip === false &&
    hc.stopsReached === 2, {detail: JSON.stringify({refused, took, back, skip, n: hc.stopsReached})});

  // --- cutting off (a dry run) and a stamp offset (a work zero off the datum corner) ---
  const dm = new HeightMap({T});
  const dry = new ProgramCursor(lines, dm, {cutting: false});
  const real = new ProgramCursor(lines, new HeightMap({T}));
  let dryOff = 0, k = 0;
  while (!real.done) {
    const stop = real.advance(0.2, {pauseAtStops: true});
    if (stop) { dry.holdAt(k++); continue; }
    dry.follow(report(real));
    if (dist(dry.position, report(real)) > 0.06) dryOff++;
  }
  t.check('viewmodel: with cutting off the cursor follows and holds through the sheet and the map is untouched',
    dryOff === 0 && dry.stopsReached === 10 && dm.h.every(v => v === top), {detail: `off ${dryOff}, ${diff(dm, new HeightMap({T}))} cells cut`});
  const sm = new HeightMap({T});
  const shifted = new ProgramCursor(lines, sm, {offset: [15, -7.5]});
  shifted.advance(1e9);
  const di = 15 / sm.cell, dj = 7.5 / sm.cell;
  let wrong = 0, moved15 = 0;
  for (let j = 0; j < sm.ny; j++) {
    for (let i = 0; i < sm.nx; i++) {
      const want = i < di || j + dj >= sm.ny ? top : full.h[(j + dj) * sm.nx + i - di];
      if (Math.abs(sm.h[j * sm.nx + i] - want) > 1e-3) wrong++;
      else if (want < top) moved15++;
    }
  }
  t.check('viewmodel: an offset of [15, -7.5] mm moves every cut by that much', wrong === 0 && moved15 > 1000,
    {detail: `${wrong} cells wrong, ${moved15} cut cells in place`});
  const hook = ['G0 Z30', 'G0 X10 Y10', 'G1 Z5 F300', 'G1 X30 Y10 F1200', 'G1 X30 Y10.2', 'G1 X10 Y10.2'];
  const w2 = new ProgramCursor(hook, new HeightMap({T: 12.7}));
  w2.follow([10, 10, 30]);
  w2.follow([10, 10, 5]);
  w2.follow([20, 10.2, 5]);
  t.check('viewmodel: a report on a later move is not taken for the move 0.2 mm beside it (ON_PATH)',
    w2.line === 5 && Math.abs(w2.position[1] - 10.2) < 1e-9, {detail: `line ${w2.line}`});
  const pm = new HeightMap({T: 12.7});
  const w3 = new ProgramCursor(['G0 Z30', 'G0 X10 Y10', 'G1 Z5 F300', 'G1 X60 Y10 F1200'], pm);
  w3.follow([10, 10, 30]);
  w3.follow([10, 10, 5]);
  w3.follow([40, 10, 5]);
  t.check('viewmodel: a move is cut as far as the cutter has got, before it ends',
    Math.abs(pm.at(20, 10) - 5) < 1e-5 && pm.at(50, 10) === Math.fround(12.7));

  const loop = ['G0 Z30', 'G0 X10 Y10', 'G1 Z5 F300', 'G1 X30 Y10 F1200', 'G1 X30 Y30', 'G1 X10 Y30', 'G1 X10 Y10'];
  const lm = new HeightMap({T: 12.7});
  const lc = new ProgramCursor(loop, lm);
  lc.follow([10, 10, 30]);
  lc.follow([10, 10, 5]);
  lc.follow([9.9998, 10.0004, 5]);                              // nearer the closing side than the first one
  t.check('viewmodel: a report at the start of a closed loop does not jump to its end', lc.line === 3 &&
    lm.at(20, 30) === Math.fround(12.7), {detail: `line ${lc.line}`});
  const before = lc.position;
  t.check('viewmodel: a report off the path (over OFF_PATH) moves and cuts nothing', lc.follow([200, 100, 5]) === false &&
    dist(lc.position, before) === 0 && lm.at(200, 100) === Math.fround(12.7));
  lc.follow([20, 10, 5]);
  lc.follow([12, 10, 5]);
  t.check('viewmodel: follow() never moves back', dist(lc.position, [20, 10, 5]) < 1e-9);

  // --- where the program's lines, the travel box and the zero's mark are drawn ---
  const s0 = {datum: [0, 0], rigAt: [-380, -360], rigFromZero: true, zKnown: false, zeroOff: null, program: null}, near9 = {datum: [-371, -360]};
  t.check('viewmodel: with no zero set here the program is drawn on the foam and the zero\'s mark is hidden, whatever zero the controller reports',
    workAt(s0).lines.join() === '0,0' && !workAt(s0).mark && workAt({...s0, datum: null}).lines.join() === '0,0' && !workAt({...s0, datum: null}).mark);
  t.check('viewmodel: once a zero is set, is off the rig, or a program runs, the program is drawn where it really runs, the mark with it',
    [{zKnown: true}, {zeroOff: {mm: 9, at: [0, 0]}}, {program: {}}].every(o => { const w = workAt({...s0, ...near9, ...o}); return w.lines.join() === '9,0' && w.mark; }));
  t.check('viewmodel: X/Y set 1 mm off and Z not: the mark shows at the zero', workAt({...s0, datum: [-379, -360]}).mark && workAt({...s0, datum: [-379, -360]}).zero.join() === '1,0');
  t.check('viewmodel: the travel box stays on the machine whatever zero is reported', [[0, 0], [-300, -250], [-371, -360]].every(wco => {
    const {min: lo, max: hi} = travelBox([400, 380, 55], [...wco, 0]), {zero} = workAt({...s0, datum: wco});
    return lo[0] + zero[0] === -20 && hi[0] + zero[0] === 380 && lo[1] + zero[1] === -20 && hi[1] + zero[1] === 360;
  }));

  // --- fixture solids ---
  const [barTop, headTop] = clampHeights(T);
  const solids = fixtureSolids(F, T);
  const of = k => solids.filter(s => s.kind === k);
  t.check('viewmodel: 4 rails and the zero seat\'s lug, 10 clamp bars with bolt heads, 3 cam columns with sweeps, the zero hole at ZF_AT, radius ZF_HOLE / 2',
    of('fence').length === 5 && of('fence').some(s => s.name === 'zero seat lug' && s.ring[0][0] === F.ZF_LUG[0] && s.ring[2][0] === F.ZF_LUG[1] && s.z1 === F.RH) &&
    of('zero')[0].circle.join() === [F.ZF_AT, F.ZF_AT, F.ZF_HOLE / 2].join() && of('clamp').length === 10 && of('bolt').length === 10 && of('camColumn').length === 3 &&
    of('camSweep').length === 3 && of('zero').length === 1);
  t.check('viewmodel: bar and bolt heights are fixture.js\'s, the lever plate tops out at 17 mm',
    of('clamp').every(s => s.z1 === barTop && Math.abs(s.z1 - s.z0 - F.BAR_T) < 1e-9) &&
    of('bolt').every(s => s.z0 === barTop && s.z1 === headTop && Math.abs(s.circle[2] - 4.25) < 1e-6) &&
    of('camSweep').every(s => s.z1 === 17));
  const close = (a, b) => Math.abs(a - b) < 0.01;
  const shoed = fixtureSolids(F, 6.35, [], {}, true);
  const ofs = k => shoed.filter(s => s.kind === k);
  t.check('viewmodel: with shoes the clamp solids run 5.75 to 20.45 and the bolts 19.10 to 24.10; without, 6.35 mm is as before',
    ofs('clamp').length === 10 && ofs('clamp').every(s => close(s.z0, 5.75) && close(s.z1, 20.45)) &&
    ofs('bolt').length === 10 && ofs('bolt').every(s => close(s.z0, 19.10) && close(s.z1, 24.10)) &&
    fixtureSolids(F, 6.35).filter(s => s.kind === 'clamp').every(s => close(s.z0, 6.75) && close(s.z1, 12.75)) &&
    fixtureSolids(F, 6.35).filter(s => s.kind === 'bolt').every(s => close(s.z0, 12.75) && close(s.z1, 17.75)) &&
    JSON.stringify(fixtureSolids(F, 6.35, [], {}, false)) === JSON.stringify(fixtureSolids(F, 6.35)));
  const near2 = (a, b) => Math.abs(a - b) < 0.005;
  const tip = (t_, parked = {}) => fixtureSolids(F, t_, [], parked, 'tipbolt'), solid = (l, n) => l.find(q => q.name === n);
  t.check('fixtureSolids: tip-bolt clamps are bars 6 thick, their tops at 21.96 as at the leaned tip, with two bolt heads each; one taken off is not there',
    [[6.35, 22.15, 27.7], [12.7, 23.6, 29.5]].every(([t_, seat, top]) => { const l = tip(t_), b = solid(l, 'front@111'), f = solid(l, 'front@111 bolt'), g = solid(l, 'front@111 grip bolt');
      return near2(b.z0, 15.96) && near2(b.z1, 21.96) && close(f.z0, 21.1) && close(f.z1, 26.1) && close(g.z0, seat) && close(g.z1, top) &&
        close(g.circle[1], 6.35) && close(g.circle[2], 4.25) && close(f.circle[1], -8); }) &&
    !tip(6.35, {'front@111': 1}).some(q => q.name.startsWith('front@111')));
  const moved = fixtureSolids(F, T, ['front@15'], {'front@111': 1});
  const bar = n => moved.find(s => s.name === n);
  t.check('viewmodel: an absent clamp is left out; a parked one is marked and lies along its rail',
    !bar('front@15') && !bar('front@15 bolt') && bar('front@111').parked === true && bar('front@245').parked === false &&
    JSON.stringify(bar('front@111').ring) !== JSON.stringify(solids.find(s => s.name === 'front@111').ring));

  // --- stock arrays ---
  const small = new HeightMap({T: 12.7, sx: 5, sy: 4, cell: 1});
  const a = stockArrays(small);
  fillStock(small, a);
  t.check('viewmodel: stock arrays: a vertex per cell centre at T, two triangles per square',
    a.positions.length === 5 * 4 * 3 && a.index.length === 4 * 3 * 6 && a.positions[0] === 0.5 &&
    a.positions[2] === Math.fround(12.7) && Math.max(...a.index) === 19);
  const tall = new HeightMap({T: 12.7, sx: 5, sy: 12, cell: 1});
  const b = stockArrays(tall);
  fillStock(tall, b);
  tall.stamp([2.5, 6.5, 3], [2.5, 6.5, 3]);
  b.positions[(11 * 5) * 3 + 2] = -99;                           // a row outside the dirty rows must be left alone
  const r = fillStock(tall, b, null, tall.dirty);
  const at = (i, j) => b.positions[(j * 5 + i) * 3 + 2];
  t.check('viewmodel: a partial fill covers the dirty rows only and writes the cut height',
    at(2, 6) === 3 && at(0, 11) === -99 && r.offset === tall.dirty.j0 * 15 &&
    r.count === (tall.dirty.j1 - tall.dirty.j0 + 1) * 15 && r.count < b.positions.length);
  const c = x => JSON.stringify(x);
  t.check('viewmodel: uncut foam, ghost (to be cut), cut and through cells have four different colours',
    new Set([c(stockColor(top, T)), c(stockColor(top, T, 2)), c(stockColor(5, T)), c(stockColor(-0.3, T))]).size === 4);

  const orange = ([r, g, b]) => r > 2 * g && g > b;
  const shades = [top, 5, 1, -0.3].map(h => stockColor(h, T));
  t.check('viewmodel: foam is dark grey, a cut floor blue-grey and darker with depth, a through cut the MDF\'s tan; no orange',
    Math.max(...shades[0]) < 0.1 && shades[1][2] > shades[1][0] && shades[2][2] > shades[2][0] && shades[2][2] < shades[1][2] &&
    shades[3][0] > shades[3][1] && shades[3][1] > shades[3][2] && !shades.some(orange), c(shades));

  // --- what the twin view needs ---
  const near = (a, b) => Math.abs(a - b) < 1e-9;
  t.check('viewmodel: a clamp swings the short way round, across the +-PI seam too',
    near(turnBy(0, Math.PI / 2), Math.PI / 2) && near(turnBy(Math.PI, -Math.PI / 2), Math.PI / 2) &&
    near(turnBy(-Math.PI / 2, Math.PI), -Math.PI / 2) && near(turnBy(0.3, 0.3), 0));
  const names = ['fence', 'front@15', 'front@15 bolt', 'front@111', 'cam left@50', 'cam left@50 screw'];
  const warned = part => [...warnedParts([{kind: 'collision', part, text: ''}], names)].join();
  t.check('viewmodel: a warning lights the part it names: a rail is the fence, a bolt lights its clamp, a cam its screw',
    warned('rail left') === 'fence' && warned('front@15 bolt') === 'front@15,front@15 bolt' &&
    warned('front@15') === 'front@15,front@15 bolt' && warned('cam left@50') === 'cam left@50,cam left@50 screw' &&
    warned('stock') === '' && warnedParts([{kind: 'zeroOff', part: 'rig', text: ''}], names).size === 0);
  t.check('viewmodel: the checklist lights each clamp it names and its bolt, not a cam or another clamp',
    [...litParts(['front@15', 'left@50'], names)].join() === 'front@15,front@15 bolt' && litParts([], names).size === 0);
  const tipNames = ['front@15', 'front@15 bolt', 'front@15 grip bolt', 'front@111 grip bolt'];
  t.check('litParts, warnedParts: a tip-bolt clamp goes with both its bolts', [...litParts(['front@15'], tipNames)].join() === tipNames.slice(0, 3).join() &&
    [...warnedParts([{kind: 'collision', part: 'front@15 grip bolt', text: ''}], tipNames)].join() === tipNames.slice(0, 3).join());
  t.check('viewmodel: a warning about the zero seat lug lights the fence (the lug is part of that mesh)', warned('zero seat lug') === 'fence',
    warned('zero seat lug'));
  const st = {t: 20, tip: [-1, -2, 3], zKnown: false, confidence: 'unknown', reason: 'position unknown: home', state: 'Alarm',
    homing: false, spindle: {on: false}, warnings: [{kind: 'collision', part: 'fence', text: 'bit meets rail left'}],
    staleSince: 15, stopped: null};
  const said = statusLines(st);
  t.check('viewmodel: the status words give the stale time, the warning, the reason and that Z is nominal',
    said.length === 4 && said[0] === 'stale since 5 s ago' && said[1] === 'bit meets rail left' &&
    said[2] === 'position unknown: home' && /Alarm \| position unknown .*nominal.*spindle off/.test(said[3]), said.join(' / '));

  // --- toolpath, travel ---
  {
    const prog = ['G0 Z20', 'G0 X10 Y0', 'G0 Z5', 'G1 Z-1 F300', 'G1 X20 F600', 'G1 X10', 'G1 Z-2', 'G1 X20', 'G0 Z20', 'G0 X0 Y0'];
    const r = routeLines(prog, 6), q = routeLines(prog, 6, [-25, -25]);
    const at = (i, a, b, travel, air) => ({i, a, b, travel, air});
    t.check('routeLines: rapids at their height, the ways down and up over the foam, the cut on it and once for all its passes, the move from an unnamed place left out', JSON.stringify(r) === JSON.stringify([
      at(2, [10, 0, 20], [10, 0, 6], true, true), at(4, [10, 0, 6], [20, 0, 6], false, false), at(5, [20, 0, 6], [10, 0, 6], false, false),
      at(8, [20, 0, 6], [20, 0, 20], true, true), at(9, [20, 0, 20], [0, 0, 20], true, true)]), {detail: JSON.stringify(r)});
    t.check('routeLines: from a named place the first move is there', q.length === 6 && q[0].travel && q[0].a.join() === '-25,-25,20' && q[0].b.join() === '10,0,20', {detail: JSON.stringify(q[0])});
    const seat = routeLines(['G0 X-25 Y-25', 'G1 Z0', 'G0 Z20'], 6, [-25, -25]);
    t.check('routeLines: outside the blank the way down is drawn to its end, under the foam\'s top too', seat.length === 2 && seat.every(m => m.air) && seat[0].b[2] === 0, {detail: JSON.stringify(seat)});
    const high = routeLines(prog, 6, null, 10), low = routeLines(prog, 6, null, 3);
    t.check('routeLines: a lift raises the way: the cut over the foam once it is over it, on it while it still cuts', high.every(m => m.air) && high[2].a[2] === 9 && high[2].b[0] === 20 &&
      low.filter(m => !m.air).every(m => m.a[2] === 6) && low.filter(m => !m.air).length === 2 && low[0].a[2] === 23, {detail: JSON.stringify([high, low])});
    const under = toolpath(prog, [-1, -2], 6), over = toolpath(['G0 Z20', 'G0 X1', 'G1 Z-1', 'G1 X5', 'G1 Z20'], [-1], 6);
    t.check('toolpath: with the foam\'s top given, nothing over it', under.length === 5 && under.every(m => Math.max(m.a[2], m.b[2]) <= 6) && over.length === 3 && over[0].a[2] === 6 && over[2].b[2] === 6 && toolpath(prog, [-1], 6, 10).length === 0, {detail: JSON.stringify([under, over])});
    const g = (line, p) => reached(r, line, p);
    t.check('reached: the moves of the lines before whole, the one the bit is on up to the bit, nothing of those ahead', g(0, [0, 0, 0]).n === 0 && g(0, [0, 0, 0]).part === null &&
      g(4, [15, 0, -1]).n === 1 && g(4, [15, 0, -1]).part.b.join() === '15,0,6' && g(4, [10, 0, -1]).part === null && g(6, [10, 0, -2]).n === 3 && g(6, [10, 0, -2]).part === null &&
      g(8, [20, 0, 12]).part.b.join() === '20,0,12' && g(10, [0, 0, 20]).n === 5, {detail: JSON.stringify(g(4, [15, 0, -1]))});
  }
  {
    const c = new ProgramCursor(['G0 X10', 'G0 Y10', 'G4 P1', 'G0 X20'], null, {cutting: false, start: [0, 0, 0]}), from = c.mark;
    c.advance(10 / 2000 * 60 + 5 / 2000 * 60);
    const at = v => JSON.stringify(c.between(from, v));
    t.check('ProgramCursor: between two marks the place goes along the moves by length, to where the cursor is', at(0) === '{"line":0,"at":[0,0,0]}' &&
      at(1 / 3) === '{"line":0,"at":[5,0,0]}' && at(1) === JSON.stringify({line: 1, at: c.position}) && c.between(from, 0.9).line === 1 && c.between(c.mark, 0.5).at.join() === c.position.join(),
      {detail: [at(0), at(1 / 3), at(0.9), at(1)].join(' ')});
  }
  const depths = passDepths(T, plan.st);
  const moves = toolpath(lines, depths);
  const per = depths.map((_, k) => moves.filter(m => m.pass === k).length);
  t.check('viewmodel: toolpath: every pass is present and no cutting move of a pass runs deeper than its depth',
    per.every(n => n > 0) && moves.every(m => Math.min(m.a[2], m.b[2]) >= depths[m.pass] - 0.001),
    {detail: per.join(' ')});
  t.check('viewmodel: toolpath: the lowest point of each pass is its depth', depths.every((z, k) =>
    Math.abs(Math.min(...moves.filter(m => m.pass === k).map(m => m.b[2])) - z) < 0.001));
  const plunges = moves.filter(m => m.pass === 0 && m.a[2] > m.b[2] && Math.abs(m.b[2] - depths[0]) < 0.001).length;
  t.check('viewmodel: toolpath: the passes restart in each pocket (a first-pass plunge for each of the 9)',
    plan.pockets.length === 9 && plunges === 9, {detail: String(plunges)});
  const box = travelBox([400, 380, 55], [-378, -292, -40]);
  t.check('viewmodel: travel box in work coordinates is -$13x - WCO .. -WCO',
    c(box) === c({min: [-22, -88, -15], max: [378, 292, 40]}));
}
