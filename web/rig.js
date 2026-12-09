// @ts-check
// Where the rig's parts are drawn: which view mesh (web/rig/*.stl, written by build_cnc_foam_fixture.py) goes where,
// from fixture.json. Pure ES module, no DOM, no three: the page loads the files and applies `at` and `rz`.
//
//   rigParts(fx, T, {absent, parked})   every part for a sheet T thick, in work coordinates
//   clampKey(T)                                     which clamp mesh a sheet takes
//
// A part is {name, kind, colour, at: [x, y, z], rz} plus `file` (a mesh: rotate by rz radians about Z, then move to
// `at`) or `cylinder: {d, h}` (a bolt or screw head standing on `at`). Printed parts are ORANGE, bolts and screws GREY.
// The fence's countersunk screws are not listed: fixture.json does not carry their positions.
import {setFixture, railPoint, railDir, clampHeights, clampName, BOLT_HEAD_D, BOLT_HEAD_H} from './fixture.js';

export const ORANGE = '#e8742a', GREY = '#8a8f95';
// the cams' #8 pan-head pivot screws (assumed, not measured)
export const CAM_SCREW_HEAD_D = 8.2, CAM_SCREW_HEAD_H = 3.0;

/** Sheet thickness each clamp mesh is built for (the builder's SHEETS). */
export const CLAMP_SHEETS = {quarter: 6.35, half: 12.7};

export const RIG_FILES = {
  fence: 'rig/fence.stl',
  clamp_quarter: 'rig/clamp_quarter.stl',
  clamp_half: 'rig/clamp_half.stl',
  cam: 'rig/cam.stl',
};

/**
 * @param {number} T sheet thickness, mm
 * @returns {'quarter' | 'half'}
 */
export function clampKey(T) {
  for (const key of /** @type {const} */ (['quarter', 'half'])) if (Math.abs(T - CLAMP_SHEETS[key]) < 0.01) return key;
  throw new Error(`no clamp mesh for a ${T} mm sheet`);
}

/**
 * @param {Record<string, any>} fixture the parsed fixture.json (installed with setFixture)
 * @param {number} T sheet thickness, mm
 * @param {{absent?: string[], parked?: Record<string, number>}} [opts] absent and parked as in fixture.js obstacles().
 *   The zero seat is part of fence.stl: always drawn.
 */
export function rigParts(fixture, T, {absent = [], parked = {}} = {}) {
  const F = setFixture(fixture);
  const clampFile = RIG_FILES[`clamp_${clampKey(T)}`];
  const [barTop] = clampHeights(T);
  const out = [{name: 'fence', kind: 'fence', colour: ORANGE, file: RIG_FILES.fence, at: [0, 0, 0], rz: 0}];
  for (const [rail, s] of F.CLAMPS) {
    const name = clampName(rail, s);
    if (absent.includes(name)) continue;
    const [x, y] = railPoint(rail, s, F.CLAMP_SET);
    const swing = parked[name] ?? 0;
    // the mesh's +x is its toe: into the pocket when square, along the rail when parked (fixture.js clampShape)
    const [ux, uy] = !swing ? railDir(rail) : (rail === 'front' || rail === 'back') ? [swing, 0] : [0, swing];
    const [sx, sy] = railDir(rail);
    // a parked clamp is a quarter turn from rzSquare: swing it that way, not through the difference of the two angles
    out.push({name, kind: 'clamp', colour: ORANGE, file: clampFile, at: [x, y, F.RH], rz: Math.atan2(uy, ux),
      rzSquare: Math.atan2(sy, sx), parked: swing});
    out.push({name: `${name} bolt`, kind: 'bolt', colour: GREY, cylinder: {d: BOLT_HEAD_D, h: BOLT_HEAD_H},
      at: [x, y, barTop], rz: 0});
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
