// @ts-check
// A 400 x 380 x 55 mm travel desktop GRBL router (approximate shapes) as a list of simple solids, for the 3D view.
// Pure ES module, no DOM, no three.js (node, deno, page); machine3d.js only turns this into three.js objects.
// The sizes are approximate.
//
// Frame, mm: X and Y are GRBL machine coordinates (travel -$130..0 and -$131..0, see viewmodel.travelBox), +X to the
// operator's right, +Y to the back; Z is the height above the spoilboard top (Z0), as in the work frame. To draw it in
// work coordinates, move the whole machine by minus the machine X/Y of the work datum corner.
// Home is the X-min, Y-min corner, taken as front-left (HOME_FRONT_LEFT turns the machine half round).
// The bit tip's Z is taken to run 0..$132: the real range depends on the bit's length and where Z0 is set.
//
// A part is {name, group, shape, size, at, colour, source}: size is its bounding box [x, y, z] (a cylinder's two
// cross sizes are its diameter), at is the box's centre with the bit tip at [0, 0, 0] (groupOffsets moves it), colour
// is sRGB 0xRRGGBB. source: 'travel' = its length follows $13x (the margins are approximate), 'photo' = approximate,
// 'caliper' = measured with calipers (none yet). The bit, collet nut and spindle body take cam.js's settings, so for those three the
// drawing and the clearance checks agree: stickout = bit tip to the nut's bottom, body_z = the body's bottom above the
// nut's. The Z rods, plates and holder are wider than the body and are in no clearance check.
// On a Z move only the spindle and its holder ride; rods, screw, motor and end plates stay on
// the carriage, at heights chosen to clear the spindle over the whole Z travel (so they follow the settings and $132;
// they are approximate all the same, marked 'photo').
import {DEFAULTS} from './cam.js';
import {TRAVEL} from './job.js';

export const HOME_FRONT_LEFT = true;     // false: the home corner is physically back-right

/** @typedef {'base' | 'gantry' | 'carriage' | 'zslide'} Group */
/**
 * @typedef {{name: string, group: Group, shape: 'box' | 'cylX' | 'cylY' | 'cylZ' | 'text', size: number[],
 *   at: number[], colour: number, source: 'travel' | 'photo' | 'caliper', text?: string, turned?: boolean}} Part
 */

/** @type {readonly Group[]} */
export const GROUPS = Object.freeze(['base', 'gantry', 'carriage', 'zslide']);

const BLACK = 0x17171a, PLATE = 0x0d0d0e, STEEL = 0xb8babf, MDF = 0xc29e6e, HOLE = 0x59452b, WHITE = 0xf2f2f2;
const BEAM_Y = 70;                       // the beam's front face behind the bit's axis
const BODY_H = 101;                      // drawn height of the spindle body

/**
 * The machine's parts. travel: [$130, $131, $132]; settings: any of cam.js's bit_d, stickout, nut_d, body_d, body_z.
 * @param {{travel?: number[], settings?: Partial<typeof DEFAULTS>, homeFrontLeft?: boolean}} [opts]
 * @returns {Part[]}
 */
