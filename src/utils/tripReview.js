// What a trip looks like in review: which report checklists belong to which planned stop,
// the path actually travelled, and how each stop's targets turned out.

const day = (value) => String(value).slice(0, 10);
const minutes = (value) => {
  const [h = 0, m = 0] = String(value).slice(11, 16).split(':').map(Number);
  return h * 60 + m;
};

// Each checklist goes to at most one stop: a birding stop whose area contains it, planned for
// the same day, and closest in time. Checklists matching no stop stay off-plan. A planned
// stop visited on another day therefore shows no checklist rather than one out of order.
export const assignChecklists = (stops, checklists, contains) => {
  const byStop = new Map(stops.map((s) => [s.id, []]));
  const offPlan = [];
  for (const checklist of checklists) {
    let best = null,
      bestGap = Infinity;
    for (const stop of stops) {
      if (stop.type !== 'Birding' || day(stop.date) !== day(checklist.date)) continue;
      if (!contains(stop, checklist)) continue;
      const gap = Math.abs(minutes(stop.date) - minutes(checklist.date));
      if (gap < bestGap) {
        best = stop;
        bestGap = gap;
      }
    }
    if (best) byStop.get(best.id).push(checklist);
    else offPlan.push(checklist);
  }
  for (const lists of byStop.values()) lists.sort((a, b) => a.date.localeCompare(b.date));
  offPlan.sort((a, b) => a.date.localeCompare(b.date));
  return { byStop, offPlan };
};

// Off-plan checklists made while a stop was being birded (between its first and last
// checklist) join that stop's group, so each group reads in time order.
export const nestOffPlan = (byStop, offPlan) => {
  const spans = [...byStop]
    .filter(([, lists]) => lists.length)
    .map(([id, lists]) => ({ id, from: lists[0].date, to: lists.at(-1).date }));
  const extra = new Map(),
    rest = [];
  for (const c of offPlan) {
    const span = spans
      .filter((s) => s.from <= c.date && c.date <= s.to)
      .sort((a, b) => b.from.localeCompare(a.from))[0];
    if (span) extra.set(span.id, [...(extra.get(span.id) || []), c]);
    else rest.push(c);
  }
  return { extra, rest };
};

// Checklist locations in time order, skipping repeats of the same place in a row. Straight
// segments between checklists: eBird reports carry no GPS tracks.
export const checklistTrack = (checklists) => {
  const coordinates = [];
  for (const c of [...checklists].sort((a, b) => a.date.localeCompare(b.date))) {
    const last = coordinates.at(-1);
    if (!last || last[0] !== c.coords[0] || last[1] !== c.coords[1]) coordinates.push(c.coords);
  }
  return coordinates;
};

const kilometres = ([x1, y1], [x2, y2]) => {
  const rad = Math.PI / 180,
    a =
      Math.sin(((y2 - y1) * rad) / 2) ** 2 +
      Math.cos(y1 * rad) * Math.cos(y2 * rad) * Math.sin(((x2 - x1) * rad) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(a));
};
const elapsedMinutes = (from, to) => (Date.parse(to + 'Z') - Date.parse(from + 'Z')) / 60000;
const legKey = (from, to) =>
  [from, to].map(([x, y]) => x.toFixed(5) + ',' + y.toFixed(5)).join(';');

// Each move between two consecutive checklist places, timed from the last checklist at the
// first place to the first checklist at the next.
export const trackLegs = (checklists) => {
  const legs = [];
  let previous = null;
  for (const c of [...checklists].sort((a, b) => a.date.localeCompare(b.date))) {
    if (previous && (previous.coords[0] !== c.coords[0] || previous.coords[1] !== c.coords[1]))
      legs.push({
        from: previous.coords,
        to: c.coords,
        start: previous.date,
        end: c.date,
        key: legKey(previous.coords, c.coords),
      });
    previous = c;
  }
  return legs;
};

// Moves this short were walked: no road route is asked for.
const WALK_KM = 0.3;
export const needsRoad = (leg) => kilometres(leg.from, leg.to) >= WALK_KM;

// Consecutive legs to route, at most 24 legs (25 waypoints, the Mapbox limit) per request.
export const legChains = (legs, todo, size = 24) => {
  const chains = [];
  let chain = [];
  for (const leg of legs) {
    if (todo(leg) && chain.length < size) chain.push(leg);
    else {
      if (chain.length) chains.push(chain);
      chain = todo(leg) ? [leg] : [];
    }
  }
  if (chain.length) chains.push(chain);
  return chains;
};

// How a leg is drawn: along the road, or as a dashed jump when it was clearly not driven
// (a flight, a boat, a checklist far from any road, or a drive longer than the time between
// the two checklists). Until its route is known, a leg is a straight line.
export const legDrawing = (leg, route, { flown = false } = {}) => {
  const straight = [leg.from, leg.to];
  if (flown) return { kind: 'jump', coordinates: straight };
  if (!needsRoad(leg) || !route) return { kind: 'road', coordinates: straight };
  if (
    route.none ||
    route.snap > 2000 ||
    route.duration / 60 > elapsedMinutes(leg.start, leg.end) + 30
  )
    return { kind: 'jump', coordinates: straight };
  return { kind: 'road', coordinates: [leg.from, ...route.geometry.coordinates, leg.to] };
};

// Split one multi-waypoint route line into its legs at the snapped waypoints, in order.
// Snapped waypoints lie on the line, so the first vertex within about a metre is the split;
// taking the nearest vertex overall could jump ahead to the return leg of an out-and-back.
export const splitAtWaypoints = (line, waypoints) => {
  const pieces = [];
  let start = 0;
  for (const [x, y] of waypoints.slice(1, -1)) {
    let best = start,
      bestDistance = Infinity;
    for (let i = start; i < line.length; i++) {
      const d = (line[i][0] - x) ** 2 + (line[i][1] - y) ** 2;
      if (d < bestDistance) {
        best = i;
        bestDistance = d;
        if (d < 1e-10) break;
      }
    }
    pieces.push(line.slice(start, best + 1));
    start = best;
  }
  pieces.push(line.slice(start));
  return pieces;
};

// A target is seen at the stop, seen elsewhere on the trip so far, missed (the stop is past
// and no checklist of the trip has it), or still to come.
export const targetOutcome = ({ code, stopCodes, tripCodes, past }) =>
  stopCodes.has(code) ? 'seen' : tripCodes.has(code) ? 'elsewhere' : past ? 'missed' : 'pending';

// Species recorded at this stop and on no other checklist of the trip so far.
export const onlyHere = (stopLists, allLists) => {
  const here = new Set(stopLists.map((c) => c.id));
  const elsewhere = new Set();
  for (const c of allLists)
    if (!here.has(c.id)) for (const code of Object.keys(c.species)) elsewhere.add(code);
  const codes = new Set();
  for (const c of stopLists)
    for (const code of Object.keys(c.species)) if (!elsewhere.has(code)) codes.add(code);
  return codes;
};
