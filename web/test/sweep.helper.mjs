// The whole cutter (bit, collet nut, spindle body) swept along every move of a program against everything on the fixture,
// at the heights each really has: a check that does not use cam.js's why().
import {obstacles, clampKind} from '../fixture.js';
import {pathToShapeDistance} from '../geom.js';
import {walk} from '../walk.js';

/**
 * The hits of `lines` (a program for `plan`) and its least gaps. parkedAtStop: the clamps parked at each (@STOP).
 * Returns {hits: [text], moves, gap: the least plan gap to an obstacle a part is not above, over: the least height by
 * which a part passes over an obstacle under it, lowest: the bit's lowest Z}.
 */
export function sweep(plan, lines, F) {
  const {st, T} = plan, kind = clampKind(st), foamEdge = 1e-6;
  const parts = [['bit', 0, st.bit_d / 2], ['nut', st.stickout, st.nut_d / 2], ['body', st.stickout + st.body_z, st.body_d / 2]];
  const rails = [[-F.RW, -F.RW, F.PX + F.RW, 0], [-F.RW, F.PY, F.PX + F.RW, F.PY + F.RW], [-F.RW, 0, 0, F.PY], [F.PX, 0, F.PX + F.RW, F.PY]]
    .map(([a, b, c, d]) => ({name: 'rail', top: F.RH, shape: [[a, b], [c, b], [c, d], [a, d]]}));
  const world = parked => [...obstacles(T, plan.absent, parked, kind, plan.reach), ...rails];
  let obs = world({}), prev = null, moves = 0;
  const out = {hits: [], moves: 0, gap: Infinity, over: Infinity, lowest: Infinity};
  for (const {line, pos} of walk(lines)) {
    const stop = /^\(@STOP (park|unpark): pocket (\d+)/.exec(line);
    if (stop) obs = world(stop[1] === 'park' ? plan.pockets[stop[2] - 1].park : {});
    if (/^G[01] .*[XYZ]/.test(line)) {
      const a = prev ?? pos;
      moves++;
      const z = Math.min(a[2], pos[2]);
      if (z < out.lowest) out.lowest = z;
      for (const ob of obs) {
        let d = null;
        for (const [name, up, r] of parts) {
          const h = z + up - ob.top;
          if (h > 30) continue;
          d ??= pathToShapeDistance([a, pos], ob.shape);
          if (h < foamEdge) { out.gap = Math.min(out.gap, d - r); if (d < r) out.hits.push(`${name} into ${ob.name}: ${line}`); }
          else if (d < r) out.over = Math.min(out.over, h);
        }
      }
      prev = pos;
    }
  }
  out.moves = moves;
  return out;
}
