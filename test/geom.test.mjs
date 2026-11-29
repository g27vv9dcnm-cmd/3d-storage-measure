import test from 'node:test';
import assert from 'node:assert/strict';
import { lookDir, floorPoint, ceilingPoint, ceilingHeight, toRoom, tidyShape, cornerAngles, wallsOf, signedArea, toOutline } from '../js/geom.js';

const near = (a, b, e = 1e-6) => assert.ok(Math.abs(a - b) <= e, `${a} vs ${b}`);
const DEG = Math.PI / 180;

// The look direction that points at world point (x, y, z) from the eye: build alpha/beta for an upright phone.
function aimAt(x, y, z, eye) {
  const heading = Math.atan2(x, y) / DEG;               // from north (+y) toward east (+x)
  const elev = Math.atan2(z - eye, Math.hypot(x, y)) / DEG;
  return { alpha: -heading, beta: 90 + elev, gamma: 0 };
}
const dirTo = (x, y, z, eye) => { const o = aimAt(x, y, z, eye); return lookDir(o.alpha, o.beta, o.gamma); };

test('upright phone looks level and north; flat phone looks down', () => {
  const f = lookDir(0, 90, 0); near(f.x, 0); near(f.y, 1); near(f.z, 0);
  const d = lookDir(0, 0, 0); near(d.z, -1);
});

test('floor point recovers the aimed corner', () => {
  for (const [x, y] of [[200, 150], [-180, 220], [-150, -260], [300, -100]]) {
    const p = floorPoint(dirTo(x, y, 0, 120), 120);
    near(p.x, x, 1e-6); near(p.y, y, 1e-6);
  }
  assert.equal(floorPoint(lookDir(0, 90, 0), 120), null);
});

test('ceiling point and ceiling height', () => {
  const f = dirTo(150, 200, 240, 120);
  const p = ceilingPoint(f, 120, 240); near(p.x, 150); near(p.y, 200);
  near(ceilingHeight(f, 120, Math.hypot(150, 200)), 240);
  assert.equal(ceilingPoint(f, 120, 100), null);
});

test('toRoom is clockwise for the app (signed area > 0)', () => {
  const sq = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }];
  assert.ok(signedArea(toRoom(sq)) > 0);
  assert.ok(signedArea(toRoom([...sq].reverse())) > 0);
});

const jitter = (pts, e) => pts.map((p, i) => ({ x: p.x + e * Math.sin(i * 7.1), y: p.y + e * Math.cos(i * 3.3) }));
const rot = (pts, deg) => pts.map((p) => ({ x: p.x * Math.cos(deg * DEG) - p.y * Math.sin(deg * DEG), y: p.x * Math.sin(deg * DEG) + p.y * Math.cos(deg * DEG) }));

test('a slightly crooked, turned rectangle becomes a rectangle', () => {
  const rect = [{ x: -200, y: -150 }, { x: 200, y: -150 }, { x: 200, y: 150 }, { x: -200, y: 150 }];
  const { points, notes } = tidyShape(toRoom(jitter(rot(rect, 23), 8)));
  assert.ok(!notes.includes('failed'));
  for (const a of cornerAngles(points)) near(a, 90, 1e-6);
});

test('an isosceles trapezoid stays a symmetric trapezoid', () => {
  // long side 400, short side 240, depth 300 → legs at about 75°/105°
  const trap = [{ x: -200, y: 0 }, { x: 200, y: 0 }, { x: 120, y: 300 }, { x: -120, y: 300 }];
  const { points, notes } = tidyShape(toRoom(jitter(rot(trap, -12), 6)));
  assert.ok(!notes.includes('failed'));
  const a = cornerAngles(points).map((v) => Math.round(v * 1000) / 1000);
  // two equal angles and two equal angles, summing to 180 pairwise; none forced to 90
  const sorted = [...a].sort((p, q) => p - q);
  near(sorted[0], sorted[1], 1e-6); near(sorted[2], sorted[3], 1e-6); near(sorted[0] + sorted[2], 180, 1e-6);
  assert.ok(Math.abs(sorted[0] - 90) > 10);
  const w = wallsOf(points).map((x) => x.length).sort((p, q) => p - q);
  near(w[1], w[2], 1e-6); // the two legs (between the short and long side) are the same length
});

test('an L-shaped room keeps six right angles (one of them 270°)', () => {
  const L = [{ x: 0, y: 0 }, { x: 400, y: 0 }, { x: 400, y: 200 }, { x: 200, y: 200 }, { x: 200, y: 350 }, { x: 0, y: 350 }];
  const { points } = tidyShape(toRoom(jitter(rot(L, 40), 7)));
  const a = cornerAngles(points).map((v) => Math.round(v));
  assert.deepEqual([...a].sort((p, q) => p - q), [90, 90, 90, 90, 90, 270]);
});

