import { clustersDbscan, featureCollection, point } from '@turf/turf';

// Keep the reporting-rate calculation off the UI thread, even for large EBD exports.
// km = 0 keeps every location separate; otherwise nearby locations are grouped first.
// `count` is complete checklists (the rate denominator); `incomplete` only says that
// the location has lists, never that the species was absent.
self.onmessage = ({ data: { locations, km } }) => {
  try {
    const summarize = (items, coords) => {
      const count = items.reduce((sum, l) => sum + l.count, 0),
        incomplete = items.reduce((sum, l) => sum + l.incomplete, 0),
        recorded = items.reduce((sum, l) => sum + l.recorded, 0);
      return point(coords, {
        count,
        lists: count + incomplete,
        rate: count ? recorded / count : 0,
        unknown: !count,
      });
    };
    if (!km) {
      self.postMessage({ features: locations.map((l) => summarize([l], l.coords)) });
      return;
    }
    const grouped = clustersDbscan(
      featureCollection(locations.map((l, index) => point(l.coords, { index }))),
      km,
      { units: 'kilometers', minPoints: 1 },
    );
    const groups = new Map();
    grouped.features.forEach((f, i) => {
      const id = f.properties.cluster ?? 'single-' + i;
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(locations[f.properties.index]);
    });
    const features = [...groups.values()].map((items) =>
      summarize(
        items,
        [0, 1].map((axis) => items.reduce((sum, l) => sum + l.coords[axis], 0) / items.length),
      ),
    );
    self.postMessage({ features });
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
