// Walks an absolute-mode G-code program into positions and timing. walk, summary and describe.
// Pure ES module.
import {f3, fixed, fmtG} from './gcode.js';

const WORD_RE = /([A-Z])\s*(-?\d+(?:\.\d*)?)/g;

/** Yields {i, line, pos: [x, y, z] after the line, t: seconds} for each line. start = [x, y, z|null]. */
export function* walk(lines, start = [0.0, 0.0, null]) {
  let x = start[0], y = start[1], z = start[2] !== null && start[2] !== undefined ? start[2] : 0.0;
  let feed = 1000.0;
  const rapid = [2000.0, 2000.0, 1200.0];
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    const code = ln.replace(/\(.*?\)/g, '').toUpperCase();
    const w = new Map();                                         // the last word of a letter wins, as dict(findall)
    for (const m of code.matchAll(WORD_RE)) w.set(m[1], m[2]);
    let t = 0.0;
    if (w.has('F')) feed = parseFloat(w.get('F'));
    const g = w.get('G');
    const moves = ['X', 'Y', 'Z'].some(k => w.has(k));
    if (moves && (g === '0' || g === '1' || g === '00' || g === '01')) {
      const nx = w.has('X') ? parseFloat(w.get('X')) : x;
      const ny = w.has('Y') ? parseFloat(w.get('Y')) : y;
      const nz = w.has('Z') ? parseFloat(w.get('Z')) : z;
      const d = Math.hypot(nx - x, ny - y, nz - z);
      if (g === '0' || g === '00') {
        t = Math.max(Math.abs(nx - x) / rapid[0], Math.abs(ny - y) / rapid[1], Math.abs(nz - z) / rapid[2]) * 60;
      } else t = d / feed * 60;
      x = nx; y = ny; z = nz;
    } else if (g === '4' && w.has('P')) t = parseFloat(w.get('P'));
    yield {i, line: ln, pos: [x, y, z], t};
  }
}

/** {lines, seconds, stops, extent: [[x0, x1], [y0, y1], [z0, z1]]}. `plan` is unused. */
export function summary(plan, lines) {
  let secs = 0;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const {pos: [x, y, z], t} of walk(lines)) {
    secs += t;
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
    if (z < z0) z0 = z; if (z > z1) z1 = z;
  }
  return {lines: lines.length, seconds: secs, stops: lines.filter(l => l.startsWith('(@STOP')),
    extent: [[x0, x1], [y0, y1], [z0, z1]]};
}

/** The report lines of describe. The plan's pass depths and the fixture's clamp stations live in
 *  cam.js and fixture.js, so the caller passes them: deps = {passDepths(T, st), clamps: [[rail,
 *  station], ...]}. plan: {letter, layer, T, st, pockets: [{tabs: [...]}], absent: ['left@102', ...]}. */
export function describe(plan, lines, deps) {
  const s = summary(plan, lines);
  const st = plan.st;
  const depths = deps.passDepths(plan.T, st);
  const out = [`Sheet ${plan.letter} (layer ${plan.layer}, ${fmtG(plan.T)} mm): ${plan.pockets.length} pockets, ` +
    `${depths.length} passes each to Z${f3(depths[depths.length - 1])}, ` +
    `${plan.pockets.reduce((n, p) => n + p.tabs.length, 0)} tabs, ` +
    `${s.lines} lines, about ${fixed(s.seconds / 60, 1)} min (from the feeds, no acceleration)`];
  const kind = plan.T < 9 ? '1/4 in (M5x12)' : '1/2 in (M5x18)';
  const used = deps.clamps.map(([r, c]) => `${r}@${fmtG(c)}`).filter(k => !plan.absent.includes(k));
  out.push(`Clamps: the ${kind} ones, at ${used.length} stations: ${used.join(', ')}`);
  if (s.stops.length) {
    out.push(`Stops to move a clamp: ${s.stops.length}`);
    for (const ln of s.stops) out.push('  ' + ln.slice(7, -1));
  } else out.push('Stops to move a clamp: none (every clamp and cam clears the cutter)');
  const [[x0, x1], [y0, y1], [z0, z1]] = s.extent;
  out.push(`Extent: X ${fixed(x0, 1)}..${fixed(x1, 1)}  Y ${fixed(y0, 1)}..${fixed(y1, 1)}  ` +
    `Z ${fixed(z0, 2)}..${fixed(z1, 1)} (work coordinates)`);
  return out;
}
