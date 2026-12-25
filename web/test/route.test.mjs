// Travel around the clamps, at the top of the travel: the ways of every sheet, swept against the fixture by sweep.helper.mjs,
// what is refused, and a run on the simulator with too little Z room to pass over the clamps.
import {readFileSync, readdirSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setFixture, obstacles} from '../fixture.js';
import {sheetsFromNames} from '../dxf.js';
import {DEFAULTS, planSheet, passDepths} from '../cam.js';
import {gcode, dryGcode} from '../gcode.js';
import {walk, describe} from '../walk.js';
import {routeAround, routeWide} from '../route.js';
import {pathToShapeDistance} from '../geom.js';
import {SimGrbl} from '../sim.js';
import {connect} from '../grbl.js';
import {Job, preflight, HOME_LOW} from '../job.js';
import {DXF_DIR} from './paths.helper.mjs';
import {sweep} from './sweep.helper.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const near = (a, b, e = 1e-6) => Math.abs(a - b) <= e;

export default async function (t) {
  const F = setFixture(JSON.parse(readFileSync(join(here, '..', 'fixture.json'), 'utf8')));
  const sheets = sheetsFromNames(readdirSync(DXF_DIR));
  const src = {sheets, dxf: n => readFileSync(join(DXF_DIR, n), 'utf8'), dir: DXF_DIR};
  const LOW = 'low';                                                     // the least room the sheet takes
  const plan = (L, st, room = Infinity) => planSheet(L, {...DEFAULTS, ...st}, [], src, room === LOW ? Math.max(sheets[L].thickness, F.RH) + 3 : room);
  const refusal = (L, st) => { try { plan(L, st, LOW); return ''; } catch (e) { return e.message; } };
  const AROUND = {stickout: 40};

  // ---- the router alone ----
  const wall = [[10, -5], [12, -5], [12, 20], [10, 20]];
  const way = routeAround([0, 0], [20, 0], [wall], 4), whole = [[0, 0], ...way];
  t.check('routeAround: past a wall by its short end, 4 mm clear all along, ending at the target', way.length === 3 && way.at(-1).join() === '20,0' &&
    way.every(p => p[1] <= 0) && pathToShapeDistance(whole, wall) >= 4 - 1e-6, {detail: JSON.stringify(way)});
  t.check('routeAround: nothing in the way is one straight move', JSON.stringify(routeAround([0, 0], [0, 9], [wall], 4)) === '[[0,9]]');
  t.check('routeAround: a target too near a shape has no way', routeAround([0, 0], [14, 0], [wall], 4) === null);

  const slot = h => [[[10, h], [12, h], [12, 900], [10, 900]], [[10, -900], [12, -900], [12, 0], [10, 0]]], box = [-20, -30, 50, 40];
  const wide = (a, b, sh, within = null) => { const w = routeWide(a, b, sh, 1.5, 1, within); return w && Math.min(...sh.map(s => pathToShapeDistance([a, ...w], s))) - 1.5; };
  const gaps = [wide([-5, 0], [30, 0], [wall]), wide([-5, 7], [35, 7], slot(14), box), wide([-5, 4], [35, 4], slot(8), box)];
  t.check('routeWide: 9 mm where there is room for it, less in a narrow gap, no way under 3', gaps[0] >= 9 - 1e-6 && near(gaps[1], 5.5, 1e-6) && gaps[2] === null, {detail: JSON.stringify(gaps)});
  t.check('routeWide: a `clear` over the gap that fits leaves no way', routeWide([-5, 7], [35, 7], slot(14), 1.5, 5.4, box) !== null && routeWide([-5, 7], [35, 7], slot(14), 1.5, 5.6, box) === null);
  {
    const p = plan('J', AROUND, LOW), obs = obstacles(p.T, [], {}, 'tipbolt', p.reach).filter(o => o.name.startsWith('front@15'));
    const back = [p.pockets.at(-1).path[0], ...p.routes.at(-1)], gap = Math.min(...obs.map(o => pathToShapeDistance(back, o.shape))) - DEFAULTS.bit_d / 2;
    t.check('J: the way back passes the front left clamp 9 mm clear', gap >= 9 - 1e-6, {detail: String(gap)});
  }

  // ---- every sheet, the cut and the dry run ----
  let bent = 0;
  for (const L of 'CDEFGHIJK') {
    const p = plan(L, AROUND, LOW), over = plan(L, AROUND, 44), low = Math.max(p.T, F.RH) + 3;
    const cuts = ls => ls.filter(l => /^G1/.test(l)).join();
    for (const [what, lines, plain] of [['cut', gcode(p), gcode(over)], ['dry run', dryGcode(p), dryGcode(over)]]) {
      const ends = [...walk(lines, [F.ZF_AT, F.ZF_AT, 10])].map(r => r.pos), first = lines.findIndex(l => /^G0 X/.test(l));
      // swept from the zero corner, where the run starts
      const from = sweep(p, ['G0 X-25 Y-25 Z10', ...lines], F);
      t.check(`${L}, ${what}: around the clamps nothing is touched, 3 mm or more beside and over everything, never above Z${low}`,
        !from.hits.length && from.moves > 0 && from.gap >= 3 - 1e-3 && from.over >= 3 - 1e-6 && near(Math.max(...ends.slice(4).map(q => q[2])), low),
        {detail: JSON.stringify([from.hits.slice(0, 2), from.gap, from.over])});
      t.check(`${L}, ${what}: the cutting moves are the same with 44 mm of room, and it ends at the zero corner`, cuts(lines) === cuts(plain) && first > 0 &&
        ends.at(-1).slice(0, 2).join() === `${F.ZF_AT},${F.ZF_AT}` && lines.at(-1) === 'M2');
    }
    bent += p.routes.filter(r => r.length > 1).length;
    t.check(`${L}: one way to each pocket and one back`, p.routes.length === p.pockets.length + 1 && p.routes.every((r, k) => k === p.pockets.length || r.at(-1).join() === p.pockets[k].path[0].join()));
  }
  t.check('some ways go round something', bent > 0, {detail: String(bent)});
  {
    const p = plan('J', AROUND, LOW), straight = {...p, routes: p.routes.map(r => [r.at(-1)])};
    t.check('control: the same sheet with straight moves at that height hits a clamp or a cam', sweep(p, ['G0 X-25 Y-25 Z10', ...gcode(straight)], F).hits.length > 0);
    t.check('the plan screen says where the run starts', describe(p, gcode(p), {passDepths, clamps: F.CLAMPS}).some((l, i, a) => /^: Travel \| at Z9\.35, as high as the machine goes, around every clamp and cam$/.test(l) && /^: Start and end \| the zero corner, where the bit goes down to Z0 first and last/.test(a[i + 1])));
    t.check('no setting for the travel height or for going around', !['safe_z', 'around', 'dry_gap'].some(k => k in DEFAULTS));
    t.check('the travel height is the room there is, to 0.1 mm; 32.5 with the zero not known', [[22.04, 22], [32.5, 32.5], [44, 44], [51.27, 51.2], [Infinity, 32.5], [undefined, 32.5]]
      .every(([room, z]) => planSheet('J', {...DEFAULTS, ...AROUND}, [], src, room).st.travel_z === z) && plan('J', {...AROUND, safe_z: 10, around: false}, 44).st.travel_z === 44);
    const why = (room, st = {}) => { try { plan('J', {...AROUND, ...st}, room); return ''; } catch (e) { return e.message; } };
    t.check('less room than the sheet takes is refused, so the travel never comes nearer the switch', why(9.35) === '' && /only 9\.30 mm over the zero .*takes 9\.35/.test(why(9.3)) && /takes 21\.85/.test(why(21.2, {stickout: 45, clear_z: 15.5})), {detail: why(9.3)});
    const says = (room, lift) => describe(plan('J', AROUND, room), gcode(plan('J', AROUND, room)), {passDepths, clamps: F.CLAMPS}, lift).find(l => l.startsWith(': Travel |'));
    t.check('the plan screen: the height with the lift, and that it is only drawn while the zero is not known', says(37, 7).startsWith(': Travel | at Z44, as high') && says(Infinity, 0).startsWith(': Travel | drawn at Z32.5 until the zero is set'), {detail: says(37, 7)});
    let straightNear = 0;
    for (const L of 'CDEFGHIJK') {
      const h = plan(L, AROUND, 44), obs = obstacles(h.T, [], {}, 'tipbolt', h.reach), seat = [F.ZF_AT, F.ZF_AT];
      const beside = ways => Math.min(...ways.map((w, k) => [k ? ways[k - 1].at(-1) : seat, ...w]).flatMap(w => obs.map(o => pathToShapeDistance(w, o.shape)))) - DEFAULTS.bit_d / 2;
      const gap = beside(h.routes), xy = ls => [seat, ...ls.filter(l => /^G0 X/.test(l)).slice(1, -1).map(l => l.match(/-?[\d.]+/g).slice(1).map(Number))];
      const sent = [gcode(h), dryGcode(h)].map(ls => JSON.stringify(xy(ls)) === JSON.stringify([seat, ...h.routes.flat().map(q => q.map(v => +v.toFixed(3)))]));
      if (beside(h.routes.map(w => [w.at(-1)])) < 3) straightNear++;
      t.check(`${L}, 44 mm of room, above everything: still 3 mm or more beside every clamp, bolt and cam, in the cut and the dry run`, h.st.travel_z === 44 && !h.tall && gap >= 3 - 1e-3 && sent.every(Boolean), {detail: `${gap} ${sent}`});
    }
    t.check('control: straight ways would cross a clamp or a cam on some sheets', straightNear > 0, {detail: String(straightNear)});
    for (const L of 'CDEFGHIJK') {
      const h = plan(L, AROUND, 22.04), low = plan(L, AROUND, LOW), z = l => [...walk(l, [F.ZF_AT, F.ZF_AT, 10])].map(r => r.pos[2]);
      const cut = sweep(h, ['G0 X-25 Y-25 Z10', ...gcode(h)], F), dry = sweep(h, ['G0 X-25 Y-25 Z10', ...dryGcode(h)], F);
      t.check(`${L}, 22.04 mm of room: it travels at Z22, touches nothing, and the dry run comes down only to Z0 in the zero corner`, h.st.travel_z === 22 && h.routes && low.st.travel_z < 16 && !cut.hits.length && !dry.hits.length &&
        cut.gap >= 3 - 1e-3 && dry.gap >= 3 - 1e-3 && Math.max(...z(gcode(h))) === 22 && z(dryGcode(h).filter(l => !l.startsWith('G1 Z0 '))).slice(5).every(v => v === 22) &&
        dryGcode(h).filter((l, i, all) => l.startsWith('G1 Z0 ') && all[i - 1] === 'G0 X-25 Y-25').length === 2, {detail: JSON.stringify([h.st.travel_z, cut.hits.slice(0, 2), dry.hits.slice(0, 2), cut.gap, dry.gap])});
    }
  }

  // ---- refused ----
  t.check('a sheet that needs a clamp taken off is refused, and says a longer stick-out', /needs a clamp out of the way.*longer stick-out/.test(refusal('C', {stickout: 27.5})));
  t.check('a nut that would not pass over the bolt heads is refused', /the collet nut would not pass/.test(refusal('J', {stickout: 20})));

  {
    t.check('a `clear` over 3 mm is kept on the ways too', ['E', 'G'].every(L => {          // the plain clamps leave room for 5 mm
      const p = plan(L, {...AROUND, tipbolt: false, clear: 5}, LOW), obs = obstacles(p.T, [], {}, false, p.reach);
      return p.routes.map((r, k) => [k ? p.routes[k - 1].at(-1) : [F.ZF_AT, F.ZF_AT], ...r]).every(w => obs.every(o => pathToShapeDistance(w, o.shape) >= 5 + DEFAULTS.bit_d / 2 - 1e-3));
    }));
    t.check('the shank (6.35 mm wide from 28.6 mm up) travels over every clamp and bolt head', ['C', 'J'].every(L => {
      const s = plan(L, AROUND, LOW); return s.st.travel_z + 28.6 > Math.max(...obstacles(s.T, [], {}, 'tipbolt', s.reach).map(o => o.top)) + 3; }));
    const page = readFileSync(join(here, '..', 'index.html'), 'utf8');
    t.check('the homing question warns of a bit lower than the clamps and the cams', /Home the machine\?[\s\S]*tip at the top is not higher than everything there \(clamps, their bolts, the cams\)[\s\S]*homeYes/.test(page));
  }

  // ---- a run with 16.5 mm of room, less than the clamps are high ----
  for (const what of ['cut', 'dry run']) {
    const sim = new SimGrbl(), g = await connect(sim, sim.clock), idle = s => s.startsWith('Idle');
    await g.command('$H', 30);
    await g.command('G53 G0 X-380 Y-360 Z-6.5'); await g.waitState(idle, 30);
    await g.command('G10 L20 P1 X-25 Y-25 Z10');                 // Z10 at machine -6.5: 16.5 mm of room
    const p = plan('J', AROUND, LOW), lines = what === 'cut' ? gcode(p) : dryGcode(p), over = plan('J', {stickout: 40});
    t.check(`${what}, 16.5 mm of room: over the clamps is refused, around them is allowed`, (await preflight(g, over, gcode(over))).some(x => /^Z runs/.test(x)) &&
      (await preflight(g, p, lines)).length === 0, {detail: (await preflight(g, p, lines)).join(' | ')});
    const job = new Job(p, lines), t0 = g.clock.now();
    job.start(g);
    while (!['done', 'error', 'aborted'].includes(job.state) && g.clock.now() - t0 < 3000) { await job.pump(g); await g.clock.sleep(0.01); }
    t.check(`${what}, 16.5 mm of room: the run ends done, at the zero corner`, job.state === 'done' && near(sim.mpos[0], -380, 1e-3) && near(sim.mpos[1], -360, 1e-3), {detail: `${job.state} ${job.message} ${sim.mpos}`});
    for (const [q, note] of [[p, HOME_LOW], [over, '']]) {       // stopped early: only the low run warns before homing
      const j = new Job(q, q === p ? lines : gcode(q)); j.start(g); await j.pump(g); await j.abort(g);
      t.check(`${what}: a stopped run ${note ? 'around the clamps warns' : 'over the clamps does not warn'} about homing with them on`, j.state === 'aborted' &&
        j.message.endsWith('home (key 2) before the next run.' + note), {detail: j.message});
    }
    await g.command('$H', 60); await g.waitStopped(60);
    await g.command('G0 X100 Y100'); await g.waitStopped(30);
    const away = await preflight(g, p, lines);
    t.check(`${what}: from anywhere but the zero corner the run is refused, and says where the head is`, away.length === 1 && /starts at the zero corner \(X-25 Y-25\).*at X100\.0 Y100\.0: press 5 \(back to the zero corner\), or on the zero screen \(key 1\) jog it there/.test(away[0]), {detail: away.join(' | ')});
  }
}
