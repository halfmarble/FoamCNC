// The fixture's geometry for the browser foam CNC app: rail points, clamp bars, bolt heads, cam sweeps, park.
// Pure ES module, no DOM; runs in node, deno and the page. (rail_point ... obstacles).
//
// The constants come from fixture.json (written from the builder script; its builder_sha256 is the
// staleness guard, checked by the caller). The caller parses it and passes it to setFixture(json) once. Shapes are rings: arrays of [x, y], the closing point not repeated (geom.js).
//
//   railPoint, railDir, clampHeights, clampTop, gripBolt, shoesOn, clampShape, tipReach, parkWords, parkDirection, obstacles
//   Shoes: with the `shoes` setting, the 1/4 in sheets are held by 1/2 in clamps each wearing a slip-on shoe (a pad
//   SHOE_PAD thick under the toe, a sleeve round it); heights, footprints and obstacles then follow that hardware.
//   Tip-bolt clamps: with the `tipbolt` setting every station has a clamp, its bar leaning back a few degrees, whose heel stands on the spoilboard outside
//   the fence; a grip bolt in its tip presses the sheet, through a ball on a 1/4 in sheet and a loose pad on a 1/2 in one.
//   It is "parked" by taking it off, fence bolt and all: nothing of it is left on the fixture.
//   Its slot lets it slide: `reach` ({clamp name: mm}, tipReach) is how far each tip stands past its rail's inner face; a
//   clamp not named in it stands at TIP_TOE.
//   Below, `shoes` is the kind of clamp, clampKind(settings): false, true (shoes) or 'tipbolt'; `on` is hardware(T, kind).
//   BOLT_HEAD_D, BOLT_HEAD_H        M5 socket head, 8.5 x 5.0 mm (from ISO 4762, not measured)
import {circlePolygon, pathToShapeDistance, pointInRing} from './geom.js';

export const BOLT_HEAD_D = 8.5, BOLT_HEAD_H = 5.0;
// a tip-bolt clamp's back end (the builder's TIP_HEEL, TIP_HEEL_WALL and half of BOLT_HOLE): the heel, and the heel to the last
// place of the fence bolt's axis in the slot
const TIP_HEEL = 8.0, TIP_SLOT_END = 8.0 + 3.0 + 5.5 / 2;
const TIP_GAP = 3.0;      // least gap from a slid-in clamp to a pocket or a cam's lever, plan view: it is set by hand, to 1 mm

let FX = null;

/** Installs the fixture constants (the parsed fixture.json) every function below reads. Returns them. */
export function setFixture(fx) {
  for (const k of ['PX', 'PY', 'CLAMP_SET', 'CLAMP_W', 'BACK', 'TOE', 'SQUEEZE', 'RH', 'NOSE_MIN', 'BAR_T', 'CAM_D',
    'CAM_LEVER', 'CAM_COL_H', 'CAM_PLATE_T', 'SHOE_PAD', 'SHOE_CLR', 'SHOE_WALL', 'SHOE_CAP', 'SHOE_TOP', 'TIP_TOE',
    'TIP_BAR_Z', 'TIP_GRIP_AT', 'TIP_FENCE_BOLT', 'BALL_PROUD']) {
    if (typeof fx?.[k] !== 'number') throw new Error(`fixture constant ${k} missing`);
  }
  if (!Array.isArray(fx.CLAMPS) || !Array.isArray(fx.CAMS)) throw new Error('fixture CLAMPS or CAMS missing');
  for (const k of ['TIP_LEN', 'TIP_LEAN', 'TIP_GRIP_BOLTS', 'TIP_GRIP_SEAT', 'TIP_GRIP_TOP', 'TIP_PAST']) if (!fx[k]) throw new Error(`fixture ${k} missing`);
  FX = fx;
  return FX;
}

/** The installed constants. */
export const fixtureNow = () => fx();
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

/** True when shoes are fitted for a sheet T thick: the setting is on and the sheet is a 1/4 in one. */
export const shoesOn = (T, shoes) => shoes === true && T < 9;

/** The kind of clamp the settings name: 'tipbolt' (it wins over shoes), true (shoes) or false. */
export const clampKind = st => st?.tipbolt ? 'tipbolt' : Boolean(st?.shoes);

/** What is fitted for a sheet T thick: 'tipbolt', true (shoes) or false. */
export const hardware = (T, kind) => kind === 'tipbolt' ? kind : shoesOn(T, kind);

/** The tip-bolt constants listed per sheet (TIP_GRIP_BOLTS, ...): 0 for a 1/4 in sheet, 1 for a 1/2 in one. */
const sheetI = T => T < 9 ? 0 : 1;

/** True when a tip-bolt clamp presses a sheet T thick through the loose pad, not the ball. */
export const loosePad = T => sheetI(T) === 1;

