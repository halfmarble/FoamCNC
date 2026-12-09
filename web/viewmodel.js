// What the 3D view draws, without three.js: the program cursor that cuts the height map as the machine moves, the
// fixture as solids, the stock's heights and colours, the toolpath by pass, the stop points and the travel box.
// Pure ES module, no DOM (node, deno, page); view3d.js only turns this into three.js objects.
// Frame: work coordinates, mm. X0 Y0 = the datum corner, Z0 = the spoilboard top.
import {walk} from './walk.js';
import {clampName, obstacles, railPoint} from './fixture.js';

export const ON_PATH = 0.05;     // follow(): a report this close to a move is on it
export const OFF_PATH = 0.5;     // follow(): a report farther than this from every move ahead moves nothing
export const WINDOW = 200;       // follow(): program lines looked ahead first (farther only below the stock top)
export const CAM_COL_R = 5.0;    // cam column radius, drawing only (not in fixture.json)

const same = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
const lerp = (a, b, u) => [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u];

/** The height the walk starts at: the program's highest Z word (its clearance height). */
function topZ(lines) {
  let z = -Infinity;
  for (const {pos} of walk(lines, [0, 0, -Infinity])) if (pos[2] > z) z = pos[2];
  return Number.isFinite(z) ? z : 0;
}

/**
 * [{line, kind, msg, pocket, pos}] for each `(@STOP kind: msg)` line; pos is where the machine stands there. A stop
 * before the program's first X/Y move has no known X/Y (the machine is wherever it was left): it is marked over that
 * first move's target, the pocket it comes before.
 */
export function stopPoints(lines) {
  const out = [], early = [];
  let placed = false;
  for (const {i, line, pos} of walk(lines, [0, 0, topZ(lines)])) {
    if (!placed && /^G[01]\b.*[XY]/.test(line)) {
      placed = true;
      for (const s of early) { s.pos[0] = pos[0]; s.pos[1] = pos[1]; }
    }
    const m = /^\(@STOP (\w+): (.*)\)$/.exec(line);
    if (m) {
      const n = /^pocket (\d+)/.exec(m[2]);
      out.push({line: i, kind: m[1], msg: m[2], pocket: n ? Number(n[1]) : null, pos: [...pos]});
      if (!placed) early.push(out[out.length - 1]);
    }
  }
  return out;
}

/** {clamp name: +1 | -1}: the clamps swung along their rails once the first `reached` stops have been reached. */
export function parkedAt(plan, stops, reached) {
  let parked = {};
  for (const s of stops.slice(0, reached)) {
    if (s.kind === 'park') parked = {...(plan.pockets[s.pocket - 1]?.park ?? {})};
    else if (s.kind === 'unpark') parked = {};
  }
  return parked;
}

/**
 * Where the cutter is along a program, cutting `map` (a HeightMap) up to there. It only moves forward.
 * advance(seconds) plays the program on its own timing (the dev harness).
 * follow(wpos) and holdAt(i) are for the app. follow() takes a reported work position: the first move ahead that the
 * report is on, else the nearest one within OFF_PATH, in the next WINDOW lines. "First", not "nearest": a closed pass
 * ends where it starts, and the nearest of the two could be the end, which would cut the whole loop at once.
 * A report that fits nothing there, and is not where the cursor stands, may mean the cursor has fallen far behind: the
 * rest of the program is searched, up to the next stop, for a report below the stock top and ON_PATH only. Above the
 * stock it is not trusted: the machine's real approach move can cross a later rapid.
 * So give follow() only reports of the running program (never a jog, or a lift after an abort): what it passes is cut.
 * Reports above the stock never catch it up, so when a job COMPLETES the caller runs advance(Infinity), never after
 * an abort or an alarm: what is left was not cut.
 * A position cannot say which hold the machine is in (two stops can stand on one point), so follow() never passes a
 * stop: the app calls holdAt(i) when its job is held at the i-th stop. The clamps drawn come from stopsReached.
 * `cutting` false moves the cursor and leaves the map alone (a dry run). `offset` [dx, dy] is added to every cut: where
 * the program really runs relative to the blank (a work zero set off the datum corner).
 */