test('a locked wall keeps its measured direction', () => {
  const rect = [{ x: -200, y: -150 }, { x: 200, y: -150 }, { x: 200, y: 150 }, { x: -200, y: 150 }];
  const room = toRoom(jitter(rect, 10));
  const free = tidyShape(room).points, kept = tidyShape(room, { locked: [1] }).points;
  assert.notDeepEqual(cornerAngles(free).map(Math.round), cornerAngles(kept).map(Math.round));
});

test('toOutline gives ids and whole cm', () => {
  const o = toOutline([{ x: 1.4, z: -0.2 }, { x: 100.6, z: 0 }, { x: 50, z: 80.5 }]);
  assert.deepEqual(o.map((p) => p.id), ['a', 'b', 'c']);
  assert.ok(o.every((p) => Number.isInteger(p.x) && Number.isInteger(p.z)));
  assert.ok(!Object.is(o[0].z, -0));
});

// ------------------------------------------------------------------------------------------- sweep and phone-on-wall
import { fitLine, sweepProblem, linesToCorners, undrift, wallsToShape } from '../js/geom.js';

const sweepOf = (a, b, from = 0.2, to = 0.8, noise = 3, steps = 30) => {
  const pts = [];
  for (let i = 0; i < steps; i++) {
    const t = from + (to - from) * i / (steps - 1);
    pts.push({ x: a.x + (b.x - a.x) * t + Math.sin(i * 12.9898) * noise, y: a.y + (b.y - a.y) * t + Math.cos(i * 78.233) * noise });
  }
  return pts;
};

test('fitLine finds the direction, middle and length of a sweep', () => {
  const l = fitLine(sweepOf({ x: -200, y: 150 }, { x: 200, y: 150 }, 0.25, 0.75, 0));
  near(Math.abs(l.dx), 1, 1e-9); near(l.dy, 0, 1e-9); near(l.cx, 0, 1e-6); near(l.cy, 150, 1e-6); near(l.span, 200, 1e-6);
  assert.equal(sweepProblem(l), null);
  assert.equal(sweepProblem(fitLine([{ x: 0, y: 0 }, { x: 5, y: 0 }])), 'short');
  const zigzag = Array.from({ length: 20 }, (v, i) => ({ x: i * 5, y: i % 2 ? 40 : -40 }));
  assert.equal(sweepProblem(fitLine(zigzag)), 'wobbly');
});

test('sweeps of a trapezoid in any order give its corners', () => {
  const T = rot([{ x: -220, y: -160 }, { x: 220, y: -160 }, { x: 140, y: 170 }, { x: -140, y: 170 }], 15);
  const lines = [2, 0, 3, 1].map((k) => fitLine(sweepOf(T[k], T[(k + 1) % 4])));
  const r = linesToCorners(lines);
  assert.ok(!r.error);
  for (const c of T) assert.ok(r.points.some((p) => Math.hypot(p.x - c.x, p.y - c.y) < 15), 'corner found');
  const { points, notes } = tidyShape(toRoom(r.points));
  assert.ok(notes.includes('symmetric'));
  assert.equal(points.length, 4);
});

test('linesToCorners refuses two neighbours that never cross', () => {
  const a = fitLine(sweepOf({ x: -200, y: 150 }, { x: 200, y: 150 })), b = fitLine(sweepOf({ x: -200, y: -150 }, { x: 200, y: -150 }));
  const c = fitLine(sweepOf({ x: 200, y: -150 }, { x: 200, y: 150 }));
  assert.equal(linesToCorners([a, b]).error, 'few');
  assert.ok(['parallel', 'far'].includes(linesToCorners([a, b, { ...a, cy: 160, cx: -5 }]).error));
  assert.ok(c && linesToCorners([a, c, b]).error); // three walls of a rectangle: the two long ones never meet
});

// headings pointing into each wall of a polygon walked in the given order (world x, y)
const intoWalls = (poly) => {
  let area = 0;
  poly.forEach((a, i) => { const b = poly[(i + 1) % poly.length]; area += a.x * b.y - b.x * a.y; });
  return poly.map((a, i) => {
    const b = poly[(i + 1) % poly.length];
    const along = Math.atan2(b.y - a.y, b.x - a.x) * 180 / Math.PI;
    return along + (area > 0 ? -90 : 90);
  });
};
const lens = (poly) => poly.map((a, i) => { const b = poly[(i + 1) % poly.length]; return Math.hypot(b.x - a.x, b.y - a.y); });

test('walls touched around a rectangle: two typed lengths give the rest', () => {
  const R = rot([{ x: 0, y: 0 }, { x: 400, y: 0 }, { x: 400, y: 300 }, { x: 0, y: 300 }], 33);
  for (const poly of [R, [...R].reverse()]) {
    const h = intoWalls(poly).map((v, i) => v + [2, -3, 1, -2][i]); // a few degrees off
    const L = lens(poly);
    const r = wallsToShape(h, [L[0], L[1], null, null]);
    assert.ok(r.ok);
    assert.deepEqual(cornerAngles(r.points).map(Math.round), [90, 90, 90, 90]);
    near(r.lengths[2], L[2], 1e-6); near(r.lengths[3], L[3], 1e-6);
    const w = wallsOf(r.points);
    w.forEach((x, j) => near(x.length, L[r.wallIds[j]], 1e-6)); // each side is the wall its id says
  }
});