/** The clamps in words, with their bolts, for a sheet T thick. */
export function clampWords(T, kind) {
  if (kind !== 'tipbolt') {
    return shoesOn(T, kind) ? '1/2 in (M5x18, each wearing its slip-on shoe)' : T < 9 ? '1/4 in (M5x12)' : '1/2 in (M5x18)';
  }
  const {TIP_LEN, TIP_FENCE_BOLT, TIP_GRIP_BOLTS} = fx(), i = sheetI(T);
  return `tip-bolt (${TIP_LEN.front} mm front and back, ${TIP_LEN.left} mm left and right; fence bolts M5x${TIP_FENCE_BOLT}, ` +
    `grip bolts M5x${TIP_GRIP_BOLTS[i]} with ${loosePad(T) ? 'the loose pad' : 'the ball'})`;
}

/** A tip-bolt clamp's grip bolt on a sheet T thick: its axis past the rail's inner face (the tip at `toe`), and its head's
 *  underside, bolt upright, and top: the bolt leans with the bar, which lifts the head's edge. */
export function gripBolt(T, toe = fx().TIP_TOE) {
  const F = fx(), seat = F.TIP_GRIP_SEAT[sheetI(T)];
  return {reach: toe - F.TIP_GRIP_AT, seat, top: F.TIP_GRIP_TOP[sheetI(T)]};
}

/**
 * Bar top and bolt-head top above Z0 for a clamp on a sheet T thick (the builder's clamp()). on: shoes fitted
 * (shoesOn), so the clamp is the one built for a sheet SHOE_PAD thicker. 'tipbolt': the fence bolt's head; the grip
 * bolt's is gripBolt()'s.
 */
export function clampHeights(T, on = false) {
  const F = fx();
  if (on === 'tipbolt') return [F.TIP_BAR_Z + F.BAR_T, F.TIP_BAR_Z + F.BAR_T + BOLT_HEAD_H];
  const noseBot = (on ? T + F.SHOE_PAD : T) - F.SQUEEZE - F.RH;
  const barBot = Math.max(0.0, noseBot + F.NOSE_MIN);
  const barTop = F.RH + barBot + F.BAR_T;
  return [barTop, barTop + BOLT_HEAD_H];
}

/** Top of the clamp bar above Z0, or with shoes fitted the top of the shoe's sleeve over it. A tip-bolt clamp leans back, its tip up. */
export function clampTop(T, on = false) {
  const F = fx();
  if (on === 'tipbolt') return F.TIP_BAR_Z + F.BAR_T + F.TIP_GRIP_AT * Math.sin(Math.max(...Object.values(F.TIP_LEAN)) * Math.PI / 180);
  return clampHeights(T, on)[0] + (on === true ? F.SHOE_CLR + F.SHOE_TOP : 0);
}

/** shapely box(x0, y0, x1, y1) exterior without the repeated end point: (x1,y0) (x1,y1) (x0,y1) (x0,y0). */
const sbox = (x0, y0, x1, y1) => [[x1, y0], [x1, y1], [x0, y1], [x0, y0]];

/**
 * Plan footprint of a clamp bar: square to its rail (parked = 0), or swung about its bolt to lie along the rail with
 * the toe toward +X / +Y (parked = +1) or -X / -Y (parked = -1). on: shoes fitted; the whole bar is taken as wide as
 * the shoe and as long as its end wall reaches (a little more than the shoe covers, on the safe side). on 'tipbolt': T is
 * needed (on a 1/4 in sheet the bar is taken as long as the ball reaches), toe is the tip's reach past the rail's inner face,
 * and parked says nothing: it is taken off.
 */
export function clampShape(rail, s, parked = 0, on = false, T = 0, toe = fx().TIP_TOE) {
  const F = fx();
  const [cx, cy] = railPoint(rail, s, F.CLAMP_SET);
  let [ux, uy] = railDir(rail);
  const shoe = on === true;
  let lo = -F.BACK, hi = F.CLAMP_SET + F.TOE + (shoe ? F.SHOE_CAP : 0);     // along the clamp's own axis
  const w = F.CLAMP_W / 2 + (shoe ? F.SHOE_CLR + F.SHOE_WALL : 0);
  if (on === 'tipbolt') {
    const a = F.TIP_LEAN[rail] * Math.PI / 180, L = F.TIP_LEN[rail];
    lo = F.CLAMP_SET + toe - L - F.BAR_T * Math.sin(a) + (L - F.TIP_GRIP_AT) * (1 - Math.cos(a));       // the leaned bar's top back edge
    hi = F.CLAMP_SET + toe + F.TIP_PAST[sheetI(T)];
  } else if (parked) [ux, uy] = (rail === 'front' || rail === 'back') ? [parked, 0] : [0, parked];
  if (ux) return sbox(cx + Math.min(ux * lo, ux * hi), cy - w, cx + Math.max(ux * lo, ux * hi), cy + w);
  return sbox(cx - w, cy + Math.min(uy * lo, uy * hi), cx + w, cy + Math.max(uy * lo, uy * hi));
}

