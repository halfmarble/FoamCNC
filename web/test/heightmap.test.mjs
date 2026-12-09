// heightmap.js, by hand.
import {HeightMap, previewProgram} from '../heightmap.js';
import {walk} from '../walk.js';

const near = (a, b, tol = 1e-5) => Math.abs(a - b) <= tol;

export default async function (t) {
  // --- by hand ---
  const hm = new HeightMap({T: 12.7});
  t.check('heightmap: 354.0 x 201.6 mm at 0.5 mm is 708 x 404 cells, all at T', hm.nx === 708 && hm.ny === 404 &&
    hm.h.length === 708 * 404 && hm.h.every(v => Math.fround(12.7) === v));
  hm.stamp([100, 100, 5], [110, 100, 5]);
  t.check('heightmap: a cut sets the capsule to z, leaves the cell beyond the bit radius alone',
    near(hm.at(105, 100), 5) && near(hm.at(105, 101.4), 5) && hm.at(105, 102) === Math.fround(12.7) &&
    near(hm.at(99, 100), 5) && hm.at(97.5, 100) === Math.fround(12.7));
  hm.stamp([100, 100, 8], [110, 100, 8]);
  t.check('heightmap: h = min(h, z): a shallower pass leaves the deeper cut', near(hm.at(105, 100), 5));
  hm.stamp([50, 50, 12.7], [60, 50, 12.7]);
  hm.stamp([50, 60, 20], [60, 60, 20]);
  t.check('heightmap: a move at or above the top cuts nothing', hm.at(55, 50) === Math.fround(12.7) &&
    hm.at(55, 60) === Math.fround(12.7));
  hm.stamp([200, 100, 12.7], [200, 100, 2]);
  t.check('heightmap: a plunge cuts to its depth in its cell', near(hm.at(200, 100), 2));
  const ramp = new HeightMap({T: 12.7});
  ramp.stamp([100, 100, 10], [110, 100, 0]);
  // a flat bit cuts every cell under it to the lowest z within its radius (1.59 mm, 1.59 of slope at 1 mm/mm), so a
  // cell holds z(x) down to z(x) - 1.59, give or take the 0.5 mm cell: [z(x) - 1.59 - 0.3, z(x) + 0.3]
  const rampOk = x => { const v = ramp.at(x, 100.25), z = 10 - (x - 100); return v >= z - 1.59 - 0.3 && v <= z + 0.3; };
  t.check('heightmap: z is interpolated along a sloped segment, not the end z (cells at x = 102.25, 105.25, 108.25)',
    rampOk(102.25) && rampOk(105.25) && rampOk(108.25) && ramp.at(102.25, 100.25) > ramp.at(105.25, 100.25) &&
    ramp.at(105.25, 100.25) > ramp.at(108.25, 100.25),
    {detail: [102.25, 105.25, 108.25].map(x => ramp.at(x, 100.25)).join(' ')});
  const sq = ['G21 G90', 'G0 Z30', 'G0 X10 Y10', 'G1 Z5 F300', 'G1 X30 Y10 F1000', 'G1 X30 Y30', 'G1 X10 Y30'];
  const full = new HeightMap({T: 12.7}), split = new HeightMap({T: 12.7}), late = new HeightMap({T: 12.7});
  full.cutProgram(sq);
  split.cutProgram(sq, 0, 3); split.cutProgram(sq, 4);
  late.cutProgram(sq, 5);
  t.check('heightmap: cutting lines 0..3 then 4.. equals cutting all lines in one go (and cuts something)',
    full.h.some(v => v < Math.fround(12.7)) && full.h.every((v, i) => v === split.h[i]));
  t.check('heightmap: cutProgram honours `from`: lines before it are walked but not cut (the 1st side stays at T, the 2nd is cut)',
    late.at(20, 10) === Math.fround(12.7) && near(late.at(30, 20), 5) && late.at(20, 30) !== null && near(late.at(20, 30), 5));
  const lift = new HeightMap({T: 12.7});
  lift.cutProgram(['(header)', 'G21 G90', 'G0 Z30', 'G0 X50 Y50']);
  t.check('heightmap: a program\'s first lift, from an unknown Z, cuts nothing at the datum corner',
    lift.at(0.25, 0.25) === Math.fround(12.7) && lift.h.every(v => v === Math.fround(12.7)),
    {detail: String(lift.at(0.25, 0.25))});
  hm.stamp([-10, -10, 1], [-5, -5, 1]);
  t.check('heightmap: a move off the blank is clipped, at() outside is null', hm.at(-1, 0) === null && hm.at(0, 202) === null);
}
