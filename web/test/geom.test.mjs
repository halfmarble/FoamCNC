// geom.js: hand cases for every function (the Clipper2 offset included).
import {offsetRings, offsetPath, simplifyRing, signedArea, isCCW, orient, pathLength, interpolate, distPointSegment,
  distSegmentSegment, segmentsIntersect, pointInRing, segmentToShapeDistance, pathToShapeDistance, circlePolygon,
  hausdorff} from '../geom.js';

const near = (a, b, e = 1e-9) => Math.abs(a - b) <= e;
const sq = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];

function selfIntersects(ring) {
  const n = ring.length;
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    if (j === i + 1 || (i === 0 && j === n - 1)) continue;   // adjacent edges share a vertex
    if (segmentsIntersect(ring[i], ring[(i + 1) % n], ring[j], ring[(j + 1) % n])) return true;
  }
  return false;
}

export default async function (t) {
  // ---- hand cases: offset ----------------------------------------------------------------------------------
  const a8 = offsetRings(sq(0, 0, 10, 10), -1);
  t.check('10 mm square offset -1 is one 8 mm square (area 64)',
    a8.length === 1 && near(Math.abs(signedArea(a8[0])), 64, 1e-6) && isCCW(a8[0]), {detail: `${a8.length} rings`});
  const a8cw = offsetRings(orient(sq(0, 0, 10, 10), false), -1);
  t.check('a clockwise outline gives the same inward result', a8cw.length === 1 && near(signedArea(a8cw[0]), 64, 1e-6));
  const out = offsetRings(sq(0, 0, 10, 10), 1);
  // 100 + perimeter 40 * 1 + pi * 1^2 = 143.14; the arc chord error trims it a hair
  t.check('10 mm square offset +1 has rounded corners (area 143.14)',
    out.length === 1 && Math.abs(signedArea(out[0]) - (100 + 40 + Math.PI)) < 0.01, {detail: String(out[0] && signedArea(out[0]))});
  t.check('a 1.5 mm square offset -1 is empty', offsetRings(sq(0, 0, 1.5, 1.5), -1).length === 0);
  const neck = [[0, 0], [10, 0], [10, 4], [14, 4], [14, 0], [24, 0], [24, 10], [14, 10], [14, 6], [10, 6], [10, 10], [0, 10]];   // two boxes joined by a 2 mm neck
  const split = offsetRings(neck, -1.5875);
  t.check('a neck narrower than the bit splits the pocket into two outer rings', split.length === 2,
    {detail: `${split.length} rings`});
  t.check('offsetPath throws split:2 for that neck and empty for a sliver',
    (() => { try { offsetPath(neck, 1.5875); return false; } catch (e) { return e.message === 'split:2'; } })() &&
    (() => { try { offsetPath(sq(0, 0, 1.5, 1.5), 1.5875); return false; } catch (e) { return e.message === 'empty'; } })());
  t.check('offsetPath: climb true is counter-clockwise, false clockwise',
    isCCW(offsetPath(sq(0, 0, 10, 10), 1.5875, true)) && !isCCW(offsetPath(sq(0, 0, 10, 10), 1.5875, false)));
  // a round-cornered inward offset of a 128-gon is a 128-gon-ish circle of radius R - r: its distance from the centre
  const circ = offsetRings(circlePolygon(0, 0, 10), -1.5875)[0];
  const dev = Math.max(...circ.map(p => Math.abs(Math.hypot(p[0], p[1]) - (10 * Math.cos(Math.PI / 128) - 1.5875))));
  t.check('a 128-gon of radius 10 offset -1.5875 stays within 0.003 mm of the inset chord circle', dev < 0.003, {detail: `${dev}`});

  // ---- hand cases: simplify --------------------------------------------------------------------------------
  const collinear = [[0, 0], [5, 0], [10, 0], [10, 5], [10, 10], [0, 10]];
  const sc = simplifyRing(collinear, 0.01);
  t.check('simplify drops collinear vertices and keeps the corners and the first vertex',
    sc.length === 4 && sc[0][0] === 0 && sc[0][1] === 0, {detail: JSON.stringify(sc)});
  const bump = [[0, 0], [5, 0.005], [10, 0], [10, 10], [0, 10]];
  t.check('simplify drops a 0.005 mm bump at tol 0.01 and keeps it at tol 0.001',
    simplifyRing(bump, 0.01).length === 4 && simplifyRing(bump, 0.001).length === 5);
  const tiny = [[0, 0], [0.001, 0], [0, 0.001]];
  t.check('simplify never leaves fewer than 3 vertices', simplifyRing(tiny, 1).length === 3);
  // a hairpin: DP alone may shortcut the slot's far end across the other arm; topology kept must not
  const hairpin = [[0, 0], [10, 0], [10, 10], [5.01, 10], [5.01, 0.005], [4.99, 0.005], [4.99, 10], [0, 10]];
  const hp = simplifyRing(hairpin, 0.02);
  t.check('simplify keeps topology on a hairpin: result is a simple ring', hp.length >= 3 && !selfIntersects(hp),
    {detail: JSON.stringify(hp)});
  const input = JSON.stringify(collinear); simplifyRing(collinear, 0.01);
  t.check('simplify leaves its input unchanged', JSON.stringify(collinear) === input);

  // ---- hand cases: orientation, length, interpolate --------------------------------------------------------
  const ccwSq = sq(0, 0, 10, 10);
  t.check('signedArea: ccw square +100, cw square -100; isCCW and orient agree',
    signedArea(ccwSq) === 100 && signedArea(ccwSq.slice().reverse()) === -100 && isCCW(ccwSq) &&
    !isCCW(orient(ccwSq, false)) && isCCW(orient(ccwSq.slice().reverse(), true)));
  t.check('orient returns a copy', orient(ccwSq, true) !== ccwSq && orient(ccwSq, true)[0] !== ccwSq[0]);
  t.check('pathLength: closed square 40, open 30, one point 0', pathLength(ccwSq) === 40 && pathLength(ccwSq, false) === 30 &&
    pathLength([[1, 1]]) === 0);
  const at = s => interpolate(ccwSq, s);
  t.check('interpolate walks the closed square: 5 -> (5,0), 15 -> (10,5), 40 -> start, 45 clamps to start, negative to start',
    near(at(5)[0], 5) && near(at(5)[1], 0) && near(at(15)[0], 10) && near(at(15)[1], 5) && near(at(35)[0], 0) &&
    near(at(35)[1], 5) && near(at(40)[0], 0) && near(at(40)[1], 0) && near(at(45)[0], 0) && at(-3)[0] === 0);
  t.check('interpolate on an open path stops at its end', JSON.stringify(interpolate(ccwSq, 99, false)) === '[0,10]');
  const ring = [[0, 0], [1, 0], [2, 0], [2, 2]];
  t.check('interpolate lands on vertices exactly', JSON.stringify(interpolate(ring, 2, false)) === '[2,0]');

  // ---- hand cases: distances -------------------------------------------------------------------------------
  t.check('distPointSegment: beside 3, beyond the end 5, on the segment 0, degenerate segment',
    near(distPointSegment([5, 3], [0, 0], [10, 0]), 3) && near(distPointSegment([13, 4], [0, 0], [10, 0]), 5) &&
    distPointSegment([4, 0], [0, 0], [10, 0]) === 0 && near(distPointSegment([3, 4], [0, 0], [0, 0]), 5));
  t.check('distSegmentSegment: parallel 3 apart, crossing 0, touching 0, skew end to end 5',
    near(distSegmentSegment([0, 0], [10, 0], [0, 3], [10, 3]), 3) && distSegmentSegment([0, 0], [10, 10], [0, 10], [10, 0]) === 0 &&
    distSegmentSegment([0, 0], [10, 0], [10, 0], [10, 5]) === 0 && near(distSegmentSegment([0, 0], [1, 0], [4, 4], [5, 4]), 5));
  const notch = [[0, 0], [10, 0], [10, 10], [5, 10], [5, 5], [4, 5], [4, 10], [0, 10]];
  t.check('pointInRing: inside, outside, inside a concave notch is outside',
    pointInRing([2, 7], notch) && !pointInRing([15, 5], notch) &&
    pointInRing([5, 5], ccwSq) && !pointInRing([4.5, 8], notch));
  const c128 = circlePolygon(0, 0, 3);
  t.check('circlePolygon: 128 vertices, all at radius 3, clockwise from (3,0)',
    c128.length === 128 && c128.every(p => near(Math.hypot(p[0], p[1]), 3)) && near(c128[0][0], 3) && near(c128[0][1], 0) &&
    !isCCW(c128) && near(c128[32][0], 0) && near(c128[32][1], -3) && near(c128[96][1], 3));
  t.check('segmentToShapeDistance: 2 above the square, 0 inside, 0 crossing, 0 touching, diagonal corner 5',
    near(segmentToShapeDistance([0, 12], [10, 12], ccwSq), 2) && segmentToShapeDistance([2, 2], [3, 3], ccwSq) === 0 &&
    segmentToShapeDistance([-5, 5], [15, 5], ccwSq) === 0 && segmentToShapeDistance([10, 10], [12, 12], ccwSq) === 0 &&
    near(segmentToShapeDistance([13, 14], [20, 14], ccwSq), 5));
  t.check('pathToShapeDistance on the 128-gon bolt head: line 2 from it, line through it, closed loop around it',
    near(pathToShapeDistance([[-10, 5], [10, 5]], c128), 2) && pathToShapeDistance([[-10, 0], [10, 0]], c128) === 0 &&
    near(pathToShapeDistance([[5, -10], [5, 10]], c128), 2) &&
    pathToShapeDistance(sq(-5, -5, 5, 5), c128, true) > 1.99 && pathToShapeDistance([[0, 0], [0.5, 0.5]], c128) === 0);
  t.check('pathToShapeDistance: a closed loop is one edge longer than the open polyline',
    pathToShapeDistance([[-10, 5], [10, 5], [10, 6]], c128, false) > 1.99 &&
    near(pathToShapeDistance([[-10, 5], [10, 5], [10, 6], [-10, -0.5]], c128, true), 0) &&
    pathToShapeDistance([[-10, 5], [10, 5], [10, 6], [-10, 6]], c128, false) > 1.99);
  // the distance is the chord polygon's, not the circle's: a line 3 + eps above the top vertex of the 128-gon
  t.check('pathToShapeDistance at the 128-gon: line y=3.5 is 0.5 from the top vertex', near(pathToShapeDistance([[-5, 3.5], [5, 3.5]], c128), 0.5));
  t.check('hausdorff: two squares 0.1 apart in x are 0.1 apart; identical rings 0; reversed ring 0',
    near(hausdorff(ccwSq, sq(0.1, 0, 10.1, 10)), 0.1, 1e-9) && hausdorff(ccwSq, ccwSq) < 1e-12 && hausdorff(ccwSq, ccwSq.slice().reverse()) < 1e-12);
  t.check('hausdorff catches a mid-edge bulge a vertex-only measure misses',
    near(hausdorff(sq(0, 0, 10, 10), [[0, 0], [5, -0.4], [10, 0], [10, 10], [0, 10]], 0.01), 0.4, 0.002));
}