export function buildMachine({travel = TRAVEL, settings = {}, homeFrontLeft = HOME_FRONT_LEFT} = {}) {
  const st = {...DEFAULTS, ...settings};
  for (const k of /** @type {const} */ (['bit_d', 'stickout', 'nut_d', 'body_d', 'body_z'])) {
    if (!(st[k] > 0 && Number.isFinite(st[k]))) throw new Error(`machine setting ${k} must be a positive number`);
  }
  const [TX, TY, TZ] = travel;
  /** @type {Part[]} */
  const parts = [];
  /** @type {Group} */
  let group = 'base';
  const add = (name, shape, size, at, colour, source = 'photo', more = {}) =>
    parts.push({name, group, shape, size, at, colour, source: /** @type {Part['source']} */ (source), ...more});
  const box = (name, x0, y0, z0, x1, y1, z1, colour, source) =>
    add(name, 'box', [x1 - x0, y1 - y0, z1 - z0], [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2], colour, source);
  const cyl = (name, axis, at, d, len, colour) => {
    const size = [d, d, d];
    size['XYZ'.indexOf(axis)] = len;
    add(name, /** @type {Part['shape']} */ (`cyl${axis}`), size, at, colour);
  };

  // ---- base: spoilboard, frame, front plates, controller board ----
  const BX0 = -TX - 38, BX1 = 38, BY0 = -TY - 30, BY1 = 30, midX = -TX / 2;
  const REAR = BEAM_Y + 60;              // the rails' back end: the gantry's rear wheels reach BEAM_Y + 54
  box('mdf left', BX0, BY0, -17.5, midX - 0.6, BY1, 0, MDF, 'travel');
  box('mdf right', midX + 0.6, BY0, -17.5, BX1, BY1, 0, MDF, 'travel');
  for (let i = 0; i < 8; i++) {
    for (let j = 0; j < 7; j++) {
      const x = BX0 + 46 + i * 55, y = BY0 + 40 + j * 60;
      const underRig = x > BX0 + 22 && x < BX1 - 22 && y > BY0 + 98 && y < BY1 - 98;
      if (!underRig && x < BX1 && y < BY1) cyl(`hole ${i},${j}`, 'Z', [x, y, -0.1], 7, 0.3, HOLE);
    }
  }
  for (const [side, y] of /** @type {const} */ ([['front', BY0 - 4], ['back', REAR - 28]])) {
    box(`cross member ${side}`, BX0 - 20, y, -37.5, BX1 + 20, y + 20, -17.5, BLACK, 'travel');
    box(`cross member ${side} groove`, BX0 - 20, y - 0.3, -30.5, BX1 + 20, y + 0.1, -24.5, PLATE, 'travel');
  }
  for (const [side, x] of /** @type {const} */ ([['left', BX0 - 40], ['right', BX1 + 20]])) {
    box(`Y rail ${side}`, x, BY0 - 12, -37.5, x + 20, REAR, 2.5, BLACK, 'travel');
    box(`Y rail ${side} groove`, x - 0.3, BY0 - 12, -21, x + 20.3, REAR, -14, PLATE, 'travel');
  }
  // under the cross members, clear of the lower V-wheels that run under the rails
  for (const [i, x] of [BX0 - 6, BX1 + 6].entries()) {
    for (const [j, y] of [BY0 + 6, REAR - 18].entries()) cyl(`foot ${i},${j}`, 'Z', [x, y, -49.75], 24, 24.5, PLATE);
  }
  const FY = BY0 - 20;
  box('front plate', BX0 - 52, FY, -52, BX0 + 62, FY + 6, 24, PLATE);
  box('corner bracket', BX1 - 18, FY, -46, BX1 + 46, FY + 6, 24, PLATE);
  const label = (name, text, x, z, w, h) => add(name, 'text', [w, 0.4, h], [x, FY - 0.4, z], WHITE, 'photo', {text});
  for (const [text, x] of /** @type {const} */ ([['Home', BX0 + 8], ['E-stop', BX0 + 38]])) {
    label(`${text} label`, text, x, 12, 28, 8);
    cyl(`${text} button`, 'Y', [x, FY - 2, -2], 9, 5, BLACK);
  }
  for (const z of [8, -16, -40]) cyl(`front plate screw ${z}`, 'Y', [BX0 - 40, FY - 2, z], 11, 5, STEEL);
  for (const z of [10, -12, -34]) cyl(`corner bracket screw ${z}`, 'Y', [BX1 + 34, FY - 2, z], 11, 5, STEEL);
  box('controller board', midX - 88, REAR - 6, -20, midX + 52, REAR + 6, 42, PLATE);

  // ---- gantry (moves in Y) ----
  group = 'gantry';
  const GY = BEAM_Y;
  for (const side of /** @type {const} */ (['left', 'right'])) {
    const left = side === 'left';
    const x = left ? BX0 - 50 : BX1 + 44;
    box(`side plate ${side}`, x, GY - 18, -55, x + 6, GY + 62, 178, PLATE);
    // two V-wheels on the rail, one under it
    for (const [i, [y, z]] of [[GY, 14.5], [GY + 42, 14.5], [GY + 21, -49.5]].entries()) {
      cyl(`V-wheel ${side} ${i}`, 'X', [left ? x + 16 : x - 10, y, z], 24, 11, PLATE);
      cyl(`V-wheel axle ${side} ${i}`, 'X', [left ? x + 21 : x - 15, y, z], 7, 54, STEEL);
    }
    const mx = left ? x - 40 : x + 6;
    box(`Y motor ${side}`, mx, GY + 14, 38, mx + 40, GY + 56, 80, BLACK);
  }
  for (const [name, z] of /** @type {const} */ ([['lower', 82], ['upper', 122]])) {
    box(`beam ${name}`, BX0 - 44, GY, z, BX1 + 44, GY + 20, z + 39.4, BLACK, 'travel');
    box(`beam ${name} groove`, BX0 - 44, GY - 0.3, z + 16, BX1 + 44, GY + 0.1, z + 23, PLATE, 'travel');
  }

  // ---- carriage (moves in X, on the gantry) ----
  group = 'carriage';
  box('carriage plate', -55, GY - 14, 70, 55, GY - 6, 182, PLATE);
  for (const [i, [x, z]] of [[-38, 74], [38, 74], [-38, 170], [38, 170]].entries()) {
    cyl(`carriage wheel ${i}`, 'Y', [x, GY - 4, z], 24, 10, BLACK);
    cyl(`carriage screw ${i}`, 'Y', [x, GY - 17, z], 8, 7, STEEL);
  }

  const N = st.stickout;                 // the collet nut's bottom above the tip
  const B = N + st.body_z;               // the spindle body's bottom: nothing but nut and bit hangs below it

  // ---- Z frame (does not move in Z): end plates behind the spindle, under and over the holder's whole travel ----
  const LOW = B + 14;                    // the bottom plate's underside
  const HIGH = B + BODY_H + 14 + TZ;     // the top plate's underside: 4 mm over the shaft at the top of the travel
  const FRONT = st.body_d / 2 + 1;
  box('Z plate bottom', -44, FRONT, LOW, 44, GY - 14, LOW + 8, PLATE);
  box('Z plate top', -44, FRONT, HIGH, 44, GY - 14, HIGH + 8, PLATE);
  box('Z back plate', -33, GY - 22, LOW + 8, 33, GY - 14, HIGH, PLATE);   // narrow: the carriage screws show beside it
  for (const [side, x] of /** @type {const} */ ([['left', -30], ['right', 30]])) {
    cyl(`Z rod ${side}`, 'Z', [x, 34, (LOW + HIGH + 8) / 2], 10, HIGH + 8 - LOW, STEEL);
  }
  cyl('Z screw', 'Z', [0, 34, (LOW + 8 + HIGH) / 2], 8, HIGH - LOW - 8, STEEL);
  for (let k = 0; LOW + 8 + k * 2.4 < HIGH - 0.5; k++) {
    cyl(`Z screw thread ${k}`, 'Z', [0, 34, LOW + 8.5 + k * 2.4], 9.2, 0.9, STEEL);
  }
  box('Z motor', -21, 13, HIGH + 8, 21, 55, HIGH + 50, BLACK);

  // ---- Z slide (moves in Z, on the carriage): the spindle and its holder ----
  group = 'zslide';
  cyl('bit', 'Z', [0, 0, N / 2], st.bit_d, N, STEEL);
  cyl('collet nut', 'Z', [0, 0, N + st.body_z / 2], st.nut_d, st.body_z, BLACK);
  cyl('spindle body', 'Z', [0, 0, B + BODY_H / 2], st.body_d, BODY_H, STEEL);
  cyl('spindle shaft', 'Z', [0, 0, B + BODY_H + 5], 16, 10, STEEL);
  box('spindle holder', -42, -28, B + 32, 42, 28, B + 64, PLATE);
  box('spindle holder back', -34, 28, B + 28, 34, 40, B + 78, PLATE);

  if (!homeFrontLeft) {
    // half a turn: about the travel's centre on an axis the group stays put on, about the bit on one it follows
    for (const p of parts) {
      const ox = p.group === 'base' || p.group === 'gantry' ? -TX : 0, oy = p.group === 'base' ? -TY : 0;
      p.at = [ox - p.at[0], oy - p.at[1], p.at[2]];
      if (p.shape === 'text') p.turned = true;
    }
  }
  return parts;
}

