import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assignChecklists,
  checklistTrack,
  legChains,
  legDrawing,
  nestOffPlan,
  onlyHere,
  splitAtWaypoints,
  targetOutcome,
  trackLegs,
} from '../../src/utils/tripReview.js';

const stop = (id, date, type = 'Birding') => ({ id, date, type });
const list = (id, date, coords = [0, 0], species = {}) => ({ id, date, coords, species });

test('a checklist goes to the closest-in-time stop of the same day that contains it', () => {
  const stops = [
    stop('dawn', '2026-02-10T06:00'),
    stop('noon', '2026-02-10T12:00'),
    stop('hotel', '2026-02-10T20:00', 'Accommodation'),
    stop('next', '2026-02-11T07:00'),
  ];
  const lists = [
    list('S3', '2026-02-10T11:00'),
    list('S1', '2026-02-10T07:30'),
    list('S2', '2026-02-10T20:15'),
    list('S4', '2026-02-12T07:00'),
  ];
  // S2 lies outside every birding area (say, at the hotel).
  const { byStop, offPlan } = assignChecklists(stops, lists, (s, c) => c.id !== 'S2');
  assert.deepEqual(
    byStop.get('dawn').map((c) => c.id),
    ['S1'],
  );
  assert.deepEqual(
    byStop.get('noon').map((c) => c.id),
    ['S3'],
  );
  // Only birding stops take checklists; another day's stop does not.
  assert.deepEqual(byStop.get('hotel'), []);
  assert.deepEqual(byStop.get('next'), []);
  assert.deepEqual(
    offPlan.map((c) => c.id),
    ['S2', 'S4'],
  );
});

test('a checklist outside every stop area stays off plan', () => {
  const { byStop, offPlan } = assignChecklists(
    [stop('a', '2026-02-10T06:00')],
    [list('S1', '2026-02-10T07:00')],
    () => false,
  );
  assert.deepEqual(byStop.get('a'), []);
  assert.equal(offPlan.length, 1);
});

test('off-plan checklists made during a stop visit join that stop', () => {
  const byStop = new Map([
    ['a', [list('S1', '2026-02-10T07:00'), list('S3', '2026-02-10T10:00')]],
    ['b', []],
  ]);
  const { extra, rest } = nestOffPlan(byStop, [
    list('S2', '2026-02-10T08:00'),
    list('S4', '2026-02-10T11:00'),
  ]);
  assert.deepEqual(
    extra.get('a').map((c) => c.id),
    ['S2'],
  );
  assert.deepEqual(
    rest.map((c) => c.id),
    ['S4'],
  );
});

test('the track follows checklists in time order without repeating a place', () => {
  assert.deepEqual(
    checklistTrack([
      list('S3', '2026-02-10T12:00', [2, 2]),
      list('S1', '2026-02-10T07:00', [1, 1]),
      list('S2', '2026-02-10T08:00', [1, 1]),
    ]),
    [
      [1, 1],
      [2, 2],
    ],
  );
});

test('target outcomes', () => {
  const stopCodes = new Set(['a']),
    tripCodes = new Set(['a', 'b']);
  const outcome = (code, past) => targetOutcome({ code, stopCodes, tripCodes, past });
  assert.equal(outcome('a', true), 'seen');
  assert.equal(outcome('b', true), 'elsewhere');
  assert.equal(outcome('b', false), 'elsewhere');
  assert.equal(outcome('c', true), 'missed');
  assert.equal(outcome('c', false), 'pending');
});

test('species recorded only at this stop', () => {
  const here = [list('S1', '', [0, 0], { a: 1, b: 2 })];
  const all = [...here, list('S2', '', [0, 0], { b: 1 })];
  assert.deepEqual([...onlyHere(here, all)], ['a']);
});

test('legs run between consecutive places, timed from the last checklist at a place', () => {
  const legs = trackLegs([
    list('S2', '2026-02-10T08:00', [1, 1]),
    list('S1', '2026-02-10T07:00', [1, 1]),
    list('S3', '2026-02-10T09:00', [2, 1]),
  ]);
  assert.equal(legs.length, 1);
  assert.equal(legs[0].start, '2026-02-10T08:00');
  assert.equal(legs[0].key, '1.00000,1.00000;2.00000,1.00000');
});

test('only consecutive legs that need a route are chained, 24 at most', () => {
  const legs = Array.from({ length: 30 }, (_, i) => ({ i }));
  const chains = legChains(legs, (leg) => leg.i !== 5);
  assert.deepEqual(
    chains.map((chain) => chain.length),
    [5, 24],
  );
});

test('a leg follows the road unless it was clearly not driven', () => {
  const leg = {
    from: [58.0, 23.0],
    to: [58.5, 23.0],
    start: '2026-02-10T08:00',
    end: '2026-02-10T10:00',
  };
  const route = {
    geometry: {
      coordinates: [
        [58.1, 23.1],
        [58.4, 23.1],
      ],
    },
    duration: 3600,
    snap: 50,
  };
  assert.deepEqual(legDrawing(leg, route).coordinates, [
    [58.0, 23.0],
    [58.1, 23.1],
    [58.4, 23.1],
    [58.5, 23.0],
  ]);
  assert.equal(legDrawing(leg, null).coordinates.length, 2);
  assert.equal(legDrawing(leg, { ...route, duration: 4 * 3600 }).kind, 'jump');
  assert.equal(legDrawing(leg, { ...route, snap: 5000 }).kind, 'jump');
  assert.equal(legDrawing(leg, { none: true }).kind, 'jump');
  assert.equal(legDrawing(leg, route, { flown: true }).kind, 'jump');
  // A walk is never routed.
  assert.equal(legDrawing({ ...leg, to: [58.001, 23.0] }, null).kind, 'road');
});

test('a route line splits at its waypoints, even when it comes back the same way', () => {
  const line = [
    [0, 0],
    [1, 0],
    [2, 0],
    [1, 0],
    [0, 0],
  ];
  assert.deepEqual(
    splitAtWaypoints(line, [
      [0, 0],
      [2, 0],
      [0, 0],
    ]),
    [line.slice(0, 3), line.slice(2)],
  );
});
