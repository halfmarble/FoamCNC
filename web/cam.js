// The cut plan for one sheet: pockets with offset paths, tabs and the clamps each needs parked. Pure ES module, no DOM,
// no file access (the DXF text and the sheet list come in as arguments); runs in node, deno and the page.
// The fixture comes from fixture.js (setFixture must have been called). Offsets are computed with Clipper2 (geom.js).
//
//   DEFAULTS, PlanError, offsetPath, tabCure, arcSpans, tabSpans, planSheet, conflicts, hitsWhy, passDepths, why
//   (`why` is exported for the tests.)
//
// A `line` (the cutter's path in conflicts / why / hitsWhy) is a closed ring: an array of [x, y], the first point not
// repeated, read as a loop (shapely's LineString(path + [path[0]])). Plan field names are snake_case
// (hits_first, st.bit_d ...) and gcode.js reads the same names.
import {offsetPath as geomOffsetPath, pathLength, pathToShapeDistance} from './geom.js';
import {obstacles, parkDirection} from './fixture.js';
import {readPolys} from './dxf.js';
import {fixed, fmtG} from './gcode.js';

export const DEFAULTS = Object.freeze({
  bit_d: 3.175,       // the 1/8 in 1-flute upcut bit the zero seat's bore is made for
  feed: 1200.0,       // mm/min in the cut (machine max 2000, $110/$111)
  plunge: 300.0,      // mm/min down (Z max 1200, $112)
  stepdown: 3.2,      // mm per pass
  rpm: 10000,         // $30=10000, the spindle's top speed
  overcut: 0.3,       // through cut ends this far below Z0, into the spoilboard
  safe_z: 30.0,       // clearance height above Z0 (30 mm or more)
  tab_w: 5.0,         // tab length along the contour, foam left standing (the path is lifted tab_w + bit_d)
  tab_h: 2.0,         // tab height above Z0
  tab_every: 90.0,    // one tab per this much contour, at least 2 per pocket
  stickout: 20.0,     // bit tip to the collet nut's bottom (at least 20 for 1/2 in sheets)
  nut_d: 22.0,        // collet nut diameter, assumed (ER11 nuts are 16-19); measure it
  body_d: 52.0,       // spindle body diameter above the nut, assumed
  body_z: 12.0,       // spindle body bottom above the nut's bottom, assumed
  clear: 1.0,         // least gap kept between the cutter (bit, nut, body) and the fixture, plan view
  clear_z: 3.0,       // least height kept between the collet nut or spindle body and the top of anything under it
  climb: false,       // false: conventional (clockwise round a pocket with an M3 spindle); true: climb
  spinup: 3.0,        // seconds of dwell after M3
});

export class PlanError extends Error {
  constructor(message) { super(message); this.name = 'PlanError'; }
}

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const sorted = it => [...it].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
/** `%+.1f` formatting. */
const signed1 = v => (v < 0 || Object.is(v, -0) ? '' : '+') + fixed(v, 1);

/**
 * The outline shrunk by r, simplified, oriented for the cut direction (clockwise unless climb), and started where a
 * fixed ray from the ring's area centroid last leaves the ring. Throws PlanError on an empty or split result. The
 * ray's exit point lies on the outline, so it moves by no more than the simplifier's tolerance whatever the offset
 * library's vertex set, where "the longest segment" did not.
 * An invalid outline is not repaired: geom.js offsets the outline as given (cam.test.mjs checks that no outline in the
 * repo's DXFs is invalid).
 */
