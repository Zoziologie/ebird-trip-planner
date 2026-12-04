import mapboxgl from 'mapbox-gl';
import hotspotIcon from './report-hotspot.svg';
import personalIcon from './report-personal.svg';
import Papa from 'papaparse';
import { speciesLinkOptions, speciesLinkUrls, speciesMapBounds } from '../../utils/speciesLinks.js';
import { resolveSpeciesTaxon, extractTaxonFields, isCountableTaxon } from '../../utils/taxonomy.js';
import MapboxGeocoder from '@mapbox/mapbox-gl-geocoder';
import { featureCollection, point, distance, circle, destination } from '@turf/turf';
import { buildCommentMarkdown, copyMarkdown, downloadMarkdown } from '../../utils/commentExport.js';
import 'mapbox-gl/dist/mapbox-gl.css';
import '@mapbox/mapbox-gl-geocoder/dist/mapbox-gl-geocoder.css';
import 'bootstrap-icons/font/bootstrap-icons.css';

import { workspaceSpatialIndex, workspaceNamingLocation } from '../../utils/workspaceSpatial';
import { workspaceModelPlan } from '../../utils/workspaceModel';
import { tripTimeZone } from '../../utils/tripTimeZone';
import polyline from '@mapbox/polyline';
import { attachOfflineBasemap } from '../../utils/offlineBasemap';
import { applyAccessBasemap } from '../../utils/accessBasemap.js';
import { mountRangeSlider } from '../../utils/rangeSlider.js';
import { compactRouteGeometry } from '../../utils/routeGeometry';
import { retainWorkspaceRoutes, routeArrivalTime } from '../../utils/workspaceRoutes';
import { normalizeWorkspaceReportId, loadWorkspaceReport } from '../../utils/workspaceReport';
import {
  assignChecklists,
  checklistTrack,
  legChains,
  legDrawing,
  needsRoad,
  nestOffPlan,
  onlyHere,
  targetOutcome,
  trackLegs,
} from '../../utils/tripReview';
import { cachedTrackLegs, routeTrackChain } from '../../utils/trackRoutes';