/**
 * How far each group is moved from where buildMachine() put it, for the bit tip at [x, y, z] (header's frame).
 * @param {number[]} tip
 * @returns {Record<Group, number[]>}
 */
export function groupOffsets([x, y, z]) {
  if (![x, y, z].every(Number.isFinite)) throw new Error(`bit tip position is not three numbers: ${[x, y, z]}`);
  return {base: [0, 0, 0], gantry: [0, y, 0], carriage: [x, y, 0], zslide: [x, y, z]};
}

/**
 * Whether what moves, the bit aside, stands between the eye and the spoilboard's top: the shadow a moving part's bounding box
 * throws on that plane, with the eye as the lamp, meets the board. eye and tip in the header's frame.
 * @param {Part[]} parts buildMachine()'s
 * @param {number[]} tip
 * @param {number[]} eye
 */
export function hidesBoard(parts, tip, eye) {
  const mdf = parts.filter(p => p.name.startsWith('mdf ')), at = groupOffsets(tip);
  const low = k => Math.min(...mdf.map(p => p.at[k] - p.size[k] / 2)), high = k => Math.max(...mdf.map(p => p.at[k] + p.size[k] / 2));
  const z = high(2), board = [[low(0), low(1)], [high(0), high(1)], [low(0), high(1)], [high(0), low(1)]];
  return parts.some(p => {
    if (p.group === 'base' || p.name === 'bit') return false;
    const min = p.at.map((v, k) => v + at[p.group][k] - p.size[k] / 2), max = p.at.map((v, k) => v + at[p.group][k] + p.size[k] / 2);
    // only what is over the board's top and under the eye is on a line between them
    const z0 = Math.max(min[2], z), z1 = Math.min(max[2], eye[2] - 0.01);
    if (z0 > z1) return false;
    const shadow = (x, y, h) => [eye[0] + (x - eye[0]) * (eye[2] - z) / (eye[2] - h), eye[1] + (y - eye[1]) * (eye[2] - z) / (eye[2] - h)];
    const corners = [[min[0], min[1]], [max[0], min[1]], [max[0], max[1]], [min[0], max[1]]];
    const foot = corners.map(([x, y]) => shadow(x, y, z0)), head = corners.map(([x, y]) => shadow(x, y, z1)), all = [...foot, ...head];
    // two convex shapes are apart when some edge's normal parts them; the shadow's edges run along X, along Y, or from foot to head
    const normals = [[1, 0], [0, 1], ...foot.map(([x, y], k) => [y - head[k][1], head[k][0] - x])];
    return normals.every(([nx, ny]) => {
      const a = all.map(([x, y]) => x * nx + y * ny), b = board.map(([x, y]) => x * nx + y * ny);
      return Math.max(...a) >= Math.min(...b) && Math.max(...b) >= Math.min(...a);
    });
  });
}

