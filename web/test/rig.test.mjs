// rig.js and the view meshes in web/rig/. Each mesh is parsed here (binary STL), placed as
// rig.js says, and compared with fixture.js: every clamp's plan outline (the union of its triangles seen from
// above) against clampShape, square and parked both ways; then the cams, the fence with its zero seat.
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Clipper, FillRule, Point64} from '../vendor/clipper2-js/clipper2-js.mjs';
import {setFixture, railPoint, railDir, clampShape, clampHeights, clampTop, clampName, gripBolt} from '../fixture.js';
import {hausdorff, signedArea, SCALE} from '../geom.js';
import {rigParts, clampKey, RIG_FILES, CLAMP_SHEETS, OFF_BACK, ORANGE, GREY} from '../rig.js';

const web = join(dirname(fileURLToPath(import.meta.url)), '..');
const TOL = 0.1;                                   // mm, the plan's limit for a clamp's outline
const near = (a, b, e = 1e-3) => Math.abs(a - b) <= e;

/** Triangles of a binary STL: [[[x, y, z] x 3], ...]. Throws when the length does not fit the facet count. */
function readStl(file) {
  const b = readFileSync(join(web, file));
  const n = b.length >= 84 ? b.readUInt32LE(80) : -1;
  if (b.length !== 84 + 50 * n) throw new Error(`${file}: not a binary STL`);
  return Array.from({length: n}, (_, i) => [0, 1, 2].map(v =>
    [0, 1, 2].map(k => b.readFloatLE(84 + 50 * i + 12 + 12 * v + 4 * k))));
}

const place = (tris, {at, rz}) => {
  const c = Math.cos(rz), s = Math.sin(rz);
  return tris.map(tri => tri.map(([x, y, z]) => [at[0] + c * x - s * y, at[1] + s * x + c * y, at[2] + z]));
};

/** Outer rings of the mesh seen from above (holes, wound the other way, are dropped). */
function planOutline(tris) {
  const paths = [];
  for (const tri of tris) {
    const ring = tri.map(p => [p[0], p[1]]);
    const area = signedArea(ring);
    if (Math.abs(area) < 1e-6) continue;                              // a vertical face
    if (area < 0) ring.reverse();
    paths.push(ring.map(([x, y]) => new Point64(Math.round(x * SCALE), Math.round(y * SCALE))));
  }
  return Clipper.Union(paths, undefined, FillRule.NonZero)
    .map(pa => pa.map(pt => [pt.x / SCALE, pt.y / SCALE])).filter(r => signedArea(r) > 1);
}

const bounds = tris => [0, 1, 2].map(k => {
  const v = tris.flatMap(tri => tri.map(p => p[k]));
  return [v.reduce((a, b) => Math.min(a, b)), v.reduce((a, b) => Math.max(a, b))];
});
// vertices of the mesh on the circle of radius r about (x, y)
const onCircle = (tris, x, y, r) => tris.flat().filter(p => near(Math.hypot(p[0] - x, p[1] - y), r, 0.01)).length;

