// G-code text: the number formatting, the program header, and gcode(plan), the program for one sheet as an array of
// lines (f3, cutLoop, spindleOn, stop, gcode).
// cam.js imports this file, so this one imports nothing from cam.js (no cycle): passDepths below is a private copy of
// cam.passDepths, which gcode.test.mjs compares with it.
import {interpolate} from './geom.js';
import {parkWords, fixtureNow, loosePad} from './fixture.js';

// `%.nf` formatting: the exact decimal expansion, ties (only exactly representable ones) to even.
// JS toFixed rounds an exact tie up (0.0625 -> "0.063"); this gives "0.062".
export function fixed(v, n) {
  if (!Number.isFinite(v)) return String(v);
  const neg = v < 0 || Object.is(v, -0);
  const full = Math.abs(v).toFixed(Math.min(100, n + 30));       // exact for any double this app sees
  const [ip, fp] = full.split('.');
  const keep = fp.slice(0, n), rest = fp.slice(n);
  let digits = ip + keep;
  const up = rest[0] > '5' || (rest[0] === '5' && (/[1-9]/.test(rest.slice(1)) || (digits.slice(-1) - 0) % 2 === 1));
  if (up) {                                                       // add one unit in the last place, by hand
    const a = digits.split('');
    let i = a.length - 1;
    while (i >= 0 && a[i] === '9') a[i--] = '0';
    if (i < 0) a.unshift('1'); else a[i] = String(+a[i] + 1);
    digits = a.join('');
  }
  const il = digits.length - n;
  const s = n ? digits.slice(0, il) + '.' + digits.slice(il) : digits;
  return neg ? '-' + s : s;
}

/** G-code number: three decimals, trailing zeros and a bare point dropped, "-0" and "" written "0". */
export function f3(v) {
  const s = fixed(v, 3).replace(/0+$/, '').replace(/\.$/, '');
  return s === '-0' || s === '' ? '0' : s;
}

/** `%g` formatting: six significant digits, trailing zeros dropped. */
export function fmtG(v) {
  if (v === 0) return '0';
  const e = Math.floor(Math.log10(Math.abs(v)));
  if (e < -4 || e >= 6) {                                         // exponent form, as %g writes it
    let [m, x] = v.toExponential(5).split('e');
    if (m.includes('.')) m = m.replace(/0+$/, '').replace(/\.$/, '');
    const sign = x[0] === '-' ? '-' : '+';
    const d = x.replace(/^[+-]/, '');
    return `${m}e${sign}${d.length < 2 ? '0' + d : d}`;
  }
  const s = Number(v.toPrecision(6)).toString();
  return s;
}

/** The first four lines of a program, without the spindle-on lines that follow.
 *  `depths` is passDepths(T, st). `dxfName` is the DXF file's name; `pocketCount` the number of pockets. */
export function headerLines({letter, layer, T, pocketCount, dxfName, st, depths}) {
  return [
    `(foam sheet ${letter}, layer ${layer}, ${fmtG(T)} mm, ${pocketCount} pockets, from ${dxfName})`,
    `(bit D${fmtG(st.bit_d)}, feed ${fmtG(st.feed)}, plunge ${fmtG(st.plunge)}, stepdown ${fmtG(st.stepdown)}, ` +
      `${depths.length} passes to Z${f3(depths[depths.length - 1])}, tabs ${fmtG(st.tab_w)} x ${fmtG(st.tab_h)})`,
    'G21 G90 G17 G94 G54',
    `G0 Z${f3(st.travel_z)}`,
  ];
}

// cam.passDepths, copied (cam.js cannot be imported here without a cycle). Exported only so gcode.test.mjs can pin it to cam.js's.
export function passDepthsLocal(T, st) {
  const bottom = -st.overcut;
  const n = Math.max(1, Math.ceil((T - bottom) / st.stepdown - 1e-9));
  const out = [];
  for (let k = 1; k <= n; k++) out.push(T - (T - bottom) * k / n);
  return out;
}

