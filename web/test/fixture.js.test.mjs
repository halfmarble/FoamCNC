// fixture.js: unit checks on the constants and the rail/height functions, and hand cases for clampShape,
// parkDirection and the obstacles.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {WEB_DIR} from './paths.helper.mjs';
import {setFixture, railPoint, railDir, clampHeights, clampShape, parkWords, parkDirection, obstacles, clampName, tipReach, gripBolt,
  shapeDistance, clampTop, shoesOn, BOLT_HEAD_D, BOLT_HEAD_H} from '../fixture.js';

const near = (a, b, e = 1e-9) => Math.abs(a - b) <= e;
const sq = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];

export default async function (t) {
  const F = setFixture(JSON.parse(readFileSync(join(WEB_DIR, 'fixture.json'), 'utf8')));

  // ---- unit checks ------------------------------------------------------------------------------
  t.check('fixture.js: 10 clamps, 3 cams, bolt head 8.5 x 5.0', F.CLAMPS.length === 10 && F.CAMS.length === 3 &&
    BOLT_HEAD_D === 8.5 && BOLT_HEAD_H === 5.0);
  t.check(`fixture constants: ${F.CLAMPS.length} clamps, toe ${F.TOE}, ${F.CAMS.length} cams, PX ${F.PX}`,
    F.CLAMPS.length === 10 && F.TOE === 11.0 && F.CAMS.length === 3 && near(F.PX, 356.5));
  const [barQ] = clampHeights(6.35), [barH] = clampHeights(12.70);
  t.check(`clamp bar tops ${barQ.toFixed(2)} / ${barH.toFixed(2)} mm (README: 12.8 / 19.1)`,
    Math.abs(barQ - 12.75) < 0.01 && Math.abs(barH - 19.1) < 0.01);
  t.check('fixture.js: railPoint on the four rails', JSON.stringify([railPoint('front', 15, 8), railPoint('back', 15, 8),
    railPoint('left', 102, 8), railPoint('right', 102, 8)]) ===
    JSON.stringify([[15, -8], [15, F.PY + 8], [-8, 102], [F.PX + 8, 102]]));
  t.check('fixture.js: railDir points into the fixture from every rail', JSON.stringify(['front', 'back', 'left', 'right']
    .map(railDir)) === JSON.stringify([[0, 1], [0, -1], [1, 0], [-1, 0]]));
  let threw = false;
  try { railPoint('top', 1, 1); } catch { threw = true; }
  t.check('fixture.js: an unknown rail throws', threw);
  const [bar, head] = clampHeights(12.7);
  const barExp = F.RH + Math.max(0, 12.7 - F.SQUEEZE - F.RH + F.NOSE_MIN) + F.BAR_T;
  t.check('fixture.js: clampHeights(12.7) from the builder formula, head 5.0 above the bar', near(bar, barExp) &&
    near(head - bar, BOLT_HEAD_H), {detail: `${bar} ${head}`});
  const [bar0] = clampHeights(0.5);
  t.check('fixture.js: clampHeights floors the bar bottom at Z0 for a thin sheet', near(bar0, F.RH + F.BAR_T));
  t.check('fixture.js: clampName follows %g', clampName('front', 15) === 'front@15' &&
    clampName('front', 341.5) === 'front@341.5');
  t.check('fixture.js: parkWords', parkWords('front', 1) === 'toe toward +X (right)' &&
    parkWords('back', -1) === 'toe toward -X (left)' && parkWords('left', 1) === 'toe toward +Y (back)' &&
    parkWords('right', -1) === 'toe toward -Y (front)');

  // square clamp on the front rail at s = 15: x 15 +- 7, y from -8 - BACK... along +Y (toward the fixture)
  const cs = clampShape('front', 15);
  const xs = cs.map(p => p[0]), ys = cs.map(p => p[1]);
  t.check('fixture.js: clampShape square to the front rail spans its width in X',
    near(Math.min(...xs), 15 - F.CLAMP_W / 2) && near(Math.max(...xs), 15 + F.CLAMP_W / 2));
  t.check('fixture.js: clampShape front@15 Y extent is bolt -8 + (-BACK .. CLAMP_SET + TOE)',
    near(Math.min(...ys), -F.CLAMP_SET - F.BACK) && near(Math.max(...ys), -F.CLAMP_SET + F.CLAMP_SET + F.TOE),
    {detail: `${Math.min(...ys)} ${Math.max(...ys)}`});
  const pk = clampShape('front', 15, 1);
  t.check('fixture.js: clampShape parked +1 on the front rail lies along +X from the bolt, one bar wide',
    near(Math.min(...pk.map(p => p[0])), 15 - F.BACK) && near(Math.max(...pk.map(p => p[0])), 15 + F.CLAMP_SET + F.TOE) &&
    near(Math.max(...pk.map(p => p[1])) - Math.min(...pk.map(p => p[1])), F.CLAMP_W));
  t.check('fixture.js: shapeDistance of boxes: apart, touching, overlapping, one inside the other',
    near(shapeDistance(sq(0, 0, 1, 1), sq(4, 0, 5, 1)), 3) && shapeDistance(sq(0, 0, 1, 1), sq(1, 0, 2, 1)) === 0 &&
    shapeDistance(sq(0, 0, 2, 2), sq(1, 1, 3, 3)) === 0 && shapeDistance(sq(0, 0, 9, 9), sq(2, 2, 3, 3)) === 0 &&
    shapeDistance(sq(2, 2, 3, 3), sq(0, 0, 9, 9)) === 0);

  // ---- shoes: half clamps wearing slip-on shoes on the 1/4 in sheets --------------------------------------
  const [barS, headS] = clampHeights(6.35, true);
  t.check(`fixture.js: with shoes a 1/4 in sheet has the half clamp's heights (bar ${barS.toFixed(2)}, head ${headS.toFixed(2)})`,
    near(barS, 19.1, 1e-6) && near(headS, 24.1, 1e-6) && near(clampTop(6.35, true), 20.45, 1e-6) &&
    near(clampTop(6.35), 12.75, 1e-6));
  t.check('fixture.js: shoesOn only for a 1/4 in sheet with the setting on', shoesOn(6.35, true) && !shoesOn(6.35, false) &&
    !shoesOn(12.7, true) && !shoesOn(6.35, undefined));
  const obS = obstacles(6.35, [], {}, true);
  const barF = obS.find(o => o.name === 'front@15'), boltF = obS.find(o => o.name === 'front@15 bolt');
  const fxs = barF.shape.map(p => p[0]), fys = barF.shape.map(p => p[1]);
  t.check('fixture.js: obstacles with shoes: front@15 bar top 20.45, bolt top 24.10, 8.35 a side, toe reach 20.6 from the bolt',
    near(barF.top, 20.45, 1e-6) && near(boltF.top, 24.1, 1e-6) && near(Math.max(...fxs) - 15, 8.35, 1e-6) &&
    near(15 - Math.min(...fxs), 8.35, 1e-6) && near(Math.max(...fys), -F.CLAMP_SET + 20.6, 1e-6),
    {detail: `${barF.top} ${boltF.top} ${Math.min(...fxs)}..${Math.max(...fxs)} ${Math.max(...fys)}`});
  t.check('fixture.js: shoes change nothing on a 1/2 in sheet, and nothing when off',
    JSON.stringify(obstacles(12.7, [], {}, true)) === JSON.stringify(obstacles(12.7)) &&
    JSON.stringify(obstacles(6.35, [], {}, false)) === JSON.stringify(obstacles(6.35)));

  const obs = obstacles(12.7);
  t.check('fixture.js: obstacles = 10 clamps + 10 bolts + 3 cams, bolts and cams are 128-gons',
    obs.length === 23 && obs.filter(o => o.kind === 'cam').length === 3 &&
    obs.filter(o => o.name.endsWith(' bolt')).every(o => o.shape.length === 128) &&
    obs.filter(o => o.kind === 'cam').every(o => o.shape.length === 128 && o.top === F.CAM_COL_H + F.CAM_PLATE_T));
  t.check('fixture.js: absent clamps drop the bar and its bolt', obstacles(12.7, ['front@111']).length === 21 &&
    !obstacles(12.7, ['front@111']).some(o => o.name.startsWith('front@111')));
  t.check('fixture.js: a parked clamp swings its bar only', JSON.stringify(obstacles(12.7, [], {'front@15': 1})
    .find(o => o.name === 'front@15').shape) === JSON.stringify(clampShape('front', 15, 1)) &&
    JSON.stringify(obstacles(12.7, [], {'front@15': 1}).find(o => o.name === 'front@111').shape) ===
    JSON.stringify(clampShape('front', 111, 0)));
  // ---- tipReach: a tip-bolt clamp slides in to its limit, or to 3 mm from the first pocket -----------------
  const all = v => F.CLAMPS.every(([r, s]) => v[clampName(r, s)] === (r === 'left' || r === 'right' ? 16 : 40));
  const free = tipReach([], 12.7, 40), one = tipReach([sq(100, 30, 122, 60)], 12.7, 40), ball = tipReach([sq(100, 30, 122, 60)], 6.35, 40);
  t.check('fixture.js: tipReach with no pocket: 40 mm front and back, 16 at the sides (the slot\'s end); a limit of 12 keeps all at 12',
    all(free) && Object.values(tipReach([], 12.7, 12)).every(v => v === 12), {detail: JSON.stringify(free)});
  t.check('fixture.js: tipReach stops front@111 at 27 mm, 3 mm short of a pocket at Y 30 (26 with the ball, 0.85 mm longer), and no other clamp',
    one['front@111'] === 27 && ball['front@111'] === 26 && all({...one, 'front@111': 40}), {detail: JSON.stringify([one, ball])});
  const slid = obstacles(12.7, [], {}, 'tipbolt', {'front@111': 27}), ysOf = n => slid.find(o => o.name === n).shape.map(p => p[1]);
  t.check('fixture.js: obstacles moves the slid clamp\'s bar and grip bolt, not its fence bolt nor another clamp',
    near(Math.max(...ysOf('front@111')), 27) && near(Math.min(...ysOf('front@111')), -73.187, 0.002) && near(Math.max(...ysOf('front@245')), 12) &&
    near(Math.max(...ysOf('front@111 grip bolt')) - BOLT_HEAD_D / 2, gripBolt(12.7, 27).reach, 0.01) && near(Math.max(...ysOf('front@111 bolt')) - BOLT_HEAD_D / 2, -F.CLAMP_SET, 0.01),
    {detail: JSON.stringify([ysOf('front@111'), ysOf('front@111 grip bolt').length])});
  const pd = F.CLAMPS.map(([r, s]) => parkDirection(r, s, 12.7));
  t.check('fixture.js: parkDirection answers +1, -1 or null for every clamp', pd.every(d => d === 1 || d === -1 || d === null));
}