export default async function (t) {
  const fx = JSON.parse(readFileSync(join(web, 'fixture.json'), 'utf8'));
  const F = setFixture(fx);
  const mesh = Object.fromEntries(Object.values(RIG_FILES).map(f => [f, readStl(f)]));
  t.check('rig.js: the 9 view meshes parse and hold triangles', Object.values(mesh).length === 9 &&
    Object.values(mesh).every(m => m.length > 0));
  t.check('rig/: the meshes were written by the builder fixture.json names (else re-run the builder)',
    readFileSync(join(web, 'rig/builder.sha256'), 'utf8').trim() === fx.builder_sha256);
  const dot = ([a, b, c]) => a[0] * (b[1] * c[2] - b[2] * c[1]) + a[1] * (b[2] * c[0] - b[0] * c[2]) +
    a[2] * (b[0] * c[1] - b[1] * c[0]);
  t.check('rig/: every mesh is wound outward (positive volume)',
    Object.values(mesh).every(tris => tris.reduce((v, tri) => v + dot(tri), 0) > 0));
  const all = Object.fromEntries(fx.CLAMPS.map(([r, st]) => [`${r}@${st}`, 1]));
  t.check('rig.js: a parked clamp is a quarter turn from rzSquare, either way', [1, -1].every(sw =>
    rigParts(fx, 6.35, {parked: Object.fromEntries(Object.keys(all).map(n => [n, sw]))}).filter(q => q.kind === 'clamp')
      .every(q => near(Math.abs(Math.atan2(Math.sin(q.rz - q.rzSquare), Math.cos(q.rz - q.rzSquare))), Math.PI / 2))));
  const sheets = JSON.parse(readFileSync(join(web, 'sheets.json'), 'utf8'));
  let threw = false;
  try { clampKey(9); } catch { threw = true; }
  t.check('rig.js: every sheet has a clamp mesh, another thickness throws',
    sheets.every(s => CLAMP_SHEETS[clampKey(s.thickness)] === s.thickness) && threw);

  const sh = rigParts(fx, 6.35, {shoes: true}), shBolts = sh.filter(p => p.kind === 'bolt');
  const shb = bounds(mesh[RIG_FILES.clamp_half_shoe]);
  t.check('rig.js: shoes on a 6.35 mm sheet: the 10 clamps use clamp_half_shoe.stl at the half clamp\'s height, bolts at the bar top 19.10',
    sh.filter(p => p.kind === 'clamp').length === 10 && sh.filter(p => p.kind === 'clamp').every(p =>
      p.file === RIG_FILES.clamp_half_shoe && near(p.at[2], F.RH)) && shBolts.length === 10 &&
    shBolts.every(p => near(p.at[2], 19.10, 0.01) && near(p.at[2], clampHeights(6.35, true)[0])) && clampKey(6.35, true) === 'half_shoe');
  t.check('rig.js: shoes off, or on a 12.7 mm sheet, keep the plain clamp mesh', clampKey(6.35) === 'quarter' &&
    clampKey(12.7, true) === 'half' && rigParts(fx, 12.7, {shoes: true}).filter(p => p.kind === 'clamp').every(p => p.file === RIG_FILES.clamp_half));
  t.check('rig/clamp_half_shoe.stl: x up to 20.6, |y| up to 8.35, z from -0.25',
    near(shb[0][1], 20.6, 0.01) && near(Math.max(-shb[1][0], shb[1][1]), 8.35, 0.01) && near(shb[2][0], -0.25, 0.01),
    {detail: JSON.stringify(shb)});

  // ---- clamps: outline within 0.1 mm of fixture.js, square and parked --------------------------------------
  for (const T of Object.values(CLAMP_SHEETS)) {
    for (const swing of [0, 1, -1]) {
      const parked = Object.fromEntries(F.CLAMPS.map(([r, s]) => [clampName(r, s), swing]));
      const parts = rigParts(fx, T, {parked}).filter(p => p.kind === 'clamp');
      let worst = 0, whole = parts.length === 10, heights = true;
      for (const [rail, s] of F.CLAMPS) {
        const part = parts.find(p => p.name === clampName(rail, s));
        if (!part) { whole = false; continue; }
        const tris = place(mesh[part.file], part);
        const rings = planOutline(tris);
        if (rings.length !== 1) { whole = false; continue; }
        worst = Math.max(worst, hausdorff(rings[0], clampShape(rail, s, swing)));
        heights &&= near(bounds(tris)[2][1], clampHeights(T)[0]);
      }
      const pose = swing ? `parked ${swing > 0 ? '+1' : '-1'}` : 'square';
      t.check(`rig.js: ${T} mm clamps ${pose}: 10 of 10 outlines within ${TOL} mm of clampShape`,
        whole && worst <= TOL, {detail: `worst ${worst.toFixed(4)} mm`});
      t.check(`rig.js: ${T} mm clamps ${pose}: bar tops at clampHeights`, whole && heights);
    }
  }

  for (const T of Object.values(CLAMP_SHEETS)) {
    const past = T < 9 ? F.TIP_PAST[0] : F.TIP_PAST[1];        // clampShape is a box as long as the round ball: its corners stand off by this
    for (const [off, slide] of [[0, 0], [1, 0], [0, 4], [1, 4]]) {
      const parked = Object.fromEntries(F.CLAMPS.map(([r, s]) => [clampName(r, s), off]));
      const reach = Object.fromEntries(F.CLAMPS.map(([r, s]) => [clampName(r, s), F.TIP_TOE + slide]));
      const parts = rigParts(fx, T, {parked, shoes: 'tipbolt', reach}), cl = parts.filter(p => p.kind === 'clamp');
      let worst = 0, ends = 0, bolts = true, heights = cl.length === 10, clear = Infinity;
      for (const [rail, s] of F.CLAMPS) {
        const part = cl.find(p => p.name === clampName(rail, s)), tris = place(mesh[part.file], part), rings = planOutline(tris), b = bounds(tris);
        const [dx, dy] = railDir(rail), back = off ? OFF_BACK : -slide;
        const want = clampShape(rail, s, 0, 'tipbolt', T).map(([x, y]) => [x - dx * back, y - dy * back]);
        worst = Math.max(worst, rings.length === 1 ? hausdorff(rings[0], want) : Infinity);
        for (const k of [0, 1]) ends = Math.max(ends, Math.abs(b[k][0] - Math.min(...want.map(p => p[k]))), Math.abs(b[k][1] - Math.max(...want.map(p => p[k]))));
        // how far the clamp stands outside the rail's outer face: along the inward direction, its innermost point
        const [ox, oy] = railPoint(rail, s, F.RW);
        clear = Math.min(clear, -Math.max(...tris.flat().map(p => (p[0] - ox) * dx + (p[1] - oy) * dy)));
        const {seat, reach: axis} = gripBolt(T), grip = parts.find(p => p.name === `${part.name} grip bolt`), fence = parts.find(p => p.name === `${part.name} bolt`);
        const [gx, gy] = railPoint(rail, s, back - axis);
        // the bar's top over the fence bolt, from the mesh: along the line from its top back edge to its top tip edge
        const pts = tris.flat().map(p => [(p[0] - ox) * dx + (p[1] - oy) * dy, p[2]]), end = pts.reduce((m, p) => p[0] < m[0] ? p : m);
        const tipEdge = pts.filter(p => p[0] > gx * dx + gy * dy - ox * dx - oy * dy + 2.6 && p[1] > 20).reduce((m, p) => p[1] > m[1] ? p : m);
        const bolt = F.RW - F.CLAMP_SET, barTop = end[1] + (tipEdge[1] - end[1]) * (bolt - end[0]) / (tipEdge[0] - end[0]);
        heights &&= near(b[2][1], seat, 0.01) && near(b[2][0], 0, 0.01);        // the grip bolt's shank ends under its head
        bolts &&= near(grip.at[0], gx) && near(grip.at[1], gy) && near(grip.at[2], seat) && (off ? !fence : near(fence.at[2], barTop, 0.02));
      }
      t.check(`rig.js: ${T} mm tip-bolt clamps ${off ? 'taken off' : 'in use'}${slide ? ', slid in 4 mm more' : ''}: 10 of 10 outlines on clampShape, heels on the spoilboard, both bolt heads in place` +
        (off ? ', the fence bolts out, all of it outside the rails' : ''),
        worst <= TOL + past && ends <= TOL && heights && bolts && (!off || clear > 5), {detail: JSON.stringify({worst, ends, heights, bolts, clear})});
    }
  }
  const one = rigParts(fx, 12.7, {parked: {'front@15': 1}, absent: ['front@111']});
  const get = n => one.find(p => p.name === n);
  t.check('rig.js: an absent clamp and its bolt are left out', !get('front@111') && !get('front@111 bolt') &&
    one.filter(p => p.kind === 'clamp').length === 9 && one.filter(p => p.kind === 'bolt').length === 9);
  t.check('rig.js: only the named clamp is parked', get('front@15').parked === 1 && get('front@15').rz === 0 &&
    one.filter(p => p.kind === 'clamp' && p.parked).length === 1);
  t.check('rig.js: bolt heads stand on the bar at the bolt axis', one.filter(p => p.kind === 'bolt').length > 0 &&
    one.filter(p => p.kind === 'bolt').every(p => {
      const [rail, s] = p.name.replace(' bolt', '').split('@');
      const [x, y] = railPoint(rail, +s, F.CLAMP_SET);
      return near(p.at[0], x) && near(p.at[1], y) && near(p.at[2], clampHeights(12.7)[0]);
    }));
  t.check('rig.js: printed parts orange, bolts and screws grey', one.every(p =>
    p.colour === (p.kind === 'bolt' || p.kind === 'screw' ? GREY : ORANGE) && !!p.file === (p.colour === ORANGE)));
  t.check('rig.js: no loose zero finder: no zero_finder file key and no such part, even when asked for',
    !('zero_finder' in RIG_FILES) && rigParts(fx, 6.35, {zeroFinder: true}).every(p => p.kind !== 'zero_finder' && !/finder/.test(p.name)) &&
    !get('zero finder'));

  // ---- cams: lever away from the blank, inside the sweep circle obstacles() uses ------------------------------
  const cams = one.filter(p => p.kind === 'cam');
  let away = cams.length === 3, inside = cams.length === 3;
  for (const [rail, s] of F.CAMS) {
    const part = get(`cam ${clampName(rail, s)}`);
    if (!part) { away = false; continue; }
    const [x, y] = railPoint(rail, s, F.CAM_D);
    const [ux, uy] = railDir(rail);
    const pts = place(mesh[part.file], part).flat();
    const along = pts.map(p => (p[0] - x) * ux + (p[1] - y) * uy);         // + toward the blank
    const back = -Math.min(...along), front = Math.max(...along);
    away &&= near(back, F.CAM_LEVER + 3.0, TOL) && front < back;
    inside &&= pts.every(p => Math.hypot(p[0] - x, p[1] - y) <= F.CAM_LEVER + 3.0 + TOL) &&
      near(Math.max(...pts.map(p => p[2])), F.CAM_COL_H + F.CAM_PLATE_T);
  }
  t.check('rig.js: the 3 cam levers point away from the blank', away);
  t.check('rig.js: the 3 cams stay inside obstacles()\' sweep circle and height', inside);

  // ---- the reach shown over each clamp ---------------------------------------------------------------------
  {
    const reach = Object.fromEntries(F.CLAMPS.map(([r, s], i) => [clampName(r, s), 12 + i])), gone = clampName(...F.CLAMPS[0]);
    const tags = opts => rigParts(fx, 6.35, opts).filter(p => p.tag), all = tags({shoes: 'tipbolt', reach});
    t.check('rig.js: every tip-bolt clamp shows its own reach, over its fence bolt', all.length === F.CLAMPS.length &&
      F.CLAMPS.every(([r, s]) => {
        const name = clampName(r, s), {tag} = all.find(p => p.name === name), [x, y] = railPoint(r, s, F.CLAMP_SET);
        const head = rigParts(fx, 6.35, {shoes: 'tipbolt', reach}).find(p => p.name === `${name} bolt`);
        return tag.text === `${reach[name]} mm` && near(tag.at[0], x) && near(tag.at[1], y) && tag.at[2] > head.at[2] + head.cylinder.h;
      }), {detail: JSON.stringify(all.map(p => [p.name, p.tag]))});
    t.check('rig.js: a clamp taken off keeps its reach, for when it goes back; none is shown for one not fitted or for other clamps; before a sheet is planned each shows its least',
      tags({shoes: 'tipbolt', reach, parked: {[gone]: 1}}).find(p => p.name === gone)?.tag.text === `${reach[gone]} mm` && !tags({shoes: 'tipbolt', reach, absent: [gone]}).some(p => p.name === gone) &&
      tags({reach}).length === 0 && tags({shoes: 'tipbolt'}).length === F.CLAMPS.length && tags({shoes: 'tipbolt'}).every(p => p.tag.text === '12 mm'));
  }

  // ---- fence and zero seat: already in work coordinates ---------------------------------------------------
  const fence = mesh[RIG_FILES.fence], fb = bounds(fence);
  t.check('rig fence: spans the lug (ZF_LUG[0]) to PX/PY + RW, 0 to RH', near(fb[0][0], F.ZF_LUG[0]) && near(fb[0][1], F.PX + F.RW) &&
    near(fb[1][0], F.ZF_LUG[0]) && near(fb[1][1], F.PY + F.RW) && near(fb[2][0], 0) && near(fb[2][1], F.RH),
    {detail: JSON.stringify(fb)});
  t.check('rig fence: no vertex inside the blank pocket', fence.flat().every(([x, y]) =>
    x <= 1e-3 || x >= F.PX - 1e-3 || y <= 1e-3 || y >= F.PY - 1e-3));
  t.check('rig fence: a D5.5 bolt hole at each of the 10 clamp stations', F.CLAMPS.every(([r, s]) =>
    onCircle(fence, ...railPoint(r, s, F.CLAMP_SET), 2.75) >= 8));
  t.check('rig fence: the zero seat at ZF_AT, a ZF_HOLE bore and a cone out to ZF_TOP, inside the lug ZF_LUG',
    onCircle(fence, F.ZF_AT, F.ZF_AT, F.ZF_HOLE / 2) >= 8 && onCircle(fence, F.ZF_AT, F.ZF_AT, F.ZF_TOP / 2) >= 8 &&
    near(fb[0][0], F.ZF_LUG[0]) && near(fb[1][0], F.ZF_LUG[0]) && F.ZF_AT > F.ZF_LUG[0] && F.ZF_AT < F.ZF_LUG[1],
    {detail: JSON.stringify(fb)});
}