export function offsetPath(outline, r, climb) {
  let ring;
  try {
    ring = geomOffsetPath(outline, r, climb);
  } catch (e) {
    if (e.message === 'empty') throw new PlanError('the bit does not fit in it');
    const m = /^split:(\d+)$/.exec(e.message);
    if (m) throw new PlanError(`the bit splits it into ${m[1]} pieces (a neck narrower than the bit)`);
    throw e;
  }
  const THETA = 0.7313, STEP = 0.6180339887;
  const n = ring.length;
  let a2 = 0, cx = 0, cy = 0;
  for (let k = 0; k < n; k++) {
    const [x0, y0] = ring[k], [x1, y1] = ring[(k + 1) % n];
    const c = x0 * y1 - x1 * y0;
    a2 += c; cx += (x0 + x1) * c; cy += (y0 + y1) * c;
  }
  cx /= 3 * a2; cy /= 3 * a2;
  let hit = null;                                  // [distance along the ray, edge index, point]
  for (let j = 0; j < 13; j++) {                   // THETA, then THETA + k STEP, k = 1..12
    const th = (THETA + j * STEP) % (2 * Math.PI);
    const dx = Math.cos(th), dy = Math.sin(th);
    for (let k = 0; k < n; k++) {
      const [x0, y0] = ring[k], [x1, y1] = ring[(k + 1) % n];
      const ex = x1 - x0, ey = y1 - y0;
      const den = dx * ey - dy * ex;
      if (Math.abs(den) < 1e-12) continue;
      const t = ((x0 - cx) * ey - (y0 - cy) * ex) / den;
      const u = ((x0 - cx) * dy - (y0 - cy) * dx) / den;
      if (t > 1e-12 && u >= -1e-12 && u <= 1 + 1e-12 && (hit === null || t > hit[0])) {
        hit = [t, k, [cx + t * dx, cy + t * dy]];
      }
    }
    if (hit) break;
  }
  if (hit === null) {                              // no crossing at any angle: the middle of the longest segment
    let i = 0, best = -1;
    for (let k = 0; k < n; k++) {
      const d = dist(ring[k], ring[(k + 1) % n]);
      if (d > best) { best = d; i = k; }
    }
    const a = ring[i], b = ring[(i + 1) % n];
    return [[(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], ...ring.slice(i + 1), ...ring.slice(0, i + 1)];
  }
  const [, i, pt] = hit;
  const j = (i + 1) % n;
  if (dist(pt, ring[i]) < 1e-9) return [...ring.slice(i), ...ring.slice(0, i)];
  if (dist(pt, ring[j]) < 1e-9) return [...ring.slice(j), ...ring.slice(0, j)];
  return [pt, ...ring.slice(i + 1), ...ring.slice(0, i + 1)];
}

/**
 * What cures tabs that would leave under 1 mm of foam on a loop of length L with n tabs, judged with the planner's
 * own span arithmetic (arcSpans, the check's `- bit_d < 1.0`): tab_w 2 where it clears (2, not 1: at 1 the spans'
 * float rounding leaves 0.99999 and is refused); else no tab_w helps (the span is capped at 0.6 L / n) and tab_h 0
 * does, and, with more than 2 tabs, a larger tab_every where 2 tabs would clear.
 */
export function tabCure(L, n, st) {
  const clears = (n_, w) => Math.min(...arcSpans(L, n_, w + st.bit_d).map(([s0, s1]) => s1 - s0)) - st.bit_d >= 1.0;
  const slug = 'cut it with tab_h 0 and lift the slug out by hand';
  if (clears(n, 2.0)) return 'widen tab_w to 2 or more, or ' + slug;
  let fewer = '';
  if (Math.max(2, n) > 2 && clears(2, 1e9)) {      // 2 tabs would clear at some width: name the width too if this one does not
    fewer = ', or raise tab_every for fewer tabs' + (clears(2, st.tab_w) ? '' : ' and widen tab_w to 2');
  }
  return 'no tab_w helps on this loop: ' + slug + fewer;
}

/** n intervals [s0, s1] of arc length along a closed loop of length L, evenly spaced, none at the start point. */
export function arcSpans(L, n, span) {
  n = Math.max(2, n);
  span = Math.min(span, 0.6 * L / n);              // a small pocket keeps 2 tabs, each narrower
  const out = [];
  for (let k = 0; k < n; k++) out.push([(k + 0.5) * L / n - span / 2, (k + 0.5) * L / n + span / 2]);
  return out;
}

/** n intervals [s0, s1] of arc length along the closed path, evenly spaced, none at the start point. */
export function tabSpans(path, n, span) {
  return arcSpans(pathLength(path, true), n, span);
}

/** Pass depths (Z of each pass's floor) for a sheet T thick, top to bottom. */
export function passDepths(T, st) {
  const bottom = -st.overcut;
  const n = Math.max(1, Math.ceil((T - bottom) / st.stepdown - 1e-9));
  const out = [];
  for (let k = 1; k <= n; k++) out.push(T - (T - bottom) * k / n);
  return out;
}

/** Why the cutter meets this obstacle (a string), or null when it does not. */
export function why(line, ob, st, nutBottom, bodyBottom) {
  const r = st.bit_d / 2, d = pathToShapeDistance(line, ob.shape, true);
  if (ob.kind === 'clamp' && !ob.name.includes(' bolt') && d < r + st.clear) {
    return `bit ${fixed(d - r, 1)} mm from the bar`;
  }
  if (nutBottom < ob.top + st.clear_z && d < st.nut_d / 2 + st.clear) {
    return `collet nut ${fixed(d - st.nut_d / 2, 1)} mm away in plan, its bottom ${signed1(nutBottom - ob.top)} mm ` +
      `from the top (margin ${fmtG(st.clear_z)})`;
  }
  if (bodyBottom < ob.top + st.clear_z && d < st.body_d / 2 + st.clear) {
    return `spindle body ${fixed(d - st.body_d / 2, 1)} mm away in plan, its bottom ${signed1(bodyBottom - ob.top)} mm ` +
      `from the top (margin ${fmtG(st.clear_z)})`;
  }
  return null;
}

/** The obstacles the cutter meets along the closed ring `line` (parked: {clamp name: +1 | -1}). */
export function conflicts(line, T, st, nutBottom, bodyBottom, absent = [], parked = null) {
  return obstacles(T, absent, parked ?? {}).filter(ob => why(line, ob, st, nutBottom, bodyBottom));
}

/** [[obstacle, why], ...] for each hit. */
export function hitsWhy(line, hits, st, nutBottom, bodyBottom) {
  return hits.map(h => [h, why(line, h, st, nutBottom, bodyBottom)]);
}

/**
 * The cut plan for one sheet. Raises PlanError.
 *   letter   the sheet's letter
 *   st       settings over DEFAULTS
 *   absent   clamp names ('left@102') not fitted
 *   src      {sheets, dxf, dir?}: sheets = dxf.js sheetsFromNames(...) ({letter: {layer, thickness, name}}), dxf = a
 *            function name -> DXF text (or an object name -> text); dir = the folder's name for the "no sheet" message
 * Returns {letter, layer, T, dxf (the file's name), pockets, st, absent}; each pocket is
 * {idx, outline, path, tabs, clamps, park, hits_first}.
 */
export function planSheet(letter, st = {}, absent = [], src = {}) {
  st = {...DEFAULTS, ...st};
  const allSheets = src.sheets ?? {};
  if (!Object.hasOwn(allSheets, letter)) throw new PlanError(`no sheet ${letter} in ${src.dir ?? ''}`);
  const {layer, thickness: T, name} = allSheets[letter];
  const polys = readPolys(typeof src.dxf === 'function' ? src.dxf(name) : src.dxf[name]);
  if (polys.length < 2) throw new PlanError(`sheet ${letter} has no pockets: it needs no CNC (knife it to size)`);
  const r = st.bit_d / 2;
  let pockets = [];
  const errors = [];
  for (let i = 1; i < polys.length; i++) {
    const pl = polys[i];
    let ring;
    try {
      ring = offsetPath(pl, r, st.climb);
    } catch (e) {
      if (e instanceof PlanError) { errors.push(`pocket ${i}: ${e.message}`); continue; }
      throw e;
    }
    const L = pathLength(ring, true);
    const n = Math.max(2, Math.ceil(L / st.tab_every));
    const tabs = st.tab_h > 0 ? tabSpans(ring, n, st.tab_w + st.bit_d) : [];
    if (tabs.length && Math.min(...tabs.map(([s0, s1]) => s1 - s0)) - st.bit_d < 1.0) {
      errors.push(`pocket ${i}: its tabs would leave under 1 mm of foam (loop ${fixed(L, 1)} mm, tab width ` +
        `${fmtG(st.tab_w)}): ${tabCure(L, n, st)}`);
      continue;
    }
    pockets.push({idx: i, outline: pl, path: ring, tabs, clamps: [], park: {}, hits_first: []});
  }
  // order: nearest neighbour from the datum corner
  const order = [];
  let cur = [0.0, 0.0];
  const left = pockets.slice();
  while (left.length) {
    let k = 0, bd = dist(cur, left[0].path[0]);
    for (let j = 1; j < left.length; j++) {
      const d = dist(cur, left[j].path[0]);
      if (d < bd) { bd = d; k = j; }
    }
    const nxt = left[k];
    order.push(nxt); left.splice(k, 1); cur = nxt.path[0];
  }
  pockets = order;
  // fixture conflicts
  const deep = -st.overcut;
  const nutBottom = deep + st.stickout;
  const bodyBottom = nutBottom + st.body_z;
  const top = Math.max(...obstacles(T, absent).map(ob => ob.top));
  if (st.safe_z < top + st.clear_z) {
    errors.push(`clearance height Z${fmtG(st.safe_z)} is under the fixture's highest top ${fixed(top, 1)} + ${fmtG(st.clear_z)}`);
  }
  for (const p of pockets) {
    const line = p.path;
    const hits = conflicts(line, T, st, nutBottom, bodyBottom, absent);
    p.hits_first = hits;
    p.clamps = sorted(new Set(hits.filter(h => h.kind === 'clamp').map(h => h.name.replaceAll(' bolt', ''))));
    p.park = {};
    for (const nm of p.clamps) {
      const [rail, s_] = nm.split('@');
      const d = parkDirection(rail, parseFloat(s_), T, absent);
      if (d === null) {
        errors.push(`pocket ${p.idx}: clamp ${nm} is in the way and cannot be swung clear of a cam or another clamp`);
      } else {
        p.park[nm] = d;
      }
    }
    const hits2 = conflicts(line, T, st, nutBottom, bodyBottom, absent, p.park);
    if (hits2.length) {
      errors.push(`pocket ${p.idx}: the cutter still meets ` +
        hitsWhy(line, hits2, st, nutBottom, bodyBottom).map(([h, w]) => `${h.name} (${w})`).join(', ') +
        (p.clamps.length ? ' with the clamps parked' : '') +
        ': a longer stick-out (stickout) raises the nut and body over it');
    }
  }
  if (errors.length) throw new PlanError(`sheet ${letter}: ` + errors.join('; '));
  return {letter, layer, T, dxf: name, pockets, st, absent: [...absent]};
}