test('walls touched around a trapezoid keep the slanted sides and the typed lengths', () => {
  const T = [{ x: -220, y: -160 }, { x: 220, y: -160 }, { x: 140, y: 170 }, { x: -140, y: 170 }];
  const L = lens(T);
  const r = wallsToShape(intoWalls(T).map((v, i) => v + [1, 2, -1, -2][i]), [L[0], null, L[2], null]);
  assert.ok(r.ok && r.notes.includes('symmetric'));
  near(r.lengths[1], r.lengths[3], 1e-6);
  near(r.lengths[1], L[1], L[1] * 0.15); // a steep slanted side worked out from angles is only rough: better typed
  const a = cornerAngles(r.points).map(Math.round).sort((p, q) => p - q);
  assert.equal(a[0], a[1]); assert.equal(a[2], a[3]); assert.ok(a[0] < 85);
});

test('wallsToShape: no lengths gives a provisional shape, an L keeps its notch, bad input is refused', () => {
  const Lr = [{ x: 0, y: 0 }, { x: 400, y: 0 }, { x: 400, y: 200 }, { x: 200, y: 200 }, { x: 200, y: 350 }, { x: 0, y: 350 }];
  const h = intoWalls(Lr);
  const open = wallsToShape(h, h.map(() => null));
  assert.ok(open.ok);
  assert.deepEqual(cornerAngles(open.points).map(Math.round).sort((p, q) => p - q), [90, 90, 90, 90, 90, 270]);
  const L = lens(Lr);
  const full = wallsToShape(h, [L[0], L[1], L[2], L[3], null, null]);
  near(full.lengths[4], 200, 1e-6); near(full.lengths[5], 350, 1e-6);
  assert.equal(wallsToShape([0, 90], [null, null]).error, 'few');
  assert.equal(wallsToShape([0, 90, 0, 90], [null, null, null, null]).error, 'order');
  // the two walls left open are parallel: cannot be solved
  const R = [{ x: 0, y: 0 }, { x: 400, y: 0 }, { x: 400, y: 300 }, { x: 0, y: 300 }];
  assert.equal(wallsToShape(intoWalls(R), [null, 300, null, 300]).error, 'open');
  // all typed but not closing: nudged, and said so
  const adj = wallsToShape(intoWalls(R), [400, 300, 410, 300]);
  assert.ok(adj.ok && adj.notes.includes('adjusted'));
  near(adj.lengths[0], 405, 1e-6);
});

test('undrift takes the gyro drift back out', () => {
  const trueH = [0, 90, 180, 270], times = [0, 10, 20, 30];
  const drifted = trueH.map((h, i) => h + 0.2 * times[i]);
  const r = undrift(drifted, times, 0 + 0.2 * 40, 40);
  near(r.drift, 8, 1e-9);
  r.headings.forEach((h, i) => near(h, trueH[i], 1e-9));
});

// ------------------------------------------------------------------------------------------- sloped ceilings
import { heightAbove, slopesOf } from '../js/geom.js';

test('heightAbove measures a point on the wall above a floor corner, below or above the phone', () => {
  const eye = 130, dist = 300;
  for (const h of [60, 95, 130, 180, 240]) {
    const el = Math.atan2(h - eye, dist) * 180 / Math.PI;
    near(heightAbove(lookDir(0, 90 + el, 0), eye, dist), h, 1e-6);
  }
  assert.equal(heightAbove(lookDir(0, 90, 0), eye, 0), null);
});

test('slopesOf finds which wall slants, how far and how steep', () => {
  // 400 × 300 room; the wall along y = 0 has a slant starting at 100 cm and reaching 140 cm into the room, ceiling 240
  const room = [{ x: 0, y: 0, knee: 100, top: { x: 3, y: 140 } }, { x: 400, y: 0 }, { x: 400, y: 300 }, { x: 0, y: 300 }];
  const [s] = slopesOf(room, 240);
  assert.deepEqual([s.from, s.to], [0, 1]);
  near(s.run, 140, 1e-6); near(s.angle, 45, 1e-6); assert.equal(s.low, 100);
  // the same slant measured from the corner at the wall's other end, tapping the other way round
  const other = [{ x: 0, y: 300 }, { x: 400, y: 300 }, { x: 400, y: 0, knee: 100, top: { x: 398, y: 140 } }, { x: 0, y: 0 }];
  const [o] = slopesOf(other, 240);
  assert.deepEqual([o.from, o.to], [2, 3]); near(o.run, 140, 1e-6);
  // no top point: only the height is known
  const half = slopesOf([{ x: 0, y: 0, knee: 90 }, { x: 400, y: 0 }, { x: 400, y: 300 }], 240);
  assert.deepEqual([half[0].low, half[0].run, half[0].from], [90, null, null]);
});
