// Walks an absolute-mode G-code program into positions and timing. walk, summary and describe.
// Pure ES module.
import {f3, fixed, fmtG, dryFeed} from './gcode.js';
import {clampKind, clampWords} from './fixture.js';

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
      } else {                                                   // a feed is held to each axis's own rate, as a controller does
        t = Math.max(d / feed, Math.abs(nx - x) / rapid[0], Math.abs(ny - y) / rapid[1], Math.abs(nz - z) / rapid[2]) * 60;
      }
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

/** The plan screen's line about the dry run (`dry` is dryGcode(plan)). */
export function describeDry(plan, dry, lift = 0) {
  const {st, T} = plan;
  return `# Dry run (D)\n: Spindle | off\n: Path | one loop per pocket at Z${f3(st.travel_z + lift)}, ${fmtG(+(st.travel_z + lift - T).toFixed(3))} mm over the foam\n` +
    `: Feed | ${fmtG(dryFeed(st))} mm/min\n: Time | about ${fixed(summary(plan, dry).seconds / 60, 1)} min`;
}

/** The report lines of describe. The plan's pass depths and the fixture's clamp stations live in
 *  cam.js and fixture.js, so the caller passes them: deps = {passDepths(T, st), clamps: [[rail,
 *  station], ...]}; lift: the dry-run lift, mm. plan: {letter, layer, T, st, pockets: [{tabs: [...]}], absent: ['left@102', ...]}. */
export function describe(plan, lines, deps, lift = 0) {
  const s = summary(plan, lines);
  const st = plan.st;
  const depths = deps.passDepths(plan.T, st);
  const toSeat = lines.some((l, i) => l.startsWith('G1 Z0 ') && lines[i + 1] === 'G4 P1');     // gcode.js startLines
  const [[x0, x1], [y0, y1], [z0, z1]] = s.extent;
  const kind = clampWords(plan.T, clampKind(st)), used = deps.clamps.filter(([r, c]) => !plan.absent.includes(`${r}@${fmtG(c)}`));
  const off = deps.clamps.map(([r, c]) => `${r}@${fmtG(c)}`).filter(n => plan.absent.includes(n));
  const out = [`# Sheet ${plan.letter}: layer ${plan.layer}, ${fmtG(plan.T)} mm`,
    `: Pockets | ${plan.pockets.length}, ${depths.length} passes each to Z${f3(depths[depths.length - 1])}`,
    `: Tabs | ${plan.pockets.reduce((n, p) => n + p.tabs.length, 0)}`,
    `: Time | about ${fixed(s.seconds / 60, 1)} min (from the feeds, no acceleration)`,
    `: Program | ${s.lines} lines`,
    `: Travel | ${plan.nominal ? `drawn at Z${f3(st.travel_z)} until the zero is set, then as high` : `at Z${f3(st.travel_z + lift)}, as high`} as the machine goes, around every clamp and cam`,
    `: Start and end | the zero corner${toSeat ? `, where the bit goes down to Z${f3(lift)} first and last` : ''}: bring the head there before the run`,
    `: Extent | X ${fixed(x0, 1)}..${fixed(x1, 1)}, Y ${fixed(y0, 1)}..${fixed(y1, 1)}, Z ${fixed(z0, 2)}..${fixed(z1, 1)} (work coordinates)`,
    `# Clamps: ${used.length}${off.length ? `, not fitted: ${off.join(', ')}` : ''}`];
  if (st.tipbolt) {
    const rails = [...new Set(deps.clamps.map(([r]) => r))];
    out.push('| Rail | Scale, mm, left to right |', ...rails.map(rail => `| ${rail} | ${deps.clamps.filter(([r]) => r === rail)
      .map(([r, c]) => used.some(([ur, uc]) => ur === r && uc === c) ? plan.reach?.[`${r}@${fmtG(c)}`] ?? '?' : 'not fitted').join(', ')} |`),
    "How far each tip is slid in past its rail, read at the fence bolt's head.", `${kind[0].toUpperCase()}${kind.slice(1)}`);
  } else out.push(`The ${kind} ones: ${used.map(([r, c]) => `${r}@${fmtG(c)}`).join(', ')}`);
  out.push(`# Stops to move a clamp: ${s.stops.length || 'none'}`);
  if (s.stops.length) {
    // what is moved at each; its window at the stop gives the steps
    out.push(...s.stops.map((ln, i) => {
      const [, where, what] = /^\(@STOP \w+: (?:(pocket [^:]*): )?(.*)\)$/.exec(ln) ?? [null, '', ln];
      return `- **Stop ${i + 1}${where ? `, ${where}` : ''}:** ${what.replace(/, (?:tip \d|lift the clamp off).*$/, '')}`;
    }));
  } else out.push('Every clamp and cam clears the cutter.');
  return out;
}
