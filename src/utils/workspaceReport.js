const endpoint = 'https://tripreport.raphaelnussbaumer.com/tripreport-internal/v1/';
export const normalizeWorkspaceReportId = (value) => {
  const match = value.trim().match(/^(?:https:\/\/ebird\.org\/tripreport\/)?(\d+)\/?$/);
  if (!match) throw new Error('Enter an eBird trip report link or numeric ID.');
  return match[1];
};

// Which taxa need their per-checklist detail (re)fetched. With a previous detailed
// snapshot, only taxa whose report totals changed, that are new, or that were on a
// removed checklist are stale; every other taxon keeps its cached observations.
export const staleReportTaxa = (taxa, checklistIds, previous) => {
  if (!previous?.details) return taxa.map((t) => t.speciesCode);
  const before = new Map(previous.taxa.map((t) => [t.speciesCode, t]));
  const removed = new Set();
  for (const c of previous.checklists)
    if (!checklistIds.has(c.id)) for (const code of Object.keys(c.species)) removed.add(code);
  return taxa
    .filter((t) => {
      const old = before.get(t.speciesCode);
      return (
        !old ||
        removed.has(t.speciesCode) ||
        old.numChecklists !== t.numChecklists ||
        old.numIndividuals !== t.numIndividuals
      );
    })
    .map((t) => t.speciesCode);
};

// Fetch into a fresh snapshot: a failed refresh never replaces the cached report.
// Species details are one request per taxon, so a refresh reuses `previous` (the cached
// detailed snapshot) and only asks again for the taxa that changed since.
export const loadWorkspaceReport = async (
  id,
  { details = false, previous = null, onProgress = () => {}, signal } = {},
) => {
  // One failed species request stops the others instead of letting them run on.
  const stop = new AbortController();
  if (signal?.aborted) stop.abort();
  signal?.addEventListener('abort', () => stop.abort(), { once: true });
  const get = async (path) => {
    const response = await fetch(endpoint + path + '/' + id, { signal: stop.signal });
    if (!response.ok) throw new Error(`eBird trip report request failed (${response.status}).`);
    return response.json();
  };
  const [taxa, raw] = await Promise.all([get('taxon-list'), get('checklists')]);
  const reuse = details && previous?.details && previous.reportId === id ? previous : null;
  const cached = new Map((reuse?.checklists || []).map((c) => [c.id, c.species]));
  const checklists = raw.map((c) => ({
    id: c.subId,
    locId: c.locId,
    name: c.loc.name,
    coords: [c.loc.longitude, c.loc.latitude],
    hotspot: c.loc.isHotspot,
    date: c.isoObsDate.replace(' ', 'T'),
    declaredSpecies: c.numSpecies,
    species: { ...cached.get(c.subId) },
  }));
  if (details) {
    const byId = new Map(checklists.map((c) => [c.id, c]));
    const current = new Set(taxa.map((t) => t.speciesCode));
    const stale = staleReportTaxa(taxa, new Set(byId.keys()), reuse);
    const refetch = new Set(stale);
    // Drop observations of taxa that left the report or are about to be replaced.
    for (const c of checklists)
      for (const code of Object.keys(c.species))
        if (!current.has(code) || refetch.has(code)) delete c.species[code];
    let index = 0,
      completed = 0;
    if (!stale.length) onProgress('Species details already up to date');
    await Promise.all(
      Array.from({ length: Math.min(6, stale.length) }, async () => {
        while (index < stale.length && !stop.signal.aborted) {
          const code = stale[index++];
          let detail;
          try {
            const response = await fetch(endpoint + 'taxon-detail/' + id + '/' + code, {
              signal: stop.signal,
            });
            if (!response.ok)
              throw new Error(`Species details request failed (${response.status}).`);
            detail = await response.json();
          } catch (error) {
            stop.abort();
            throw error;
          }
          for (const observation of detail.checklists || [])
            if (byId.has(observation.subId))
              byId.get(observation.subId).species[code] = observation.howMany ?? 'X';
          onProgress(
            `${++completed} / ${stale.length} species ${reuse ? 'updated' : 'loaded'}` +
              (reuse ? ` · ${taxa.length - stale.length} unchanged` : ''),
          );
        }
      }),
    );
  }
  return { reportId: id, taxa, checklists, updatedAt: Date.now(), details };
};