export class ProgramCursor {
  constructor(lines, map, {cutting = true, offset = [0, 0]} = {}) {
    this.map = map;
    this.cutting = cutting;
    this.offset = offset;
    this.lineCount = lines.length;
    this.steps = [];                                             // the lines that move or take time
    const start = [0, 0, topZ(lines)];
    let prev = start;
    for (const {i, pos, t} of walk(lines, start)) {
      if (t > 0 || !same(pos, prev)) this.steps.push({line: i, a: prev, b: [...pos], t});
      prev = [...pos];
    }
    this.stops = stopPoints(lines);
    this.seconds = this.steps.reduce((s, m) => s + m.t, 0);
    this.k = 0;                                                  // the step being run
    this.u = 0;                                                  // the part of it done, 0..1
    this.elapsed = 0;
    this._nextStop = 0;
    this._start = start;
  }

  get done() { return this.k >= this.steps.length; }

  /** How many of `stops` have been reached. */
  get stopsReached() { return this._nextStop; }

  /**
   * The machine is held at stop i (0-based, in program order): cuts everything before it. i is the next stop, or the one
   * last reached (said again); any other index is refused (false).
   */
  holdAt(i) {
    const s = this.stops[i];
    if (!s || (i !== this._nextStop && i !== this._nextStop - 1)) return false;
    let j = this.k;
    while (j < this.steps.length && this.steps[j].line < s.line) j++;
    if (j > this.k) this._moveTo(j - 1, 1);
    this._nextStop = Math.max(this._nextStop, i + 1);
    return true;
  }

  /** The first line not yet finished (lineCount at the end). */
  get line() { return this.done ? this.lineCount : this.steps[this.k].line; }

  get position() {
    if (!this.steps.length) return [...this._start];
    if (this.done) return [...this.steps[this.steps.length - 1].b];
    const m = this.steps[this.k];
    return lerp(m.a, m.b, this.u);
  }

  /** Cuts from where the cursor is to part v of step j (never backwards). */
  _moveTo(j, v) {
    while (this.k < j || (this.k === j && this.u < v)) {
      const m = this.steps[this.k];
      const to = this.k < j ? 1 : v;
      if (this.cutting && !same(m.a, m.b)) this._stamp(lerp(m.a, m.b, this.u), lerp(m.a, m.b, to));
      this.elapsed += (to - this.u) * m.t;
      if (to >= 1) { this.k++; this.u = 0; } else this.u = to;
      if (this.done) break;
    }
  }

  _stamp(a, b) {
    const [dx, dy] = this.offset;
    this.map.stamp([a[0] + dx, a[1] + dy, a[2]], [b[0] + dx, b[1] + dy, b[2]]);
  }

  /** Runs `seconds` of program time. With pauseAtStops it halts at each stop and returns it; else returns null. */
  advance(seconds, {pauseAtStops = false} = {}) {
    let left = seconds;
    for (;;) {
      const s = this.stops[this._nextStop];
      if (s && (this.done || this.steps[this.k].line > s.line)) {
        this._nextStop++;
        if (pauseAtStops) return s;
        continue;
      }
      if (this.done || !(left > 0)) return null;
      const m = this.steps[this.k];
      const rest = (1 - this.u) * m.t;
      if (left >= rest) { left -= rest; this._moveTo(this.k, 1); }
      else { this._moveTo(this.k, this.u + left / m.t); left = 0; }
    }
  }

  /** Moves to a reported work position [x, y, z]. Returns false when it is neither on a move ahead nor where the cursor is. */
  follow(wpos) {
    if (this.done) return false;
    const stopLine = this.stops[this._nextStop]?.line ?? Infinity;
    const at = j => {                                            // closest point of step j still ahead: {j, v, d}
      const m = this.steps[j], lo = j === this.k ? this.u : 0;
      const d = [m.b[0] - m.a[0], m.b[1] - m.a[1], m.b[2] - m.a[2]];
      const l2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
      if (!(l2 > 0)) return null;
      let v = ((wpos[0] - m.a[0]) * d[0] + (wpos[1] - m.a[1]) * d[1] + (wpos[2] - m.a[2]) * d[2]) / l2;
      v = Math.min(1, Math.max(lo, v));
      const q = lerp(m.a, m.b, v);
      return {j, v, along: v * Math.sqrt(l2), d: Math.hypot(q[0] - wpos[0], q[1] - wpos[1], q[2] - wpos[2])};
    };
    const search = last => {                                     // the move ahead, up to program line `last`
      let best = null;
      for (let j = this.k; j < this.steps.length && this.steps[j].line <= last && this.steps[j].line < stopLine; j++) {
        const c = at(j);
        if (!c) continue;
        if (best && best.d <= ON_PATH) {                         // on a move: only a closer neighbour replaces it
          if (c.d < best.d) { best = c; continue; }
          break;
        }
        if (!best || c.d < best.d) best = c;
      }
      return best;
    };
    let best = search(this.line + WINDOW);
    if (!best || best.d > OFF_PATH) {                            // none near: standing still, or far behind?
      const p = this.position;
      if (Math.hypot(p[0] - wpos[0], p[1] - wpos[1], p[2] - wpos[2]) <= ON_PATH) return true;
      if (!(wpos[2] < this.map.T)) return false;
      best = search(Infinity);
      if (!best || best.d > ON_PATH) return false;
    }
    if (best.j > this.k && best.along <= ON_PATH) {
      // the cutter has not left the point the previous move ended on: finish that move, but not the dwell after it
      let i = best.j - 1;
      while (i >= this.k && same(this.steps[i].a, this.steps[i].b)) i--;
      if (i >= this.k) this._moveTo(i, 1);
      return true;
    }
    this._moveTo(best.j, best.v);
    return true;
  }
}

