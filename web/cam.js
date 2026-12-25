// The cut plan for one sheet: pockets with offset paths, tabs and the clamps each needs parked. Pure ES module, no DOM,
// no file access (the DXF text and the sheet list come in as arguments); runs in node, deno and the page.
// The fixture comes from fixture.js (setFixture must have been called). Offsets are computed with Clipper2 (geom.js).
//
//   DEFAULTS, PlanError, offsetPath, corners, tabCentres, tabSpans, startClear, tabCure, planSheet, conflicts, hitsWhy,
//   passDepths, why
//   (`why` is exported for the tests.)
//
// A `line` (the cutter's path in conflicts / why / hitsWhy) is a closed ring: an array of [x, y], the first point not
// repeated, read as a loop (shapely's LineString(path + [path[0]])). Plan field names are snake_case
// (hits_first, st.bit_d ...) and gcode.js reads the same names.
import {offsetPath as geomOffsetPath, isCCW, interpolate, pathLength, pathToShapeDistance} from './geom.js';
import {obstacles, parkDirection, clampKind, tipReach, fixtureNow} from './fixture.js';
import {routeWide, ROUTE_GAP} from './route.js';
import {CAM_SCREW_HEAD_H} from './rig.js';
import {readPolys} from './dxf.js';
import {fixed, fmtG, seatFits} from './gcode.js';

export const DEFAULTS = Object.freeze({
  bit_d: 3.175,       // the 1/8 in bit the zero seat's bore is made for; a downcut one presses the foam down, an upcut one lifts it (the plan is the same)
  feed: 600.0,        // mm/min in the cut (machine max 2000, $110/$111)
  plunge: 300.0,      // mm/min down (Z max 1200, $112)
  stepdown: 1.6,      // mm per pass
  rpm: 10000,         // $30=10000, the spindle's top speed
  overcut: 0.3,       // through cut ends this far below Z0, into the spoilboard
  tab_w: 5.0,         // tab length along the contour, foam left standing (the path is lifted tab_w + bit_d)
  tab_h: 2.0,         // tab height above Z0
  tab_every: 60.0,    // tabs at most this far apart along the contour, centre to centre, between those at the corners
  stickout: 33.0,     // bit tip to the collet nut's bottom (clears every bolt head by clear_z; 27.5 is enough without tip-bolt clamps)
  nut_d: 19.0,        // collet nut diameter (ER11 nuts are 16-19); measure it
  body_d: 52.0,       // spindle body diameter above the nut, assumed
  body_z: 12.0,       // spindle body bottom above the nut's bottom, assumed
  clear: 1.0,         // least gap kept between the cutter (bit, nut, body) and the fixture, plan view
  clear_z: 3.0,       // least height kept between the collet nut or spindle body and the top of any clamp, bolt or cam under it (the foam has a limit of its own, planSheet)
  climb: false,       // false: conventional (clockwise round a pocket with an M3 spindle); true: climb
  spinup: 3.0,        // seconds of dwell after M3
  dry_speed: 5.0,     // dry run: times the feed, but no faster than 2000 mm/min (gcode.js dryFeed)
  tipbolt: true,      // tip-bolt clamps (one kind for both thicknesses) at every station, in place of the 1/4 and 1/2 in ones and shoes
  tip_max: 40.0,      // tip-bolt clamps: the furthest a tip is slid in past its rail (12 keeps them all at 12); further in they hold less hard
  shoes: false,       // 1/2 in clamps with slip-on shoes hold the 6.35 mm sheets (they stand 6.35 mm taller than 1/4 in clamps)
});

/** The room over the zero (mm) a plan is drawn with while the zero is not known: the least that passes over every clamp. No run starts on it. */
export const ROOM_ASSUMED = 32.5;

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

