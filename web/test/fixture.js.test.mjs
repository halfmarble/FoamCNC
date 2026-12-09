// fixture.js: unit checks on the constants and the rail/height functions, and hand cases for clampShape,
// parkDirection and the obstacles.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {WEB_DIR} from './paths.helper.mjs';
import {setFixture, railPoint, railDir, clampHeights, clampShape, parkWords, parkDirection, obstacles, clampName,
  shapeDistance, BOLT_HEAD_D, BOLT_HEAD_H} from '../fixture.js';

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
  const pd = F.CLAMPS.map(([r, s]) => parkDirection(r, s, 12.7));
  t.check('fixture.js: parkDirection answers +1, -1 or null for every clamp', pd.every(d => d === 1 || d === -1 || d === null));
}
