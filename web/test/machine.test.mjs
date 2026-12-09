// machine.js: every part's group and source, which groups each axis moves, the base against the moving groups at the
// travel corners, and the bit, collet nut and spindle body against the settings.
// Also the spindle and holder against the fixed Z frame, every 0.5 mm of the Z travel.
// Approximation: each part is taken as its axis-aligned bounding box (a cylinder too, a label too), the base is tested
// only at the 8 corners of the travel (not the way between them), and an overlap of TOUCH or less counts as touching (the V-wheels
// run on the rails, the bit tip stands on the spoilboard).
import {DEFAULTS} from '../cam.js';
import {TRAVEL} from '../job.js';
import {GROUPS, HOME_FRONT_LEFT, buildMachine, cameraViews, groupOffsets} from '../machine.js';

const TOUCH = 0.1;

const boxOf = (p, offset) => ({
  min: p.at.map((v, k) => v + offset[k] - p.size[k] / 2), max: p.at.map((v, k) => v + offset[k] + p.size[k] / 2),
});
const overlap = (a, b) => [0, 1, 2].every(k => Math.min(a.max[k], b.max[k]) - Math.max(a.min[k], b.min[k]) > TOUCH);

/** ["base part / moving part at x,y,z"] for every overlap at the 8 travel corners. */
function crashes(parts, travel = TRAVEL) {
  const [tx, ty, tz] = travel, out = [];
  const base = parts.filter(p => p.group === 'base'), moving = parts.filter(p => p.group !== 'base');
  for (const x of [-tx, 0]) {
    for (const y of [-ty, 0]) {
      for (const z of [0, tz]) {
        const at = groupOffsets([x, y, z]);
        for (const m of moving) {
          const mb = boxOf(m, at[m.group]);
          for (const b of base) if (overlap(mb, boxOf(b, at.base))) out.push(`${b.name} / ${m.name} at ${x},${y},${z}`);
        }
      }
    }
  }
  return out;
}

