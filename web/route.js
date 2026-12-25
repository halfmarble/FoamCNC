// Travel between the pockets around the clamps and cams, at the top of the travel, whether
// the bit could pass over them or not. Pure ES module.
//
// Shortest path over the corners of the obstacles' boxes, each pushed out by the bit's radius and the gap. Every leg is
// checked against the obstacles' real shapes, so a leg that is kept has that gap along its whole length.
import {pathToShapeDistance} from './geom.js';

export const ROUTE_GAP = 3.0;            // mm kept in plan between the bit's side and every clamp, bolt and cam (more where the `clear` setting is more)
export const ROUTE_GAPS = [9.0, 7.0, 5.0, ROUTE_GAP];   // tried widest first: clamps are set by hand, so a way with room to spare is worth its length

/** routeAround with the widest of ROUTE_GAPS that has a way; never less than `clear`. r: the bit's radius. */
export function routeWide(a, b, shapes, r, clear, within = null) {
  for (const gap of ROUTE_GAPS) {
    const way = routeAround(a, b, shapes, r + Math.max(clear, gap), within);
    if (way) return way;
  }
  return null;
}

/** The points to go through from a to b, b included and a not, `keep` mm (the bit's radius + the gap) or more from every
 *  shape and inside `within` ([x0, y0, x1, y1], or null: anywhere) if both ends are; null when there is no such way. */
export function routeAround(a, b, shapes, keep, within = null) {
  const inside = ([x, y]) => !within || (x >= within[0] && y >= within[1] && x <= within[2] && y <= within[3]);
  const clear = (p, q) => shapes.every(s => pathToShapeDistance([p, q], s) >= keep - 1e-6);
  if (clear(a, b)) return [b];
  const m = keep + 0.01, nodes = [a, b];
  for (const s of shapes) {
    const xs = s.map(p => p[0]), ys = s.map(p => p[1]);
    for (const x of [Math.min(...xs) - m, Math.max(...xs) + m]) {
      for (const y of [Math.min(...ys) - m, Math.max(...ys) + m]) if (inside([x, y]) && clear([x, y], [x, y])) nodes.push([x, y]);
    }
  }
  const cost = nodes.map(() => Infinity), from = nodes.map(() => -1), open = new Set(nodes.keys());
  cost[0] = 0;
  while (open.size) {
    let k = -1;
    for (const i of open) if (cost[i] < Infinity && (k < 0 || cost[i] < cost[k])) k = i;
    if (k < 0) return null;
    if (k === 1) break;
    open.delete(k);
    for (const i of open) {
      const c = cost[k] + Math.hypot(nodes[i][0] - nodes[k][0], nodes[i][1] - nodes[k][1]);
      if (c < cost[i] - 1e-9 && clear(nodes[k], nodes[i])) { cost[i] = c; from[i] = k; }
    }
  }
  const out = [];
  for (let k = 1; k > 0; k = from[k]) out.unshift(nodes[k]);
  return out;
}
