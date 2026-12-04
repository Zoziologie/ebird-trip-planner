import polyline from '@mapbox/polyline';
import { db } from '../data/db';
import { compactRouteGeometry } from './routeGeometry';
import { splitAtWaypoints } from './tripReview';

// Road routes for the travelled track are cached on the device per leg, so a past trip is
// routed once and a live trip only asks for the legs its newest checklists added.
export const cachedTrackLegs = async (keys) =>
  new Map((await db.trackLegs.bulkGet(keys)).filter(Boolean).map((leg) => [leg.key, leg]));

// One Directions request for a chain of consecutive legs. Waypoints snap to the nearest road
// however far (the snap distance is kept to judge the leg), so one checklist off the road
// network cannot fail the whole chain. A chain with no route is split until single legs
// remain, and those are stored as having none.
export const routeTrackChain = async (chain, accessToken, signal) => {
  const points = [chain[0].from, ...chain.map((leg) => leg.to)];
  const params = new URLSearchParams({
    overview: 'full',
    geometries: 'polyline6',
    radiuses: points.map(() => 'unlimited').join(';'),
    access_token: accessToken,
  });
  const response = await fetch(
    'https://api.mapbox.com/directions/v5/mapbox/driving/' +
      points.map(([x, y]) => x.toFixed(5) + ',' + y.toFixed(5)).join(';') +
      '?' +
      params,
    { signal },
  );
  if (response.status === 429) throw new Error('Routing is busy; road routes will follow.');
  const result = await response.json();
  const route = result.routes?.[0];
  let legs;
  if (result.code === 'Ok' && route) {
    const pieces = splitAtWaypoints(
      polyline.toGeoJSON(route.geometry, 6).coordinates,
      result.waypoints.map((w) => w.location),
    );
    legs = chain.map((leg, i) => ({
      key: leg.key,
      geometry: compactRouteGeometry({ type: 'LineString', coordinates: pieces[i] }),
      distance: route.legs[i].distance,
      duration: route.legs[i].duration,
      snap: Math.max(result.waypoints[i].distance || 0, result.waypoints[i + 1].distance || 0),
    }));
  } else if (['NoRoute', 'NoSegment'].includes(result.code)) {
    if (chain.length > 1) {
      const half = Math.ceil(chain.length / 2);
      return [
        ...(await routeTrackChain(chain.slice(0, half), accessToken, signal)),
        ...(await routeTrackChain(chain.slice(half), accessToken, signal)),
      ];
    }
    legs = [{ key: chain[0].key, none: true }];
  } else throw new Error(result.message || 'Road routes are unavailable right now.');
  await db.trackLegs.bulkPut(legs);
  return legs;
};