export default async function (t) {
  const parts = buildMachine();
  const named = (list, name) => list.find(p => p.name === name);
  const bad = parts.filter(p => !GROUPS.includes(p.group) || !['travel', 'photo', 'caliper'].includes(p.source) ||
    !['box', 'cylX', 'cylY', 'cylZ', 'text'].includes(p.shape) || p.size.length !== 3 || p.at.length !== 3 ||
    !p.size.every(v => v > 0) || !p.at.every(Number.isFinite) || !Number.isInteger(p.colour));
  t.check('machine: every part has a group, a source, a shape, a size, a place and a colour',
    parts.length > 0 && bad.length === 0, {detail: `${bad.length} of ${parts.length} bad: ${bad.map(p => p.name)}`});
  t.check('machine: part names are unique', new Set(parts.map(p => p.name)).size === parts.length);
  // the Z groups: only the spindle and its holder ride with the carriage
  const expected = {
    base: ['mdf left', 'mdf right', 'Y rail left', 'front plate', 'Home button', 'E-stop button', 'corner bracket',
      'controller board', 'foot 0,0'],
    gantry: ['side plate left', 'Y motor right', 'V-wheel left 0', 'beam lower'],
    carriage: ['carriage plate', 'carriage wheel 0', 'Z rod left', 'Z rod right', 'Z screw', 'Z motor', 'Z plate bottom',
      'Z plate top', 'Z back plate'],
    zslide: ['spindle body', 'spindle holder', 'collet nut', 'bit'],
  };
  const misplaced = Object.entries(expected).flatMap(([g, names]) => names.filter(n => named(parts, n)?.group !== g));
  t.check('machine: the plan\'s parts are in their groups', misplaced.length === 0, {detail: misplaced.join(', ')});
  t.check('machine: the spoilboard top is Z0',
    ['mdf left', 'mdf right'].every(n => Math.abs(boxOf(named(parts, n), [0, 0, 0]).max[2]) < 1e-9));

  // --- which groups an axis moves, and by how much ---
  const from = [-300, -200, 10];
  for (const [axis, k, groups] of [['X', 0, ['carriage', 'zslide']], ['Y', 1, ['gantry', 'carriage', 'zslide']],
    ['Z', 2, ['zslide']]]) {
    const to = [...from];
    to[k] += 25;
    const a = groupOffsets(from), b = groupOffsets(to);
    const right = GROUPS.every(g => [0, 1, 2].every(i =>
      b[g][i] - a[g][i] === (i === k && groups.includes(g) ? 25 : 0)));
    t.check(`machine: a move in ${axis} moves only ${groups.join(', ')}, by as much, along ${axis}`, right,
      {detail: JSON.stringify([a, b])});
  }
  const tip = [-123, -45, 6.5];
  const bit = boxOf(named(parts, 'bit'), groupOffsets(tip).zslide);
  t.check('machine: the posed bit\'s lowest point is the tip position given',
    Math.abs((bit.min[0] + bit.max[0]) / 2 - tip[0]) < 1e-9 && Math.abs((bit.min[1] + bit.max[1]) / 2 - tip[1]) < 1e-9 &&
    Math.abs(bit.min[2] - tip[2]) < 1e-9, {detail: JSON.stringify(bit)});
  let threw = false;
  try { groupOffsets([0, NaN, 0]); } catch { threw = true; }
  t.check('machine: a tip position that is not three numbers is refused', threw);

  // --- the base against what moves ---
  for (const [name, opts] of [['the default settings', {}], ['a 12 mm stick-out', {settings: {stickout: 12}}],
    ['the home corner flipped', {homeFrontLeft: false}]]) {
    const hit = crashes(buildMachine(opts));
    t.check(`machine: no base part meets a moving part at the 8 travel corners (${name})`, hit.length === 0,
      {detail: `${hit.length}: ${hit.slice(0, 5).join('; ')}`});
  }
  const post = {name: 'post', group: 'base', shape: 'box', size: [10, 10, 200], at: [-TRAVEL[0], -TRAVEL[1], 0],
    colour: 0, source: 'photo'};
  t.check('machine: the corner test sees a post stood in the travel',
    crashes([...parts, post]).some(h => h.startsWith('post / bit')));

  // --- the spindle against the fixed Z frame ---
  const riders = ['bit', 'collet nut', 'spindle body', 'spindle shaft', 'spindle holder', 'spindle holder back'];
  const sliding = parts.filter(p => p.group === 'zslide').map(p => p.name);
  t.check('machine: only the spindle and its holder ride on the Z slide',
    JSON.stringify([...sliding].sort()) === JSON.stringify([...riders].sort()), {detail: sliding.join(', ')});
  // the holder's back slides on the rods and the screw; any other overlap of a rider with the carriage is a clash
  const slidesOn = (m, c) => m.name === 'spindle holder back' && /^Z (rod|screw)/.test(c.name);
  const clashes = (list, tz) => {
    const out = [];
    for (let z = -0.5; z <= tz; z += 0.5) {
      const at = groupOffsets([0, 0, z]);
      for (const m of list.filter(p => p.group === 'zslide')) {
        for (const c of list.filter(p => p.group === 'carriage')) {
          if (!slidesOn(m, c) && overlap(boxOf(m, at.zslide), boxOf(c, at.carriage))) out.push(`${m.name} / ${c.name} at z ${z}`);
        }
      }
    }
    return out;
  };
  for (const [name, opts] of [['the default settings', {}], ['a 12 mm stick-out', {settings: {stickout: 12}}],
    ['a 35 mm stick-out', {settings: {stickout: 35}}], ['an 80 mm Z travel', {travel: [400, 380, 80]}]]) {
    const hit = clashes(buildMachine(opts), (opts.travel ?? TRAVEL)[2]);
    t.check(`machine: the spindle and holder clear the Z frame over the whole Z travel (${name})`, hit.length === 0,
      {detail: `${hit.length}: ${hit.slice(0, 5).join('; ')}`});
  }
  const tall = buildMachine({travel: [400, 380, 55]});
  t.check('machine: the Z test sees a frame built for less travel than the machine has',
    clashes(tall, 80).some(h => h.includes('Z plate top') || h.includes('Z motor')));
  const raised = parts.map(p => p.name === 'Z plate bottom' ? {...p, at: [p.at[0], p.at[1], p.at[2] + 8]} : p);
  t.check('machine: the Z test sees a bottom plate in the way at the bottom of the travel',
    clashes(raised, TRAVEL[2]).some(h => h.endsWith('Z plate bottom at z -0.5')));
  const reach = (list, tz) => {
    const back = named(list, 'spindle holder back');
    return ['Z rod left', 'Z rod right', 'Z screw'].every(n => {
      const rod = boxOf(named(list, n), [0, 0, 0]);
      return rod.min[2] <= boxOf(back, [0, 0, -0.5]).min[2] && rod.max[2] >= boxOf(back, [0, 0, tz]).max[2];
    });
  };
  t.check('machine: the rods and screw reach past the holder at both ends of the travel',
    reach(parts, TRAVEL[2]) && reach(buildMachine({settings: {stickout: 35}}), TRAVEL[2]));

  // --- the settings ---
  const st = {bit_d: 6, stickout: 27, nut_d: 18, body_d: 40, body_z: 25};
  for (const [name, list, s] of [['cam.js\'s defaults', parts, DEFAULTS], ['other settings', buildMachine({settings: st}), st]]) {
    const at = [0, 0, 0];
    const b = n => boxOf(named(list, n), at);
    const is = (n, d, z0, z1) => named(list, n).size[0] === d && named(list, n).size[1] === d &&
      Math.abs(b(n).min[2] - z0) < 1e-9 && (z1 === null || Math.abs(b(n).max[2] - z1) < 1e-9);
    const nut = s.stickout, body = s.stickout + s.body_z;
    t.check(`machine: bit, collet nut and spindle body have the sizes and heights of ${name}`,
      is('bit', s.bit_d, 0, nut) && is('collet nut', s.nut_d, nut, body) && is('spindle body', s.body_d, body, null),
      {detail: JSON.stringify(['bit', 'collet nut', 'spindle body'].map(n => [named(list, n).size, b(n).min[2]]))});
    const low = list.filter(p => p.group === 'zslide' && p.name !== 'bit' && p.name !== 'collet nut' &&
      boxOf(p, at).min[2] < body - 1e-9);
    t.check(`machine: nothing but bit and nut on the Z slide hangs below the spindle body's bottom (${name})`,
      low.length === 0, {detail: low.map(p => p.name).join(', ')});
  }
  let refused = false;
  try { buildMachine({settings: {nut_d: 0}}); } catch { refused = true; }
  t.check('machine: a setting that is not a positive number is refused', refused);

  // --- travel and the home corner ---
  const small = buildMachine({travel: [300, 300, 55]});
  const same = parts.filter(p => p.source === 'travel')
    .filter(p => JSON.stringify([p.size, p.at]) === JSON.stringify([named(small, p.name).size, named(small, p.name).at]));
  t.check('machine: every part marked "travel" changes with the travel',
    parts.some(p => p.source === 'travel') && same.length === 0, {detail: same.map(p => p.name).join(', ')});
  const flipped = buildMachine({homeFrontLeft: false});
  const plate = list => named(list, 'front plate').at;
  t.check('machine: the front plate is at the X-min, Y-min corner, and flipping puts it at the other one',
    HOME_FRONT_LEFT === true && plate(parts)[0] < -TRAVEL[0] / 2 && plate(parts)[1] < -TRAVEL[1] &&
    plate(flipped)[0] > -TRAVEL[0] / 2 && plate(flipped)[1] > 0, {detail: `${plate(parts)} / ${plate(flipped)}`});
  const board = list => list.filter(p => p.group === 'base' && /mdf|spoil|panel/i.test(p.name)).map(p => boxOf(p, [0, 0, 0]));
  const covers = list => [0, 1].every(k => Math.min(...board(list).map(b => b.min[k])) <= -TRAVEL[k] &&
    Math.max(...board(list).map(b => b.max[k])) >= 0);
  t.check('machine: the spoilboard covers the travel, flipped too', board(flipped).length >= 2 && covers(parts) &&
    covers(flipped), {detail: `${board(flipped).length} panels`});
  const side = list => Math.sign(named(list, 'carriage plate').at[1]);
  const beam = list => Math.sign(list.find(p => p.group === 'gantry' && /beam/i.test(p.name)).at[1]);
  t.check('machine: carriage and beam are on the same side of the bit, and change sides when flipped',
    side(parts) === beam(parts) && side(flipped) === beam(flipped) && side(flipped) === -side(parts));
  const v = cameraViews(TRAVEL, true), w = cameraViews(TRAVEL, false);
  t.check('machine: the photo camera stands in front of the machine, on the other side when flipped',
    v.photo.position[1] < -TRAVEL[1] && w.photo.position[1] > 0 && v.top.position[2] > 1000);
}
