// cam.js: the plan-level checks that need no G-code (the program text is gcode.test.mjs's), the absent-clamp plans,
// the refusals (clearance height, a clamp that cannot be swung clear, the bit-to-bar margin), and the repo's DXF
// outlines. The offsets are Clipper's: vertex sets are not compared point by point.
import {readFileSync, readdirSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setFixture, clampShape, parkDirection, obstacles, shapeDistance} from '../fixture.js';
import {readPolys, sheetsFromNames} from '../dxf.js';
import {pathLength, interpolate, pointInRing, distPointRing, isCCW, segmentsIntersect, signedArea} from '../geom.js';
import {DEFAULTS, PlanError, offsetPath, tabCure, arcSpans, tabSpans, planSheet, conflicts, hitsWhy, passDepths, why}
  from '../cam.js';
import {DXF_DIR} from './paths.helper.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const near = (a, b, e = 1e-9) => Math.abs(a - b) <= e;
const st = {...DEFAULTS};
const st23 = {...st, stickout: 23.0};

const planOrErr = (L, s, absent, src) => {
  try { return {plan: planSheet(L, s, absent, src)}; } catch (e) { if (e instanceof PlanError) return {err: e.message}; throw e; }
};
const stopsOf = o => o.err !== undefined ? o.err : 2 * o.plan.pockets.filter(p => p.clamps.length).length;

