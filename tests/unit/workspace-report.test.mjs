import test from 'node:test';
import assert from 'node:assert/strict';
import { loadWorkspaceReport, staleReportTaxa } from '../../src/utils/workspaceReport.js';

const taxon = (speciesCode, numChecklists, numIndividuals = numChecklists) => ({
  speciesCode,
  numChecklists,
  numIndividuals,
});
const checklist = (id, species) => ({ id, species });

test('a report without cached details refetches every taxon', () => {
  const taxa = [taxon('a', 1), taxon('b', 2)];
  assert.deepEqual(staleReportTaxa(taxa, new Set(), null), ['a', 'b']);
  assert.deepEqual(staleReportTaxa(taxa, new Set(), { details: false }), ['a', 'b']);
});

test('only changed, new or orphaned taxa are refetched', () => {
  const previous = {
    details: true,
    taxa: [taxon('a', 1), taxon('b', 2), taxon('c', 1), taxon('d', 1, 3)],
    checklists: [checklist('S1', { a: 1, b: 1 }), checklist('S2', { b: 1, c: 1, d: 3 })],
  };
  const taxa = [taxon('a', 1), taxon('b', 2), taxon('c', 1), taxon('d', 1, 4), taxon('e', 1)];
  // S2 was deleted and re-entered as S3: b and c keep their totals but were on S2.
  assert.deepEqual(staleReportTaxa(taxa, new Set(['S1', 'S3']), previous), ['b', 'c', 'd', 'e']);
});

test('a refresh keeps cached observations and fetches only stale taxa', async () => {
  const requests = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    requests.push(url.split('/v1/')[1]);
    const body = url.includes('taxon-list')
      ? [taxon('a', 1), taxon('b', 2)]
      : url.includes('/checklists/')
        ? ['S1', 'S2'].map((subId) => ({
            subId,
            locId: 'L1',
            loc: { name: 'Park', longitude: 1, latitude: 2, isHotspot: true },
            isoObsDate: '2026-02-06 07:00',
            numSpecies: 2,
          }))
        : { checklists: [{ subId: 'S1', howMany: 2 }, { subId: 'S2' }] };
    return { ok: true, json: async () => body };
  };
  try {
    const report = await loadWorkspaceReport('42', {
      details: true,
      previous: {
        reportId: '42',
        details: true,
        taxa: [taxon('a', 1), taxon('b', 1)],
        checklists: [checklist('S1', { a: 5, b: 1 }), checklist('S2', {})],
      },
    });
    assert.deepEqual(
      requests.filter((r) => r.startsWith('taxon-detail')),
      ['taxon-detail/42/b'],
    );
    assert.deepEqual(
      report.checklists.map((c) => c.species),
      [{ a: 5, b: 2 }, { b: 'X' }],
    );
  } finally {
    globalThis.fetch = original;
  }
});

test('a failed species request stops the remaining ones', async () => {
  const details = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, { signal } = {}) => {
    if (url.includes('taxon-list'))
      return { ok: true, json: async () => 'abcdefghij'.split('').map((c) => taxon(c, 1)) };
    if (url.includes('/checklists/')) return { ok: true, json: async () => [] };
    details.push(url);
    if (url.endsWith('/a')) return { ok: false, status: 500 };
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (signal?.aborted) throw new Error('aborted');
    return { ok: true, json: async () => ({ checklists: [] }) };
  };
  try {
    await assert.rejects(loadWorkspaceReport('7', { details: true }), /500/);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Six requests start together; none of the other four is sent after the failure.
    assert.equal(details.length, 6);
  } finally {
    globalThis.fetch = original;
  }
});