/**
 * The fixture for a sheet T thick as upright solids: {name, kind, z0, z1, ring: [[x, y]...]} or {..., circle:
 * [x, y, r]}. kind: fence, clamp, bolt, camColumn, camSweep, zero. Heights and footprints are fixture.js's.
 */
export function fixtureSolids(F, T, absent = [], parked = {}) {
  const {PX, PY, RW, RH, ZF_LUG} = F;
  const box = (name, x0, y0, x1, y1) => ({name, kind: 'fence', z0: 0, z1: RH, ring: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]});
  const out = [box('rail front', -RW, -RW, PX + RW, 0), box('rail back', -RW, PY, PX + RW, PY + RW),
    box('rail left', -RW, 0, 0, PY), box('rail right', PX, 0, PX + RW, PY),
    // the zero seat's lug (a square ring is enough: its chamfers are 4 mm)
    box('zero seat lug', ZF_LUG[0], ZF_LUG[0], ZF_LUG[1], ZF_LUG[1])];
  for (const ob of obstacles(T, absent, parked)) {
    if (ob.kind === 'cam') continue;
    if (ob.name.endsWith(' bolt')) {
      const [x, y] = railPoint(ob.rail, ob.s, F.CLAMP_SET);
      const bar = out.find(s => s.name === clampName(ob.rail, ob.s));
      const r = Math.hypot(ob.shape[0][0] - x, ob.shape[0][1] - y);
      out.push({name: ob.name, kind: 'bolt', z0: bar.z1, z1: ob.top, circle: [x, y, r]});
    } else {
      out.push({name: ob.name, kind: 'clamp', z0: ob.top - F.BAR_T, z1: ob.top, ring: ob.shape,
        parked: Boolean(parked[ob.name])});
    }
  }
  for (const [rail, s] of F.CAMS) {
    const [x, y] = railPoint(rail, s, F.CAM_D);
    out.push({name: `cam ${rail}@${s}`, kind: 'camColumn', z0: 0, z1: F.CAM_COL_H, circle: [x, y, CAM_COL_R]});
    out.push({name: `cam ${rail}@${s} lever`, kind: 'camSweep', z0: F.CAM_COL_H, z1: F.CAM_COL_H + F.CAM_PLATE_T,
      circle: [x, y, F.CAM_LEVER + 3.0]});
  }
  out.push({name: 'zero seat bore', kind: 'zero', z0: 0, z1: 0.2, circle: [F.ZF_AT, F.ZF_AT, F.ZF_HOLE / 2]});
  return out;
}

// Linear RGB, as three.js reads vertex colours (on screen: dark grey foam, blue-grey cut floors darker with depth, and
// the MDF's tan where the cut is through). Nothing here is orange: that is the rig.
const FOAM = [0.045, 0.050, 0.060], GHOST = [0.110, 0.095, 0.200], SHALLOW = [0.270, 0.390, 0.540],
  DEEP = [0.070, 0.130, 0.260], THROUGH = [0.539, 0.342, 0.156];

/** Colour of a cell at height h of a sheet T thick; `planned` is its height once the whole program has run. */
export function stockColor(h, T, planned = T) {
  const top = Math.fround(T);
  if (h >= top) return planned < top ? GHOST : FOAM;
  if (h <= 0) return THROUGH;
  const u = 1 - h / top;
  return [0, 1, 2].map(k => SHALLOW[k] + (DEEP[k] - SHALLOW[k]) * u);
}