export const SEE_THROUGH = 0.3;          // the opacity of what hides the board
const FADE_S = 0.25, HOLD_S = 1;         // seconds to fade, and to stay see-through once the board is free: a part at its edge would blink

/**
 * The opacity of what moves, dt seconds on, and for how long the board has been free.
 * @param {{opacity: number, free: number}} was
 * @param {boolean} hiding
 * @param {number} dt
 */
export function fade({opacity, free}, hiding, dt) {
  const now = hiding ? 0 : free + dt, step = dt / FADE_S * (1 - SEE_THROUGH);
  if (hiding) return {opacity: Math.max(SEE_THROUGH, opacity - step), free: now};
  return {opacity: now < HOLD_S ? opacity : Math.min(1, opacity + step), free: now};
}

/**
 * Camera presets: {photo, top}, each {position, target, fov (vertical, degrees), aspect (the one fov was taken at)}.
 * photo is the front three-quarter view; top looks straight down.
 */
export function cameraViews(travel = TRAVEL, homeFrontLeft = HOME_FRONT_LEFT) {
  const mid = [-travel[0] / 2, -travel[1] / 2, 0], turn = homeFrontLeft ? 1 : -1;
  const at = ([x, y, z]) => [mid[0] + turn * x, mid[1] + turn * y, z];
  return {
    photo: {position: at([-358, -1102, 560]), target: at([0, -7, 35]), fov: 24.5, aspect: 1.44},
    // 1 mm toward the front: a camera exactly overhead has no defined "up"
    top: {position: at([0, -1, 1600]), target: at([0, 0, 0]), fov: 30, aspect: 1.2},
  };
}