/** How far a tip-bolt clamp slid in by `toe` stands out past the middle of its fence bolt, mm: a ruler's check of the scale. */
export function tailOut(name, toe, T) {
  const [rail, s] = name.split('@'), k = rail === 'front' || rail === 'back' ? 1 : 0;
  const bolt = railPoint(rail, parseFloat(s), fx().CLAMP_SET)[k];
  return Math.max(...clampShape(rail, parseFloat(s), 0, 'tipbolt', T, toe).map(p => (p[k] - bolt) * (rail === 'front' || rail === 'left' ? -1 : 1)));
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

/** The furthest a tip-bolt clamp's slot lets its tip be slid in past the rail's inner face, mm: past the reach a plan ever asks for. */
export function tipEnd(rail) { return fx().TIP_LEN[rail] - TIP_SLOT_END - fx().CLAMP_SET; }

/**
 * How far each tip-bolt clamp is slid in for a sheet T thick with these pocket outlines, {clamp name: whole mm past the rail's
 * inner face}: as far as its slot, its heel (outside the fence) and `most` allow with TIP_GAP to every pocket and cam lever, and
 * never less than TIP_TOE. Nearer the pockets the foam is held better, but the further in, the less of the fence bolt's pull
 * reaches the tip and the more the bar bends: `most` is that limit.
 */
export function tipReach(outlines, T, most) {
  const F = fx(), out = {}, cams = obstacles(T, [], {}, 'tipbolt').filter(ob => ob.kind === 'cam').map(ob => ob.shape);
  for (const [rail, s] of F.CLAMPS) {
    const L = F.TIP_LEN[rail], end = Math.min(most, tipEnd(rail), L - TIP_HEEL - F.RW - 0.5);
    let toe = F.TIP_TOE;
    for (let t = toe + 1; t <= end; t++) {
      const bar = clampShape(rail, s, 0, 'tipbolt', T, t);
      if ([...outlines, ...cams].some(o => shapeDistance(bar, o) < TIP_GAP)) break;
      toe = t;
    }
    out[clampName(rail, s)] = toe;
  }
  return out;
}

/**
 * Everything on the fixture above the foam, for a sheet T thick. absent: clamp names ('front@111') not fitted;
 * parked: {clamp name: +1 | -1}, the clamps swung along their rails and which way; shoes: the `shoes` setting (shoesOn
 * decides whether it applies to T; the bar's top is then the shoe's). A parked tip-bolt clamp is off the fixture; one in
 * place has two bolt heads, "front@15 bolt" (the fence bolt) and "front@15 grip bolt". Each is
 * {name, shape, top, kind, rail, s}; bolt heads and cam sweeps are the 128-gons (circlePolygon, quad_segs 32). reach: tipReach().
 */
export function obstacles(T, absent = [], parked = {}, shoes = false, reach = {}) {
  const F = fx();
  const on = hardware(T, shoes);
  const out = [];
  for (const [rail, s] of F.CLAMPS) {
    const name = clampName(rail, s);
    if (absent.includes(name) || (on === 'tipbolt' && parked[name])) continue;
    const [, headTop] = clampHeights(T, on);
    out.push({name, shape: clampShape(rail, s, parked[name] ?? 0, on, T, reach[name]), top: clampTop(T, on), kind: 'clamp', rail, s});
    const [bx, by] = railPoint(rail, s, F.CLAMP_SET);
    out.push({name: name + ' bolt', shape: circlePolygon(bx, by, BOLT_HEAD_D / 2, 32), top: headTop, kind: 'clamp',
      rail, s});
    if (on === 'tipbolt') {
      const g = gripBolt(T, reach[name]), [gx, gy] = railPoint(rail, s, -g.reach);
      out.push({name: name + ' grip bolt', shape: circlePolygon(gx, gy, BOLT_HEAD_D / 2, 32), top: g.top, kind: 'clamp', rail, s});
    }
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
 * cam). +1 or -1; null when neither way is clear. A tip-bolt clamp is taken off, which is always clear: +1.
 */
export function parkDirection(rail, s, T, absent = [], shoes = false) {
  if (hardware(T, shoes) === 'tipbolt') return +1;
  const me = clampName(rail, s);
  for (const d of [+1, -1]) {
    const bar = clampShape(rail, s, d, hardware(T, shoes), T);
    let ok = true;
    for (const ob of obstacles(T, absent, {}, shoes)) {
      if (ob.kind === 'cam' && shapeDistance(bar, ob.shape) < 1.0) ok = false;
      if (ob.kind === 'clamp' && !ob.name.includes(' bolt') && ob.name !== me && shapeDistance(bar, ob.shape) < 1.0) ok = false;
    }
    if (ok) return d;
  }
  return null;
}