/** One vertex per cell centre, two triangles per square of four: {positions, colors, index} typed arrays. */
export function stockArrays(map) {
  const {nx, ny, cell} = map;
  const positions = new Float32Array(nx * ny * 3), colors = new Float32Array(nx * ny * 3);
  const index = new Uint32Array((nx - 1) * (ny - 1) * 6);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = (j * nx + i) * 3;
      positions[k] = (i + 0.5) * cell;
      positions[k + 1] = (j + 0.5) * cell;
    }
  }
  let n = 0;
  for (let j = 0; j < ny - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const a = j * nx + i;
      index[n++] = a; index[n++] = a + 1; index[n++] = a + nx + 1;
      index[n++] = a; index[n++] = a + nx + 1; index[n++] = a + nx;
    }
  }
  return {positions, colors, index};
}

/**
 * Writes heights and colours of the rows rect.j0..j1 (all rows without a rect) into the arrays. `planned` is the
 * finished height map's h, for the ghost, or null. Returns {offset, count} in array elements, for a partial upload.
 */
export function fillStock(map, arrays, planned = null, rect = null) {
  const {nx, ny, h, T} = map;
  const j0 = rect ? rect.j0 : 0, j1 = rect ? rect.j1 : ny - 1;
  for (let c = j0 * nx; c < (j1 + 1) * nx; c++) {
    arrays.positions[c * 3 + 2] = h[c];
    arrays.colors.set(stockColor(h[c], T, planned ? planned[c] : T), c * 3);
  }
  return {offset: j0 * nx * 3, count: (j1 - j0 + 1) * nx * 3};
}

/** [{a, b, pass}] for each cutting (G1) move of the program; pass is the index into `depths`, restarting per pocket. */
export function toolpath(lines, depths) {
  const out = [];
  let prev = [0, 0, topZ(lines)], pass = 0;
  for (const {line, pos} of walk(lines, prev)) {
    const g = /^G([01])\b/.exec(line);
    if (g && !same(pos, prev)) {
      if (g[1] === '0') pass = 0;
      else {
        if (pos[0] === prev[0] && pos[1] === prev[1] && pos[2] < prev[2]) {
          const d = depths.findIndex(z => Math.abs(z - pos[2]) < 0.001);
          if (d > pass) pass = d;
        }
        out.push({a: prev, b: [...pos], pass});
      }
    }
    prev = [...pos];
  }
  return out;
}

/** The machine's travel (-$13x..0 in machine coordinates) as a box in work coordinates: work = machine - wco. */
export function travelBox(travel, wco) {
  return {min: travel.map((t, k) => -t - wco[k]), max: travel.map((_, k) => 0 - wco[k])};
}

/** The angle to turn by from `from` to `to`, the short way round, in (-PI, PI]: how a clamp swings. */
export function turnBy(from, to) {
  const d = (to - from) % (2 * Math.PI);
  return d > Math.PI ? d - 2 * Math.PI : d <= -Math.PI ? d + 2 * Math.PI : d;
}

/**
 * Which of the drawn rig parts (`names`, rig.js's) the twin's warnings are about, as a Set. fixture.js names a rail
 * "rail front" (drawn as the one 'fence' mesh, as is the twin's "zero seat lug") and a cam without its screw; a clamp or its bolt lights both.
 */
export function warnedParts(warnings, names) {
  const out = new Set();
  const base = n => n.replace(/ (bolt|screw|lever)$/, '');
  for (const w of warnings) {
    if (w.kind === 'zeroOff') continue;
    const part = w.part.startsWith('rail ') || w.part === 'zero seat lug' ? 'fence' : base(w.part);
    for (const n of names) if (base(n) === part) out.add(n);
  }
  return out;
}

/** The words beside the picture for a twin state (twin.js frame()), most urgent first. */
export function statusLines(s) {
  const out = [];
  if (s.stopped) out.push(s.stopped);
  if (s.staleSince !== null) out.push(`stale since ${(s.t - s.staleSince).toFixed(0)} s ago`);
  for (const w of s.warnings) out.push(w.text);
  if (s.reason) out.push(s.reason);
  const [x, y, z] = s.tip;
  out.push(`${s.state}${s.homing ? ' (homing)' : ''} | position ${s.confidence} | machine X ${x.toFixed(1)} Y ${y.toFixed(1)}` +
    ` | Z ${z.toFixed(1)} ${s.zKnown ? 'above the board' : '(nominal: no Z zero yet)'} | spindle ${s.spindle.on ? 'on' : 'off'}`);
  return out;
}
