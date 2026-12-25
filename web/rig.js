// @ts-check
// Where the rig's parts are drawn: which view mesh (web/rig/*.stl, written by build_cnc_foam_fixture.py) goes where,
// from fixture.json. Pure ES module, no DOM, no three: the page loads the files and applies `at` and `rz`.
//
//   rigParts(fx, T, {absent, parked})   every part for a sheet T thick, in work coordinates
//   clampKey(T, shoes)                              which clamp mesh a sheet takes
//
// A part is {name, kind, colour, at: [x, y, z], rz} plus `file` (a mesh: rotate by rz radians about Z, then move to
// `at`) or `cylinder: {d, h}` (a bolt or screw head standing on `at`). A tip-bolt clamp, in its place or taken off, also has
// `tag: {text, at}`: its reach, the number to slide it to (TIP_TOE, its least, before a sheet is planned), and the point over its fence bolt's place to show it at.
// Printed parts are ORANGE, bolts and screws GREY.
// The fence's countersunk screws are not listed: fixture.json does not carry their positions.
import {setFixture, railPoint, railDir, clampHeights, clampName, shoesOn, hardware, gripBolt, fixtureNow, BOLT_HEAD_D, BOLT_HEAD_H} from './fixture.js';

export const ORANGE = '#e8742a', GREY = '#8a8f95';
// the cams' #8 pan-head pivot screws (assumed, not measured)
export const CAM_SCREW_HEAD_D = 8.2, CAM_SCREW_HEAD_H = 3.0;

/** A tip-bolt clamp taken off is drawn this far back from its place, its tip clear outside the rail, so a stop can light it. */
export const OFF_BACK = 40;

/** How far over a clamp its reach is shown: clear of the fence bolt's head. */
export const TAG_UP = 16;

/** Sheet thickness each clamp mesh is built for (the builder's SHEETS). */
export const CLAMP_SHEETS = {quarter: 6.35, half: 12.7};

export const RIG_FILES = {
  fence: 'rig/fence.stl',
  clamp_quarter: 'rig/clamp_quarter.stl',
  clamp_half: 'rig/clamp_half.stl',
  clamp_half_shoe: 'rig/clamp_half_shoe.stl',
  clamp_tipbolt_100_quarter: 'rig/clamp_tipbolt_100_quarter.stl',
  clamp_tipbolt_100_half: 'rig/clamp_tipbolt_100_half.stl',
  clamp_tipbolt_40_quarter: 'rig/clamp_tipbolt_40_quarter.stl',
  clamp_tipbolt_40_half: 'rig/clamp_tipbolt_40_half.stl',
  cam: 'rig/cam.stl',
};

/**
 * @param {number} T sheet thickness, mm
 * @param {boolean | string} [shoes] fixture.js clampKind(): 'tipbolt', or the `shoes` setting: a 1/4 in sheet then takes the half clamp wearing its shoe
 * @param {string} [rail] the station's rail: a tip-bolt clamp's length follows it
 * @returns {string} the RIG_FILES key without its "clamp_"
 */
export function clampKey(T, shoes = false, rail = 'front') {
  if (shoes === 'tipbolt') return `tipbolt_${fixtureNow().TIP_LEN[rail]}_${clampKey(T)}`;
  if (shoesOn(T, shoes)) return 'half_shoe';
  for (const key of /** @type {const} */ (['quarter', 'half'])) if (Math.abs(T - CLAMP_SHEETS[key]) < 0.01) return key;
  throw new Error(`no clamp mesh for a ${T} mm sheet`);
}

/** The leaned tip-bolt bar's top above Z0 over its fence bolt, the tip `toe` past the rail's inner face. */
function leanedTop(F, rail, toe) {
  const a = F.TIP_LEAN[rail] * Math.PI / 180;
  return F.TIP_BAR_Z + F.BAR_T / Math.cos(a) - (toe + F.CLAMP_SET - F.TIP_GRIP_AT) * Math.tan(a);
}

/**
 * @param {Record<string, any>} fixture the parsed fixture.json (installed with setFixture)
 * @param {number} T sheet thickness, mm
 * @param {{absent?: string[], parked?: Record<string, number>, shoes?: boolean | string, reach?: Record<string, number>}} [opts] as in
 *   fixture.js obstacles().
 *   The zero seat is part of fence.stl: always drawn.
 */
export function rigParts(fixture, T, {absent = [], parked = {}, shoes = false, reach = {}} = {}) {
  const F = setFixture(fixture);
  const on = hardware(T, shoes);
  const out = [{name: 'fence', kind: 'fence', colour: ORANGE, file: RIG_FILES.fence, at: [0, 0, 0], rz: 0}];
  for (const [rail, s] of F.CLAMPS) {
    const name = clampName(rail, s);
    if (absent.includes(name)) continue;
    const [x, y] = railPoint(rail, s, F.CLAMP_SET);
    const [barTop] = clampHeights(T, on);
    const tip = on === 'tipbolt', off = tip && Boolean(parked[name]);        // taken off, not swung: its fence bolt is out
    const swing = tip ? 0 : parked[name] ?? 0;
    // the mesh's +x is its toe: into the pocket when square, along the rail when parked (fixture.js clampShape)
    const [ux, uy] = !swing ? railDir(rail) : (rail === 'front' || rail === 'back') ? [swing, 0] : [0, swing];
    const [sx, sy] = railDir(rail);
    // a parked clamp is a quarter turn from rzSquare: swing it that way, not through the difference of the two angles
    const back = off ? OFF_BACK : tip ? F.TIP_TOE - (reach[name] ?? F.TIP_TOE) : 0;     // the mesh has its tip at TIP_TOE
    out.push({name, kind: 'clamp', colour: ORANGE, file: RIG_FILES[`clamp_${clampKey(T, on, rail)}`],
      at: [x - sx * back, y - sy * back, F.RH], rz: Math.atan2(uy, ux), rzSquare: Math.atan2(sy, sx), parked: off ? 1 : swing,
      ...(tip && {tag: {text: `${reach[name] ?? F.TIP_TOE} mm`, at: [x, y, leanedTop(F, rail, reach[name] ?? F.TIP_TOE) + TAG_UP]}})});
    if (tip) {
      const g = gripBolt(T), [gx, gy] = railPoint(rail, s, back - g.reach);
      out.push({name: `${name} grip bolt`, kind: 'bolt', colour: GREY, cylinder: {d: BOLT_HEAD_D, h: BOLT_HEAD_H},
        at: [gx, gy, g.seat], rz: 0});
    }
    if (!off) out.push({name: `${name} bolt`, kind: 'bolt', colour: GREY, cylinder: {d: BOLT_HEAD_D, h: BOLT_HEAD_H},
      at: [x, y, tip ? leanedTop(F, rail, reach[name] ?? F.TIP_TOE) : barTop], rz: 0});
  }
  for (const [rail, s] of F.CAMS) {
    const name = `cam ${clampName(rail, s)}`;
    const [x, y] = railPoint(rail, s, F.CAM_D);
    const [ux, uy] = railDir(rail);
    // the mesh's lever points to -x, so +x into the pocket draws it away from the blank
    out.push({name, kind: 'cam', colour: ORANGE, file: RIG_FILES.cam, at: [x, y, 0], rz: Math.atan2(uy, ux)});
    out.push({name: `${name} screw`, kind: 'screw', colour: GREY,
      cylinder: {d: CAM_SCREW_HEAD_D, h: CAM_SCREW_HEAD_H}, at: [x, y, F.CAM_COL_H + F.CAM_PLATE_T], rz: 0});
  }
  return out;
}