export default async function (t) {
  const F = setFixture(JSON.parse(readFileSync(join(here, '..', 'fixture.json'), 'utf8')));
  const names = readdirSync(DXF_DIR);
  const sheets = sheetsFromNames(names);
  const src = {sheets, dxf: n => readFileSync(join(DXF_DIR, n), 'utf8'), dir: DXF_DIR};
  const polysOf = L => readPolys(src.dxf(sheets[L].name));

  // ---- DEFAULTS, PlanError, hand cases -------------------------------------------------------------------------
  t.check('cam.js: DEFAULTS has the 18 keys and their values', Object.keys(DEFAULTS).length === 18 &&
    DEFAULTS.bit_d === 3.175 && DEFAULTS.stickout === 20 && DEFAULTS.tab_every === 90 && DEFAULTS.climb === false &&
    DEFAULTS.clear_z === 3 && Object.isFrozen(DEFAULTS));
  t.check('cam.js: PlanError is an Error with its name and message', new PlanError('x') instanceof Error &&
    new PlanError('x').name === 'PlanError' && new PlanError('x').message === 'x');
  const pd = passDepths(12.7, st);
  t.check('cam.js: passDepths(12.7) = 5 even passes from the top down to -overcut',
    pd.length === 5 && near(pd[pd.length - 1], -0.3) && near(pd[0], 12.7 - 13 / 5) && pd.every((z, i) => !i || z < pd[i - 1]),
    {detail: JSON.stringify(pd)});
  t.check('cam.js: passDepths(6.35): 3 passes, the last at -overcut', passDepths(6.35, st).length === 3 &&
    near(passDepths(6.35, st)[2], -0.3));
  t.check('cam.js: passDepths exact multiple of stepdown makes no extra pass',
    passDepths(2.9, {overcut: 0.3, stepdown: 3.2}).length === 1);
  // (8.1 + 0.3) / 1.2 is 7.000000000000001 in floating point: without the 1e-9 the ceil makes an 8th pass
  t.check('cam.js: passDepths: a ratio 8.88e-16 over a whole number makes no extra pass (the 1e-9 is needed: ' +
    `ceil(${(8.1 + 0.3) / 1.2}) is ${Math.ceil((8.1 + 0.3) / 1.2)})`,
    Math.ceil((8.1 + 0.3) / 1.2) === 8 && passDepths(8.1, {overcut: 0.3, stepdown: 1.2}).length === 7);
  t.check('cam.js: arcSpans: n >= 2, evenly spaced, none at the start, span capped at 0.6 L / n',
    (() => { const a = arcSpans(100, 1, 5); return a.length === 2 && near(a[0][0], 22.5) && near(a[0][1], 27.5) &&
      near(a[1][0], 72.5); })() && near(arcSpans(10, 2, 99)[0][1] - arcSpans(10, 2, 99)[0][0], 3));
  const sqRing = (a) => [[0, 0], [a, 0], [a, a], [0, a]];
  t.check('cam.js: tabSpans uses the closed length', near(tabSpans(sqRing(10), 2, 4)[1][0], 30 - 2));
  // offsetPath: a 20 mm square, bit r 1.5875
  const op = offsetPath(sqRing(20), 1.5875, false);
  t.check('cam.js: offsetPath on a square: clockwise, length of the shrunk square, more than 4 points (the start is inserted)',
    !isCCW(op) && near(pathLength(op, true), 4 * (20 - 3.175), 0.1) && op.length >= 5);
  t.check('cam.js: offsetPath climb gives a counter-clockwise ring', isCCW(offsetPath(sqRing(20), 1.5875, true)));
  const mid = offsetPath(sqRing(20), 1.5875, false)[0];
  t.check('cam.js: offsetPath start is where the ray at 0.7313 rad from the offset square\'s centre (10, 10) leaves it',
    near(mid[0], 18.4125, 0.01) && near(mid[1], 10 + 8.4125 * Math.tan(0.7313), 0.01), {detail: JSON.stringify(mid)});
  // a C shape (notch open to the right): the ring's centroid is in the notch, outside the ring. The ray at THETA from it
  // crosses the top arm twice; the start is the LAST crossing, where it leaves the arm (hand-worked: r 1.5875, centroid
  // (13.02, 15) with the reflex corners rounded (13.03 with mitred ones), enters the arm at y 21.59, leaves through its
  // top edge y 28.4125 at x 13.02 + 13.4125 / tan 0.7313 = 27.97)
  const cShape = [[0, 0], [30, 0], [30, 10], [10, 10], [10, 20], [30, 20], [30, 30], [0, 30]];
  const cs = offsetPath(cShape, 1.5875, false)[0];
  t.check('cam.js: offsetPath on a C shape (centroid outside the ring): the start is the far crossing of the ray, (27.97, 28.41)',
    near(cs[0], 13.02 + 13.4125 / Math.tan(0.7313), 0.05) && near(cs[1], 28.4125, 0.01), {detail: JSON.stringify(cs)});
  let e1 = null, e2 = null;
  try { offsetPath(sqRing(3), 1.5875, false); } catch (e) { e1 = e; }
  t.check('cam.js: a pocket narrower than the bit: PlanError "the bit does not fit in it"',
    e1 instanceof PlanError && e1.message === 'the bit does not fit in it', {detail: String(e1)});
  const dumbbell = [[0, 0], [10, 0], [10, 4], [14, 4], [14, 0], [24, 0], [24, 10], [14, 10], [14, 6], [10, 6], [10, 10], [0, 10]];   // two 10 mm blocks, a 2 mm neck
  try { offsetPath(dumbbell, 1.5875, false); } catch (e) { e2 = e; }
  t.check('cam.js: a neck narrower than the bit: PlanError "the bit splits it into 2 pieces ..."',
    e2 instanceof PlanError && /^the bit splits it into 2 pieces \(a neck narrower than the bit\)$/.test(e2.message),
    {detail: String(e2)});

  // ---- toolpaths, every sheet and pocket ---------------------------------------------------------------
  const letters = Object.keys(sheets).sort((a, b) => sheets[a].layer - sheets[b].layer)
    .filter(L => polysOf(L).length > 1);
  t.check(`sheets with pockets: ${letters.join('')}`, letters.join('') === 'CDEFGHIJK');
  const r = st.bit_d / 2;
  let nPockets = 0, nDxf = 0;
  const plans = {};
  for (const L of letters) {
    const plan = planSheet(L, st23, [], src);           // 23: every sheet plans with no stop
    plans[L] = plan;
    const polys = polysOf(L);
    t.check(`${L}: ${plan.pockets.length} of ${polys.length - 1} pockets planned`, plan.pockets.length === polys.length - 1);
    let worstIn = 1e9, worstOut = 0, tabsOk = true;
    for (const p of plan.pockets) {
      nPockets++;
      const Lp = pathLength(p.path, true);
      // vertices and 2000 points along the path: inside the pocket, and one bit radius from its edge
      const pts = p.path.slice();
      for (let k = 0; k < 2000; k++) pts.push(interpolate(p.path, k / 2000 * Lp, true));
      const inside = pts.every(q => pointInRing(q, p.outline));
      const d = pts.map(q => distPointRing(q, p.outline));
      worstIn = Math.min(worstIn, inside ? Math.min(...d) : -1);
      worstOut = Math.max(worstOut, Math.max(...d) - r);
      tabsOk = tabsOk && p.tabs.length >= 2;
    }
    t.check(`${L}: 2000+ points of every path inside its pocket, ${worstIn.toFixed(3)} to ${(worstOut + r).toFixed(3)} mm ` +
      `from its edge (bit radius ${r.toFixed(4)}; allowed -0.02 / +0.03)`, worstIn >= r - 0.02 && worstOut <= 0.03);
    t.check(`${L}: every path clockwise (conventional milling with an M3 spindle, the default)`,
      plan.pockets.every(p => !isCCW(p.path)));
    t.check(`${L}: every pocket has at least 2 tabs`, tabsOk);
    // new at plan level: the ones the gcode checks (deepest Z, lifts) rest on
    t.check(`${L}: every tab leaves >= 1 mm of foam and the passes end at -overcut`,
      plan.pockets.every(p => p.tabs.every(([s0, s1]) => s1 - s0 - st.bit_d >= 1.0 && s0 > 0 && s1 < pathLength(p.path, true))) &&
      near(passDepths(plan.T, st)[passDepths(plan.T, st).length - 1], -st.overcut));
    nDxf += polys.length - 1;
  }
  t.check(`${nPockets} pockets planned of ${nDxf} in the DXFs (51 when written)`, nPockets === nDxf && nDxf === 51);

  // pocket order: each next pocket is the nearest of those left, by its path start, from the datum corner (0, 0)
  const greedy = pl => {
    let cur = [0, 0];
    for (let i = 0; i < pl.pockets.length; i++) {
      const dd = pl.pockets.slice(i).map(p => Math.hypot(p.path[0][0] - cur[0], p.path[0][1] - cur[1]));
      if (dd[0] !== Math.min(...dd)) return false;
      cur = pl.pockets[i].path[0];
    }
    return true;
  };
  t.check('every sheet\'s pockets are in nearest-neighbour order from (0, 0)', letters.every(L => greedy(plans[L])));

  // ---- clamp stops --------------------------------------------------------------------------------------
  const sweep = {};
  for (const so of [20.0, 22.0, 23.0]) {
    sweep[so] = {};
    for (const L of letters) sweep[so][L] = stopsOf(planOrErr(L, {...st, stickout: so}, [], src));
  }
  const half = letters.filter(L => sheets[L].thickness > 9);
  const s20 = sweep[20];
  t.check(`plan, stick-out 20: every 1/2 in sheet has a pocket that needs a clamp parked: ${half.map(L => `${L}:${s20[L]}`).join(' ')}`,
    half.every(L => Number.isInteger(s20[L]) && s20[L] > 0));
  t.check('stick-out 20: stop counts C 10, D 10, F 6, H 2', s20.C === 10 && s20.D === 10 && s20.F === 6 && s20.H === 2,
    {detail: JSON.stringify(s20)});
  t.check('stick-out 20: J and K refused, the collet nut under the 3 mm margin over the cam back@275',
    'JK'.split('').every(L => typeof s20[L] === 'string' && s20[L].includes('cam back@275')));
  t.check(`plan, stick-out 20: E, G, I need no clamp parked (${[s20.E, s20.G, s20.I]})`, 'EGI'.split('').every(L => s20[L] === 0));
  t.check('stick-out 22: every sheet plans', Object.values(sweep[22]).every(v => Number.isInteger(v)));
  t.check('plan, stick-out 23: no sheet needs a clamp parked', Object.values(sweep[23]).every(v => v === 0));
  const planC = planSheet('C', st, [], src);
  const withClamps = planC.pockets.filter(p => p.clamps.length);
  t.check(`plan, C at stick-out 20: ${withClamps.length} pockets need a clamp parked (5 expected: 10 stops)`,
    withClamps.length === 5);
  t.check('every parked clamp has a direction of +1 or -1 and every park entry is in the pocket\'s clamps',
    planC.pockets.every(p => p.clamps.every(c => p.park[c] === 1 || p.park[c] === -1) &&
      Object.keys(p.park).length === p.clamps.length));
  const camsOb = obstacles(12.7).filter(ob => ob.kind === 'cam');
  const bad = [];
  for (const p of planC.pockets) for (const [c, d] of Object.entries(p.park)) {
    const [rail, s] = c.split('@');
    if (camsOb.some(ob => shapeDistance(clampShape(rail, parseFloat(s), d), ob.shape) < 1.0)) bad.push([p.idx, c]);
  }
  t.check(`parked bars clear the cams; back@245 swings toward -X, right@102 toward +Y (bad: ${JSON.stringify(bad)})`,
    bad.length === 0 && parkDirection('back', 245.0, 12.7) === -1 && parkDirection('right', 102.0, 12.7) === 1);
  const oldToe = F.TOE;
  F.TOE = 30.0;
  try {
    const planT = planSheet('J', st23, [], src);
    const hit = planT.pockets.filter(p => p.clamps.length);
    const nb = st23.stickout - st23.overcut, bb = nb + st23.body_z;
    const ws = hit.flatMap(p => p.hits_first.map(ob => why(p.path, ob, st23, nb, bb)));
    t.check(`toe made 30 mm long: ${hit.length} J pockets need a clamp parked, the bit named as the reason`,
      hit.length > 0 && ws.some(w => w && w.startsWith('bit')));
  } finally { F.TOE = oldToe; }
  const e8 = planOrErr('C', {...st, stickout: 8.0}, [], src);
  t.check(`stick-out 8 refused, naming the cure: ${(e8.err ?? 'PLANNED').slice(0, 80)}...`,
    e8.err !== undefined && e8.err.includes('bolt') && e8.err.includes('(stickout)'));
  t.check('stick-out 8: no plan is made', e8.plan === undefined && e8.err !== undefined);
  const eA = planOrErr('A', st, [], src);
  t.check(`sheet A refused: ${eA.err}`, eA.err !== undefined && eA.err.includes('no pockets'));
  t.check('sheet A: no plan is made', eA.plan === undefined && eA.err !== undefined);
  const eZ = planOrErr('Z', st, [], src);
  t.check('a sheet that is not there: "no sheet Z in <dir>"', eZ.err === `no sheet Z in ${DXF_DIR}`, {detail: String(eZ.err)});
  t.check('a 32 mm loop still gets 2 tabs (narrower)', tabSpans([[0, 0], [8, 0], [8, 8], [0, 8]], 1, 8.175).length === 2);
  const cShort = tabCure(12.0, 2, st);
  const big = tabSpans([[0, 0], [3, 0], [3, 3], [0, 3]], 2, 1000 + st.bit_d);
  t.check(`a 12 mm loop: no tab_w is named, and none helps: ${cShort}`,
    cShort.includes('no tab_w helps') && !cShort.includes('tab_every') && !cShort.includes('widen') &&
    Math.min(...big.map(([a, b]) => b - a)) - st.bit_d < 1.0);
  const edge = tabCure(13.916666666666668, 2, st);
  const feShort = tabCure(11.3, 5, st), feLong = tabCure(98.0, 20, st);
  t.check('the rounding edge names no tab_w; tab_every only where 2 tabs would clear',
    !edge.includes('widen') && !feShort.includes('tab_every') && feLong.includes('raise tab_every'));
  const feNarrow = tabCure(98.0, 20, {...st, tab_w: 0.5});
  t.check(`tab_every hint names the width too when tab_w alone would not clear: ${feNarrow.slice(-60)}`,
    feLong.endsWith('for fewer tabs') && feNarrow.endsWith('for fewer tabs and widen tab_w to 2'));
  const eTab = planOrErr('C', {...st, tab_w: 0.5}, [], src);
  t.check('sheet C at tab_w 0.5: refused, naming tab_w 2',
    eTab.err !== undefined && eTab.err.includes('widen tab_w to 2 or more'),
    {detail: String(eTab.err).slice(0, 200)});
  t.check('sheet C at tab_w 0.5: no plan is made', eTab.plan === undefined && eTab.err !== undefined);
  const eTab2 = planOrErr('C', {...st, tab_w: 2.0}, [], src);
  t.check('sheet C at tab_w 2, the width the refusal names: planned', eTab2.plan !== undefined,
    {detail: String(eTab2.err).slice(0, 200)});
  t.check('sheet C at tab_w 2: no PlanError', eTab2.err === undefined,
    {detail: String(eTab2.err).slice(0, 200)});
  t.check('tab_h 0 plans with no tabs', planOrErr('E', {...st, tab_h: 0}, [], src).plan.pockets.every(p => p.tabs.length === 0));

  // ---- absent clamps  --------------------------------------------------------
  const absC = planSheet('C', st, ['left@102'], src);
  const clampsOf = pl => pl.pockets.flatMap(p => p.clamps);
  t.check('C at stick-out 20 with left@102 absent: no pocket parks or is hit by left@102, the same pockets in the same order',
    clampsOf(planC).includes('left@102') && !clampsOf(absC).includes('left@102') &&
    absC.pockets.every(p => !('left@102' in p.park) && !p.hits_first.some(h => h.name.startsWith('left@102'))) &&
    JSON.stringify(absC.pockets.map(p => p.idx)) === JSON.stringify(planC.pockets.map(p => p.idx)) &&
    JSON.stringify(absC.absent) === '["left@102"]',
    {detail: `${JSON.stringify(planC.pockets.map(p => p.clamps))} -> ${JSON.stringify(absC.pockets.map(p => p.clamps))}`});
  const planD = planSheet('D', st, [], src);
  const lone = planD.pockets.find(p => p.clamps.length === 1);
  const parkedOnD = lone.clamps[0];
  const absD = planSheet('D', st, [parkedOnD], src);
  const stopsD = pl => 2 * pl.pockets.filter(p => p.clamps.length).length;
  t.check(`D at stick-out 20 with ${parkedOnD} (the only clamp parked for pocket ${lone.idx}) absent: its stops vanish, ` +
    `${stopsD(planD)} -> ${stopsD(absD)}`,
    stopsD(planD) === 10 && stopsD(absD) === 8 && !clampsOf(absD).includes(parkedOnD) &&
    absD.pockets.find(p => p.idx === lone.idx).clamps.length === 0);
  // an absent clamp name that is not on the fixture changes nothing
  t.check('an absent name that is not a clamp changes nothing', JSON.stringify(clampsOf(planSheet('C', st, ['front@999'], src))) ===
    JSON.stringify(clampsOf(planC)));

  // ---- refusals and margins ---------------------------------------------------
  const eSafe = planOrErr('C', {...st, stickout: 8.0, safe_z: 5.0}, [], src);
  t.check(`safe_z under the fixture's tops: the clearance clause is there and listed first, before the pocket clauses: ${(eSafe.err ?? 'PLANNED').slice(0, 90)}`,
    eSafe.err !== undefined && eSafe.err.startsWith("sheet C: clearance height Z5 is under the fixture's highest top ") &&
    eSafe.err.includes('; pocket 1: the cutter still meets'));
  const eJ = planOrErr('J', st, [], src);
  t.check("' with the clamps parked' is said for a pocket that has clamps parked (C at 8) and not for one with none (J at 20)",
    e8.err.includes(' with the clamps parked: a longer stick-out (stickout) raises the nut and body over it') &&
    eJ.err !== undefined && eJ.err.includes('the cutter still meets cam back@275') && !eJ.err.includes('clamps parked') &&
    eJ.err.endsWith('): a longer stick-out (stickout) raises the nut and body over it'));
  t.check('the refusal at stick-out 8 gives the collet-nut and spindle-body reasons with a signed gap (+0.6 / -4.4)',
    e8.err.includes('spindle body -5.0 mm away in plan, its bottom +0.6 mm from the top (margin 3)') &&
    e8.err.includes('its bottom -4.4 mm from the top (margin 3)'));
  const oldToe2 = F.TOE;
  F.TOE = 150.0;
  let eSwing = null;
  try { eSwing = planOrErr('C', st, [], src); } finally { F.TOE = oldToe2; }
  t.check(`a bar that cannot be swung clear of a cam or another clamp is refused (toe made 150 mm long): ${(eSwing.err ?? 'PLANNED').slice(0, 130)}`,
    eSwing.err !== undefined && /pocket \d+: clamp back@111 is in the way and cannot be swung clear of a cam or another clamp/.test(eSwing.err));
  {
    // the bit-to-bar margin: a bar within r + clear (2.5875 mm) of the path but not within r (1.5875) is named
    const bar = obstacles(12.7).find(ob => ob.kind === 'clamp' && !ob.name.includes(' bolt'));
    const ring = bar.shape;
    const spot = dd => {                         // a point dd mm outside the bar's edge, nearest the bar's edge
      for (let k = 0; k < ring.length; k++) {
        const a = ring[k], b = ring[(k + 1) % ring.length], len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        for (const sg of [1, -1]) {
          const q = [(a[0] + b[0]) / 2 + sg * dd * (b[1] - a[1]) / len, (a[1] + b[1]) / 2 - sg * dd * (b[0] - a[0]) / len];
          if (!pointInRing(q, ring) && near(distPointRing(q, ring), dd, 1e-6)) return q;
        }
      }
      return null;
    };
    const tri = q => [[q[0], q[1]], [q[0] + 0.01, q[1]], [q[0], q[1] + 0.01]];
    const far = 100, rr = st.bit_d / 2;
    const q2 = spot(rr + 0.5), q3 = spot(rr + st.clear + 0.5);
    const w2 = q2 && why(tri(q2), bar, st, far, far), w3 = q3 && why(tri(q3), bar, st, far, far);
    t.check(`the bit-to-bar margin: a bar 0.5 mm outside the bit's reach (${(rr + 0.5).toFixed(4)} mm from the path) is named, one ` +
      `${(rr + st.clear + 0.5).toFixed(4)} mm away is not: ${w2} / ${w3}`,
      q2 !== null && q3 !== null && typeof w2 === 'string' && w2.startsWith('bit ') && w3 === null);
  }
  {
    // cam.js does not repair an invalid outline (no buffer(0) step): none of the repo's outlines needs it
    const crossing = ring => {
      const n = ring.length;
      for (let i = 0; i < n; i++) for (let j = i + 2; j < n; j++) {
        if (i === 0 && j === n - 1) continue;
        if (segmentsIntersect(ring[i], ring[(i + 1) % n], ring[j], ring[(j + 1) % n])) return true;
      }
      return false;
    };
    let nOut = 0, nBad = 0;
    for (const L of letters) for (const pl of polysOf(L)) { nOut++; if (crossing(pl) || Math.abs(signedArea(pl)) < 1e-6) nBad++; }
    t.check(`no outline in the repo's DXFs is self-intersecting or empty (the buffer(0) repair is not needed): ${nBad} of ${nOut}`, nBad === 0 && nOut > 51);
  }

  // ---- conflicts / hitsWhy ------------------------------------------------------------------------------------------
  const p0 = planC.pockets.find(p => p.clamps.includes('front@111'));
  const nb20 = st.stickout - st.overcut, bb20 = nb20 + st.body_z;
  const cf = conflicts(p0.path, 12.7, st, nb20, bb20, []);
  const hw = hitsWhy(p0.path, cf, st, nb20, bb20);
  t.check('conflicts and hitsWhy: each hit comes back with its reason; parked, fewer hits remain',
    cf.length > 0 && hw.length === cf.length && hw.every(([h, w], i) => h === cf[i] && typeof w === 'string' && w.length > 0) &&
    conflicts(p0.path, 12.7, st, nb20, bb20, [], p0.park).length === 0);
}
