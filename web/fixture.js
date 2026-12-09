// The fixture's geometry for the browser foam CNC app: rail points, clamp bars, bolt heads, cam sweeps, park.
// Pure ES module, no DOM; runs in node, deno and the page. (rail_point ... obstacles).
//
// The constants come from fixture.json (written from the builder script; its builder_sha256 is the
// staleness guard, checked by the caller). The caller parses it and passes it to setFixture(json) once. Shapes are rings: arrays of [x, y], the closing point not repeated (geom.js).
//
//   railPoint, railDir, clampHeights, clampShape, parkWords, parkDirection, obstacles
//   BOLT_HEAD_D, BOLT_HEAD_H        M5 socket head, 8.5 x 5.0 mm (from ISO 4762, not measured)
import {circlePolygon, pathToShapeDistance, pointInRing} from './geom.js';

export const BOLT_HEAD_D = 8.5, BOLT_HEAD_H = 5.0;

let FX = null;

/** Installs the fixture constants (the parsed fixture.json) every function below reads. Returns them. */
export function setFixture(fx) {
  for (const k of ['PX', 'PY', 'CLAMP_SET', 'CLAMP_W', 'BACK', 'TOE', 'SQUEEZE', 'RH', 'NOSE_MIN', 'BAR_T', 'CAM_D',
    'CAM_LEVER', 'CAM_COL_H', 'CAM_PLATE_T']) {
    if (typeof fx?.[k] !== 'number') throw new Error(`fixture constant ${k} missing`);
  }
  if (!Array.isArray(fx.CLAMPS) || !Array.isArray(fx.CAMS)) throw new Error('fixture CLAMPS or CAMS missing');
  FX = fx;
  return FX;
}

const fx = () => { if (!FX) throw new Error('fixture not set: call setFixture(json) first'); return FX; };

/** `%g` of the station, as the station name `${rail}@${s:g}` is written: 15 -> "15", 341.5 -> "341.5". */
export const clampName = (rail, s) => `${rail}@${+s.toPrecision(6)}`;

export function railPoint(rail, s, inset) {
  const {PX, PY} = fx();
  const p = {front: [s, -inset], back: [s, PY + inset], left: [-inset, s], right: [PX + inset, s]}[rail];
  if (!p) throw new Error(`unknown rail ${rail}`);
  return p;
}

export function railDir(rail) {
  const d = {front: [0, 1], back: [0, -1], left: [1, 0], right: [-1, 0]}[rail];
  if (!d) throw new Error(`unknown rail ${rail}`);
  return d;
}

/** Bar top and bolt-head top above Z0 for a clamp on a sheet T thick (the builder's clamp()). */
export function clampHeights(T) {
  const F = fx();
  const noseBot = T - F.SQUEEZE - F.RH;
  const barBot = Math.max(0.0, noseBot + F.NOSE_MIN);
  const barTop = F.RH + barBot + F.BAR_T;
  return [barTop, barTop + BOLT_HEAD_H];
}

/** shapely box(x0, y0, x1, y1) exterior without the repeated end point: (x1,y0) (x1,y1) (x0,y1) (x0,y0). */
const sbox = (x0, y0, x1, y1) => [[x1, y0], [x1, y1], [x0, y1], [x0, y0]];

/**
 * Plan footprint of a clamp bar: square to its rail (parked = 0), or swung about its bolt to lie along the rail with
 * the toe toward +X / +Y (parked = +1) or -X / -Y (parked = -1).
 */
export function clampShape(rail, s, parked = 0) {
  const F = fx();
  const [cx, cy] = railPoint(rail, s, F.CLAMP_SET);
  let [ux, uy] = railDir(rail);
  const lo = -F.BACK, hi = F.CLAMP_SET + F.TOE;                  // along the clamp's own axis
  const w = F.CLAMP_W / 2;
  if (parked) [ux, uy] = (rail === 'front' || rail === 'back') ? [parked, 0] : [0, parked];
  if (ux) return sbox(cx + Math.min(ux * lo, ux * hi), cy - w, cx + Math.max(ux * lo, ux * hi), cy + w);
  return sbox(cx - w, cy + Math.min(uy * lo, uy * hi), cx + w, cy + Math.max(uy * lo, uy * hi));
}

export function parkWords(rail, d) {
  if (rail === 'front' || rail === 'back') return d > 0 ? 'toe toward +X (right)' : 'toe toward -X (left)';
  return d > 0 ? 'toe toward +Y (back)' : 'toe toward -Y (front)';
}

/** Distance between two filled polygons: 0 when they touch, cross or one holds the other (shapely a.distance(b)). */
export function shapeDistance(a, b) {
  const d = pathToShapeDistance(a, b, true);
  if (d === 0) return 0;
  return pointInRing(b[0], a) ? 0 : d;
}

/**
 * Everything on the fixture above the foam, for a sheet T thick. absent: clamp names ('front@111') not fitted;
 * parked: {clamp name: +1 | -1}, the clamps swung along their rails and which way. Each is
 * {name, shape, top, kind, rail, s}; bolt heads and cam sweeps are the 128-gons (circlePolygon, quad_segs 32).
 */
export function obstacles(T, absent = [], parked = {}) {
  const F = fx();
  const [barTop, headTop] = clampHeights(T);
  const out = [];
  for (const [rail, s] of F.CLAMPS) {
    const name = clampName(rail, s);
    if (absent.includes(name)) continue;
    out.push({name, shape: clampShape(rail, s, parked[name] ?? 0), top: barTop, kind: 'clamp', rail, s});
    const [bx, by] = railPoint(rail, s, F.CLAMP_SET);
    out.push({name: name + ' bolt', shape: circlePolygon(bx, by, BOLT_HEAD_D / 2, 32), top: headTop, kind: 'clamp',
      rail, s});
  }
  for (const [rail, s] of F.CAMS) {
    const [x, y] = railPoint(rail, s, F.CAM_D);
    out.push({name: `cam ${rail}@${+s.toPrecision(6)}`, shape: circlePolygon(x, y, F.CAM_LEVER + 3.0, 32),
      top: F.CAM_COL_H + F.CAM_PLATE_T, kind: 'cam', rail: null, s: null});
  }
  return out;
}

/**
 * The swing that leaves the parked bar clear of every cam's lever circle and of the other clamps' bars (swing it away from any
 * cam). +1 or -1; null when neither way is clear.
 */
export function parkDirection(rail, s, T, absent = []) {
  const me = clampName(rail, s);
  for (const d of [+1, -1]) {
    const bar = clampShape(rail, s, d);
    let ok = true;
    for (const ob of obstacles(T, absent)) {
      if (ob.kind === 'cam' && shapeDistance(bar, ob.shape) < 1.0) ok = false;
      if (ob.kind === 'clamp' && !ob.name.includes(' bolt') && ob.name !== me && shapeDistance(bar, ob.shape) < 1.0) ok = false;
    }
    if (ok) return d;
  }
  return null;
}
