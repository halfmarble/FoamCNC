// The dry run (gcode.js dryGcode) and the tip-bolt clamps, on every sheet: the program's shape, and the whole cutter swept
// along every move of the cut and of the dry run (sweep.helper.mjs) with each kind of clamp.
import {readFileSync, readdirSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setFixture, clampKind, gripBolt, clampShape, clampHeights, clampTop, obstacles, parkDirection, shapeDistance, tailOut} from '../fixture.js';
import {sheetsFromNames} from '../dxf.js';
import {DEFAULTS, planSheet} from '../cam.js';
import {gcode, dryGcode, dryFeed, f3} from '../gcode.js';
import {summary, describe, describeDry} from '../walk.js';
import {passDepths} from '../cam.js';
import {clampItem, clampsIn, checklist, dryChecklist, stopSteps, SPINDLE_ITEM, DRY_SPINDLE_ITEM} from '../job.js';
import {DXF_DIR} from './paths.helper.mjs';
import {PLAIN} from './plain.helper.mjs';
import {sweep} from './sweep.helper.mjs';
import {routeLines} from '../viewmodel.js';

const here = dirname(fileURLToPath(import.meta.url));
const near = (a, b, e = 1e-6) => Math.abs(a - b) <= e;

export default async function (t) {
  const F = setFixture(JSON.parse(readFileSync(join(here, '..', 'fixture.json'), 'utf8')));
  const sheets = sheetsFromNames(readdirSync(DXF_DIR));
  const src = {sheets, dxf: n => readFileSync(join(DXF_DIR, n), 'utf8'), dir: DXF_DIR};
  const letters = [...'CDEFGHIJK'];
  const plan = (L, st, room) => planSheet(L, {...DEFAULTS, ...st}, [], src, room);

  // ---- the tip-bolt clamps, against the design's numbers -------------------------------------------------------
  const TIP = {tipbolt: true, stickout: 33};        // the least stick-out, rounded up
  for (const [T, seat, top, reach] of [[12.7, 23.6, 29.5, 12], [6.35, 22.15, 27.7, 12.85]]) {
    const g = gripBolt(T), ys = clampShape('front', 111, 0, 'tipbolt', T).map(p => p[1]), xs = clampShape('right', 102, 0, 'tipbolt', T).map(p => p[0]);
    t.check(`tip-bolt clamps, ${T} mm: bar top 21.96 at the leaned tip, fence bolt head 26.1, grip bolt head ${seat} to ${top}, reach ${reach}, tails 88.2 and 28.5 outside the rails' inner faces`,
      near(clampTop(T, 'tipbolt'), 21.96, 0.005) && near(clampHeights(T, 'tipbolt')[1], 26.1) && near(g.seat, seat) && near(g.top, top) && near(g.reach, 6.35) &&
      near(Math.max(...ys), reach) && near(Math.min(...ys), -88.187, 0.002) && near(Math.min(...xs), F.PX - reach) && near(Math.max(...xs), F.PX + 28.513, 0.002), {detail: JSON.stringify([g, ys, xs])});
  }
  const on = obstacles(6.35, [], {}, 'tipbolt'), off = obstacles(6.35, [], {'front@15': 1}, 'tipbolt'), mine = l => l.filter(o => o.name.startsWith('front@15')).map(o => o.name);
  t.check('a tip-bolt clamp is a bar and two bolt heads; parked, all three are gone and nothing else is', mine(on).join() === 'front@15,front@15 bolt,front@15 grip bolt' &&
    mine(off).length === 0 && off.length === on.length - 3 && parkDirection('front', 15, 6.35, [], 'tipbolt') === 1);
  t.check('clampKind: tipbolt wins over shoes', clampKind({tipbolt: true, shoes: true}) === 'tipbolt' && clampKind({shoes: true}) === true && clampKind({}) === false);

  // ---- every sheet, every pocket, every kind of clamp, the cut and the dry run: nothing is touched -------------
  const kinds = [['1/4 and 1/2 in', PLAIN], ['shoes', {...PLAIN, shoes: true}], ['tip-bolt', TIP]];
  let pockets = 0;
  for (const [name, st] of kinds) {
    for (const L of letters) {
      const p = plan(L, st), cut = sweep(p, gcode(p), F), dry = sweep(p, dryGcode(p), F), flat = sweep(p, dryGcode(p).filter(l => !l.startsWith('G1 Z0 ')), F);
      if (name === 'tip-bolt') pockets += p.pockets.length;
      t.check(`${L}, ${name} clamps: the cut's ${cut.moves} moves and the dry run's ${dry.moves} touch nothing on the fixture`,
        cut.moves > 0 && dry.moves > 0 && !cut.hits.length && !dry.hits.length && cut.gap >= 1 - 1e-6 && dry.gap >= 1 - 1e-6 &&
        cut.over >= 3 - 1e-6 && dry.over >= 3 - 1e-6 && p.pockets.every(q => !q.clamps.length),
        {detail: JSON.stringify([cut, dry].map(({hits, gap, over}) => ({hits: hits.slice(0, 2), gap, over})))});
      t.check(`${L}, ${name} clamps: but for Z0 at its start and end the dry run stays at the height it travels at, Z${p.st.travel_z}`,
        near(flat.lowest, p.st.travel_z) && near(dry.lowest, 0));
    }
  }
  t.check('the tip-bolt sweep covered all the pockets of the 9 sheets', pockets === letters.reduce((n, L) => n + plan(L, {}).pockets.length, 0) && pockets > 40, {detail: String(pockets)});
  // the sweep sees a hit when there is one: the same programs with the clamps' tips 25 mm further in
  const pe = plan('E', {}), pf = {...pe, st: {...DEFAULTS, ...TIP}, reach: Object.fromEntries(Object.entries(pe.reach).map(([k, v]) => [k, v + 25]))};
  t.check('control: with the tips 25 mm further in, the sweep of sheet E reports hits', sweep(pf, gcode({...pf, pockets: pf.pockets.map(q => ({...q, clamps: []}))}), F).hits.length > 0);
  const gaps = letters.map(L => { const p = plan(L, {}); return Math.min(...obstacles(p.T, [], {}, 'tipbolt', p.reach).filter(o => o.kind === 'clamp').flatMap(o => p.pockets.map(q => shapeDistance(o.shape, q.outline)))); });
  t.check('the planned reach leaves every pocket of the 9 sheets 3 mm or more from every tip-bolt clamp', gaps.length === 9 && gaps.every(g => g >= 3 - 1e-6), {detail: gaps.map(g => g.toFixed(2)).join()});

  // ---- short stick-out: tip-bolt clamps that are in the way are taken off at a stop, in the dry run too ----------
  {
    const p = plan('C', {...TIP, stickout: 27.5}), cut = gcode(p), dry = dryGcode(p);
    const stops = ls => ls.filter(l => l.startsWith('(@STOP'));
    t.check(`C, tip-bolt, stick-out 27.5: ${stops(cut).length} stops, the same ones in the dry run, each saying take off or put back`,
      stops(cut).length > 0 && stops(cut).join() === stops(dry).join() && stops(cut).every(l => (/park: .*fence bolt.*lift the clamp off with the loose pad under it/.test(l) || /unpark: .*put clamp .* back, tip [\d, ]+ mm.*the loose pad under its grip bolt/.test(l)) && !/swing|slide|grip bolt of/.test(l)));
    t.check('C, tip-bolt, stick-out 27.5: the stops name stations, not bolts', p.pockets.every(q => q.clamps.every(n => /^(front|back|left|right)@[\d.]+$/.test(n))), {detail: p.pockets.map(q => q.clamps.join()).join(' | ')});
    const a = sweep(p, cut, F), b = sweep(p, dry, F);
    t.check('C, tip-bolt, stick-out 27.5: with the clamps taken off at the stops nothing is touched', !a.hits.length && !b.hits.length, {detail: a.hits.concat(b.hits).slice(0, 3).join(' | ')});
    const low = sweep({...p, st: {...p.st, stickout: 26}}, gcode({...p, pockets: p.pockets.map(q => ({...q, clamps: []}))}), F);
    t.check('control: with the stops left out and the nut 1.5 mm lower the sweep reports a grip bolt', low.hits.some(h => /nut into .* grip bolt/.test(h)), {detail: low.hits.slice(0, 2).join(' | ')});
  }
  {
    const p = plan('J', {...TIP, stickout: 27.5}), stops = gcode(p).filter(l => l.startsWith('(@STOP'));
    t.check('J, tip-bolt, stick-out 27.5: on a 1/4 in sheet the stops do not speak of a pad', stops.length > 0 && !stops.some(l => l.includes('pad')), {detail: stops.join(' | ')});
  }

  // ---- the dry run's program -------------------------------------------------------------------------------------
  for (const L of letters) {
    const p = plan(L, {}), dry = dryGcode(p), cut = gcode(p);
    const loops = dry.filter(l => l.startsWith('G1 X')), downs = dry.flatMap((l, i) => /^G1 Z/.test(l) ? [`${dry[i - 1]}|${l}`] : []), z = p.st.travel_z;
    const xy = l => l.replace(/ F.*/, '');
    const rapids = ls => ls.filter(l => /^G0 X/.test(l)), seat = `G0 X${F.ZF_AT} Y${F.ZF_AT}`, way = routeLines(dry, p.T, [F.ZF_AT, F.ZF_AT]), drawn = way.filter(m => m.a[2] === m.b[2]);
    const lastPass = q => [...q.path.slice(1), q.path[0]].map(([x, y]) => `G1 X${f3(x)} Y${f3(y)}`);
    t.check(`${L}: the dry run has no M3 and goes down only to Z0 in the zero corner, first and last, M5 before the first move, and traces every pocket's cutting path once at Z${f3(z)}`,
      !dry.some(l => /M3/.test(l.replace(/\(.*?\)/g, ''))) && dry.indexOf('M5') < dry.findIndex(l => l.startsWith('G0')) &&
      downs.join() === Array(2).fill(`${seat}|G1 Z0 F${f3(p.st.plunge)}`).join() && loops.every(l => !l.includes('Z') && l.endsWith(' F2000')) && loops.map(xy).join() === p.pockets.flatMap(lastPass).join() &&
      dry.filter(l => /^G0 Z/.test(l)).every(l => l === `G0 Z${f3(z)}`) && rapids(dry).join() === rapids(cut).join() && rapids(dry).at(-1) === seat);
    t.check(`${L}: the dry run's path is drawn from the zero corner to the first pocket, and from the last one back to it`,
      drawn[0].travel && drawn[0].a.join() === [F.ZF_AT, F.ZF_AT, z].join() && drawn.at(-1).travel && drawn.at(-1).b.join() === [F.ZF_AT, F.ZF_AT, z].join() && way.every(m => m.air) && way.filter(m => m.b.join() === [F.ZF_AT, F.ZF_AT, 0].join()).length === 1, {detail: JSON.stringify([drawn[0], drawn.at(-1)])});
    t.check(`${L}: the dry run takes less than half the cut's time`, summary(p, dry).seconds < summary(p, cut).seconds / 2,
      {detail: `${summary(p, dry).seconds.toFixed(0)} s of ${summary(p, cut).seconds.toFixed(0)}`});
  }
  {
    const q = plan('J', {feed: 1200, dry_speed: 1.5}), dry = dryGcode(q);
    t.check('dry_speed is used: 1.5 times 1200 give F1800; the feed never exceeds 2000 or drops under the cut\'s',
      dry.filter(l => l.startsWith('G1 X')).every(l => l.endsWith(' F1800')) &&
      dryFeed({feed: 1200, dry_speed: 5}) === 2000 && dryFeed({feed: 2500, dry_speed: 2}) === 2500);
    t.check('summary: a feed over an axis\'s rate is held to it (200 mm along X at F6000 takes 6 s)',
      near(summary(null, ['G0 X0 Y0', 'G1 X200 F6000']).seconds, 6));
    t.check('describeDry: a lift is in the height, and the feed is told', /Z37\.5, 31\.15 mm over the foam\n: Feed \| 2000 mm\/min/.test(describeDry(plan('J', {}), dryGcode(plan('J', {})), 5)));
  }
  // ---- words ------------------------------------------------------------------------------------------------------
  const p = plan('J', TIP), deps = {passDepths, clamps: F.CLAMPS};
  t.check('the plan names the tip-bolt clamps and their bolts, and the dry run', describe(p, gcode(p), deps).some(l =>
    l.includes('Tip-bolt (100 mm front and back, 40 mm left and right; fence bolts M5x18, grip bolts M5x18 with the ball)')) && /^# Dry run \(D\)\n: Spindle \| off\n.* Z32\.5, 26\.15 mm over the foam/.test(describeDry(p, dryGcode(p))));
  t.check('where a clamp\'s scale is read stands in the checklist, the plan and the put-back stops', /fence bolt's head nearer the tip, not at the rail/.test(clampItem(p, F)) &&
    describe(p, gcode(p), deps).some(l => /slid in past its rail, read at the fence bolt's head/.test(l)) && describe(p, gcode(p), deps).includes('| back | 34, 38, 14, 14 |') &&
    gcode(plan('C', {...TIP, stickout: 27.5})).filter(l => /^\(@STOP unpark/.test(l)).every(l => /mm past the rail's inner face, a scale read at the fence bolt head's edge nearer the tip/.test(l) && !/[()]/.test(l.slice(1, -1))));
  t.check('a ruler\'s check of each clamp: 52 mm outside the fence bolt at reach 40, 20 at 72, and the checklist tells it', near(tailOut('front@15', 40, 6.35), 52.187, 0.01) &&
    near(tailOut('front@15', 72, 6.35), 20.187, 0.01) && near(tailOut('back@245', 14, 6.35), 78.187, 0.01) && near(tailOut('left@102', 16, 6.35), tailOut('right@102', 16, 6.35), 0.01) && tailOut('left@102', 16, 6.35) > 15 && /\| Clamp \| Scale, mm \| Ruler, mm \|\n\| front@15 \| 40 \| 52 \|\n[^]*\| right@102 \| 16 \| 17 \|\n[^]*from the middle of the fence bolt out to the heel/.test(clampItem(p, F)), {detail: clampItem(p, F)});
  t.check('the checklist asks for a downcut bit', checklist(p, F).some(l => /: Bit \| D3\.175 mm, downcut/.test(l)));
  t.check('clampItem: how the tip-bolt clamps are set, the pad on a 1/2 in sheet; nothing is swung', /to 1 mm\n[^]*slid in past its rail's inner face[^]*Heel on the board, bar leaning back[^]*grip bolt tight/.test(clampItem(p, F)) && !/swung/i.test(clampItem(p, F)) &&
    clampItem(plan('C', TIP), F).includes('grip bolts M5x10 with the loose pad'));
  t.check("clampItem: with the ball it asks for the grip bolt's end 1.6 mm out and names an older ball's M5x12; not with the pad",
    /end 1\.6 mm out of its ball, two turns past flush.*older ball with no hole takes an M5x12/.test(clampItem(plan('J', TIP), F)) && !clampItem(plan('C', TIP), F).includes('ball'));
  {
    const q = plan('I', {...TIP, stickout: 20}), item = clampItem(q, F), said = describe({...q, absent: ['back@111']}, gcode(q), deps);
    t.check('the clamps a sheet takes off stand right under the numbers, before how to read them', /\| right@102 \| \d+ \| \d+ \|\n# Taken off at this sheet's stops, lit in the view \(\d+\)\n- back@15\n/.test(item) && item.indexOf('# Taken off') < item.indexOf('# How to read them'), {detail: item});
    t.check('the plan: a clamp not fitted keeps its place in its rail\'s row; each stop says what is moved, with no raw words', said.some(l => /^\| back \| \d+, not fitted, \d+, \d+ \|$/.test(l)) &&
      said.includes('- **Stop 1, pocket 1/3:** take out the fence bolt of clamp back@15') && said.includes('- **Stop 2, pocket 1 done:** put clamp back@15 back') && !said.some(l => /park:/.test(l)), {detail: said.join('\n')});
    const off = ['front@15', 'back@245'], j = clampItem(plan('J', TIP), F, off), full = clampItem(plan('J', TIP), F);
    t.check('the clamp item names every clamp not fitted, in the table and in a warning; none, and no such words, when all are', j.startsWith('# Set the 8 fitted clamps again') &&
      off.every(n => j.includes(`\n| ${n} | not fitted | - |\n`)) && j.includes('\n! **Not fitted: front@15, back@245**, as ticked') && j.includes('\nNo clamp has to come off during this sheet: none is lit.\n') &&
      full.startsWith('# Set all 10 clamps again') && !/not fitted/i.test(full), {detail: j});
    const all = clampsIn(F), but = n => clampItem(plan('J', TIP), F, all.slice(0, n));
    t.check('the clamp item with one clamp left, and with none', but(9).startsWith('# Set the 1 fitted clamp again for') && but(10).startsWith('# No clamp is fitted: nothing holds the sheet\n! **Not fitted: front@15,') &&
      !but(10).includes('Fit each one'), {detail: but(10)});
    t.check('the plan names the clamps not fitted', said.includes('# Clamps: 9, not fitted: back@111'), {detail: said.join('\n')});
    const two = stopSteps(plan('C', {tipbolt: false}), 'pocket 1/9: loosen and swing clamp a along its rail, toe left; b along its rail, toe right', true);
    t.check('stopSteps: every swung clamp has its verb', two === '# Pocket 1/9\n- loosen and swing clamp a along its rail, toe left\n- loosen and swing clamp b along its rail, toe right', {detail: two});
  }
  const dry = dryChecklist(p, F), cut = checklist(p, F);
  t.check('dryChecklist: the cut\'s first six items, then the spindle off and hands clear; no spindle test', dry.length === 8 && cut.length === 8 &&
    dry.slice(0, 6).join() === cut.slice(0, 6).join() && dry[6] === DRY_SPINDLE_ITEM && !dry.includes(SPINDLE_ITEM));
  t.check('checklist: the tip-bolt clamps\' greatest heights (28 mm heads, bars 22.0)', cut[5].includes('allowed | 28 mm') && cut[5].includes('bars | 22.0 mm'), {detail: cut[5]});
}