const CORNER_TURN = 40 * Math.PI / 180;            // the least turn that is a corner: 45 degrees, less what a rounded one can lose at its ends
const CORNER_R = 10.0;                             // mm: a bend of a larger radius is a curved edge, not a corner
const CORNER_JOIN = 2.5;                           // mm: bends closer than this, turning the same way, are one corner
const CORNER_LEN = 16.0;                           // mm: a longer bend is a round end (a square corner of radius 10 is 15.7)
const ROUND_END = 0.75 * Math.PI + 0.01;           // so is one that turns further than this over more than CORNER_LEN / 2
const CORNER_OFF = 12.0;                           // mm from a corner to the middle of its tab
const mod = (a, L) => ((a % L) + L) % L;
const apart = (a, b, L) => Math.min(mod(a - b, L), mod(b - a, L));

/** The corners of a closed path: [{at: arc length of its middle, turn: radians, > 0 where the piece sticks out}], in path order.
 *  A corner is a short run of bends that all turn the same way, sharp or rounded; a round end or a round pocket has none. */
export function corners(path) {
  const n = path.length, cum = [0];
  for (let i = 0; i < n; i++) cum.push(cum[i] + dist(path[i], path[(i + 1) % n]));
  const L = cum[n], sign = isCCW(path) ? 1 : -1;
  const turn = path.map((q, i) => {
    let a = i, b = i;                              // the nearest vertices that are not on q itself
    do a = (a + n - 1) % n; while (a !== i && dist(path[a], q) < 1e-9);
    do b = (b + 1) % n; while (b !== i && dist(path[b], q) < 1e-9);
    const ux = q[0] - path[a][0], uy = q[1] - path[a][1], vx = path[b][0] - q[0], vy = path[b][1] - q[1];
    return sign * Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  });
  let first = 0, longest = -1;                     // from the end of the longest edge, so that no corner is split
  for (let i = 0; i < n; i++) if (cum[i + 1] - cum[i] > longest) { longest = cum[i + 1] - cum[i]; first = (i + 1) % n; }
  const out = [];
  let run = null;                                  // {from, to: arc length from `first`, turn}
  const end = () => {
    if (!run) return;
    const len = run.to - run.from, t = Math.abs(run.turn);
    if (t >= CORNER_TURN && len <= CORNER_LEN && !(t > ROUND_END && len > CORNER_LEN / 2)) {
      out.push({at: mod(cum[first] + (run.from + run.to) / 2, L), turn: run.turn});
    }
    run = null;
  };
  for (let k = 0; k < n; k++) {
    const i = (first + k) % n, d = k ? mod(cum[i] - cum[first], L) : 0;
    const edge = Math.min(cum[i + 1] - cum[i], i ? cum[i] - cum[i - 1] : cum[n] - cum[n - 1]);
    if (Math.abs(turn[i]) < Math.max(1e-3, Math.min(edge, CORNER_JOIN) / CORNER_R)) continue;
    if (run && (d - run.to > CORNER_JOIN || run.turn * turn[i] < 0)) end();
    if (run) { run.to = d; run.turn += turn[i]; } else run = {from: d, to: d, turn: turn[i]};
  }
  end();
  return out.sort((a, b) => a.at - b.at);
}

/**
 * Where the tabs of a closed path go: the arc length of each one's middle, in order. One beside every corner that sticks out,
 * on the longer of its two sides, CORNER_OFF from it (half way along a shorter side); two that would come within 2 spans of each
 * other are one, midway between them where they are on the same side. Between those, evenly spread, as many as keep them within
 * `every` of each other. At least 3, or 2 on a loop under 6 spans long. One of the spread ones that would lie on a corner is moved
 * just off it where the spacing allows.
 */
