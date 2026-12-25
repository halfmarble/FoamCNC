// walk.js and the f3 / number-format part of gcode.js, by hand.
import {walk, summary, describe} from '../walk.js';
import {f3, fixed, fmtG} from '../gcode.js';

const near = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol;

export default async function (t) {
  // --- f3 and friends, by hand ---
  t.check('f3: trailing zeros and a bare point dropped', f3(12.5) === '12.5' && f3(100) === '100' && f3(3.1) === '3.1' &&
    f3(0.0004) === '0' && f3(-0.0004) === '0' && f3(-1.2345) === '-1.234' && f3(2.0005) === '2.001');
  t.check('f3: exact ties go to even (0.0625 -> 0.062, 0.1875 -> 0.188)',
    f3(0.0625) === '0.062' && f3(0.1875) === '0.188' && f3(0.5) === '0.5');
  t.check('fixed: carries across 9s and keeps the sign', fixed(9.9996, 3) === '10.000' && fixed(-0.05, 1) === '-0.1' &&
    fixed(99.95, 1) === '100.0' && fixed(0.25, 1) === '0.2' && fixed(0.35, 1) === '0.3' && fixed(7, 0) === '7');
  t.check('fmtG: C-style %g', fmtG(12.7) === '12.7' && fmtG(1200) === '1200' && fmtG(3.175) === '3.175' &&
    fmtG(341.5) === '341.5' && fmtG(0.0001) === '0.0001' && fmtG(1e-5) === '1e-05' && fmtG(1234567) === '1.23457e+06');

  // --- walk, by hand ---
  const prog = ['(c) G21 G90 G17 G94 G54', 'G0 Z30', 'M3 S10000', 'G4 P3', 'G0 X30 Y40', 'G1 Z-1 F300',
    'G1 X60 Y80 F1200', '(@STOP park: a (b) c)', 'M0', 'G0 X0'];
  const W = [...walk(prog)];
  t.check('walk: one yield per line, positions and times',
    W.length === prog.length && W[1].pos[2] === 30 && near(W[1].t, 30 / 1200 * 60) && W[3].t === 3 &&
    near(W[4].t, Math.max(30 / 2000, 40 / 2000, 0) * 60) && near(W[5].t, 31 / 300 * 60) &&
    near(W[6].t, Math.hypot(30, 40, 0) / 1200 * 60) && W[9].pos[0] === 0 && W[9].pos[1] === 80);
  t.check('walk: a start Z of null reads as 0 and a G54 line moves nothing',
    [...walk(['G54 X1'])][0].pos.join() === '0,0,0' && [...walk(['G0 Z5'], [1, 2, 3])][0].pos.join() === '1,2,5');
  const dplan = (T, shoes) => ({letter: 'J', layer: 10, T, st: {shoes}, pockets: [], absent: []});
  const deps = {passDepths: () => [-1], clamps: [['front', 15], ['back', 15]]};
  const clampLine = (T, shoes) => describe(dplan(T, shoes), prog, deps).find((l, i, a) => a[i - 1] === '# Clamps: 2');
  t.check('describe: the clamps line names the shoe hardware with shoes on a 1/4 in sheet, else as before',
    clampLine(6.35, true) === 'The 1/2 in (M5x18, each wearing its slip-on shoe) ones: front@15, back@15' &&
    clampLine(6.35, false) === 'The 1/4 in (M5x12) ones: front@15, back@15' &&
    clampLine(12.7, true) === 'The 1/2 in (M5x18) ones: front@15, back@15' &&
    clampLine(12.7, false) === clampLine(12.7, true), {detail: clampLine(6.35, true)});
  const S = summary(null, prog);
  t.check('summary: lines, stops, extent', S.lines === 10 && S.stops.length === 1 &&
    S.extent[0][1] === 60 && S.extent[2][0] === -1 && S.extent[2][1] === 30 && S.extent[1][0] === 0);
}