/** One pass round the closed path at depth z, lifting to tabTop over each tab span (arc-length intervals). */
export function cutLoop(path, z, tabTop, tabs, st, out) {
  const pts = [...path, path[0]];
  const F = `F${f3(st.feed)}`;
  if (!tabs || !tabs.length || z >= tabTop) {
    for (let i = 1; i < pts.length; i++) out.push(`G1 X${f3(pts[i][0])} Y${f3(pts[i][1])} ${F}`);
    return;
  }
  const cum = [0.0];
  for (let i = 1; i < pts.length; i++) {
    cum.push(cum[cum.length - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  }
  const total = cum[cum.length - 1];
  const marks = [...new Set(tabs.flatMap(t => t.map(s => Math.min(Math.max(s, 0.0), total))))].sort((a, b) => a - b);
  const events = [...marks.map(s => [s, 0, interpolate(pts, s, false)]),
    ...pts.slice(1).map((q, k) => [cum[k + 1], 1, q])].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const inTab = s => tabs.some(([s0, s1]) => s0 <= s && s < s1);
  let curZ = z, sPrev = 0.0;
  for (const [s, kind, [x, y]] of events) {
    if (kind === 1 || s - sPrev > 1e-6) out.push(`G1 X${f3(x)} Y${f3(y)} ${F}`);
    if (kind === 0) {
      const newZ = inTab(s + 1e-6) ? tabTop : z;
      if (newZ !== curZ) {
        out.push(`G1 Z${f3(newZ)} F${f3(st.plunge)}`);
        curZ = newZ;
      }
    }
    sPrev = s;
  }
  if (curZ !== z) out.push(`G1 Z${f3(z)} F${f3(st.plunge)}`);
}

export function spindleOn(st, out) {
  out.push(`M3 S${st.rpm}`);
  out.push(`G4 P${f3(st.spinup)}`);
}

export function stop(kind, msg, st, out) {
  out.push(`G0 Z${f3(st.travel_z)}`);
  out.push('M5');
  out.push(`(@STOP ${kind}: ${msg})`);
  out.push('M0');
}

/** The stop messages of a pocket: how its clamps leave the cutter's way, and how they come back. */
const parkMessage = (p, n, N, st, T) => st.tipbolt
  ? `pocket ${n}/${N}: take out the fence bolt of clamp ${p.clamps.join(', ')}, lift the clamp off${loosePad(T) ? ' with the loose pad under it' : ''} and lay it clear of the machine`
  : `pocket ${n}/${N}: loosen and swing clamp ` +
    p.clamps.map(c => `${c} along its rail, ${parkWords(c.split('@')[0], p.park[c])}`).join('; ');
const unparkMessage = (p, n, st, T, reach = {}) => st.tipbolt
  ? `pocket ${n} done: put clamp ${p.clamps.join(', ')} back, tip ${p.clamps.map(c => reach[c] ?? fixtureNow().TIP_TOE).join(', ')} mm past the rail's inner face, a scale read at the fence bolt head's edge nearer the tip, ${loosePad(T) ? 'the loose pad under its grip bolt, ' : ''}heel on the board, tip pressed down while the fence bolt is started, fence bolt snug, then tighten the grip bolt`
  : `pocket ${n} done: swing clamp ${p.clamps.join(', ')} back square to its rail and tighten`;

/** The rapids to pocket k's start (after the last pocket: back to the zero seat), through plan.routes' points. */
function travel(plan, k, out) {
  for (const [x, y] of plan.routes[k]) out.push(`G0 X${f3(x)} Y${f3(y)}`);
}

/** Seconds from M5 at the end of the way back until the bit goes down into the zero seat's bore: a turning bit would cut it. */
export const SPIN_DOWN = 5;

/** Whether the bit goes into the zero seat's bore, and so down to Z0 at a program's start and end. */
export const seatFits = st => st.bit_d < fixtureNow().ZF_HOLE;

/** Straight down to Z0 over the zero seat, slowly, to show that the zero is right. The spindle is off and the head at the travel
 *  height within 1 mm of the seat (job.js preflight), so it is centred first: the bore is hardly wider than the bit. A bit that
 *  does not fit the bore stays up. */
function toZero(st, out) {
  const at = f3(fixtureNow().ZF_AT);
  if (seatFits(st)) out.push(`G0 X${at} Y${at}`, `G1 Z0 F${f3(st.plunge)}`);
}

/** The start of every program: down to Z0, a second there to look at it, and up again. */
function startLines(st, out) {
  toZero(st, out);
  if (seatFits(st)) out.push('G4 P1', `G0 Z${f3(st.travel_z)}`);
}

/** The end of every program: up, spindle off, back to the zero seat and down to Z0. `cut`: the spindle has turned. */
function endLines(plan, out, cut) {
  out.push(`G0 Z${f3(plan.st.travel_z)}`);
  out.push('M5');
  travel(plan, plan.pockets.length, out);
  if (cut && seatFits(plan.st)) out.push(`G4 P${SPIN_DOWN}`);
  toZero(plan.st, out);
  out.push('(@END)');
  out.push('M2');
}

/** The dry run's feed: dry_speed times the cut's, but no more than DRY_FEED_MAX, the $110/$111 rate of the machine this is
 *  written for: a faster word would run no faster there, and the feed override would do nothing until it came under it. */
export const DRY_FEED_MAX = 2000;
export const dryFeed = st => Math.min(st.feed * st.dry_speed, Math.max(DRY_FEED_MAX, st.feed));

/** The dry run of one sheet: gcode(plan)'s moves between the pockets and its clamp stops, but the spindle never turns
 *  (no M3) and each pocket is one loop in the air at the travel height, at dryFeed. The nut
 *  and the body ride higher than in the cut by travel_z + overcut. */
export function dryGcode(plan) {
  const {st, T} = plan;
  const N = plan.pockets.length, z = st.travel_z, feed = dryFeed(st);
  const out = [
    `(DRY RUN of foam sheet ${plan.letter}, layer ${plan.layer}, ${fmtG(T)} mm, ${N} pockets, from ${plan.dxf})`,
    `(spindle off, one loop per pocket at Z${f3(z)}, ${fmtG(+(z - T).toFixed(3))} mm over the foam, feed ${fmtG(feed)})`,
    'G21 G90 G17 G94 G54',
    'M5',
    `G0 Z${f3(st.travel_z)}`,
  ];
  startLines(st, out);
  plan.pockets.forEach((p, k) => {
    const n = k + 1;
    if (p.clamps.length) stop('park', parkMessage(p, n, N, st, T), st, out);
    out.push(`(pocket ${n}/${N}, DXF polyline ${p.idx}, dry run)`);
    travel(plan, k, out);
    cutLoop(p.path, z, 0, null, {...st, feed}, out);
    out.push(`G0 Z${f3(st.travel_z)}`);
    if (p.clamps.length) stop('unpark', unparkMessage(p, n, st, T, plan.reach), st, out);
  });
  endLines(plan, out, false);
  return out;
}

/** The program for one sheet, as an array of lines (planSheet's plan; plan.dxf is the file's name). Stops are
 *  `(@STOP kind: message)` then M0. Needs setFixture to have been called (the stop messages use it). */
export function gcode(plan) {
  const {st, T} = plan;
  const depths = passDepthsLocal(T, st);
  const tabTop = st.tab_h;
  const out = headerLines({letter: plan.letter, layer: plan.layer, T, pocketCount: plan.pockets.length,
    dxfName: plan.dxf, st, depths});
  out.push('M5');
  startLines(st, out);
  spindleOn(st, out);
  const N = plan.pockets.length;
  plan.pockets.forEach((p, k) => {
    const n = k + 1;
    if (p.clamps.length) {
      stop('park', parkMessage(p, n, N, st, T), st, out);
      spindleOn(st, out);
    }
    out.push(`(pocket ${n}/${N}, DXF polyline ${p.idx}, ${depths.length} passes)`);
    travel(plan, k, out);
    out.push(`G0 Z${f3(T + 2.0)}`);
    for (const z of depths) {
      out.push(`G1 Z${f3(z)} F${f3(st.plunge)}`);
      cutLoop(p.path, z, tabTop, p.tabs, st, out);
    }
    out.push(`G0 Z${f3(st.travel_z)}`);
    if (p.clamps.length) {
      stop('unpark', unparkMessage(p, n, st, T, plan.reach), st, out);
      if (n < N) spindleOn(st, out);
    }
  });
  endLines(plan, out, true);
  return out;
}