export function tabCentres(path, every, span) {
  const L = pathLength(path, true), all = corners(path);
  const off = Math.max(CORNER_OFF, span / 2 + 4);
  let marks = [];
  for (const c of all) {
    if (c.turn < 0) continue;
    const others = all.filter(o => o !== c);
    const ahead = Math.min(L, ...others.map(o => mod(o.at - c.at, L))), behind = Math.min(L, ...others.map(o => mod(c.at - o.at, L)));
    const at = mod(ahead >= behind ? c.at + Math.min(off, ahead / 2) : c.at - Math.min(off, behind / 2), L);
    const k = marks.findIndex(m => apart(m, at, L) < 2 * span);
    if (k < 0) { marks.push(at); continue; }
    const m = marks[k], d = apart(m, at, L), mid = mod(mod(at - m, L) <= d + 1e-9 ? m + d / 2 : at + d / 2, L);
    if (all.every(o => apart(o.at, m, L) + apart(o.at, at, L) > d + 1e-6) &&
      marks.every((x, i) => i === k || apart(x, mid, L) >= 2 * span)) marks[k] = mid;
  }
  const least = L < 6 * span ? 2 : 3;
  if (!marks.length) marks = [L / (2 * Math.max(least, Math.ceil(L / every - 1e-9)))];      // no corner: evenly, none at the start point
  marks.sort((a, b) => a - b);
  const gaps = marks.map((m, i) => marks.length === 1 ? L : mod(marks[(i + 1) % marks.length] - m, L));
  const parts = gaps.map(g => Math.max(1, Math.ceil(g / every - 1e-9)));
  while (parts.reduce((a, b) => a + b, 0) < least) {
    let w = 0;
    gaps.forEach((g, i) => { if (g / parts[i] > gaps[w] / parts[w]) w = i; });
    parts[w]++;
  }
  const out = [], spread = [];
  marks.forEach((m, i) => {
    for (let k = 0; k < parts[i]; k++) { out.push(mod(m + k * gaps[i] / parts[i], L)); spread.push(k > 0); }
  });
  const n = out.length, clear = span / 2 + 1;
  for (let i = 0; i < n; i++) {
    if (!spread[i]) continue;
    const c = all.find(o => apart(o.at, out[i], L) < clear);
    if (!c) continue;
    const before = out[(i + n - 1) % n], after = out[(i + 1) % n];
    const to = [mod(c.at - clear, L), mod(c.at + clear, L)].sort((a, b) => apart(a, out[i], L) - apart(b, out[i], L))
      .find(x => [mod(x - before, L), mod(after - x, L)].every(g => g <= every + 1e-9 && g >= 1.5 * span) &&
        all.every(o => apart(o.at, x, L) >= clear - 1e-9));
    if (to !== undefined) out[i] = to;
  }
  return out.sort((a, b) => a - b);
}

/** The tabs' lengths of path [s0, s1], centred on tabCentres, each `span` long, or 0.6 of the least spacing where that is less.
 *  One that lies over the start point has s0 < 0 or s1 > the path's length: startClear moves the start. */
export function tabSpans(path, every, span) {
  const L = pathLength(path, true), at = tabCentres(path, every, span);
  const least = Math.min(...at.map((a, i) => mod(at[(i + 1) % at.length] - a, L)));
  const half = Math.min(span, 0.6 * least) / 2;
  return at.map(a => [a - half, a + half]);
}

/** The same loop started clear of its tabs (the bit goes down there on every pass): {path, tabs}. The start moves only when a tab
 *  covers it or comes within 1 mm of it: then to 2 mm outside that tab, or half way to the next one where they are closer. */
export function startClear(path, tabs) {
  const L = pathLength(path, true), n = tabs.length;
  const i = tabs.findIndex(([a, b]) => mod(-(a - 1), L) < b - a + 2);
  if (i < 0) return {path, tabs};
  const [a, b] = tabs[i];
  const back = Math.min(2, mod(a - tabs[(i + n - 1) % n][1], L) / 2), on = Math.min(2, mod(tabs[(i + 1) % n][0] - b, L) / 2);
  const s = mod(apart(a, 0, L) < apart(b, 0, L) ? a - back : b + on, L);
  const start = interpolate(path, s, true), ring = [start];
  let acc = 0;
  const after = [], before = [];
  for (const [k, p] of path.entries()) {
    if (Math.abs(acc - s) > 1e-6) (acc > s ? after : before).push(p);
    acc += dist(p, path[(k + 1) % path.length]);
  }
  ring.push(...after, ...before);
  const moved = tabs.map(([p, q]) => { const p0 = mod(p - s, L); return [p0, p0 + q - p]; }).sort((x, y) => x[0] - y[0]);
  return {path: ring, tabs: moved};
}

