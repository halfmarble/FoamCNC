// G-code text: the number formatting, the program header, and gcode(plan), the program for one sheet as an array of
// lines (f3, cutLoop, spindleOn, stop, gcode).
// cam.js imports this file, so this one imports nothing from cam.js (no cycle): passDepths below is a private copy of
// cam.passDepths, which gcode.test.mjs compares with it.
import {interpolate} from './geom.js';
import {parkWords, railPoint} from './fixture.js';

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
    `G0 Z${f3(st.safe_z)}`,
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
  out.push(`G0 Z${f3(st.safe_z)}`);
  out.push('M5');
  out.push(`(@STOP ${kind}: ${msg})`);
  out.push('M0');
}

/** The program for one sheet, as an array of lines (planSheet's plan; plan.dxf is the file's name). Stops are
 *  `(@STOP kind: message)` then M0. Needs setFixture to have been called (the end park uses PX, PY). */
export function gcode(plan) {
  const {st, T} = plan;
  const depths = passDepthsLocal(T, st);
  const tabTop = st.tab_h;
  const out = headerLines({letter: plan.letter, layer: plan.layer, T, pocketCount: plan.pockets.length,
    dxfName: plan.dxf, st, depths});
  spindleOn(st, out);
  const N = plan.pockets.length;
  plan.pockets.forEach((p, k) => {
    const n = k + 1;
    if (p.clamps.length) {
      const how = p.clamps.map(c => `${c} along its rail, ${parkWords(c.split('@')[0], p.park[c])}`).join('; ');
      stop('park', `pocket ${n}/${N}: loosen and swing clamp ${how}`, st, out);
      spindleOn(st, out);
    }
    out.push(`(pocket ${n}/${N}, DXF polyline ${p.idx}, ${depths.length} passes)`);
    const [x0, y0] = p.path[0];
    out.push(`G0 X${f3(x0)} Y${f3(y0)}`);
    out.push(`G0 Z${f3(T + 2.0)}`);
    for (const z of depths) {
      out.push(`G1 Z${f3(z)} F${f3(st.plunge)}`);
      cutLoop(p.path, z, tabTop, p.tabs, st, out);
    }
    out.push(`G0 Z${f3(st.safe_z)}`);
    if (p.clamps.length) {
      stop('unpark', `pocket ${n} done: swing clamp ${p.clamps.join(', ')} back square to its rail and tighten`, st, out);
      if (n < N) spindleOn(st, out);
    }
  });
  out.push(`G0 Z${f3(st.safe_z)}`);
  out.push('M5');
  out.push(`G0 X${f3(railPoint('right', 0, 0)[0] / 2)} Y${f3(railPoint('back', 0, 0)[1])}`);   // PX / 2, PY
  out.push('(@END)');
  out.push('M2');
  return out;
}