// The reviewed workspace interaction controller, mounted and disposed by Vue.
export function mountWorkspace(root, model, options) {
  const data = model;
  const abort = new AbortController();
  let disposed = false,
    reportRequest = 0,
    reportAbort = null;
  const elements = new Map([...root.querySelectorAll('[id]')].map((el) => [el.id, el]));
  const $ = (id) => elements.get(id);
  const escape = (value) =>
    String(value).replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
  const displayDefaults = {
    'datetime-field': 'default',
    'duration-field': 'default',
    'interest-details': 'detail',
    'note-details': 'detail',
    'historical-stats': 'detail',
    'recorded-stats': 'detail',
    'comments-panel': 'detail',
  };
  const preferences = {
    mapStyle: 'outdoors-v12',
    fields: { ...displayDefaults },
    ...JSON.parse(localStorage.getItem('workspace-display') || '{}'),
  };
  preferences.speciesLinks = {
    ...Object.fromEntries(speciesLinkOptions.map((link) => [link.id, link.visible])),
    ...preferences.speciesLinks,
  };
  const savePreferences = () =>
    localStorage.setItem('workspace-display', JSON.stringify(preferences));
  const icons = {
    Birding: 'feather',
    Accommodation: 'house-door',
    Airport: 'airplane',
    Food: 'cup-hot',
    Waypoint: 'geo-alt',
  };
  const taxa = new Map(data.taxa.map((item) => [item.code, { ...item }]));
  let stops = structuredClone(data.stops),
    selected = stops.find((s) => s.type === 'Birding')?.id || stops[0]?.id || 0,
    view = options.initialView || 'map',
    speciesScope = 'stop',
    preview = false,
    basemap = 'outdoor',
    layer = '',
    reportId = data.reportId,
    synced = data.reportChecklists.length > 0,
    clusterFeatures = [],
    busy = false;
  const checked = new Set();
  let speciesSort = 'rank',
    speciesDirection = 1,
    lastDetailStop = 0;
  const globalEbdCounts = new Map();
  let globalEbdTotal = 0;
  for (const l of data.ebdLocations) {
    globalEbdTotal += l.totalCount;
    for (const [code, n] of Object.entries(l.counts))
      globalEbdCounts.set(code, (globalEbdCounts.get(code) || 0) + n);
  }
  const undoStack = [],
    redoStack = [];
  let typingKey = '',
    typingAt = 0;
  let routes = new Map(stops.filter((s) => s.route.geometry).map((s) => [s.id, s.route]));
  const markers = new Map();
  const pendingRoutes = new Set(),
    routeErrors = new Map();
  let areaHandles = [],
    dragging = false,
    popup = null,
    popupPinned = false,
    hoverKey = '';
  const active = () => stops.find((s) => s.id === selected);
  const writable = () => !options.visitor && !preview;
  let clockKey = '',
    clockValue = '',
    clockFormatter;
  const stage = () => {
    const today = cutoff().slice(0, 10);
    return today < data.start ? 'before' : today > data.end ? 'after' : 'during';
  };
  const cutoff = () => {
    const zone = tripTimeZone(data.timeZone, stops[0]?.coords[1], stops[0]?.coords[0]);
    const key = Math.floor(Date.now() / 60000) + ':' + zone;
    if (key !== clockKey) {
      if (!clockFormatter || !clockKey.endsWith(':' + zone))
        clockFormatter = new Intl.DateTimeFormat('sv-SE', {
          timeZone: zone,
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          hourCycle: 'h23',
        });
      clockValue = clockFormatter.format(new Date()).replace(' ', 'T');
      clockKey = key;
    }
    return clockValue;
  };
  const dateFormatter = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });
  const dateLabel = (value) => dateFormatter.format(new Date(value));
  const driveLabel = (seconds) => {
    const minutes = Math.round(seconds / 60);
    return [
      Math.floor(minutes / 1440) ? Math.floor(minutes / 1440) + 'd' : '',
      Math.floor((minutes % 1440) / 60) ? Math.floor((minutes % 1440) / 60) + 'h' : '',
      minutes % 60 || !minutes ? (minutes % 60) + 'min' : '',
    ].join('');
  };
  const dayFormatter = new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });
  const timeLabel = (value) => value.slice(11, 16);
  const feedback = (text) => {
    $('feedback').textContent = text;
  };
  let reportSource,
    reportKey = '',
    visibleReport = [];
  const reportChecklists = () => {
    const key = cutoff() + ':' + synced + ':' + stage();
    if (reportSource !== data.reportChecklists || key !== reportKey) {
      reportSource = data.reportChecklists;
      reportKey = key;
      visibleReport =
        synced && stage() !== 'before'
          ? data.reportChecklists.filter((c) => c.date <= cutoff())
          : [];
      reportAggregates.clear();
    }
    return visibleReport;
  };
  const reportAggregates = new Map();
  const spatialQuery = workspaceSpatialIndex(data.ebdLocations),
    stopLocations = new Map();
  let selectionStatsKey = '',
    planningCache = null,
    planningKey = '';
  function computeSpatial(stop) {
    const locations = stop.type === 'Birding' ? spatialQuery(stop.coords, stop.radius) : [];
    stopLocations.set(stop.id, locations);
    stop.historicalCount = 0;
    stop.historicalSpecies = {};
    for (const l of locations) {
      stop.historicalCount += l.count;
      for (const [code, n] of Object.entries(l.counts))
        stop.historicalSpecies[code] = (stop.historicalSpecies[code] || 0) + n;
    }
    planningCache = null;
    selectionStatsKey = '';
  }
  // Spatial membership is independent of the planned visit date: aggregate all report dates through the snapshot.
  const memberships = new Map();
  for (const stop of stops)
    memberships.set(
      stop.id,
      new Set(
        stop.type === 'Birding'
          ? data.reportChecklists
              .filter((c) => distance(stop.coords, c.coords) <= stop.radius)
              .map((c) => c.id)
          : [],
      ),
    );
  function aggregation(stop) {
    const visible = reportChecklists(),
      reviewing = !writable(),
      key = (reviewing ? 'review:' : '') + (stop?.id || 0);
    if (reviewing) review();
    if (reportAggregates.has(key)) return reportAggregates.get(key);
    const lists = !stop
      ? visible
      : reviewing
        ? review().byStop.get(stop.id) || []
        : visible.filter((c) => memberships.get(stop.id)?.has(c.id));
    const counts = new Map();
    for (const checklist of lists)
      for (const [code, count] of Object.entries(checklist.species)) {
        const previous = counts.get(code) || { individuals: 0, unknown: false, checklists: 0 };
        if (typeof count === 'number' && count > 0) previous.individuals += count;
        else previous.unknown = true;
        previous.checklists++;
        counts.set(code, previous);
      }
    const result = {
      lists,
      counts,
      missing: lists.filter((c) => !Object.keys(c.species).length).length,
    };
    reportAggregates.set(key, result);
    return result;
  }
  function reported(stop) {
    return reportChecklists().some((c) => memberships.get(stop.id)?.has(c.id));
  }
  // Review (preview and visitors): each visible report checklist under at most one stop.
  let reviewCache = null,
    reviewKey = '';
  function review() {
    const lists = reportChecklists(),
      key = JSON.stringify(stops.map((s) => [s.id, s.type, s.date, s.coords, s.radius]));
    if (reviewCache?.lists !== lists || reviewKey !== key) {
      reviewKey = key;
      for (const k of reportAggregates.keys())
        if (String(k).startsWith('review:')) reportAggregates.delete(k);
      reviewCache = {
        lists,
        ...assignChecklists(stops, lists, (stop, c) => memberships.get(stop.id)?.has(c.id)),
        codes: new Set(lists.flatMap((c) => Object.keys(c.species))),
      };
      Object.assign(reviewCache, nestOffPlan(reviewCache.byStop, reviewCache.offPlan));
    }
    return reviewCache;
  }
  const isSpecies = (code) => (taxa.get(code)?.category || 'species') === 'species';
  const speciesCount = (lists) =>
    new Set(lists.flatMap((c) => Object.keys(c.species)).filter(isSpecies)).size;
  const targetCode = (name) => [...taxa.values()].find((t) => t.name === name)?.code || name;
  function symbol(stop) {
    return '<i class="bi bi-' + (icons[stop.type] || 'geo-alt') + '" aria-hidden="true"></i>';
  }
  function temporal(stop) {
    return stop.date <= cutoff() ? 'past' : 'future';
  }
  mapboxgl.accessToken = 'pk.eyJ1IjoicmFmbnVzcyIsImEiOiIzMVE1dnc0In0.3FNMKIlQ_afYktqki-6m0g';
  let mapFitted = false;
  const map = new mapboxgl.Map({
    container: $('map'),
    style: 'mapbox://styles/mapbox/' + preferences.mapStyle,
    center: stops[0]?.coords || [0, 20],
    zoom: 5.2,
  });
  map.addControl(new mapboxgl.NavigationControl(), 'top-right');
  map.addControl(new mapboxgl.ScaleControl({ maxWidth: 80, unit: 'metric' }), 'bottom-left');
  const geolocate = new mapboxgl.GeolocateControl({
    positionOptions: { enableHighAccuracy: true },
    trackUserLocation: true,
    showUserHeading: true,
  });
  map.addControl(geolocate, 'top-right');
  for (const event of ['click', 'dblclick', 'mousedown', 'touchstart'])
    $('map-tools').addEventListener(event, (e) => e.stopPropagation(), { signal: abort.signal });
  map.addControl(
    {
      onAdd() {
        return $('map-tools');
      },
      onRemove() {
        $('map-tools').remove();
      },
    },
    'top-right',
  );
  const geocoder = new MapboxGeocoder({
    accessToken: mapboxgl.accessToken,
    mapboxgl,
    marker: false,
    placeholder: 'Search place or stop',
    localGeocoder: (query) =>
      stops
        .filter((s) => s.name.toLowerCase().includes(query.toLowerCase()))
        .map((s) => ({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: s.coords },
          center: s.coords,
          place_name: s.name,
          place_type: ['poi'],
          properties: {},
          text: s.name,
        })),
  });
  $('geocoder').append(geocoder.onAdd(map));

  root.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape') $('layers').open = false;
    },
    { signal: abort.signal },
  );
  root.addEventListener(
    'click',
    (event) => {
      if (!event.target.closest('#layers')) $('layers').open = false;
      if (
        $('workspace-layout').classList.contains('compact-header') &&
        (!event.target.closest('.header-menu') || event.target.closest('.header-action'))
      )
        root.querySelector('.header-menu').open = false;
    },
    { signal: abort.signal },
  );
  attachOfflineBasemap(map, { signal: abort.signal, restore: () => reloadBasemap() });
  const resizeObserver = new ResizeObserver(() => map.resize());
  resizeObserver.observe($('map'));
  map.on('style.load', async () => {
    if (basemap === 'outdoor' && preferences.mapStyle === 'outdoors-v12') {
      for (const layer of map.getStyle().layers) {
        if (layer.type === 'background')
          map.setPaintProperty(layer.id, 'background-color', '#f0f1e9');
        if (layer.type === 'fill' && layer.id === 'water')
          map.setPaintProperty(layer.id, 'fill-color', '#dde9e7');
        if (layer.type === 'fill' && layer.id === 'landcover')
          map.setPaintProperty(layer.id, 'fill-opacity', 0.55);
      }
    }
    if (preferences.highlightAccess) applyAccessBasemap(map, basemap === 'satellite');
    for (const name of ['hotspot', 'personal']) {
      const image = new Image(32, 40);
      image.src = name === 'hotspot' ? hotspotIcon : personalIcon;
      await image.decode();
      if (disposed) return;
      if (!map.hasImage('report-' + name)) map.addImage('report-' + name, image, { pixelRatio: 2 });
    }
    if (disposed) return;
    drawLayers();
    drawMarkers();
    if (!mapFitted) {
      fitTrip();
      mapFitted = true;
      // During the trip, show where you are without an extra tap.
      if (stage() === 'during' && 'geolocation' in navigator && !geolocate.trigger())
        map.once('idle', () => !disposed && geolocate.trigger());
    }
  });
  function fitTrip() {
    const bounds = new mapboxgl.LngLatBounds();
    stops.forEach((s) => bounds.extend(s.coords));
    if (bounds.isEmpty()) return;
    map.fitBounds(bounds, {
      padding: $('workspace-layout').classList.contains('mobile')
        ? { top: 115, bottom: 120, left: 35, right: 45 }
        : 75,
      maxZoom: 10,
      duration: 300,
    });
  }
  const sourceData = new WeakMap();
  let ebdFeatures,
    reportFeatures,
    reportFeaturesLists,
    speciesFeatures,
    speciesFeaturesInput,
    routeFeatures,
    routeFeaturesKey = '';
  function setSource(id, data, options = {}) {
    let source = map.getSource(id);
    if (!source) {
      map.addSource(id, { type: 'geojson', data, ...options });
      source = map.getSource(id);
    } else if (sourceData.get(source) !== data) source.setData(data);
    sourceData.set(source, data);
  }
  // The travelled track follows the roads once its legs are routed (see trackRoutes.js).
  const trackRoutes = new Map();
  let trackVersion = 0,
    trackBusy = false,
    trackFailedAt = 0,
    trackFeaturesKey = '',
    trackFeaturesValue = featureCollection([]);
  function trackFeatures(reviewing) {
    const lists = reviewing ? reportChecklists() : [];
    const airports = stops.filter((s) => s.type === 'Airport').map((s) => s.date);
    const key = JSON.stringify([lists.length, lists.at(-1)?.id, trackVersion, airports]);
    if (key === trackFeaturesKey) return trackFeaturesValue;
    trackFeaturesKey = key;
    const roads = [],
      jumps = [];
    let current = null;
    for (const leg of trackLegs(lists)) {
      const drawn = legDrawing(leg, trackRoutes.get(leg.key), {
        flown: airports.some((date) => date > leg.start && date < leg.end),
      });
      if (drawn.kind === 'jump') {
        jumps.push(drawn.coordinates);
        current = null;
      } else if (current) current.push(...drawn.coordinates.slice(1));
      else roads.push((current = [...drawn.coordinates]));
    }
    trackFeaturesValue = featureCollection([
      {
        type: 'Feature',
        properties: { kind: 'road' },
        geometry: { type: 'MultiLineString', coordinates: roads },
      },
      {
        type: 'Feature',
        properties: { kind: 'jump' },
        geometry: { type: 'MultiLineString', coordinates: jumps },
      },
    ]);
    return trackFeaturesValue;
  }
  // Route the legs this device has not routed yet: cached legs first, then one request per
  // chain of up to 24 legs. A live trip only adds its newest legs; a failure waits a minute.
  async function routeTrack() {
    if (trackBusy || Date.now() - trackFailedAt < 60000) return;
    const legs = trackLegs(reportChecklists());
    const todo = (leg) => needsRoad(leg) && !trackRoutes.has(leg.key);
    if (!legs.some(todo)) return;
    trackBusy = true;
    try {
      const cached = await cachedTrackLegs(legs.filter(todo).map((leg) => leg.key));
      if (disposed) return;
      if (cached.size) {
        for (const [key, leg] of cached) trackRoutes.set(key, leg);
        trackVersion++;
        drawLayers();
      }
      if (!navigator.onLine) return;
      for (const chain of legChains(legs, todo)) {
        const routed = await routeTrackChain(chain, mapboxgl.accessToken, abort.signal);
        if (disposed) return;
        for (const leg of routed) trackRoutes.set(leg.key, leg);
        trackVersion++;
        drawLayers();
      }
    } catch (error) {
      if (disposed || error.name === 'AbortError') return;
      trackFailedAt = Date.now();
      feedback('Road routes for the travelled track: ' + error.message);
    } finally {
      trackBusy = false;
    }
  }
  function drawLayers() {
    if (disposed) return;
    if (!map.isStyleLoaded()) {
      map.once('idle', drawLayers);
      return;
    }
    drawArea();
    if (($('hotspots').checked || $('personal-locations').checked) && !ebdFeatures)
      ebdFeatures = featureCollection(
        data.ebdLocations.map((l) =>
          point(l.coords, {
            id: l.id,
            name: l.name,
            count: l.count,
            incomplete: l.incompleteCount,
            species: Object.keys(l.counts).length,
            hotspot: l.hotspot,
          }),
        ),
      );
    setSource('ebd', ebdFeatures || featureCollection([]));
    if (!map.getLayer('ebd'))
      map.addLayer({
        id: 'ebd',
        type: 'circle',
        source: 'ebd',
        paint: {
          'circle-color': ['case', ['get', 'hotspot'], '#59886e', '#c28c58'],
          'circle-radius': ['interpolate', ['linear'], ['get', 'count'], 1, 3, 50, 8, 500, 13],
          'circle-opacity': 0.78,
          'circle-stroke-color': '#ffffff',
          'circle-stroke-width': 1,
        },
      });
    map.setFilter('ebd', [
      'any',
      ['all', ['==', ['get', 'hotspot'], true], $('hotspots').checked],
      ['all', ['==', ['get', 'hotspot'], false], $('personal-locations').checked],
    ]);
    map.setLayoutProperty(
      'ebd',
      'visibility',
      $('hotspots').checked || $('personal-locations').checked ? 'visible' : 'none',
    );
    // In review, the past is the line through the report checklists and only the legs still
    // ahead follow the plan, starting from the latest checklist.
    const reviewing = !writable(),
      track = reviewing ? checklistTrack(reportChecklists()) : [],
      ahead = track.length ? stops.findIndex((s) => temporal(s) === 'future') : 0;
    const routeKey = JSON.stringify([
      stops.map((s) => [s.id, s.coords, routes.get(s.id)?.geometry]),
      track.length,
      track.at(-1),
      ahead,
    ]);
    if (routeFeaturesKey !== routeKey) {
      routeFeaturesKey = routeKey;
      routeFeatures = featureCollection(
        stops.flatMap((s, i) => {
          const joinTrack = track.length > 0 && i === ahead;
          if (track.length && (ahead < 0 || i < ahead)) return [];
          if (!joinTrack && i === 0) return [];
          return {
            type: 'Feature',
            properties: {},
            geometry: joinTrack
              ? { type: 'LineString', coordinates: [track.at(-1), s.coords] }
              : routes.get(s.id)?.geometry || {
                  type: 'LineString',
                  coordinates: [stops[i - 1].coords, s.coords],
                },
          };
        }),
      );
    }
    setSource('route', routeFeatures);
    if (!map.getLayer('route'))
      map.addLayer({
        id: 'route',
        type: 'line',
        source: 'route',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': '#386d70', 'line-width': 2, 'line-opacity': 0.6 },
      });
    map.setPaintProperty('route', 'line-dasharray', reviewing ? [1.5, 2] : null);
    map.setPaintProperty('route', 'line-opacity', reviewing ? 0.75 : 0.6);
    setSource('track', trackFeatures(reviewing));
    if (!map.getLayer('track')) {
      const road = ['==', ['get', 'kind'], 'road'];
      map.addLayer({
        id: 'track-casing',
        type: 'line',
        source: 'track',
        filter: road,
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': '#ffffff', 'line-width': 5.5, 'line-opacity': 0.85 },
      });
      map.addLayer({
        id: 'track',
        type: 'line',
        source: 'track',
        filter: road,
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': '#3476a6', 'line-width': 2.75 },
      });
      // Flights, boats and other moves that were not drives.
      map.addLayer({
        id: 'track-jump',
        type: 'line',
        source: 'track',
        filter: ['==', ['get', 'kind'], 'jump'],
        paint: {
          'line-color': '#3476a6',
          'line-width': 1.5,
          'line-opacity': 0.7,
          'line-dasharray': [1, 2.5],
        },
      });
    }
    if (reviewing) routeTrack();
    const lists = reportChecklists();
    if (reportFeaturesLists !== lists) {
      reportFeaturesLists = lists;
      reportFeatures = featureCollection(
        lists.map((c) =>
          point(c.coords, {
            id: c.id,
            name: c.name,
            icon: c.hotspot ? 'report-hotspot' : 'report-personal',
            date: c.date,
            species: c.declaredSpecies,
          }),
        ),
      );
    }
    const reportData = reportFeatures;
    setSource('report', reportData, { cluster: true, clusterRadius: 35, clusterMaxZoom: 10 });
    if (!map.getLayer('report-clusters')) {
      map.addLayer({
        id: 'report-clusters',
        type: 'circle',
        source: 'report',
        filter: ['has', 'point_count'],
        paint: {
          'circle-color': '#3476a6',
          'circle-radius': 16,
          'circle-stroke-color': 'white',
          'circle-stroke-width': 2,
        },
      });
      map.addLayer({
        id: 'report-count',
        type: 'symbol',
        source: 'report',
        filter: ['has', 'point_count'],
        layout: { 'text-field': '{point_count_abbreviated}', 'text-size': 11 },
        paint: { 'text-color': 'white' },
      });
      map.addLayer({
        id: 'report-pins',
        type: 'symbol',
        source: 'report',
        filter: ['!', ['has', 'point_count']],
        layout: {
          'icon-image': ['get', 'icon'],
          'icon-size': 1,
          'icon-anchor': 'bottom',
          'icon-allow-overlap': false,
        },
      });
    }
    for (const id of ['report-clusters', 'report-count', 'report-pins'])
      map.setLayoutProperty(
        id,
        'visibility',
        synced && (!writable() || $('report-layer').checked) ? 'visible' : 'none',
      );
    if (speciesFeaturesInput !== clusterFeatures) {
      speciesFeaturesInput = clusterFeatures;
      speciesFeatures = featureCollection(clusterFeatures);
    }
    setSource('species', speciesFeatures);
    if (!map.getLayer('species')) {
      map.addLayer({
        id: 'species',
        type: 'circle',
        source: 'species',
        // Absence is grey (lighter when only incomplete lists exist); any record jumps to
        // a warm colour that darkens with the rate, so presence reads at a glance.
        layout: { 'circle-sort-key': ['case', ['get', 'unknown'], -1, ['get', 'rate']] },
        paint: {
          'circle-color': [
            'case',
            ['get', 'unknown'],
            '#d3d7d8',
            ['<=', ['get', 'rate'], 0],
            '#8d9496',
            [
              'interpolate',
              ['linear'],
              ['get', 'rate'],
              0,
              '#fbb61a',
              0.15,
              '#ed6925',
              0.4,
              '#bc3754',
              0.8,
              '#57106e',
            ],
          ],
          'circle-radius': ['interpolate', ['linear'], ['get', 'lists'], 1, 5, 100, 13, 1000, 22],
          'circle-opacity': ['case', ['>', ['get', 'rate'], 0], 0.92, 0.7],
          'circle-stroke-width': ['case', ['>', ['get', 'rate'], 0], 1.5, 1],
          'circle-stroke-color': '#ffffff',
        },
      });
    }
    map.setLayoutProperty('species', 'visibility', $('species-layer').checked ? 'visible' : 'none');
  }
  function drawArea() {
    if (disposed) return;
    if (!map.isStyleLoaded()) {
      map.once('idle', drawArea);
      return;
    }
    const stop = active();
    setSource(
      'stop-area',
      featureCollection(
        stop?.type === 'Birding' ? [circle(stop.coords, stop.radius, { units: 'kilometers' })] : [],
      ),
    );
    if (!map.getLayer('stop-area')) {
      map.addLayer({
        id: 'stop-area',
        type: 'fill',
        source: 'stop-area',
        paint: { 'fill-color': '#386d70', 'fill-opacity': 0.08 },
      });
      map.addLayer({
        id: 'stop-area-edge',
        type: 'line',
        source: 'stop-area',
        paint: { 'line-color': '#386d70', 'line-width': 1.5 },
      });
    }
  }
  // Geometry edits refresh both datasets locally; eBird's original checklists stay unchanged.
  function updateSpatial(stop, previousCoords = null) {
    memberships.set(
      stop.id,
      new Set(
        stop.type === 'Birding'
          ? data.reportChecklists
              .filter((c) => distance(stop.coords, c.coords) <= stop.radius)
              .map((c) => c.id)
          : [],
      ),
    );
    reportAggregates.clear();
    computeSpatial(stop);
    if (previousCoords && distance(previousCoords, stop.coords) >= 1 - 1e-9) {
      routes.delete(stop.id);
      const next = stops[stops.indexOf(stop) + 1];
      if (next) routes.delete(next.id);
    }
    renderList();
    renderEditor();
    renderSpecies();
    drawMarkers();
    drawLayers();
    queueSave();
  }
  function snapshot() {
    return { stops: structuredClone(stops), routes: structuredClone([...routes]), selected };
  }
  function renderHistory() {
    $('undo').disabled = !undoStack.length;
    $('redo').hidden = !redoStack.length;
  }
  function rememberEdit(key = '') {
    if (!key || key !== typingKey || Date.now() - typingAt > 900) undoStack.push(snapshot());
    if (undoStack.length > 50) undoStack.shift();
    typingKey = key;
    typingAt = Date.now();
    redoStack.length = 0;
    renderHistory();
    closePopup();
  }
  function restoreHistory(back = true) {
    const source = back ? undoStack : redoStack,
      target = back ? redoStack : undoStack;
    if (!writable() || !source.length) return;
    target.push(snapshot());
    installStops(source.pop());
    lastDetailStop = 0;
    renderHistory();
    renderList();
    renderEditor();
    renderSpecies();
    drawMarkers();
    drawLayers();
    queueSave();
  }
  function installStops(saved) {
    stops = saved.stops;
    selected = saved.selected;
    routes.clear();
    saved.routes.forEach(([id, r]) => routes.set(id, r));
    checked.clear();
    typingKey = '';
    planningCache = null;
    selectionStatsKey = '';
    for (const stop of stops)
      memberships.set(
        stop.id,
        new Set(
          stop.type === 'Birding'
            ? data.reportChecklists
                .filter((c) => distance(stop.coords, c.coords) <= stop.radius)
                .map((c) => c.id)
            : [],
        ),
      );
    reportAggregates.clear();
    for (const stop of stops) computeSpatial(stop);
  }
  $('undo').onclick = () => restoreHistory();
  $('redo').onclick = () => restoreHistory(false);
  root.addEventListener(
    'keydown',
    (e) => {
      if (e.target.id === 'target-search') return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && writable()) {
        e.preventDefault();
        restoreHistory(!e.shiftKey);
      } else if (e.ctrlKey && e.key.toLowerCase() === 'y' && writable()) {
        e.preventDefault();
        restoreHistory(false);
      }
    },
    { signal: abort.signal },
  );

  function positionHandles(stop) {
    areaHandles.forEach((m, i) =>
      m.setLngLat(destination(stop.coords, stop.radius, i * 90).geometry.coordinates),
    );
  }
  function drawHandles() {
    areaHandles.forEach((m) => m.remove());
    areaHandles = [];
    const stop = active();
    if (!writable() || checked.size || stop?.type !== 'Birding') return;
    for (let i = 0; i < 4; i++) {
      const handle = document.createElement('button');
      handle.className = 'area-handle ' + (i % 2 ? 'horizontal' : 'vertical');
      handle.setAttribute(
        'aria-label',
        'Resize stop area ' + ['north', 'east', 'south', 'west'][i],
      );
      handle.title = 'Drag to resize area · arrow keys to adjust';
      const marker = new mapboxgl.Marker({ element: handle, draggable: true })
        .setLngLat(destination(stop.coords, stop.radius, i * 90).geometry.coordinates)
        .addTo(map);
      handle.setAttribute('role', 'button');
      areaHandles.push(marker);
      marker.on('dragstart', () => {
        rememberEdit();
        dragging = true;
      });
      marker.on('drag', () => {
        const c = marker.getLngLat();
        stop.radius = Math.max(0.05, distance(stop.coords, [c.lng, c.lat]));
        drawArea();
        areaHandles.forEach((m, j) => {
          if (i !== j)
            m.setLngLat(destination(stop.coords, stop.radius, j * 90).geometry.coordinates);
        });
      });
      marker.on('dragend', () => {
        dragging = false;
        updateSpatial(stop);
      });
      handle.onkeydown = (e) => {
        if (!['ArrowUp', 'ArrowRight', 'ArrowDown', 'ArrowLeft'].includes(e.key)) return;
        e.preventDefault();
        e.stopPropagation();
        rememberEdit();
        stop.radius = Math.max(
          0.05,
          stop.radius + (['ArrowUp', 'ArrowRight'].includes(e.key) ? 0.1 : -0.1),
        );
        updateSpatial(stop);
        areaHandles[i].getElement().focus();
      };
    }
  }
  function drawMarkers() {
    const ids = new Set(stops.map((s) => s.id));
    for (const [id, marker] of markers)
      if (!ids.has(id)) {
        marker.remove();
        markers.delete(id);
      }
    for (const s of stops) {
      let marker = markers.get(s.id);
      if (!marker) {
        const id = s.id,
          button = document.createElement('button');
        button.className = 'stop-symbol';
        marker = new mapboxgl.Marker({ element: button }).setLngLat(s.coords).addTo(map);
        markers.set(id, marker);
        button.setAttribute('role', 'button');
        const current = () => stops.find((stop) => stop.id === id),
          editable = () => writable() && id === selected && !checked.size;
        let previousCoords,
          draggedAt = 0;
        button.onclick = (e) => {
          e.stopPropagation();
          if (Date.now() - draggedAt < 400) return;
          if (!editable()) choose(id);
          showStopPopup(current());
        };
        marker.on('dragstart', () => {
          rememberEdit();
          dragging = true;
          previousCoords = [...current().coords];
        });
        marker.on('drag', () => {
          const c = marker.getLngLat(),
            stop = current();
          stop.coords = [c.lng, c.lat];
          drawArea();
          positionHandles(stop);
        });
        marker.on('dragend', () => {
          dragging = false;
          draggedAt = Date.now();
          updateSpatial(current(), previousCoords);
        });
        button.onkeydown = (e) => {
          const bearing = { ArrowUp: 0, ArrowRight: 90, ArrowDown: 180, ArrowLeft: 270 }[e.key];
          if (!editable() || bearing === undefined) return;
          e.preventDefault();
          e.stopPropagation();
          rememberEdit();
          const stop = current(),
            previousCoords = [...stop.coords];
          stop.coords = destination(
            stop.coords,
            e.shiftKey ? 1 : 0.1,
            bearing,
          ).geometry.coordinates;
          updateSpatial(stop, previousCoords);
          button.focus();
        };
      }
      const editable = writable() && s.id === selected && !checked.size,
        button = marker.getElement(),
        visited = writable() ? reported(s) : review().byStop.get(s.id)?.length > 0;
      for (const [name, on] of Object.entries({
        past: temporal(s) === 'past',
        future: temporal(s) === 'future',
        selected: s.id === selected || checked.has(s.id),
        movable: editable,
        // In review, a past stop without a checklist steps back behind the travelled line.
        faded: !writable() && temporal(s) === 'past' && !visited && s.id !== selected,
      }))
        button.classList.toggle(name, on);
      const html = symbol(s) + (visited ? '<span class="checklist-badge">✓</span>' : '');
      if (button.innerHTML !== html) button.innerHTML = html;
      button.setAttribute(
        'aria-label',
        s.name + ' · ' + s.type + ' · ' + temporal(s) + (editable ? ' · drag to move' : ''),
      );
      button.title = editable ? 'Drag to move stop · arrow keys to move 100 m' : s.name;
      marker.setDraggable(editable);
      const coords = marker.getLngLat();
      if (coords.lng !== s.coords[0] || coords.lat !== s.coords[1]) marker.setLngLat(s.coords);
    }
    drawHandles();
  }
  // Planned stops get the same pinned popup as other map pins, mainly for directions.
  function showStopPopup(stop) {
    if (!stop) return;
    closePopup();
    const box = document.createElement('div');
    box.className = 'location-popup';
    box.innerHTML =
      '<strong>' +
      escape(stop.name) +
      '</strong><div>' +
      escape(stop.type) +
      ' · ' +
      dayFormatter.format(new Date(stop.date)) +
      ' ' +
      timeLabel(stop.date) +
      '</div>' +
      directionsLink(stop.coords);
    popupPinned = true;
    hoverKey = 'stop:' + stop.id;
    popup = new mapboxgl.Popup({
      closeButton: true,
      focusAfterOpen: false,
      closeOnClick: false,
      offset: 18,
      maxWidth: '260px',
      className: 'pinned-popup',
    })
      .setLngLat(stop.coords)
      .setDOMContent(box)
      .addTo(map);
    popup.on('close', () => {
      popupPinned = false;
      hoverKey = '';
    });
  }
  function closePopup() {
    popup?.remove();
    popup = null;
    popupPinned = false;
    hoverKey = '';
  }
  function mapFeatures(e) {
    return map.queryRenderedFeatures(e.point, {
      layers: ['report-pins', 'report-clusters', 'species', 'ebd'].filter(
        (id) => map.getLayer(id) && map.getLayoutProperty(id, 'visibility') !== 'none',
      ),
    });
  }
  // Opens turn-by-turn directions in the phone's maps app (or Google Maps on desktop).
  function directionsLink(coords, pinned = true) {
    return (
      '<a class="directions-link pinned-only" target="_blank" rel="noopener noreferrer"' +
      (pinned ? '' : ' hidden') +
      ' href="https://www.google.com/maps/dir/?api=1&amp;destination=' +
      Number(coords[1]).toFixed(6) +
      ',' +
      Number(coords[0]).toFixed(6) +
      '"><i class="bi bi-sign-turn-right" aria-hidden="true"></i> Directions</a>'
    );
  }
  function showPopup(feature, pinned) {
    const p = feature.properties,
      id = feature.layer.id;
    const key = id + ':' + (p.id || feature.geometry.coordinates.join(','));
    if (pinned && popup && hoverKey === key) {
      popupPinned = true;
      popup.removeClassName('hover-popup').addClassName('pinned-popup');
      popup
        .getElement()
        .querySelectorAll('.hotspot-comments, .pinned-only')
        .forEach((el) => (el.hidden = false));
      return;
    }
    closePopup();
    popupPinned = pinned;
    hoverKey = key;
    const box = document.createElement('div');
    box.className = 'location-popup';
    if (id === 'ebd') {
      const name = p.hotspot
        ? '<a class="location-name" target="_blank" rel="noopener noreferrer" href="https://ebird.org/hotspot/' +
          escape(p.id) +
          '">' +
          escape(p.name) +
          '</a>'
        : '<span>' + escape(p.name) + '</span>';
      box.innerHTML =
        '<strong class="location-title"><span class="location-dot ' +
        (p.hotspot ? 'hotspot' : 'personal') +
        '" aria-hidden="true"></span>' +
        name +
        '</strong>' +
        (p.count
          ? '<div class="location-stat"><i class="bi bi-feather" aria-hidden="true"></i>' +
            p.species +
            ' species</div>'
          : '') +
        '<div class="location-stat"><i class="bi bi-list-ul" aria-hidden="true"></i>' +
        (p.count + (p.incomplete || 0)) +
        ' checklists' +
        (p.count
          ? '<span class="checklist-kind" title="' +
            p.count +
            ' complete checklists" aria-label="' +
            p.count +
            ' complete checklists"><i class="bi bi-check-circle" aria-hidden="true"></i>' +
            p.count +
            '</span>'
          : '') +
        (p.incomplete
          ? '<span class="checklist-kind" title="' +
            p.incomplete +
            ' incomplete checklists" aria-label="' +
            p.incomplete +
            ' incomplete checklists"><i class="bi bi-circle-half" aria-hidden="true"></i>' +
            p.incomplete +
            '</span>'
          : '') +
        '</div>' +
        directionsLink(feature.geometry.coordinates, pinned);
      const entries = p.hotspot && commentsByLocation.get(String(p.id));
      if (entries?.length) {
        const actions = document.createElement('div');
        actions.className = 'hotspot-comments';
        actions.hidden = !pinned;
        actions.innerHTML =
          '<span>Observer list comments</span>' +
          '<div class="comment-actions">' +
          '<button type="button"><i class="bi bi-copy" aria-hidden="true"></i> Copy</button>' +
          '<button type="button"><i class="bi bi-download" aria-hidden="true"></i> Download</button>' +
          '<span class="sr-only" role="status"></span></div>';
        const [copy, download] = actions.querySelectorAll('button');
        const status = actions.querySelector('[role="status"]');
        const markdown = () =>
          buildCommentMarkdown({
            heading: p.name + ' — observer comments',
            entries,
            locationsById: new Map([
              [
                String(p.id),
                {
                  locality: p.name,
                  latitude: feature.geometry.coordinates[1],
                  longitude: feature.geometry.coordinates[0],
                },
              ],
            ]),
            speciesNameByCode: new Map(data.taxa.map((t) => [t.code, t.name])),
          });
        copy.onclick = async () => {
          const copied = await copyMarkdown(markdown());
          showCommentFeedback(
            copy,
            status,
            'bi-copy',
            copied ? 'Copied to clipboard' : 'Could not copy',
            copied,
          );
        };
        download.onclick = () => {
          downloadMarkdown('observer-comments-' + p.id + '.md', markdown());
          showCommentFeedback(download, status, 'bi-download', 'Download started');
        };
        box.append(actions);
      }
    } else if (id === 'report-pins')
      box.innerHTML =
        '<strong>' +
        escape(p.name) +
        '</strong><div>' +
        escape(dayFormatter.format(new Date(p.date)) + ' ' + timeLabel(p.date)) +
        ' · ' +
        p.species +
        ' species</div>' +
        '<a class="pinned-only" target="_blank" rel="noopener"' +
        (pinned ? '' : ' hidden') +
        ' href="https://ebird.org/checklist/' +
        escape(p.id) +
        '">Open checklist ↗</a>' +
        directionsLink(feature.geometry.coordinates, pinned);
    else
      box.innerHTML =
        '<strong>' +
        escape(layer) +
        '</strong><div>' +
        (p.unknown
          ? 'Too few complete checklists for a rate · ' + p.lists + ' checklists'
          : (p.rate > 0 ? Math.round(p.rate * 1000) / 10 + '% reporting rate' : 'Not recorded') +
            ' · ' +
            p.count +
            ' complete checklists') +
        '</div>' +
        directionsLink(feature.geometry.coordinates, pinned);
    popup = new mapboxgl.Popup({
      closeButton: true,
      focusAfterOpen: false,
      closeOnClick: false,
      offset: 14,
      maxWidth: '260px',
      className: pinned ? 'pinned-popup' : 'hover-popup',
    })
      .setLngLat(feature.geometry.coordinates)
      .setDOMContent(box)
      .addTo(map);
    if (id === 'ebd' && !p.hotspot && options.loadChecklists) {
      const lists = document.createElement('div');
      lists.className = 'location-checklists';
      lists.textContent = '…';
      box.append(lists);
      options
        .loadChecklists(p.id)
        .then((checklists) => {
          lists.innerHTML = checklists
            .sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time))
            .slice(0, 5)
            .map(
              (checklist) =>
                '<a target="_blank" rel="noopener noreferrer" href="https://ebird.org/checklist/' +
                encodeURIComponent(checklist.id) +
                '">' +
                escape(checklist.id) +
                '</a>',
            )
            .join('');
        })
        .catch(() => {
          lists.textContent = 'Checklist IDs unavailable';
        });
    }
    popup.on('close', () => {
      popupPinned = false;
      hoverKey = '';
    });
  }
  map.on('mousemove', (e) => {
    if (dragging) return;
    const f = mapFeatures(e)[0];
    map.getCanvas().style.cursor = f ? 'pointer' : '';
    if (popupPinned) return;
    if (!f || f.layer.id === 'report-clusters') {
      if (popup) closePopup();
      return;
    }
    if (hoverKey !== f.layer.id + ':' + (f.properties.id || f.geometry.coordinates.join(',')))
      showPopup(f, false);
  });
  map.getCanvas().addEventListener('mouseleave', () => {
    map.getCanvas().style.cursor = '';
    if (!popupPinned) closePopup();
  });
  map.on('movestart', () => {
    if (!popupPinned) closePopup();
  });
  map.on('click', async (e) => {
    const f = mapFeatures(e)[0];
    if (!f) {
      closePopup();
      return;
    }
    if (f.layer.id === 'report-clusters') {
      closePopup();
      const zoom = await map.getSource('report').getClusterExpansionZoom(f.properties.cluster_id);
      map.easeTo({ center: f.geometry.coordinates, zoom });
      return;
    }
    showPopup(f, true);
  });
  function setView(next) {
    view = next;
    if (next === 'species' && $('workspace-layout').classList.contains('mobile'))
      toggleSheet(false);
    $('map-view').setAttribute('aria-pressed', next === 'map');
    $('species-view').setAttribute('aria-pressed', next === 'species');
    $('map-panel').hidden = next !== 'map';
    $('species-panel').hidden = next !== 'species';
    renderSpecies();
    if (next === 'map') requestAnimationFrame(() => map.resize());
  }
  function choose(id, event = {}) {
    if (speciesScope === 'trip') {
      speciesSort = 'rank';
      speciesDirection = 1;
    }
    speciesScope = 'stop';
    if (event.shiftKey && selected && writable()) {
      const a = stops.findIndex((s) => s.id === selected),
        b = stops.findIndex((s) => s.id === id);
      stops.slice(Math.min(a, b), Math.max(a, b) + 1).forEach((s) => checked.add(s.id));
    } else if ((event.ctrlKey || event.metaKey) && writable()) {
      if (!checked.size && selected) checked.add(selected);
      checked.has(id) ? checked.delete(id) : checked.add(id);
    } else {
      if (selected !== id) {
        speciesSort = id ? 'rank' : 'avg';
        speciesDirection = id ? 1 : -1;
      }
      selected = id;
      checked.clear();
    }
    renderList();
    renderEditor();
    renderSpecies();
    drawMarkers();
    drawArea();
    $('stop-list')
      .querySelector('[data-stop="' + selected + '"]')
      ?.scrollIntoView({ block: 'nearest' });
    if (view === 'map') {
      if (active()) map.easeTo({ center: active().coords, zoom: 12, duration: 300 });
      else fitTrip();
    }
    const previewStopClick = preview && event.currentTarget?.classList.contains('stop-button');
    if ($('workspace-layout').classList.contains('mobile') && !writable() && !previewStopClick)
      toggleSheet(false);
  }
  // Fly to a report checklist and pin its popup, as clicking its map pin would.
  function focusChecklist(c) {
    if (view !== 'map') setView('map');
    map.easeTo({ center: c.coords, zoom: Math.max(map.getZoom(), 13), duration: 300 });
    showPopup(
      {
        properties: { id: c.id, name: c.name, date: c.date, species: c.declaredSpecies },
        layer: { id: 'report-pins' },
        geometry: { coordinates: c.coords },
      },
      true,
    );
    if ($('workspace-layout').classList.contains('mobile')) toggleSheet(false);
  }
  // Personal locations are named like "Place, Region, OM (23.579, 58.338)": keep the place.
  const checklistName = (c) =>
    c.hotspot ? c.name : c.name.replace(/\s*\([-\d.]+,\s*[-\d.]+\)\s*$/, '').split(',')[0];
  const checklistRow = (c, offPlan) =>
    '<div class="checklist-row' +
    (offPlan ? ' off-plan' : '') +
    '" data-checklist="' +
    escape(c.id) +
    '"><button class="checklist-button" title="Show on map"><time>' +
    timeLabel(c.date) +
    '</time><img class="checklist-pin" alt="" src="' +
    (c.hotspot ? hotspotIcon : personalIcon) +
    '" /><span class="checklist-name" title="' +
    escape(c.name) +
    '">' +
    escape(checklistName(c)) +
    '</span>' +
    (offPlan ? '<em class="off-plan-tag" title="Not in any planned stop area">off plan</em>' : '') +
    '<span class="checklist-count">' +
    (c.declaredSpecies ?? Object.keys(c.species).length) +
    ' sp</span></button><a class="checklist-link" target="_blank" rel="noopener" href="https://ebird.org/checklist/' +
    encodeURIComponent(c.id) +
    '" title="Open checklist on eBird" aria-label="Open checklist ' +
    escape(c.name) +
    ' on eBird"><i class="bi bi-box-arrow-up-right" aria-hidden="true"></i></a></div>';
  const outcomeIcons = {
    seen: ['bi-check-circle-fill', 'Seen here'],
    elsewhere: ['bi-check-circle', 'Seen elsewhere on the trip'],
    missed: ['bi-x-circle', 'Not seen'],
    pending: ['bi-star', 'Still to look for'],
  };
  function targetOutcomes(stop, lists, codes) {
    const stopCodes = new Set(lists.flatMap((c) => Object.keys(c.species)));
    return stop.targets.map((name) => ({
      name,
      outcome: targetOutcome({
        code: targetCode(name),
        stopCodes,
        tripCodes: codes,
        past: temporal(stop) === 'past',
      }),
    }));
  }
  function reviewDetails(stop, lists, r) {
    const outcomes = stop.type === 'Birding' ? targetOutcomes(stop, lists, r.codes) : [];
    const highlights = [...onlyHere(lists, r.lists)]
      .filter(isSpecies)
      .map((code) => taxa.get(code)?.name)
      .filter((name) => name && !stop.targets.includes(name))
      .sort();
    if (!outcomes.length && !stop.note && !highlights.length && !lists.length) return null;
    const details = document.createElement('div');
    details.className = 'review-details';
    details.innerHTML =
      (outcomes.length
        ? '<ul class="target-outcomes" aria-label="Species of interest">' +
          outcomes
            .map(
              ({ name, outcome }) =>
                '<li class="' +
                outcome +
                '" title="' +
                outcomeIcons[outcome][1] +
                '"><i class="bi ' +
                outcomeIcons[outcome][0] +
                '" aria-hidden="true"></i> ' +
                escape(name) +
                '<span class="sr-only"> · ' +
                outcomeIcons[outcome][1] +
                '</span></li>',
            )
            .join('') +
          '</ul>'
        : '') +
      (highlights.length
        ? '<p class="review-highlights"><i class="bi bi-stars" aria-hidden="true"></i> <span>Only here on this trip: </span>' +
          highlights.map(escape).join(', ') +
          '</p>'
        : '') +
      (stop.note ? '<p class="review-note">' + escape(stop.note) + '</p>' : '') +
      (lists.length
        ? '<button class="review-species" type="button">All ' +
          speciesCount(lists) +
          ' species here <i class="bi bi-arrow-right" aria-hidden="true"></i></button>'
        : '');
    details.querySelector('.review-species')?.addEventListener('click', () => {
      speciesScope = 'stop';
      setView('species');
    });
    return details;
  }
  function renderReviewSummary() {
    const r = review(),
      today = cutoff().slice(0, 10),
      dayCount = Math.round((new Date(data.end) - new Date(data.start)) / 864e5) + 1,
      dayNumber = Math.round((new Date(today) - new Date(data.start)) / 864e5) + 1;
    const targets = new Set(stops.flatMap((s) => s.targets).map(targetCode));
    const found = [...targets].filter((code) => r.codes.has(code)).length;
    const species =
      stage() === 'after' && synced && data.reportTaxa.length
        ? data.reportTaxa.filter((t) => t.category === 'species').length
        : speciesCount(r.lists);
    const stat = (value, label, icon = '') =>
      '<span class="review-stat">' + icon + '<b>' + value + '</b> ' + label + '</span>';
    $('review-summary').innerHTML =
      '<div class="review-when">' +
      (stage() === 'before'
        ? 'Starts ' + dateLabel(data.start)
        : stage() === 'during'
          ? 'Day ' + dayNumber + ' of ' + dayCount
          : dayCount + ' days · ' + dateLabel(data.start) + '–' + dateLabel(data.end)) +
      '</div><div class="review-stats">' +
      (r.lists.length
        ? stat(species, 'species') + stat(r.lists.length, 'checklists')
        : stat(stops.length, 'stops planned')) +
      (targets.size
        ? stat(
            (r.lists.length ? found + '/' : '') + targets.size,
            'targets',
            '<i class="bi bi-star-fill target-star" aria-hidden="true"></i>',
          )
        : '') +
      '</div>';
  }
  function renderReviewList() {
    const list = $('stop-list'),
      scroll = list.scrollTop,
      r = review(),
      now = cutoff();
    root.querySelector('.itinerary').append($('editor'));
    list.innerHTML = '';
    renderReviewSummary();
    const days = [
      ...new Set([
        ...stops.map((s) => s.date.slice(0, 10)),
        ...r.lists.map((c) => c.date.slice(0, 10)),
      ]),
    ].sort();
    let nowShown = stage() !== 'during';
    const nowMarker = () => {
      nowShown = true;
      const marker = document.createElement('div');
      marker.className = 'now-marker';
      marker.innerHTML = '<span>Now · ' + timeLabel(now) + '</span>';
      return marker;
    };
    for (const day of days) {
      const items = [
        // A visited stop sits at the time it was birded, the plan only says when it was meant to be.
        ...stops
          .filter((s) => s.date.startsWith(day))
          .map((stop) => ({ date: r.byStop.get(stop.id)?.[0]?.date || stop.date, stop })),
        ...r.rest.filter((c) => c.date.startsWith(day)).map((c) => ({ date: c.date, c })),
      ].sort((a, b) => a.date.localeCompare(b.date));
      const dayLists = r.lists.filter((c) => c.date.startsWith(day)),
        planned = items.filter((item) => item.stop).length,
        number = Math.round((new Date(day) - new Date(data.start)) / 864e5) + 1;
      const section = document.createElement('section');
      section.className = 'day-group review-day' + (day < now.slice(0, 10) ? ' past-day' : '');
      section.setAttribute('aria-label', dayFormatter.format(new Date(day + 'T12:00')));
      const head = document.createElement('header');
      head.className = 'day';
      head.innerHTML =
        '<strong>' +
        (number >= 1 ? '<span class="day-number">Day ' + number + '</span>' : '') +
        dayFormatter.format(new Date(day + 'T12:00')) +
        '</strong><span>' +
        (dayLists.length
          ? speciesCount(dayLists) +
            ' species · ' +
            dayLists.length +
            ' checklist' +
            (dayLists.length > 1 ? 's' : '')
          : planned + ' stop' + (planned > 1 ? 's' : '') + ' planned') +
        '</span>';
      section.append(head);
      list.append(section);
      for (const item of items) {
        if (!nowShown && item.date > now) section.append(nowMarker());
        if (item.c) {
          section.insertAdjacentHTML('beforeend', checklistRow(item.c, true));
          continue;
        }
        const s = item.stop,
          lists = r.byStop.get(s.id) || [],
          outcomes = s.type === 'Birding' && lists.length ? targetOutcomes(s, lists, r.codes) : [];
        const row = document.createElement('div');
        row.dataset.stop = s.id;
        row.className =
          'stop-row review-row ' +
          temporal(s) +
          (s.id === selected ? ' active' : '') +
          (temporal(s) === 'past' && !lists.length ? ' unvisited' : '');
        row.innerHTML =
          '<button class="stop-button" aria-pressed="' +
          (s.id === selected) +
          '"><time' +
          (item.date !== s.date ? ' title="Planned ' + timeLabel(s.date) + '"' : '') +
          '>' +
          timeLabel(item.date) +
          '</time><span class="stop-symbol ' +
          temporal(s) +
          (s.id === selected ? ' selected' : '') +
          '">' +
          symbol(s) +
          '</span><span class="stop-text"><strong>' +
          escape(s.name) +
          '</strong></span>' +
          (outcomes.length
            ? '<span class="stop-meta" title="Species of interest seen here"><i class="bi bi-star-fill target-star" aria-hidden="true"></i>' +
              outcomes.filter((o) => o.outcome === 'seen').length +
              '/' +
              outcomes.length +
              '</span>'
            : '') +
          '</button>';
        row.querySelector('.stop-button').onclick = (e) => choose(s.id, e);
        section.append(row);
        const nearby = new Set(r.extra.get(s.id) || []);
        for (const c of [...lists, ...nearby].sort((a, b) => a.date.localeCompare(b.date)))
          section.insertAdjacentHTML('beforeend', checklistRow(c, nearby.has(c)));
        if (s.id === selected) {
          const details = reviewDetails(s, lists, r);
          if (details) section.append(details);
        }
      }
    }
    if (!nowShown) list.lastElementChild?.append(nowMarker());
    for (const button of list.querySelectorAll('.checklist-button'))
      button.onclick = () => {
        const id = button.closest('.checklist-row').dataset.checklist;
        const c = r.lists.find((item) => item.id === id);
        if (c) focusChecklist(c);
      };
    list.scrollTop = scroll;
    $('sheet-title').textContent = 'Itinerary';
  }
  function renderList() {
    if (!writable()) return renderReviewList();
    const list = $('stop-list'),
      scroll = list.scrollTop;
    root.querySelector('.itinerary').append($('editor'));
    $('single-edit').prepend($('inline-name-row'));
    list.innerHTML = '';
    for (const day of [...new Set(stops.map((s) => s.date.slice(0, 10)))].sort()) {
      const group = stops.filter((s) => s.date.startsWith(day));
      const birding = group
          .filter((s) => s.type === 'Birding')
          .reduce((sum, s) => sum + s.duration, 0),
        legs = group.map((s) => routes.get(s.id)).filter(Boolean);
      const reportCount = reportChecklists().filter((c) => c.date.startsWith(day)).length;
      const section = document.createElement('section');
      section.className = 'day-group';
      section.setAttribute('aria-label', dayFormatter.format(new Date(day + 'T12:00')));
      const head = document.createElement('header');
      head.className = 'day';
      head.innerHTML =
        '<strong>' +
        dayFormatter.format(new Date(day + 'T12:00')) +
        '</strong><span>' +
        Number(birding.toFixed(1)) +
        'h birding · ' +
        driveLabel(legs.reduce((sum, r) => sum + r.duration, 0)) +
        ' driving' +
        (!writable() && reportCount ? ' · ' + reportCount + ' checklists' : '') +
        '</span>';
      section.append(head);
      list.append(section);
      for (const s of group) {
        const row = document.createElement('div'),
          r = routes.get(s.id);
        const previous = stops[stops.indexOf(s) - 1];
        const road = r?.geometry.coordinates;
        const gap =
          road && previous
            ? 1000 * Math.max(distance(previous.coords, road[0]), distance(s.coords, road.at(-1)))
            : 0;
        const failure = routeErrors.get(s.id);
        const routeError =
          previous && failure?.coordinates === [previous.coords, s.coords].join(';')
            ? failure
            : null;
        if (failure && !routeError) routeErrors.delete(s.id);
        const pending = pendingRoutes.has(s.id);
        row.dataset.stop = s.id;
        row.className = 'stop-row' + (s.id === selected || checked.has(s.id) ? ' active' : '');
        row.innerHTML =
          '<button class="stop-button" aria-pressed="' +
          (s.id === selected || checked.has(s.id)) +
          '"><time>' +
          timeLabel(s.date) +
          '</time><span class="stop-symbol ' +
          temporal(s) +
          (s.id === selected ? ' selected' : '') +
          '">' +
          symbol(s) +
          (reported(s)
            ? '<span class="checklist-badge" aria-label="Report checklist in area">✓</span>'
            : '') +
          '</span><span class="stop-text"><strong>' +
          escape(s.name) +
          '</strong></span></button>' +
          (previous
            ? routeError?.noRoad
              ? '<span class="leg route-error edit-only" tabindex="0" aria-disabled="true" title="' +
                escape(routeError.message) +
                '"><i class="bi bi-x-lg" aria-hidden="true"></i> No road</span>'
              : '<button ' +
                (pending ? 'disabled aria-busy="true" ' : '') +
                'class="leg edit-only ' +
                (r ? 'computed' : '') +
                '" title="' +
                escape(
                  routeError?.message ||
                    (r
                      ? Math.round(r.distance / 1000) +
                        ' km' +
                        (gap > 150
                          ? ' · Route ends up to ' + Math.ceil(gap) + ' m from a stop pin'
                          : '') +
                        ' · Click to recompute'
                      : 'Compute drive from previous stop'),
                ) +
                '" aria-label="' +
                (pending ? 'Calculating' : r ? 'Recompute' : 'Compute') +
                ' drive to ' +
                escape(s.name) +
                '">' +
                (pending
                  ? '<span class="spinner-border spinner-border-sm route-spinner" aria-hidden="true"></span>'
                  : routeError
                    ? 'Drive unavailable'
                    : r
                      ? '↳ ' + driveLabel(r.duration) + (gap > 150 ? ' ⚠' : '')
                      : '↳ Drive') +
                '</button>'
            : '');
        const button = row.querySelector('.stop-button');
        let timer,
          held = false;
        button.onclick = (e) => {
          if (!held) choose(s.id, e);
          held = false;
        };
        button.onpointerdown = (e) => {
          if (e.pointerType === 'touch' && writable())
            timer = setTimeout(() => {
              held = true;
              choose(s.id, { ctrlKey: true });
            }, 550);
        };
        button.onpointerup =
          button.onpointercancel =
          button.onpointermove =
            () => clearTimeout(timer);
        row.querySelector('button.leg')?.addEventListener('click', () => computeRoute(s));
        if (s.id === selected && writable() && !checked.size) {
          row.classList.add('inline-edit-row');
          button.querySelector('.stop-symbol').remove();
          button.querySelector('.stop-text').remove();
          button.setAttribute('aria-label', 'Select ' + s.name);
          row.insertBefore($('inline-name-row'), row.querySelector('.leg'));
        }
        section.append(row);
        if (s.id === selected && writable() && !checked.size) section.append($('editor'));
      }
    }
    if (!checked.size && !list.contains($('editor'))) $('editor').hidden = true;
    list.scrollTop = scroll;
    $('sheet-title').textContent = 'Itinerary';
  }
  // The name field is only as wide as its text (CSS field-sizing where supported, size otherwise).
  const fitName = () => ($('name').size = Math.max(6, $('name').value.length + 1));
  function renderEditor() {
    const s = active(),
      bulk = checked.size > 0;
    // Review shows a stop's details inline in the itinerary.
    $('visitor-details').innerHTML = '';
    $('editor').hidden = !s && !bulk;
    $('detail-split').hidden = !s && !bulk;
    renderSelectionStats();
    $('single-edit').hidden = bulk;
    $('bulk-edit').hidden = !bulk;
    $('bulk-title').textContent = checked.size + ' stops selected';
    if (!s || bulk) {
      root.querySelector('.itinerary').append($('selection-stats'));
      lastDetailStop = 0;
      applyStopDisplay();
      return;
    }
    if (lastDetailStop !== s.id) {
      $('stop-extra-details').open = false;
      $('interest-details').open = true;
      lastDetailStop = s.id;
    }
    $('interest-label').textContent = s.targets.length
      ? 'Species of interest'
      : 'Add species of interest';
    for (const [id, value] of Object.entries({
      name: s.name,
      type: s.type,
      'stop-date': s.date.slice(0, 10),
      'stop-time': s.date.slice(11, 16),
      duration: s.duration,
      note: s.note,
    }))
      $(id).value = value;
    fitName();
    if (writable()) $('stop-extra-body').append($('selection-stats'), $('remove'));
    else root.querySelector('.itinerary').append($('selection-stats'));
    $('type-icon').className = 'bi bi-' + icons[s.type];
    $('duration').disabled = $('target-search').disabled = s.type !== 'Birding';
    $('target-search').value = '';
    $('target-options').hidden = true;
    $('target-search').setAttribute('aria-expanded', 'false');
    renderTargets();
    applyStopDisplay();
  }
  function renderTargets() {
    const s = active();
    if (!s) return;
    $('target-chips').innerHTML = s.targets
      .map(
        (name) =>
          '<button data-remove="' +
          escape(name) +
          '" aria-label="Remove ' +
          escape(name) +
          ' from species of interest">' +
          '<i class="bi bi-star-fill target-star"></i> ' +
          escape(name) +
          ' ×</button>',
      )
      .join('');
    $('target-chips')
      .querySelectorAll('button')
      .forEach(
        (b) =>
          (b.onclick = () => {
            change(
              'targets',
              s.targets.filter((n) => n !== b.dataset.remove),
            );
            renderTargets();
          }),
      );
    const query = $('target-search').value.toLowerCase();
    $('target-options').innerHTML = data.taxa
      .filter((t) => t.name.toLowerCase().includes(query) && !s.targets.includes(t.name))
      .slice(0, 20)
      .map(
        (t) =>
          '<button role="option" aria-selected="false" data-target="' +
          escape(t.name) +
          '">' +
          escape(t.name) +
          '</button>',
      )
      .join('');
    $('target-options')
      .querySelectorAll('button')
      .forEach(
        (b) =>
          (b.onclick = () => {
            change('targets', [...s.targets, b.dataset.target]);
            $('target-search').value = '';
            renderTargets();
            $('target-search').focus();
          }),
      );
  }
  // Match the original Species List model: rates per visit, effort-adjusted trip probability, and rank.
  function planningSpecies(stop) {
    const key = (stop?.id || 0) + ':' + reportKey;
    if (planningCache && planningKey === key) return planningCache;
    planningKey = key;
    const visits = stops.filter((s) => s.type === 'Birding' && s.historicalCount > 0),
      seenCodes = new Set(
        stage() === 'after' && synced
          ? data.reportTaxa.map((t) => t.speciesCode)
          : aggregation().counts.keys(),
      );
    planningCache = [...taxa.values()]
      .filter((t) => t.ebd)
      .map((t) => {
        const rates = visits.map((s) => (s.historicalSpecies[t.code] || 0) / s.historicalCount),
          location =
            stop?.type === 'Birding'
              ? (stop.historicalSpecies[t.code] || 0) / (stop.historicalCount || 1)
              : 0;
        const cumulative =
            1 -
            visits.reduce(
              (miss, s, i) => miss * Math.pow(1 - Math.min(1, rates[i]), s.duration || 1),
              1,
            ),
          avg = rates.reduce((a, b) => a + b, 0) / (rates.length || 1);
        const seen = seenCodes.has(t.code),
          interest = (stop ? [stop] : stops).some((s) => s.targets.includes(t.name));
        return {
          ...t,
          location,
          avg,
          cumulative,
          overall: (globalEbdCounts.get(t.code) || 0) / (globalEbdTotal || 1),
          rank: 1 + rates.filter((rate) => rate > location).length,
          seen,
          interest,
          newLife: t.life === true && !seen,
          newRegion: t.region === true && !seen,
        };
      });
    return planningCache;
  }
  const percent = (value) => (100 * value).toFixed(1) + '%';
  let speciesBounds;
  function renderSpeciesLinks(t) {
    const links = speciesLinkOptions.filter((link) => preferences.speciesLinks[link.id]);
    if (!links.length) return '';
    const urls = speciesLinkUrls(t.code, data.region?.code, speciesBounds);
    return (
      '<span class="species-links">' +
      links
        .map((link) => {
          const label = link.label + ' — ' + t.name + ' (opens in a new tab)';
          return (
            '<a href="' +
            escape(urls[link.id]) +
            '" target="_blank" rel="noopener noreferrer" title="' +
            escape(label) +
            '" aria-label="' +
            escape(label) +
            '"><i class="bi bi-' +
            link.icon +
            '" aria-hidden="true"></i></a>'
          );
        })
        .join('') +
      '</span>'
    );
  }
  function renderSpecies() {
    if (view !== 'species') return;
    const stop = speciesScope === 'stop' ? active() : null;
    $('species-scope-trip').setAttribute('aria-pressed', !stop);
    $('species-scope-stop').setAttribute('aria-pressed', Boolean(stop));
    $('species-scope-stop').disabled = !active();
    speciesBounds = speciesMapBounds(
      stop
        ? []
        : (data.ebdLocations.length ? data.ebdLocations : stops).map((location) => location.coords),
      stop,
    );
    const a = aggregation(stop),
      recorded = !writable(),
      planned = recorded && (!synced || stage() === 'before');
    $('species-panel').classList.toggle('planning', !recorded);
    $('species-filters').hidden = recorded;
    $('expected-summary').hidden = recorded;
    if (recorded) {
      const r = review(),
        scopeStops = stop ? [stop] : stops;
      const targetStops = new Map();
      for (const s of scopeStops)
        for (const name of s.type === 'Birding' ? s.targets : []) {
          const code = targetCode(name);
          targetStops.set(code, [...(targetStops.get(code) || []), s]);
        }
      // A target is seen if any of its stops (or, trip-wide, any checklist) has it.
      const outcome = (code) => {
        const outcomes = (targetStops.get(code) || []).map((s) =>
          targetOutcome({
            code,
            stopCodes: new Set((r.byStop.get(s.id) || []).flatMap((c) => Object.keys(c.species))),
            tripCodes: r.codes,
            past: temporal(s) === 'past',
          }),
        );
        if (!stop && r.codes.has(code)) return 'seen';
        return ['seen', 'elsewhere', 'pending', 'missed'].find((o) => outcomes.includes(o));
      };
      const unique = stop ? onlyHere(a.lists, r.lists) : new Set();
      let codes = [...new Set([...(planned ? [] : a.counts.keys()), ...targetStops.keys()])];
      if (!planned && !stop && stage() === 'after' && synced)
        codes = [...new Set([...codes, ...data.reportTaxa.map((t) => t.speciesCode)])];
      const items = codes
        .map((code) => taxa.get(code))
        .filter(Boolean)
        .sort(
          (a, b) =>
            Number(targetStops.has(b.code)) - Number(targetStops.has(a.code)) ||
            a.name.localeCompare(b.name),
        );
      $('species-columns').innerHTML =
        '<tr><th class="review-mark" title="Species of interest"><i class="bi bi-star-fill target-star" aria-label="Species of interest"></i></th><th>Species</th><th class="num">' +
        (planned ? '' : 'Individuals / lists') +
        '</th></tr>';
      $('species-rows').innerHTML = items
        .map((t) => {
          const v = a.counts.get(t.code),
            total =
              !stop && stage() === 'after'
                ? data.reportTaxa.find((r) => r.speciesCode === t.code)
                : null,
            mark = targetStops.has(t.code) ? outcome(t.code) : '';
          return (
            '<tr class="' +
            (mark ? 'target-row ' + mark : '') +
            '"><td class="review-mark">' +
            (mark
              ? '<i class="bi ' +
                outcomeIcons[mark][0] +
                '" title="' +
                outcomeIcons[mark][1] +
                '" aria-label="' +
                outcomeIcons[mark][1] +
                '"></i>'
              : unique.has(t.code)
                ? '<i class="bi bi-stars only-here" title="Only here on this trip" aria-label="Only here on this trip"></i>'
                : '') +
            '</td><td><strong>' +
            escape(t.name) +
            '</strong><span class="latin"> ' +
            escape(t.latin) +
            '</span>' +
            renderSpeciesLinks(t) +
            '</td><td class="num">' +
            (planned
              ? ''
              : total
                ? (total.numIndividuals || 'uncounted') + ' / ' + total.numChecklists
                : v
                  ? (v.unknown ? '≥' : '') + v.individuals + ' / ' + v.checklists
                  : '—') +
            '</td></tr>'
          );
        })
        .join('');
      const found = [...targetStops.keys()].filter((code) =>
        ['seen', ...(stop ? [] : ['elsewhere'])].includes(outcome(code)),
      ).length;
      $('species-evidence').textContent =
        items.length +
        ' taxa' +
        (planned
          ? ' · planned targets'
          : ' · ' +
            a.lists.length +
            ' checklists' +
            (targetStops.size ? ' · ' + found + '/' + targetStops.size + ' targets' : '') +
            (a.missing ? ' · incomplete species details' : ''));
      // The filter bar holding species-evidence is hidden in review; summarise under the table.
      $('report-status').textContent =
        $('species-evidence').textContent +
        (planned ? '' : '. Individuals are summed across checklists, not unique birds.');
      return;
    }
    const all = planningSpecies(stop),
      tripLow = Number($('min-trip').value),
      tripHigh = Number($('max-trip').value),
      inTripRange = (t) => t.cumulative >= tripLow && t.cumulative <= tripHigh,
      minimum = Number($('min-rate').value);
    $('min-rate').closest('label').hidden = !stop;
    $('trip-range-label').textContent =
      Math.round(tripLow * 100) + '–' + Math.round(tripHigh * 100) + '%';
    $('min-rate-label').textContent = Math.round(minimum * 100) + '%';
    // Only offer the filters that can match something here; hidden ones are cleared.
    const usable = {
      life: [...taxa.values()].some((t) => t.life !== null),
      region: [...taxa.values()].some((t) => t.region !== null),
      trip: synced,
      interest: Boolean(stop),
    };
    for (const [id, show] of Object.entries(usable)) {
      $('filter-' + id).closest('label').hidden = !show;
      if (!show) $('filter-' + id).checked = false;
    }
    const filters = Object.keys(usable).filter((id) => $('filter-' + id).checked);
    const filtered = all.filter(
      (t) =>
        (!stop || t.location > 0) &&
        (stop ? t.location >= minimum : t.avg > 0) &&
        inTripRange(t) &&
        (!filters.length ||
          filters.some((f) =>
            f === 'life'
              ? t.newLife
              : f === 'region'
                ? t.newRegion
                : f === 'trip'
                  ? !t.seen
                  : t.interest,
          )),
    );
    const sort = speciesSort === 'rank' && !stop ? 'avg' : speciesSort;
    filtered.sort(
      (a, b) =>
        speciesDirection *
          (sort === 'name'
            ? a.name.localeCompare(b.name)
            : sort === 'taxon'
              ? a.order - b.order
              : (a[sort] ?? 0) - (b[sort] ?? 0)) || a.name.localeCompare(b.name),
    );
    // Numeric columns are right-aligned with their headers; titles explain each value.
    const columns = [
      ...(stop ? [{ key: 'interest', label: '★', title: 'Species of interest at this stop' }] : []),
      { key: 'taxon', label: 'Species', title: 'Sort in eBird taxonomic order' },
      ...(stop
        ? [
            {
              key: 'rank',
              label: 'Rank',
              title: 'Where this stop ranks among your planned stops for the species (1 = best)',
              num: true,
            },
          ]
        : []),
      stop
        ? {
            key: 'location',
            label: 'This stop',
            title: 'Reporting rate on complete eBird checklists at this stop',
            num: true,
          }
        : {
            key: 'avg',
            label: 'Avg. stop',
            title: 'Average reporting rate across your planned birding stops',
            num: true,
          },
      {
        key: 'cumulative',
        label: 'Whole trip',
        title: 'Chance of recording the species at least once over all planned visits',
        num: true,
      },
    ];
    $('species-columns').innerHTML =
      '<tr>' +
      columns
        .map(
          (c) =>
            '<th' +
            (c.num ? ' class="num"' : '') +
            '><button data-sort="' +
            c.key +
            '" title="' +
            c.title +
            '">' +
            c.label +
            (sort === c.key ? (speciesDirection === 1 ? ' ↑' : ' ↓') : '') +
            '</button></th>',
        )
        .join('') +
      '</tr>';
    $('species-columns')
      .querySelectorAll('button')
      .forEach(
        (b) =>
          (b.onclick = () => {
            if (speciesSort === b.dataset.sort) speciesDirection *= -1;
            else {
              speciesSort = b.dataset.sort;
              speciesDirection = ['taxon', 'rank', 'interest'].includes(speciesSort) ? 1 : -1;
            }
            renderSpecies();
          }),
      );
    $('species-rows').innerHTML =
      filtered
        .map(
          (t) =>
            '<tr class="' +
            (t.interest ? 'interest-row' : '') +
            '">' +
            (stop
              ? '<td><button class="interest-toggle" aria-label="Toggle interest for ' +
                escape(t.name) +
                '" aria-pressed="' +
                t.interest +
                '" data-interest="' +
                t.code +
                '"><i class="bi bi-star' +
                (t.interest ? '-fill target-star' : '') +
                '"></i></button></td>'
              : '') +
            '<td class="species-cell"><button class="species-name" data-map="' +
            t.code +
            '">' +
            escape(t.name) +
            '</button><span class="latin"> ' +
            escape(t.latin) +
            '</span> ' +
            (t.newLife
              ? '<i class="bi bi-globe2 lifer-icon" title="Life target"></i>'
              : t.newRegion
                ? '<i class="bi bi-geo-alt-fill lifer-icon" title="Region target"></i>'
                : synced && !t.seen
                  ? '<i class="bi bi-car-front-fill lifer-icon" title="Not yet on trip report"></i>'
                  : '') +
            renderSpeciesLinks(t) +
            '</td>' +
            (stop ? '<td class="num">' + t.rank + '</td>' : '') +
            '<td class="num">' +
            percent(stop ? t.location : t.avg) +
            '</td><td class="num">' +
            percent(t.cumulative) +
            '</td>' +
            '</tr>',
        )
        .join('') || '<tr><td colspan="7">No species match these filters.</td></tr>';
    $('species-rows')
      .querySelectorAll('[data-interest]')
      .forEach(
        (b) =>
          (b.onclick = () => {
            const t = taxa.get(b.dataset.interest);
            change(
              'targets',
              active().targets.includes(t.name)
                ? active().targets.filter((n) => n !== t.name)
                : [...active().targets, t.name],
            );
            renderTargets();
          }),
      );
    $('species-rows')
      .querySelectorAll('[data-map]')
      .forEach(
        (b) =>
          (b.onclick = () => {
            setView('map');
            openClusterDialog(b.dataset.map);
          }),
      );
    const expected = (predicate) =>
        all
          .filter((t) => inTripRange(t) && predicate(t))
          .reduce((sum, t) => sum + (stop ? t.location : t.cumulative), 0)
          .toFixed(1),
      hasLife = [...taxa.values()].some((t) => t.life !== null),
      hasRegion = [...taxa.values()].some((t) => t.region !== null);
    const stat = (icon, label, value) =>
      '<span class="expected-stat">' +
      (icon ? '<i class="bi bi-' + icon + ' lifer-icon" aria-hidden="true"></i> ' : '') +
      label +
      ' <b>' +
      value +
      '</b></span>';
    $('expected-summary').innerHTML =
      '<span class="expected-line" title="Expected number of species: sum of ' +
      (stop ? 'location rates' : 'trip probabilities') +
      ' across taxa within the whole-trip range, before other table filters">' +
      '<strong>Expected species</strong>' +
      stat(
        '',
        'Total',
        expected(() => true),
      ) +
      (hasLife
        ? stat(
            'globe2',
            'Life',
            expected((t) => t.newLife),
          )
        : '') +
      (hasRegion
        ? stat(
            'geo-alt-fill',
            'Region',
            expected((t) => t.newRegion),
          )
        : '') +
      (synced && stop
        ? stat(
            'car-front-fill',
            'Trip',
            expected((t) => !t.seen),
          )
        : '') +
      '</span>';
    const exportButton = document.createElement('button');
    exportButton.textContent = 'Export CSV';
    exportButton.className = 'species-export';
    exportButton.onclick = () => {
      const quote = (v) => '"' + String(v ?? '').replaceAll('"', '""') + '"',
        rows = [
          [
            'code',
            'commonName',
            'scientificName',
            'liferWorld',
            'liferRegion',
            'tripReportSeen',
            'targetInterest',
            'locationRank',
            'locationRate',
            'totalProbability',
            'avgRate',
            'overallRate',
          ],
          ...filtered.map((t) => [
            t.code,
            t.name,
            t.latin,
            t.life,
            t.region,
            t.seen,
            t.interest,
            stop ? t.rank : '',
            stop ? t.location : '',
            t.cumulative,
            t.avg,
            t.overall,
          ]),
        ],
        blob = new Blob([rows.map((row) => row.map(quote).join(',')).join('\n')], {
          type: 'text/csv;charset=utf-8',
        }),
        url = URL.createObjectURL(blob),
        a = document.createElement('a');
      a.href = url;
      a.download = 'trip-species.csv';
      a.click();
      URL.revokeObjectURL(url);
    };
    $('expected-summary').append(exportButton);
    $('species-evidence').textContent = filtered.length + ' / ' + all.length + ' taxa';
    $('report-status').textContent = '';
  }
  function renderJourney() {
    const a = aggregation(),
      uniqueLocations = new Set(a.lists.map((c) => c.locId)).size;
    const codes =
      stage() === 'after' && synced
        ? data.reportTaxa.filter((t) => t.category === 'species').map((t) => t.speciesCode)
        : [...a.counts.keys()].filter((code) => taxa.get(code)?.category === 'species');
    $('journey-stage').textContent = {
      before: 'Before the trip',
      during: 'During the trip',
      after: 'After the trip',
    }[stage()];
    $('journey-dates').textContent = ' · ' + dateLabel(data.start) + '–' + dateLabel(data.end);
    $('journey-results').textContent =
      stage() === 'before'
        ? stops.length + ' planned stops'
        : (stage() === 'during' && a.missing ? '≥' : '') +
          codes.length +
          ' species · ' +
          a.lists.length +
          ' checklists · ' +
          uniqueLocations +
          ' locations';
    $('sync-label').textContent =
      'Snapshot: ' +
      dateLabel(cutoff()) +
      ' · ' +
      (stage() === 'before' ? 'plan only' : 'real report data');
    $('report-open').href = 'https://ebird.org/tripreport/' + (reportId || data.reportId);
    $('report-open').hidden = writable() || !reportId;
    $('report-layer-status').textContent =
      a.lists.length + ' report checklists · nearby pins clustered';
    // Offer the report overlay only when the trip report has checklists to show.
    $('report-layer').closest('label').hidden = !a.lists.length;
    renderReportSummary();
  }
  function renderAccess() {
    // Dialogs sit outside the layout that carries the preview class.
    for (const id of ['settings-dialog', 'key-dialog']) {
      $(id)
        .querySelectorAll('.edit-only')
        .forEach((el) => (el.hidden = !writable()));
      $(id)
        .querySelectorAll('.review-only')
        .forEach((el) => (el.hidden = writable()));
    }
    for (const el of [$('workspace-layout')]) {
      el.classList.toggle('visitor', options.visitor);
      el.classList.toggle('invited', options.invited);
      el.classList.toggle('preview', !writable());
    }
    $('mode-label').textContent = preview ? 'Edit trip' : 'Preview';
    $('mode-icon').className = preview ? 'bi bi-pencil' : 'bi bi-eye';
    $('hotspots').checked = $('personal-locations').checked = writable();
    $('species-layer').checked = false;
    $('report-layer').checked = true;
    if (!writable()) $('layers').open = false;
    renderJourney();
    renderSpecies();
    drawMarkers();
    drawLayers();
    requestAnimationFrame(() => map.resize());
  }
  function renderReportSummary() {
    $('report-link').value = reportId ? 'https://ebird.org/tripreport/' + reportId : '';
    $('report-summary').textContent = reportId
      ? synced
        ? aggregation().lists.length + ' checklists loaded through ' + dateLabel(cutoff())
        : 'No checklists loaded'
      : '';
    $('disconnect-report').hidden = !reportId;
  }
  function queueSave() {
    if (!writable()) return;
    options
      .onSave(workspaceModelPlan(options.getPlan(), stops, routes, reportId, taxa))
      .catch((error) => feedback(error.message));
  }
  function change(field, value) {
    planningCache = null;
    if (!writable() || !active()) return;
    rememberEdit(['name', 'note', 'duration'].includes(field) ? selected + ':' + field : '');
    active()[field] = value;
    if (field === 'targets') {
      $('interest-label').textContent = value.length
        ? 'Species of interest'
        : 'Add species of interest';
      if (value.length) $('interest-details').open = true;
    }
    if (field === 'note') {
      queueSave();
      return;
    }
    if (field === 'type') {
      updateSpatial(active());
      return;
    }
    if (field === 'date') {
      const previousStops = [...stops];
      stops.sort((a, b) => a.date.localeCompare(b.date));
      routes = retainWorkspaceRoutes(previousStops, stops, routes);
      drawLayers();
      drawMarkers();
    }
    if (field === 'date' || field === 'duration') renderList();
    if (field === 'name')
      markers
        .get(selected)
        ?.getElement()
        .setAttribute('aria-label', value + ' · ' + active().type + ' · ' + temporal(active()));
    renderSpecies();
    queueSave();
  }
  function toggleSheet(open) {
    $('workspace-layout').classList.toggle('sheet-open', open);
    $('sheet').textContent = open ? 'Collapse ↓' : 'Open itinerary ↑';
    $('sheet').setAttribute('aria-expanded', open);
    $('sheet').setAttribute('aria-label', open ? 'Collapse itinerary' : 'Open itinerary');
  }
  async function computeRoute(stop) {
    const from = stops[stops.indexOf(stop) - 1];
    if (!writable() || !from || pendingRoutes.has(stop.id)) return;
    const coordinates = [from.coords, stop.coords].join(';');
    const failure = routeErrors.get(stop.id);
    if (failure?.noRoad && failure.coordinates === coordinates) return;
    let noRoad = false;
    const arrival = stop.date.slice(0, 16);
    const timeZone = tripTimeZone(data.timeZone, stops[0]?.coords[1], stops[0]?.coords[0]);
    const params = new URLSearchParams({
      overview: 'full',
      geometries: 'polyline6',
      radiuses: '1000;1000',
      access_token: mapboxgl.accessToken,
    });
    if (arrival) params.set('arrive_by', routeArrivalTime(arrival, timeZone));
    const stillCurrent = () =>
      !disposed &&
      stops.includes(stop) &&
      stops[stops.indexOf(stop) - 1] === from &&
      coordinates === [from.coords, stop.coords].join(';') &&
      arrival === stop.date.slice(0, 16) &&
      timeZone === tripTimeZone(data.timeZone, stops[0]?.coords[1], stops[0]?.coords[0]);
    pendingRoutes.add(stop.id);
    routeErrors.delete(stop.id);
    renderList();
    feedback('Computing road route…');
    try {
      const response = await fetch(
        'https://api.mapbox.com/directions/v5/mapbox/driving/' + coordinates + '?' + params,
        { signal: abort.signal },
      );
      if (!stillCurrent()) return;
      if (response.status === 429)
        throw new Error('Routing is busy. Wait a moment before trying again.');
      if (!response.ok)
        throw new Error('The routing service could not calculate this drive. Try again shortly.');
      const result = await response.json();
      if (!stillCurrent()) return;
      noRoad = result.code === 'NoSegment' || result.code === 'NoRoute';
      if (result.code === 'NoSegment')
        throw new Error(
          'No drivable road within 1 km of a stop. Move either pin to a road or parking area before trying again.',
        );
      if (result.code === 'NoRoute')
        throw new Error(
          'No drivable route connects these pins. Move either pin before trying again.',
        );
      const route = result.routes?.[0];
      if (!route) throw new Error('No driving route found. Check the stop pins and road access.');
      const geometry = compactRouteGeometry(polyline.toGeoJSON(route.geometry, 6));
      rememberEdit();
      routes.set(stop.id, { geometry, duration: route.duration, distance: route.distance });
      drawLayers();
      queueSave();
      feedback('');
    } catch (error) {
      if (stillCurrent()) {
        const message =
          error instanceof TypeError
            ? 'Could not reach the routing service. Check your connection and try again.'
            : error.message;
        routeErrors.set(stop.id, { coordinates, noRoad, message });
        feedback(message);
      }
    } finally {
      pendingRoutes.delete(stop.id);
      if (!disposed) renderList();
    }
  }
  function removeStops(ids) {
    rememberEdit();
    planningCache = null;
    selectionStatsKey = '';
    const previousStops = stops;
    stops = stops.filter((s) => !ids.includes(s.id));
    routes = retainWorkspaceRoutes(previousStops, stops, routes);
    selected = stops[0]?.id || 0;
    checked.clear();
    renderList();
    renderEditor();
    renderSpecies();
    drawMarkers();
    drawLayers();
    queueSave();
    feedback('Stops removed · Undo available');
  }

  const selectionAreas = () =>
    checked.size
      ? stops.filter((s) => checked.has(s.id) && s.type === 'Birding')
      : active()
        ? active().type === 'Birding'
          ? [active()]
          : []
        : stops.filter((s) => s.type === 'Birding');
  function selectedLocations() {
    return [...new Set(selectionAreas().flatMap((s) => stopLocations.get(s.id) || []))];
  }
  const median = (values) => {
    values.sort((a, b) => a - b);
    return values.length
      ? (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2
      : null;
  };
  let commentEntries = [],
    commentLocations = new Map();
  const commentsByLocation = new Map();
  for (const c of data.comments) {
    if (!commentsByLocation.has(c.locality_id)) commentsByLocation.set(c.locality_id, []);
    commentsByLocation.get(c.locality_id).push(c);
  }
  const distanceRequests = new Set();
  function renderSelectionStats() {
    reportChecklists();
    const key = JSON.stringify([selected, [...checked], writable(), reportKey]);
    if (selectionStatsKey === key) return;
    selectionStatsKey = key;
    const locations = selectedLocations(),
      species = new Set(locations.flatMap((l) => Object.keys(l.counts))),
      minutes = median(locations.flatMap((l) => l.durations)),
      km = median(locations.flatMap((l) => l.distances));
    const missingDistances = locations.filter(
      (location) => location.distanceMissing && !distanceRequests.has(location.id),
    );
    if (missingDistances.length && options.loadDistances) {
      for (const location of missingDistances) distanceRequests.add(location.id);
      options
        .loadDistances(missingDistances.map((location) => location.id))
        .then((distances) => {
          if (disposed) return;
          for (const location of missingDistances) {
            location.distances = distances[location.id];
            location.distanceMissing = false;
          }
          selectionStatsKey = '';
          renderSelectionStats();
        })
        .catch((error) => {
          for (const location of missingDistances) distanceRequests.delete(location.id);
          feedback('Could not read recorded distances: ' + error.message);
        });
    }
    commentEntries = locations.flatMap((l) => commentsByLocation.get(l.id) || []);
    commentLocations = new Map(
      locations.map((l) => [
        l.id,
        { locality: l.name, latitude: l.coords[1], longitude: l.coords[0] },
      ]),
    );
    const areas = selectionAreas(),
      lists = !writable()
        ? active()
          ? review().byStop.get(selected) || []
          : reportChecklists()
        : reportChecklists().filter(
            (c) =>
              (!selected && !checked.size) || areas.some((s) => memberships.get(s.id)?.has(c.id)),
          ),
      seen = new Set(
        lists
          .flatMap((c) => Object.keys(c.species))
          .filter((code) => taxa.get(code)?.category === 'species'),
      );
    $('historical-stats').innerHTML = writable()
      ? '<div class="stats-label">Historical EBD selection</div><div class="stats-grid"><span><b>' +
        (minutes === null ? '—' : Math.round(minutes) + ' min') +
        '</b> median duration</span><span title="Median of recorded travel distances; excludes zero and missing distances"><b>' +
        (km === null ? '—' : km.toFixed(1) + ' km') +
        '</b> median distance</span></div><div class="stats-grid stats-secondary"><span>' +
        species.size +
        ' species</span><span>' +
        locations.reduce((n, l) => n + l.totalCount, 0).toLocaleString() +
        ' checklists</span><span>' +
        locations.length +
        ' locations</span></div>'
      : '';
    $('recorded-stats').innerHTML = lists.length
      ? '<div class="recorded-stats"><strong>Trip report</strong><span>' +
        lists.length +
        ' checklists · ' +
        (lists.every((c) => !Object.keys(c.species).length)
          ? 'species details not loaded'
          : seen.size +
            ' species seen' +
            (lists.some((c) => !Object.keys(c.species).length)
              ? ' · partial species details'
              : '')) +
        '</span></div>'
      : '';
    $('selection-stats').hidden = !writable();
    $('comment-feedback').textContent = '';
    $('copy-comments').disabled = $('download-comments').disabled = !commentEntries.length;
  }
  function commentsMarkdown() {
    return buildCommentMarkdown({
      heading:
        (checked.size ? checked.size + ' selected stops' : active()?.name || 'Entire trip') +
        ' — observer comments',
      entries: commentEntries,
      locationsById: commentLocations,
      speciesNameByCode: new Map(data.taxa.map((t) => [t.code, t.name])),
    });
  }
  const commentFeedbackTimers = new WeakMap();
  function showCommentFeedback(button, status, originalIcon, message, success = true) {
    clearTimeout(commentFeedbackTimers.get(button));
    const icon = button.querySelector('i');
    icon.className = success ? 'bi bi-check-lg' : 'bi bi-x-lg';
    status.textContent = message;
    commentFeedbackTimers.set(
      button,
      setTimeout(() => {
        icon.className = 'bi ' + originalIcon;
      }, 1800),
    );
  }
  $('copy-comments').onclick = async () => {
    const copied = await copyMarkdown(commentsMarkdown());
    showCommentFeedback(
      $('copy-comments'),
      $('comment-feedback'),
      'bi-copy',
      copied ? 'Copied to clipboard' : 'Could not copy',
      copied,
    );
  };
  $('download-comments').onclick = () => {
    downloadMarkdown('trip-observer-comments.md', commentsMarkdown());
    showCommentFeedback(
      $('download-comments'),
      $('comment-feedback'),
      'bi-download',
      'Download started',
    );
  };
  for (const scope of ['trip', 'stop'])
    $('species-scope-' + scope).onclick = () => {
      speciesScope = scope;
      speciesSort = scope === 'trip' ? 'avg' : 'rank';
      speciesDirection = scope === 'trip' ? -1 : 1;
      renderSpecies();
    };
  // Resize either the itinerary/details split or the sidebar/map split.
  for (const [id, horizontal] of [
    ['detail-split', true],
    ['map-split', false],
  ]) {
    const separator = $(id);
    separator.onpointerdown = (e) => {
      e.preventDefault();
      separator.setPointerCapture(e.pointerId);
    };
    separator.onpointermove = (e) => {
      if (!separator.hasPointerCapture(e.pointerId)) return;
      if (horizontal) {
        const top = $('stop-list').getBoundingClientRect().top,
          bottom = $('selection-stats').getBoundingClientRect().top;
        const height = Math.max(85, Math.min(e.clientY - top, bottom - top - 200));
        root.querySelector('.itinerary').style.setProperty('--list-height', height + 'px');
      } else
        $('workspace-layout').style.setProperty(
          '--sidebar-width',
          Math.max(310, Math.min(e.clientX, 650)) + 'px',
        );
    };
    separator.onkeydown = (e) => {
      if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return;
      e.preventDefault();
      const increase = ['ArrowDown', 'ArrowRight'].includes(e.key);
      if (horizontal)
        root
          .querySelector('.itinerary')
          .style.setProperty(
            '--list-height',
            Math.max(85, $('stop-list').clientHeight + (increase ? 25 : -25)) + 'px',
          );
      else
        $('workspace-layout').style.setProperty(
          '--sidebar-width',
          Math.max(
            310,
            Math.min(root.querySelector('.itinerary').clientWidth + (increase ? 25 : -25), 650),
          ) + 'px',
        );
    };
  }

  for (const id of ['filter-life', 'filter-region', 'filter-trip', 'filter-interest', 'min-rate'])
    $(id).oninput = renderSpecies;
  mountRangeSlider($('trip-range'), () => renderSpecies());
  function renderLists() {
    for (const kind of ['life', 'region']) {
      const values = [...taxa.values()].filter((t) => t[kind] !== null);
      $(kind + '-list-status').textContent = values.length
        ? values.filter((t) => t[kind] === false).length + ' matched'
        : 'Not imported';
      $(kind + '-list-status').classList.toggle('is-imported', Boolean(values.length));
      $(kind + '-clear').disabled = !values.length;
    }
  }
  for (const kind of ['life', 'region']) {
    $(kind + '-upload').onchange = async (e) => {
      const file = e.target.files[0],
        parsed = Papa.parse(await file.text(), { header: true, skipEmptyLines: true }),
        names = new Set();
      for (const row of parsed.data) {
        if (!isCountableTaxon(row)) continue;
        const taxon = resolveSpeciesTaxon(extractTaxonFields(row));
        if (taxon) names.add(taxon.sciName);
      }
      if (!names.size) {
        $('list-feedback').textContent =
          'No matching taxa found. Use an eBird life or region CSV export.';
        return;
      }
      planningCache = null;
      for (const t of taxa.values()) t[kind] = !names.has(t.latin);
      await options.onLists(kind, taxa);
      $('list-feedback').textContent = file.name + ' loaded for ' + kind + ' targets.';
      $('filter-' + kind).checked = false;
      renderLists();
      renderSpecies();
    };
    $(kind + '-clear').onclick = async () => {
      planningCache = null;
      for (const t of taxa.values()) t[kind] = null;
      await options.onLists(kind, taxa);
      $(kind + '-upload').value = '';
      $('filter-' + kind).checked = false;
      renderLists();
      renderSpecies();
    };
  }
  $('map-view').onclick = () => setView('map');
  $('species-view').onclick = () => setView('species');
  $('mode').onclick = () => {
    preview = !preview;
    checked.clear();
    renderAccess();
    renderList();
    renderEditor();
  };
  $('sheet').onclick = () => toggleSheet(!$('workspace-layout').classList.contains('sheet-open'));
  $('name').oninput = (e) => {
    change('name', e.target.value);
    fitName();
  };
  // Keep the name focused while clicking auto-name, which only shows during name editing.
  $('auto-name').onmousedown = (e) => e.preventDefault();
  $('type').onchange = (e) => {
    change('type', e.target.value);
    renderEditor();
  };
  // Native date/time controls emit changes while individual digits are still being typed.
  const commitDateTime = () => {
    if (
      !$('stop-date').value ||
      !$('stop-time').value ||
      !$('stop-date').validity.valid ||
      !$('stop-time').validity.valid
    )
      return;
    const value = $('stop-date').value + 'T' + $('stop-time').value;
    if (active() && active().date !== value) change('date', value);
  };
  $('datetime-field').addEventListener(
    'focusout',
    (event) => {
      if (!$('datetime-field').contains(event.relatedTarget)) commitDateTime();
    },
    { signal: abort.signal },
  );
  for (const id of ['stop-date', 'stop-time'])
    $(id).onkeydown = (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        commitDateTime();
      }
    };
  $('duration').oninput = (e) => change('duration', Number(e.target.value));
  $('note').oninput = (e) => change('note', e.target.value);
  $('auto-name').onclick = () => {
    const location = workspaceNamingLocation(data.ebdLocations, active().coords, active().radius);
    if (!location) return;
    change('name', location.name);
    $('name').value = active().name;
    fitName();
  };
  $('target-search').oninput = () => {
    renderTargets();
    $('target-options').hidden = false;
    $('target-search').setAttribute('aria-expanded', 'true');
  };
  $('target-search').onkeydown = (e) => {
    if (e.key === 'Escape') {
      $('target-options').hidden = true;
      $('target-search').setAttribute('aria-expanded', 'false');
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      $('target-options').querySelector('button')?.click();
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      $('target-options').querySelector('button')?.focus();
    }
  };
  $('shift').onclick = () => {
    rememberEdit();
    const previousStops = [...stops];
    const amount = Number($('shift-amount').value),
      unit = $('shift-unit').value;
    for (const s of stops.filter((s) => checked.has(s.id))) {
      const d = new Date(s.date);
      if (unit === 'hours') d.setHours(d.getHours() + amount);
      else d.setDate(d.getDate() + amount * (unit === 'weeks' ? 7 : 1));
      s.date =
        d.getFullYear() +
        '-' +
        String(d.getMonth() + 1).padStart(2, '0') +
        '-' +
        String(d.getDate()).padStart(2, '0') +
        'T' +
        String(d.getHours()).padStart(2, '0') +
        ':' +
        String(d.getMinutes()).padStart(2, '0');
    }
    stops.sort((a, b) => a.date.localeCompare(b.date));
    routes = retainWorkspaceRoutes(previousStops, stops, routes);
    renderList();
    drawLayers();
    drawMarkers();
    queueSave();
    feedback(checked.size + ' stops shifted');
  };
  $('remove').onclick = () => removeStops([selected]);
  $('remove-bulk').onclick = () => removeStops([...checked]);
  $('add').onclick = () => {
    rememberEdit();
    const previousStops = [...stops];
    const id = crypto.randomUUID(),
      date = active()?.date || data.start + 'T07:00',
      c = map.getCenter();
    stops.push({
      id,
      name: 'New birding stop',
      date,
      type: 'Birding',
      duration: 1,
      radius: 1,
      coords: [c.lng, c.lat],
      targets: [],
      note: '',
      historicalCount: 0,
      historicalSpecies: {},
    });
    memberships.set(
      id,
      new Set(
        data.reportChecklists
          .filter((x) => distance([c.lng, c.lat], x.coords) <= 1)
          .map((x) => x.id),
      ),
    );
    stops.sort((a, b) => a.date.localeCompare(b.date));
    routes = retainWorkspaceRoutes(previousStops, stops, routes);
    choose(id);
    updateSpatial(active());
  };
  function updateBasemapCards() {
    for (const [id, style] of [
      ['map', preferences.mapStyle],
      ['satellite', 'satellite-streets-v12'],
    ])
      $('basemap-' + id + '-image').src =
        'https://api.mapbox.com/styles/v1/mapbox/' +
        style +
        '/static/9.83,46.58,10/240x100@2x?access_token=' +
        mapboxgl.accessToken;
  }
  updateBasemapCards();
  for (const id of ['map', 'satellite'])
    $('basemap-' + id).onclick = () => {
      const next = id === 'map' ? 'outdoor' : id;
      if (basemap === next) return;
      basemap = next;
      for (const option of ['map', 'satellite'])
        $('basemap-' + option).setAttribute('aria-pressed', option === id);
      reloadBasemap();
    };
  function reloadBasemap() {
    const style = basemap === 'satellite' ? 'satellite-streets-v12' : preferences.mapStyle;
    map.setStyle('mapbox://styles/mapbox/' + style, { diff: false });
  }
  $('highlight-access').checked = Boolean(preferences.highlightAccess);
  $('highlight-access').onchange = (event) => {
    preferences.highlightAccess = event.target.checked;
    savePreferences();
    reloadBasemap();
  };
  $('settings-open').onclick = () => {
    renderLists();
    renderReportSummary();
    $('settings-dialog').showModal();
  };
  $('settings-close').onclick = () => $('settings-dialog').close();
  $('map-style').value = preferences.mapStyle;
  $('map-style').onchange = (e) => {
    preferences.mapStyle = e.target.value;
    savePreferences();
    updateBasemapCards();
    if (basemap === 'outdoor') reloadBasemap();
  };
  function applyStopDisplay() {
    const inline = writable() && active() && !checked.size;
    for (const [id, mode] of Object.entries(preferences.fields)) {
      const field = $(id);
      field.hidden =
        (writable() && mode === 'hidden') ||
        (active() &&
          active().type !== 'Birding' &&
          !['datetime-field', 'note-details'].includes(id));
      if (id === 'datetime-field' || id === 'duration-field')
        $(mode === 'detail' ? 'detail-timing' : 'default-timing').append(field);
      else if (inline)
        $(mode === 'default' ? 'stop-default-body' : 'stop-extra-body').append(field);
      else if (['historical-stats', 'recorded-stats'].includes(id)) $('stop-stats').append(field);
      else if (id === 'comments-panel') $('selection-stats').append(field);
      else $('stop-extra-body').append(field);
      if (id === 'interest-details' && mode === 'default') field.open = true;
    }
    $('selection-stats').hidden =
      !writable() || inline || (active() && active().type !== 'Birding');
    if (active() && active().type !== 'Birding') {
      $('datetime-field').hidden = false;
      $('default-timing').append($('datetime-field'));
      $('stop-default-body').append($('note-details'));
      $('note-details').hidden = false;
    }
    // Removing a stop is always accessible, even when every optional field is hidden.
    const birding = !active() || active().type === 'Birding';
    $('stop-extra-details').hidden = !birding;
    $(birding ? 'stop-extra-body' : 'stop-default-body').append($('remove'));
  }
  for (const id of Object.keys(displayDefaults)) {
    $('display-' + id).value = preferences.fields[id];
    $('display-' + id).onchange = (e) => {
      preferences.fields[id] = e.target.value;
      savePreferences();
      applyStopDisplay();
    };
  }
  for (const link of speciesLinkOptions) {
    $('species-link-' + link.id).checked = preferences.speciesLinks[link.id];
    $('species-link-' + link.id).onchange = (e) => {
      preferences.speciesLinks[link.id] = e.target.checked;
      savePreferences();
      renderSpecies();
    };
  }
  $('reset-display').onclick = () => {
    preferences.fields = { ...displayDefaults };
    savePreferences();
    for (const id of Object.keys(displayDefaults))
      $('display-' + id).value = preferences.fields[id];
    applyStopDisplay();
  };
  $('key-open').onclick = () => $('key-dialog').showModal();
  $('key-close').onclick = () => $('key-dialog').close();
  $('hotspots').onchange =
    $('personal-locations').onchange =
    $('report-layer').onchange =
      () => {
        drawLayers();
      };
  // Manual sync reads the link field; the background refresh on open reuses the saved
  // report. Both fetch species details only for taxa that changed since the cached copy.
  async function syncReport({ background = false } = {}) {
    if (busy) return;
    busy = true;
    const request = ++reportRequest;
    const cancel = new AbortController(),
      stopOnDispose = () => cancel.abort();
    reportAbort = cancel;
    abort.signal.addEventListener('abort', stopOnDispose, { once: true });
    for (const id of ['sync-report', 'disconnect-report', 'report-link']) $(id).disabled = true;
    $('report-progress').textContent = 'Loading eBird trip report…';
    if (background) feedback('Updating trip report…');
    try {
      const id = background ? reportId : normalizeWorkspaceReportId($('report-link').value);
      const report = await loadWorkspaceReport(id, {
        details: true,
        previous: synced
          ? {
              reportId,
              details: data.reportDetails,
              taxa: data.reportTaxa,
              checklists: data.reportChecklists,
            }
          : null,
        signal: cancel.signal,
        onProgress: (text) => {
          $('report-progress').textContent = text;
          if (background) feedback('Updating trip report · ' + text);
        },
      });
      if (disposed || request !== reportRequest) return;
      await options.onReport(report);
      if (disposed || request !== reportRequest) return;
      const changed = id !== reportId;
      reportId = id;
      installReport(report);
      if (changed || !background) queueSave();
      $('report-progress').textContent = 'Updated';
      if (background) feedback('');
    } catch (error) {
      if (disposed || request !== reportRequest) return;
      $('report-progress').textContent = error.message;
      if (background)
        feedback(
          synced
            ? 'Trip report not refreshed · showing saved copy'
            : 'Trip report: ' + error.message,
        );
    } finally {
      busy = false;
      abort.signal.removeEventListener('abort', stopOnDispose);
      if (reportAbort === cancel) reportAbort = null;
      if (!disposed)
        for (const id of ['sync-report', 'disconnect-report', 'report-link'])
          $(id).disabled = false;
    }
  }
  function installReport(report) {
    planningCache = null;
    selectionStatsKey = '';
    reportAggregates.clear();
    data.reportTaxa = report.taxa;
    data.reportChecklists = report.checklists;
    data.reportDetails = report.details;
    data.reportUpdatedAt = report.updatedAt;
    synced = true;
    for (const t of report.taxa)
      if (!taxa.has(t.speciesCode)) {
        const item = {
          code: t.speciesCode,
          name: t.commonName,
          latin: t.sciName,
          category: t.category,
          ebd: false,
          life: null,
          region: null,
        };
        taxa.set(item.code, item);
        data.taxa.push(item);
      }
    for (const stop of stops)
      memberships.set(
        stop.id,
        new Set(
          stop.type === 'Birding'
            ? data.reportChecklists
                .filter((c) => distance(stop.coords, c.coords) <= stop.radius)
                .map((c) => c.id)
            : [],
        ),
      );
    renderJourney();
    renderList();
    renderSelectionStats();
    renderSpecies();
    drawLayers();
    drawMarkers();
  }
  $('sync-report').onclick = () => syncReport();
  $('disconnect-report').onclick = () => {
    planningCache = null;
    selectionStatsKey = '';
    reportAggregates.clear();
    reportRequest++;
    reportAbort?.abort();
    reportId = '';
    synced = false;
    data.reportChecklists = [];
    data.reportTaxa = [];
    data.reportDetails = false;
    renderJourney();
    renderList();
    renderEditor();
    renderSpecies();
    drawLayers();
    drawMarkers();
    queueSave();
  };
  // Species reporting-rate map: pick a species (with its target icons and whole-trip
  // chance), optionally group nearby locations, and export that species' comments.
  const clusterPrefs = { enabled: true, km: 1, minimum: 5, ...preferences.clusters };
  let clusterCode = '',
    clusterLocations;
  const speciesIcons = (t) =>
    (t.interest ? '<i class="bi bi-star-fill target-star" title="Species of interest"></i>' : '') +
    (t.newLife
      ? '<i class="bi bi-globe2 lifer-icon" title="Life target"></i>'
      : t.newRegion
        ? '<i class="bi bi-geo-alt-fill lifer-icon" title="Region target"></i>'
        : synced && !t.seen
          ? '<i class="bi bi-car-front-fill lifer-icon" title="Not yet on trip report"></i>'
          : '');
  function clusterCandidates() {
    const query = $('cluster-species').value.trim().toLowerCase();
    const selectedName = taxa.get(clusterCode)?.name.toLowerCase();
    return planningSpecies(null)
      .filter(
        (t) =>
          !query ||
          query === selectedName ||
          t.name.toLowerCase().includes(query) ||
          t.latin.toLowerCase().includes(query),
      )
      .sort((a, b) => b.cumulative - a.cumulative || a.name.localeCompare(b.name))
      .slice(0, 80);
  }
  function showClusterOptions(open) {
    $('cluster-species-options').hidden = !open;
    $('cluster-species').setAttribute('aria-expanded', String(open));
    if (open) renderClusterOptions();
  }
  function renderClusterOptions() {
    const items = clusterCandidates();
    $('cluster-species-options').innerHTML = items.length
      ? items
          .map(
            (t) =>
              '<button type="button" role="option" aria-selected="' +
              (t.code === clusterCode) +
              '" data-code="' +
              escape(t.code) +
              '"><span class="picker-name">' +
              escape(t.name) +
              '</span>' +
              speciesIcons(t) +
              '<span class="picker-rate" title="Chance of recording it over the whole trip">' +
              Math.round(t.cumulative * 100) +
              '%</span></button>',
          )
          .join('')
      : '<p class="small" style="margin:8px">' +
        (data.ebdLocations.length ? 'No matching species' : 'Import historical EBD data first') +
        '</p>';
    const buttons = [...$('cluster-species-options').querySelectorAll('button')];
    buttons.forEach((b, i) => {
      b.onclick = () => selectClusterSpecies(b.dataset.code);
      b.onkeydown = (e) => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          (buttons[i + (e.key === 'ArrowDown' ? 1 : -1)] || $('cluster-species')).focus();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          showClusterOptions(false);
          $('cluster-species').focus();
        }
      };
    });
  }
  function selectClusterSpecies(code) {
    clusterCode = code;
    $('cluster-species').value = taxa.get(code)?.name || '';
    $('cluster-progress').textContent = '';
    showClusterOptions(false);
    renderClusterComments();
  }
  const speciesCommentCount = (code) =>
    data.comments.reduce(
      (sum, entry) =>
        sum + (entry.species_comments || []).filter(([c, text]) => c === code && text).length,
      0,
    );
  function renderClusterComments() {
    const t = taxa.get(clusterCode),
      n = t ? speciesCommentCount(t.code) : 0;
    $('cluster-comment-count').textContent = t
      ? n + ' observer comment' + (n === 1 ? '' : 's') + ' on ' + t.name
      : 'Observer comments · choose a species';
    $('cluster-copy-comments').disabled = $('cluster-download-comments').disabled = !n;
    $('cluster-comment-feedback').textContent = '';
  }
  function clusterCommentsMarkdown() {
    const t = taxa.get(clusterCode);
    clusterLocations ||= new Map(
      data.ebdLocations.map((l) => [
        l.id,
        { locality: l.name, latitude: l.coords[1], longitude: l.coords[0] },
      ]),
    );
    return buildCommentMarkdown({
      heading: t.name + ' — observer comments',
      entries: data.comments,
      locationsById: clusterLocations,
      speciesNameByCode: new Map(data.taxa.map((item) => [item.code, item.name])),
      onlySpeciesCode: t.code,
    });
  }
  $('cluster-copy-comments').onclick = async () => {
    const copied = await copyMarkdown(clusterCommentsMarkdown());
    showCommentFeedback(
      $('cluster-copy-comments'),
      $('cluster-comment-feedback'),
      'bi-copy',
      copied ? 'Copied to clipboard' : 'Could not copy',
      copied,
    );
  };
  $('cluster-download-comments').onclick = () => {
    downloadMarkdown(clusterCode + '-observer-comments.md', clusterCommentsMarkdown());
    showCommentFeedback(
      $('cluster-download-comments'),
      $('cluster-comment-feedback'),
      'bi-download',
      'Download started',
    );
  };
  $('cluster-species').oninput = () => showClusterOptions(true);
  $('cluster-species').onfocus = () => {
    $('cluster-species').select();
    showClusterOptions(true);
  };
  $('cluster-species').onkeydown = (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      showClusterOptions(true);
      $('cluster-species-options').querySelector('button')?.focus();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      $('cluster-species-options').querySelector('button')?.click();
    } else if (e.key === 'Escape' && !$('cluster-species-options').hidden) {
      e.preventDefault();
      showClusterOptions(false);
    }
  };
  $('cluster-dialog').addEventListener(
    'click',
    (e) => {
      if (!e.target.closest('.species-picker')) showClusterOptions(false);
    },
    { signal: abort.signal },
  );
  $('cluster-enabled').onchange = () => {
    $('cluster-options').hidden = !$('cluster-enabled').checked;
  };
  function openClusterDialog(code = clusterCode) {
    $('cluster-enabled').checked = clusterPrefs.enabled;
    $('cluster-options').hidden = !clusterPrefs.enabled;
    $('cluster-distance').value = clusterPrefs.km;
    $('cluster-minimum').value = clusterPrefs.minimum;
    $('cluster-progress').textContent = '';
    showClusterOptions(false);
    if (code) selectClusterSpecies(code);
    else {
      $('cluster-species').value = '';
      renderClusterComments();
    }
    $('cluster-dialog').showModal();
  }
  $('cluster-settings').onclick = () => openClusterDialog();
  $('close-clusters').onclick = () => $('cluster-dialog').close();
  $('species-layer').onchange = () => {
    if ($('species-layer').checked && !clusterFeatures.length) {
      $('species-layer').checked = false;
      openClusterDialog();
    }
    drawLayers();
  };
  let clusterWorker;
  $('compute-clusters').onclick = () => {
    const t = taxa.get(clusterCode);
    if (!t) {
      $('cluster-progress').textContent = 'Choose a species first.';
      $('cluster-species').focus();
      return;
    }
    clusterWorker?.terminate();
    $('compute-clusters').disabled = true;
    const minimum = Math.max(1, Number($('cluster-minimum').value) || 1),
      enabled = $('cluster-enabled').checked,
      km = Number($('cluster-distance').value) || 1;
    Object.assign(clusterPrefs, { enabled, km, minimum });
    preferences.clusters = clusterPrefs;
    savePreferences();
    $('cluster-progress').innerHTML =
      '<progress aria-label="Computing reporting rates"></progress> ' +
      (enabled ? 'Grouping EBD locations…' : 'Computing reporting rates…');
    const name = t.name,
      code = t.code;
    clusterWorker = new Worker(new URL('./clusterWorker.js', import.meta.url), { type: 'module' });
    const failed = (message) => {
      $('cluster-progress').textContent = message;
      $('compute-clusters').disabled = false;
      clusterWorker.terminate();
      clusterWorker = null;
    };
    clusterWorker.onerror = (e) => failed(e.message);
    clusterWorker.onmessage = ({ data: result }) => {
      if (result.error) {
        failed(result.error);
        return;
      }
      clusterFeatures = result.features;
      layer = name;
      $('species-layer').checked = true;
      $('cluster-status').textContent =
        name +
        ' · ' +
        clusterFeatures.length +
        (enabled ? ' groups · ' + km + ' km' : ' locations');
      $('cluster-dialog').close();
      $('compute-clusters').disabled = false;
      $('cluster-progress').textContent = '';
      clusterWorker.terminate();
      clusterWorker = null;
      drawLayers();
    };
    clusterWorker.postMessage({
      km: enabled ? km : 0,
      // Every location with enough lists is drawn; only those with enough complete lists
      // get a rate, the others show as unknown rather than disappearing.
      locations: data.ebdLocations
        .filter((l) => l.count + (l.incompleteCount || 0) >= minimum)
        .map((l) => {
          const rated = l.count >= minimum ? l.count : 0;
          return {
            coords: l.coords,
            count: rated,
            incomplete: l.count + (l.incompleteCount || 0) - rated,
            recorded: rated ? l.counts[code] || 0 : 0,
          };
        }),
    });
  };
  // The phone layout starts at 700px, but the header actions only fold into a menu on
  // phone-sized screens, where they no longer fit next to the trip name.
  const media = matchMedia('(max-width:700px)'),
    compact = matchMedia('(max-width:480px)');
  const screen = () => {
    $('workspace-layout').classList.toggle('mobile', media.matches);
    $('workspace-layout').classList.toggle('compact-header', compact.matches);
    root.querySelector('.header-menu').open = !compact.matches;
    map.resize();
  };
  media.addEventListener('change', screen, { signal: abort.signal });
  compact.addEventListener('change', screen, { signal: abort.signal });
  screen();
  // Index immutable locations once; only geometry/type edits repeat spatial selection.
  for (const stop of stops) computeSpatial(stop);
  renderAccess();
  renderList();
  renderEditor();
  renderSpecies();
  setView(view);
  // Keep the trip report current without a manual sync. Once the trip has started, open
  // refreshes it in the background (unless it was refreshed in the last few minutes).
  if (
    reportId &&
    navigator.onLine &&
    (!synced || (stage() !== 'before' && Date.now() - (data.reportUpdatedAt || 0) > 5 * 60000))
  )
    syncReport({ background: true });
  return {
    setMetadata(plan) {
      if (data.name === plan.name && data.timeZone === plan.timeZone) return;
      data.name = plan.name;
      data.timeZone = plan.timeZone;
      planningCache = null;
      selectionStatsKey = '';
      renderAccess();
      renderList();
      renderEditor();
    },
    // A collaborator's merged changes: swap the stops in place without saving them back.
    // Undo history predates the merge, so replaying it would revert their edits.
    replacePlan(next) {
      for (const item of next.taxa) if (!taxa.has(item.code)) taxa.set(item.code, { ...item });
      data.start = next.start;
      data.end = next.end;
      const nextStops = structuredClone(next.stops);
      const keep = nextStops.some((s) => s.id === selected);
      if (!keep) lastDetailStop = 0;
      installStops({
        stops: nextStops,
        routes: nextStops.filter((s) => s.route.geometry).map((s) => [s.id, s.route]),
        selected: keep
          ? selected
          : nextStops.find((s) => s.type === 'Birding')?.id || nextStops[0]?.id || 0,
      });
      undoStack.length = 0;
      redoStack.length = 0;
      renderHistory();
      renderList();
      renderEditor();
      renderSpecies();
      drawMarkers();
      drawLayers();
    },
    setPersonalLists(lists) {
      planningCache = null;
      for (const kind of ['life', 'region']) {
        const values = lists.find((list) => list.kind === kind)?.values || {};
        for (const t of taxa.values()) t[kind] = values[t.code] ?? null;
      }
      renderLists();
      renderSpecies();
    },
    destroy() {
      disposed = true;
      clusterWorker?.terminate();
      abort.abort();
      resizeObserver.disconnect();
      closePopup();
      map.remove();
    },
    getPlan: () => workspaceModelPlan(options.getPlan(), stops, routes, reportId, taxa),
  };
}
