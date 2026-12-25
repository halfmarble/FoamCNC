// gcode.js (cutLoop, spindleOn, stop, gcode(plan)) on cam.js's planSheet: the deepest Z, the rapids, the tab lifts,
// the clamp-stop counts and framing, the private passDepths copy against cam.passDepths, and cutLoop and the whole
// program against hand cases.
import {readFileSync, readdirSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setFixture} from '../fixture.js';
import {sheetsFromNames} from '../dxf.js';
import {DEFAULTS, PlanError, planSheet, passDepths} from '../cam.js';
import {gcode, dryGcode, SPIN_DOWN, cutLoop, spindleOn, stop, f3, passDepthsLocal} from '../gcode.js';
import {walk} from '../walk.js';
import {DXF_DIR} from './paths.helper.mjs';
import {PLAIN} from './plain.helper.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const st = {...DEFAULTS, ...PLAIN, stickout: 20.0};   // the clamp-stop checks: plain clamps at stick-out 20 (27.5 parks nothing)
const st23 = {...st, stickout: 23.0};      // every sheet plans at 23 with no stop (the clamp-stop checks sweep the stick-out)

export default async function (t) {
  const F = setFixture(JSON.parse(readFileSync(join(here, '..', 'fixture.json'), 'utf8')));
  const sheets = sheetsFromNames(readdirSync(DXF_DIR));
  const src = {sheets, dxf: n => readFileSync(join(DXF_DIR, n), 'utf8'), dir: DXF_DIR};
  const letters = Object.keys(sheets).sort((a, b) => sheets[a].layer - sheets[b].layer).filter(L => {   // the sheets with pockets (A and B need no CNC)
      try { planSheet(L, st23, [], src); return true; } catch (e) { if (e instanceof PlanError && /needs no CNC/.test(e.message)) return false; throw e; }
    });
  const zsOf = lines => [...walk(lines)].map(r => r.pos[2]);

  // ---- the program of every sheet at stick-out 20 -----------------------------------
  for (const L of letters) {
    const plan = planSheet(L, st23, [], src);
    const lines = gcode(plan);
    const zs = zsOf(lines), up = `G0 Z${f3(plan.st.travel_z)}`, seat = `G0 X${f3(F.ZF_AT)} Y${f3(F.ZF_AT)}`, down = `G1 Z0 F${f3(st.plunge)}`;
    const minZ = Math.min(...zs);
    t.check(`${L}: deepest Z ${minZ.toFixed(3)} = -overcut ${st.overcut}`,
      minZ >= -st.overcut - 1e-9 && Math.abs(minZ + st.overcut) < 1e-9);
    let bad = 0, prev = null;
    for (const r of walk(lines)) {
      if (r.line.startsWith('G0') && prev && (Math.abs(r.pos[0] - prev[0]) > 1e-9 || Math.abs(r.pos[1] - prev[1]) > 1e-9)) {
        if (Math.abs(r.pos[2] - plan.st.travel_z) > 1e-9) bad++;
      }
      prev = r.pos;
    }
    t.check(`${L}: ${bad} rapid X/Y moves off the travel height Z${plan.st.travel_z}`, bad === 0);
    const lifts = lines.filter(ln => ln.startsWith('G1 Z') && Math.abs(parseFloat(ln.split(' ')[1].slice(1)) - st.tab_h) < 1e-9).length;
    const nTabs = plan.pockets.reduce((a, p) => a + p.tabs.length, 0);
    const low = passDepths(plan.T, st).filter(z => z < st.tab_h).length;
    t.check(`${L}: ${lifts} lifts to the tab top = ${nTabs} tabs x ${low} low passes`, lifts === nTabs * low);
    t.check(`${L}: the program starts with the 4 header lines, goes down to Z0 in the zero corner and up, then starts the spindle; it ends there at Z0, (@END), M2`,
      lines[0].startsWith(`(foam sheet ${L}, layer ${plan.layer}, `) && lines[0].endsWith(`from ${plan.dxf})`) &&
      lines[2] === 'G21 G90 G17 G94 G54' && lines.slice(3, 11).join('|') === [up, 'M5', seat, down, 'G4 P1', up, `M3 S${st.rpm}`, `G4 P${f3(st.spinup)}`].join('|') &&
      lines.slice(-6).join('|') === [seat, `G4 P${SPIN_DOWN}`, seat, down, '(@END)', 'M2'].join('|') &&
      lines.lastIndexOf('M5') > lines.lastIndexOf(`M3 S${st.rpm}`));
  }

  {
    const down = p => [gcode(p), dryGcode(p)].map(l => l.filter(x => x.startsWith('G1 Z0 ')).length).join();
    const thick = planSheet('J', {...st23, bit_d: 3.4}, [], src), why = st => { try { planSheet('J', {...st23, ...st}, [], src); return ''; } catch (e) { return e.message; } };
    t.check('a bit that does not fit the zero seat stays up at both ends, one that does goes down twice', down(thick) === '0,0' && down(planSheet('J', st23, [], src)) === '2,2');
    t.check('a spindle body that would meet a clamp at Z0 in the zero corner is refused', why({tipbolt: true}) === '' && why({}) === '' &&
      /at Z0 in the zero corner the head meets front@15/.test(why({tipbolt: true, body_d: 70, body_z: 0.5})), {detail: why({tipbolt: true, body_d: 70, body_z: 0.5}).slice(0, 200)});
  }

  // ---- clamp stops -------------------------------------------------------------------------------------
  const stopsOf = (L, so) => {
    try { return gcode(planSheet(L, {...st, stickout: so}, [], src)).filter(ln => ln.startsWith('(@STOP')).length; }
    catch (e) { if (e instanceof PlanError) return e.message; throw e; }
  };
  const sweep = {};
  for (const so of [20, 22, 23]) { sweep[so] = {}; for (const L of letters) sweep[so][L] = stopsOf(L, so); }
  const half = letters.filter(L => sheets[L].thickness > 9);
  const s20 = sweep[20];
  t.check(`stick-out 20: every 1/2 in sheet stops to move a clamp: ${half.map(L => `${L}=${s20[L]}`).join(' ')}`,
    half.every(L => Number.isInteger(s20[L]) && s20[L] > 0));
  t.check('stick-out 20: J and K refused, the collet nut under the 3 mm margin over the cam back@275',
    ['J', 'K'].every(L => typeof s20[L] === 'string' && s20[L].includes('cam back@275')));
  t.check(`stick-out 20: E, G, I plan with no stop (${['E', 'G', 'I'].map(L => s20[L])})`, ['E', 'G', 'I'].every(L => s20[L] === 0));
  t.check(`stick-out 22: every sheet plans ${JSON.stringify(sweep[22])}`, Object.values(sweep[22]).every(Number.isInteger));
  t.check('stick-out 23: no sheet needs a stop', Object.values(sweep[23]).every(v => v === 0));

  const plan = planSheet('C', st, [], src);
  const lines = gcode(plan);
  const stops = lines.map((ln, i) => ln.startsWith('(@STOP') ? i : -1).filter(i => i >= 0);
  const parks = stops.filter(i => lines[i].startsWith('(@STOP park')).map(i => lines[i]);
  const unparks = stops.filter(i => lines[i].startsWith('(@STOP unpark')).map(i => lines[i]);
  const withClamps = plan.pockets.filter(p => p.clamps.length).length;
  t.check(`C at stick-out 20: ${parks.length} park and ${unparks.length} unpark stops, one pair per pocket that needs it`,
    parks.length === unparks.length && unparks.length === withClamps && parks.length > 0);
  t.check('every park stop says which way to swing the clamp', parks.every(ln => ln.includes('toe toward')));
  t.check('every stop: lift to the travel height, M5, the stop, M0',
    stops.every(i => lines[i - 2] === `G0 Z${f3(plan.st.travel_z)}` && lines[i - 1] === 'M5' && lines[i + 1] === 'M0'));
  t.check('after every park stop the spindle starts again before cutting',
    stops.filter(i => lines[i].startsWith('(@STOP park')).every(i => lines[i + 2].startsWith('M3 ')));

  // ---- pieces ---------------------------------------------------------------------------------------------------
  const o = [];
  spindleOn(st, o); stop('park', 'x', {...st, travel_z: 44}, o);
  t.check('spindleOn and stop write the spin-up, retract, M5, stop and M0 lines', o.join('|') ===
    `M3 S10000|G4 P${f3(st.spinup)}|G0 Z44|M5|(@STOP park: x)|M0`, {detail: o.join('|')});
  const sq = [[0, 0], [0, 40], [40, 40], [40, 0]];                  // clockwise, 160 mm round
  const tabs = [[35, 45], [95, 105]];
  const hand = (z, tb) => { const out = []; cutLoop(sq, z, 3, tb, st, out); return out; };
  const a = hand(1, tabs), b = hand(5, tabs), c = hand(1, []);
  t.check('cutLoop: a pass at or above the tab top, or with no tabs, is the plain loop of the vertices',
    b.length === 4 && c.length === 4 && b.join() === c.join() && b[3] === `G1 X0 Y0 F${f3(st.feed)}`);
  t.check('cutLoop: a low pass lifts to the tab top at each tab start and returns at its end, last point at the start',
    a.filter(l => l.startsWith('G1 Z')).join('|') === `G1 Z3 F${f3(st.plunge)}|G1 Z1 F${f3(st.plunge)}|G1 Z3 F${f3(st.plunge)}|G1 Z1 F${f3(st.plunge)}` &&
    a[a.length - 1] === `G1 X0 Y0 F${f3(st.feed)}`, {detail: a.join('|')});
  // a tab that runs to the end of the loop leaves the cutter up, and the final line drops it
  const e = hand(1, [[150, 170]]);
  t.check('cutLoop: a tab running past the end of the loop ends with the drop back to z', e[e.length - 1] === `G1 Z1 F${f3(st.plunge)}`,
    {detail: e.slice(-3).join('|')});

  // passDepths copy
  const pcopy = planSheet('C', st, [], src);
  const hdr = gcode(pcopy)[1];
  t.check('the private passDepths copy matches cam.passDepths (the header counts the same passes and floor)',
    hdr.includes(`${passDepths(pcopy.T, st).length} passes to Z${f3(passDepths(pcopy.T, st).at(-1))}`), {detail: hdr});

  // the copy is the same function: every pass depth equal (===) over a sweep of thicknesses, stepdowns and overcuts, with the
  // exact multiples (where the 1e-9 matters) and thicknesses at or under the floor; a mutant copy must be caught by the same sweep
  {
    const sweep = fn => {
      let n = 0, bad = null;
      for (const stepdown of [0.5, 1.2, 2.5, 3.2, 3.175, 6.35]) for (const overcut of [0, 0.1, 0.3, 1]) {
        const s2 = {...st, stepdown, overcut}, Ts = [-0.5, 0, 0.3, 2.9, 6.35, 8.1, 12.7, 19.05, 25.4];
        for (let T = 0.05; T <= 30; T += 0.05) Ts.push(T);
        for (let k = 1; k <= 12; k++) { Ts.push(k * stepdown - overcut); Ts.push(k * stepdown - overcut + 1e-8 * stepdown); }   // exact multiples: no extra pass; just over one (the 1e-9 width)
        for (const T of Ts) {
          n++;
          const a = passDepths(T, s2), b = fn(T, s2);
          if (a.length !== b.length || a.some((z, i) => z !== b[i])) bad ??= `T=${T} stepdown=${stepdown} overcut=${overcut}`;
        }
      }
      return {n, bad};
    };
    const real = sweep(passDepthsLocal);
    t.check(`the private passDepths copy equals cam.passDepths exactly (every depth, ${real.n} cases)`, real.bad === null && real.n > 4000,
      {detail: real.bad ?? `${real.n} cases`});
    const mutants = {
      'no 1e-9': (T, s) => { const b = -s.overcut, n = Math.max(1, Math.ceil((T - b) / s.stepdown)); return Array.from({length: n}, (_, k) => T - (T - b) * (k + 1) / n); },
      'floor at 0': (T, s) => passDepthsLocal(T, {...s, overcut: 0}),
      'tolerance 1e-6': (T, s) => { const b = -s.overcut, n = Math.max(1, Math.ceil((T - b) / s.stepdown - 1e-6)); return Array.from({length: n}, (_, k) => T - (T - b) * (k + 1) / n); },
      'one pass more': (T, s) => [...passDepthsLocal(T, s), -s.overcut],
    };
    const caught = Object.entries(mutants).filter(([, fn]) => sweep(fn).bad !== null).map(([k]) => k);
    t.check('the sweep catches each of 4 mutant copies (no 1e-9, tolerance 1e-6, floor at 0, one pass more)', caught.length === 4, {detail: caught.join(', ')});
  }
}
