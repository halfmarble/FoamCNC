// Planar geometry for the browser foam CNC app: the polygon operations the planner needs, in plain JS.
// Pure ES module, no DOM; runs in node, deno and the page. The one dependency is the vendored Clipper2.
//
// A point is [x, y] in mm; a ring is an array of points, NOT repeating the first one at the end (shapely's
// `exterior.coords[:-1]`); a path is a ring read as a closed loop unless a function says `closed = false`.
//
//   offsetRings(outline, delta)   Clipper2 offset of one polygon (shapely `buffer(delta, quad_segs=16, round)`)
//   simplifyRing(ring, tol)       Douglas-Peucker with topology kept (shapely `simplify(tol, preserve_topology=True)`)
//   offsetPath(outline, r)        both of the above: the ring the planner builds before choosing its start
//   signedArea, isCCW, orient     ring orientation
//   pathLength, interpolate       LineString.length and LineString.interpolate over a closed ring
//   segmentToShapeDistance, pathToShapeDistance
//                                 LineString.distance(Polygon): 0 when the line touches or lies inside the shape
//   circlePolygon                 Point.buffer(r, 32): the 128-gon used for bolt heads and cam sweeps
//   hausdorff                     symmetric Hausdorff distance between two closed rings (the comparison measure for the tests)
import {Clipper, ClipperOffset, JoinType, EndType, Point64} from './vendor/clipper2-js/clipper2-js.mjs';

// clipper2-js 1.2.4 has a bug in ClipperOffset.offsetPolygon: it passes the LAST vertex as the previous one for EVERY
// vertex (`prev = cnt - 1`), where the reference C# implementation steps `k = j` through the loop, so every offset polygon comes back
// scrambled (a 10 mm square offset -1 mm: 7 points, none right). This is the original method with that one line fixed,
// installed on the vendored class here so vendor/ stays byte for byte what npm shipped. test/geom.test.mjs fails if
// the fix is ever missing or the library is replaced by a fixed one that disagrees (hand cases and the 51 pockets).
ClipperOffset.prototype.offsetPolygon = function (group, path) {
  const area = Clipper.area(path);
  if ((area < 0) !== (this._groupDelta < 0)) {
    const rect = Clipper.getBounds(path);
    const offsetMinDim = Math.abs(this._groupDelta) * 2;
    if (offsetMinDim > rect.width || offsetMinDim > rect.height) return;
  }
  group.outPath = [];
  const cnt = path.length;
  for (let j = 0, k = cnt - 1; j < cnt; k = j, j++) this.offsetPoint(group, path, j, k);
  group.outPaths.push(group.outPath);
};

// Clipper works on integers: mm are scaled by 1e4 (0.1 micrometre). ArcTolerance is in scaled units too (Clipper2
// treats a value of 0.01 or less as "unset"; 20 is fine). 0.002 mm is shapely's own chord error for quad_segs=16
// at r = 1.5875: r(1 - cos(pi/64)) = 0.0019 mm.
export const SCALE = 1e4;
export const ARC_TOLERANCE = 0.002;      // mm
export const SIMPLIFY = 0.01;            // mm, the simplifier tolerance