/** The least foam a tab on this path would leave, mm: its span less the bit. */
const tabFoam = (path, every, tab_w, bit_d) => Math.min(...tabSpans(path, every, tab_w + bit_d).map(([a, b]) => b - a)) - bit_d;
const LEAST_FOAM = 1.0 - 1e-6;                     // 1 mm, less the spans' float rounding

/** What cures tabs that would leave under 1 mm of foam on this path: another tab_w (a wider one can change the layout) or a larger
 *  tab_every where the planner's own layout then clears, else tab_h 0. */
export function tabCure(path, st) {
  const clears = (every, w) => tabFoam(path, every, w, st.bit_d) >= LEAST_FOAM;
  const slug = 'cut it with tab_h 0 and lift the slug out by hand';
  const w = [2, 3, 5, 8, 12, 20].find(x => clears(st.tab_every, x));
  if (w) return `set tab_w to ${w}, or ` + slug;
  const L = pathLength(path, true);
  if (clears(L, st.tab_w)) return 'no tab_w helps on this loop: ' + slug + ', or raise tab_every for fewer tabs';
  if (clears(L, 2.0)) return 'no tab_w helps on this loop: ' + slug + ', or raise tab_every for fewer tabs and widen tab_w to 2';
  return 'no tab_w helps on this loop: ' + slug;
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
export function conflicts(line, T, st, nutBottom, bodyBottom, absent = [], parked = null, reach = {}) {
  return obstacles(T, absent, parked ?? {}, clampKind(st), reach).filter(ob => why(line, ob, st, nutBottom, bodyBottom));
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
 * Returns {letter, layer, T, dxf (the file's name), pockets, st, absent, reach (fixture.js tipReach; {} without tip-bolt clamps)}; each pocket is
 * {idx, outline, path, tabs, clamps, park, hits_first}. room: the highest Z over the zero the bit's tip can go to (not
 * given or not finite: ROOM_ASSUMED). Every move but the cut's own is made there, and no setting changes it: the plan's st.travel_z,
 * to 0.1 mm, never under 3 mm over the foam and the rails. `routes` holds the points of each way: from the zero seat to the first
 * pocket, on to each next one, and back to the seat, round every clamp and cam; `tall`: some of them stand too high for the bit to pass over; `nominal`: drawn at ROOM_ASSUMED. Less room than the sheet takes is refused.
 */
export function planSheet(letter, st = {}, absent = [], src = {}, room = Infinity) {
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
    let tabs = [];
    if (st.tab_h > 0) {
      if (tabFoam(ring, st.tab_every, st.tab_w, st.bit_d) < LEAST_FOAM) {
        errors.push(`pocket ${i}: its tabs would leave under 1 mm of foam (loop ${fixed(pathLength(ring, true), 1)} mm, tab width ` +
          `${fmtG(st.tab_w)}): ${tabCure(ring, st)}`);
        continue;
      }
      ({path: ring, tabs} = startClear(ring, tabSpans(ring, st.tab_every, st.tab_w + st.bit_d)));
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
  const reach = st.tipbolt ? tipReach(polys.slice(1), T, st.tip_max) : {};
  const top = Math.max(...obstacles(T, absent, {}, clampKind(st)).map(ob => ob.top));
  const low = Math.max(T, fixtureNow().RH) + Math.max(st.clear_z, 2);
  st.travel_z = Math.max(low, Math.floor((Number.isFinite(room) ? room : ROOM_ASSUMED) * 10 + 1e-6) / 10);
  if (room < low - 1e-6) {
    errors.push(`at the top of the travel the bit is only ${fixed(room, 2)} mm over the zero (the dry-run lift taken off), and this sheet takes ${fmtG(low)}: ` +
      'a shorter stick-out leaves more');
  }
  if (st.travel_z + st.stickout < top + st.clear_z) {
    errors.push(`travel at the top, Z${fmtG(st.travel_z)}: the collet nut would not pass ${fmtG(st.clear_z)} mm over the fixture's ` +
      `highest top ${fixed(top, 1)}: a longer stick-out (stickout) raises it`);
  }
  if (nutBottom < T - 1e-9) {                       // the nut is wider than the bit's path: in the foam it would meet the pocket's edge
    errors.push(`at full depth the collet nut's bottom would be at Z${fmtG(nutBottom)}, below the top of the foam at Z${fmtG(T)}: ` +
      `the stick-out (stickout) must be at least ${fmtG(Math.ceil((T + st.overcut) * 100 - 1e-6) / 100)} mm`);
  }
  if (seatFits(st)) {                               // the bit goes down to Z0 at the zero corner, all clamps in their places
    const seat = [fixtureNow().ZF_AT, fixtureNow().ZF_AT], line = [seat, seat];
    const hits = conflicts(line, T, st, st.stickout, st.stickout + st.body_z, absent, null, reach);
    if (hits.length) {
      errors.push('at Z0 in the zero corner the head meets ' +
        hitsWhy(line, hits, st, st.stickout, st.stickout + st.body_z).map(([h, w]) => `${h.name} (${w})`).join(', ') +
        ': a longer stick-out (stickout) lifts the spindle over it');
    }
  }
  for (const p of pockets) {
    const line = p.path;
    const hits = conflicts(line, T, st, nutBottom, bodyBottom, absent, null, reach);
    p.hits_first = hits;
    p.clamps = sorted(new Set(hits.filter(h => h.kind === 'clamp').map(h => h.name.replace(/( grip)? bolt$/, ''))));
    p.park = {};
    for (const nm of p.clamps) {
      const [rail, s_] = nm.split('@');
      const d = parkDirection(rail, parseFloat(s_), T, absent, clampKind(st));
      if (d === null) {
        errors.push(`pocket ${p.idx}: clamp ${nm} is in the way and cannot be swung clear of a cam or another clamp`);
      } else {
        p.park[nm] = d;
      }
    }
    const hits2 = conflicts(line, T, st, nutBottom, bodyBottom, absent, p.park, reach);
    if (hits2.length) {
      errors.push(`pocket ${p.idx}: the cutter still meets ` +
        hitsWhy(line, hits2, st, nutBottom, bodyBottom).map(([h, w]) => `${h.name} (${w})`).join(', ') +
        (p.clamps.length ? ' with the clamps parked' : '') +
        ': a longer stick-out (stickout) raises the nut and body over it');
    }
  }
  let routes = null, tall = false;
  if (!errors.length) {
    const standing = parked => obstacles(T, absent, parked, clampKind(st), reach);
    tall = standing({}).some(ob => ob.top + (ob.kind === 'cam' ? CAM_SCREW_HEAD_H : 0) + st.clear_z > st.travel_z);
    const held = pockets.filter(p => p.clamps.length).map(p => p.idx);
    if (tall && held.length) {
      errors.push(`travel around the clamps: pocket ${held.join(', ')} needs a clamp out of the way, and the head cannot lift over ` +
        'the clamps for a stop: use a longer stick-out (stickout) if it is the nut or the body that meets the clamp, or a shorter one, which leaves more room to lift');
    }
    // round every clamp, bolt and cam, however high the bit is; the clamps a pocket's stop moves stand where the stop puts them
    const gap = Math.max(st.clear, ROUTE_GAP);
    const seat = [fixtureNow().ZF_AT, fixtureNow().ZF_AT], at = [seat, ...pockets.map(p => p.path[0]), seat];
    routes = at.slice(1).map((b, k) => routeWide(at[k], b, standing(pockets[k]?.park ?? {}).map(ob => ob.shape), r, st.clear));
    routes.forEach((way, k) => {
      const end = i => i === 0 || i === at.length - 1 ? 'the zero corner' : `pocket ${pockets[i - 1].idx}`;
      if (!way) errors.push(`travel around the clamps: no way from ${end(k)} to ${end(k + 1)} that keeps the bit ${fmtG(gap)} mm clear (the setting clear, at least ${fmtG(ROUTE_GAP)})`);
    });
  }
  if (errors.length) throw new PlanError(`sheet ${letter}: ` + errors.join('; '));
  return {letter, layer, T, dxf: name, pockets, st, absent: [...absent], reach, routes, tall, nominal: !Number.isFinite(room)};
}