// ---- orientation, length, interpolation --------------------------------------------------------------------
export function signedArea(ring) {
  let a = 0;
  for (let i = 0, n = ring.length; i < n; i++) {
    const p = ring[i], q = ring[(i + 1) % n];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}
export const isCCW = ring => signedArea(ring) > 0;
/** A copy of the ring, counter-clockwise when ccw is true, else clockwise. */
export function orient(ring, ccw = true) {
  const r = ring.map(p => [p[0], p[1]]);
  if (isCCW(r) !== ccw) r.reverse();
  return r;
}

/** Length of the ring as a closed loop (closed = true) or of the open polyline. */
export function pathLength(path, closed = true) {
  let L = 0;
  const n = path.length;
  for (let i = 0; i + 1 < n; i++) L += Math.hypot(path[i + 1][0] - path[i][0], path[i + 1][1] - path[i][1]);
  if (closed && n > 1) L += Math.hypot(path[0][0] - path[n - 1][0], path[0][1] - path[n - 1][1]);
  return L;
}

/** The point at arc length s along the path (clamped to [0, length]); shapely LineString.interpolate. */
export function interpolate(path, s, closed = true) {
  const n = path.length;
  if (n === 0) throw new Error('interpolate: empty path');
  if (n === 1 || s <= 0) return [path[0][0], path[0][1]];
  const m = closed ? n : n - 1;
  let acc = 0;
  for (let i = 0; i < m; i++) {
    const a = path[i], b = path[(i + 1) % n];
    const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (s <= acc + d) {
      const t = d > 0 ? (s - acc) / d : 0;
      return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    }
    acc += d;
  }
  const e = closed ? path[0] : path[n - 1];
  return [e[0], e[1]];
}

// ---- distances ----------------------------------------------------------------------------------------------
export function distPointSegment(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
const onSeg = (a, b, p) => Math.min(a[0], b[0]) <= p[0] && p[0] <= Math.max(a[0], b[0]) &&
  Math.min(a[1], b[1]) <= p[1] && p[1] <= Math.max(a[1], b[1]);

/** True when segments ab and cd share a point (touching counts). */
export function segmentsIntersect(a, b, c, d) {
  const d1 = cross(a, b, c), d2 = cross(a, b, d), d3 = cross(c, d, a), d4 = cross(c, d, b);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true;
  return (d1 === 0 && onSeg(a, b, c)) || (d2 === 0 && onSeg(a, b, d)) ||
    (d3 === 0 && onSeg(c, d, a)) || (d4 === 0 && onSeg(c, d, b));
}

export function distSegmentSegment(a, b, c, d) {
  if (segmentsIntersect(a, b, c, d)) return 0;
  return Math.min(distPointSegment(a, c, d), distPointSegment(b, c, d), distPointSegment(c, a, b), distPointSegment(d, a, b));
}

/** Ray casting; points on the boundary may land either side (callers test the boundary separately). */
export function pointInRing(p, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i], b = ring[j];
    if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside;
}

/** Distance from segment ab to the filled polygon `ring`; 0 when they touch or the segment lies inside it. */
export function segmentToShapeDistance(a, b, ring) {
  let best = Infinity;
  for (let i = 0, n = ring.length; i < n; i++) {
    best = Math.min(best, distSegmentSegment(a, b, ring[i], ring[(i + 1) % n]));
    if (best === 0) return 0;
  }
  return pointInRing(a, ring) ? 0 : best;
}

/** Distance from a polyline (closed = false) or closed loop to the filled polygon `ring`; shapely line.distance(shape). */
export function pathToShapeDistance(path, ring, closed = false) {
  const n = path.length;
  if (n === 0) return Infinity;
  if (n === 1) return pointInRing(path[0], ring) ? 0 : segmentToShapeDistance(path[0], path[0], ring);
  let best = Infinity;
  const m = closed ? n : n - 1;
  for (let i = 0; i < m; i++) {
    best = Math.min(best, segmentToShapeDistance(path[i], path[(i + 1) % n], ring));
    if (best === 0) return 0;
  }
  return best;
}

/** Distance from a point to a closed ring read as a polyline (the boundary only). */
export function distPointRing(p, ring) {
  let best = Infinity;
  for (let i = 0, n = ring.length; i < n; i++) best = Math.min(best, distPointSegment(p, ring[i], ring[(i + 1) % n]));
  return best;
}

/**
 * Symmetric Hausdorff distance between two closed rings, measured on their boundaries. Each ring is sampled at its
 * vertices and every `step` mm along its edges (a vertex-only measure misses the mid-edge maximum). The sampled
 * distance is a lower bound that closes to the true value as step shrinks, and can read low by up to step/2 = 0.01 mm
 * (the measured max 0.01001 mm is then at most 0.02001 mm, still under the 0.025 mm limit).
 */
export function hausdorff(a, b, step = 0.02) {
  const directed = (p, q) => {
    let worst = 0;
    for (let i = 0, n = p.length; i < n; i++) {
      const u = p[i], v = p[(i + 1) % n];
      const L = Math.hypot(v[0] - u[0], v[1] - u[1]);
      const k = Math.max(1, Math.ceil(L / step));
      for (let j = 0; j < k; j++) {
        const t = j / k;
        worst = Math.max(worst, distPointRing([u[0] + (v[0] - u[0]) * t, u[1] + (v[1] - u[1]) * t], q));
      }
    }
    return worst;
  };
  return Math.max(directed(a, b), directed(b, a));
}

// ---- circles ------------------------------------------------------------------------------------------------
/**
 * shapely `Point(cx, cy).buffer(r, quad_segs)`: 4 * quad_segs vertices at angles -k * (pi / 2) / quad_segs, i.e.
 * clockwise from (cx + r, cy) (the exterior winding GEOS-based libraries use). The planner uses
 * quad_segs = 32, the 128-gon.
 */
export function circlePolygon(cx, cy, r, quadSegs = 32) {
  const n = 4 * quadSegs, out = [];
  for (let k = 0; k < n; k++) {
    const a = -k * 2 * Math.PI / n;
    out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  return out;
}

// ---- Douglas-Peucker, topology kept -------------------------------------------------------------------------
/**
 * A closed ring simplified so no vertex stays that moves the ring by less than `tol` (Douglas-Peucker), except that
 * a shortcut which would cross another edge of the ring, or leave fewer than 3 vertices, is refused and the section
 * split instead: the rule shapely's preserve_topology=True applies. The first vertex is always kept. Returns a new
 * ring; the input is unchanged.
 */
export function simplifyRing(ring, tol = SIMPLIFY) {
  const n = ring.length;
  if (n <= 3) return ring.map(p => [p[0], p[1]]);
  const P = i => ring[i % n];                      // index n is the first vertex again
  const alive = new Array(n).fill(true);
  const keptIdx = () => { const k = []; for (let i = 0; i < n; i++) if (alive[i]) k.push(i); return k; };

  function shortcutOk(i, j) {
    const kept = keptIdx();
    const inner = kept.filter(k => k > i && k < j).length;
    if (kept.length - inner < 3) return false;
    const a = P(i), b = P(j);
    for (let q = 0; q < kept.length; q++) {
      const s = kept[q], e = kept[(q + 1) % kept.length];
      const eIdx = e === 0 ? n : e;                // the closing edge ends at index n
      if (s >= i && eIdx <= j) continue;           // an edge the shortcut replaces
      if (s === i || s === j || e === i || e === j || eIdx === i || eIdx === j) continue;   // shares an end: touching there is fine
      if (segmentsIntersect(a, b, P(s), P(e))) return false;
    }
    return true;
  }

  function section(i, j) {
    if (j - i < 2) return;
    const a = P(i), b = P(j);
    let dmax = -1, k = -1;
    for (let m = i + 1; m < j; m++) {
      const d = distPointSegment(P(m), a, b);
      if (d > dmax) { dmax = d; k = m; }
    }
    if (dmax <= tol && shortcutOk(i, j)) {
      for (let m = i + 1; m < j; m++) alive[m] = false;
      return;
    }
    section(i, k);
    section(k, j);
  }

  section(0, n);
  return keptIdx().map(i => [ring[i][0], ring[i][1]]);
}

// ---- Clipper2 offset ----------------------------------------------------------------------------------------
/**
 * Offset a polygon by `delta` mm (negative = inward) with round joins and ArcTolerance 0.002 mm. Returns the
 * resulting rings in mm, without a repeated end point: outer rings counter-clockwise, holes clockwise; [] when
 * nothing is left. More than one outer ring means the offset split the polygon (a neck narrower than the bit).
 * The outline may wind either way.
 */
export function offsetRings(outline, delta, arcTolerance = ARC_TOLERANCE) {
  const path = orient(outline, true).map(p => new Point64(p[0] * SCALE, p[1] * SCALE));
  const co = new ClipperOffset(2.0, arcTolerance * SCALE);
  co.addPath(path, JoinType.Round, EndType.Polygon);
  const sol = [];
  co.execute(delta * SCALE, sol);
  return sol.map(pa => pa.map(pt => [pt.x / SCALE, pt.y / SCALE]));
}

/**
 * The offset path up to the choice of start point: the outline shrunk by r (the bit radius), simplified at
 * `simplify` mm, oriented for the cut direction. `climb` true gives a counter-clockwise ring (as shapely's
 * `ccw != climb` reversal does), else clockwise. Throws Error('empty') or Error('split:<n>') exactly where the
 * planner raises PlanError, so cam.js can word the PlanError text itself.
 */
export function offsetPath(outline, r, climb = false, simplify = SIMPLIFY) {
  const rings = offsetRings(outline, -r).filter(g => isCCW(g));
  if (rings.length === 0) throw new Error('empty');
  if (rings.length > 1) throw new Error(`split:${rings.length}`);
  let ring = simplifyRing(rings[0], simplify);
  if (isCCW(ring) !== climb) ring.reverse();
  return ring;
}
