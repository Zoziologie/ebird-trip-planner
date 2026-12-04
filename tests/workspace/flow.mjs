import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COLUMNS, makeRow } from '../unit/helpers/ebd-fixture.mjs';
import { chromium } from 'playwright';
import polyline from '@mapbox/polyline';

const port = 5189;
const base = `http://127.0.0.1:${port}/ebird-trip-planner`;
const ebdFile = {
  name: 'tiny-ebd.txt',
  mimeType: 'text/plain',
  buffer: Buffer.from(
    [COLUMNS, makeRow({ 'CHECKLIST COMMENTS': 'Library import comment' })]
      .map((row) => row.join('\t'))
      .join('\n'),
  ),
};
const testEnv = {
  ...process.env,
  WORKSPACE_TEST: 'true',
  VITE_FIREBASE_EMULATORS: 'true',
  VITE_FIREBASE_API_KEY: 'demo-key',
  VITE_FIREBASE_AUTH_DOMAIN: 'demo-ebird-trip-planner.firebaseapp.com',
  VITE_FIREBASE_PROJECT_ID: 'demo-ebird-trip-planner',
  VITE_FIREBASE_STORAGE_BUCKET: 'demo-ebird-trip-planner.appspot.com',
  VITE_FIREBASE_APP_ID: 'demo-app',
};
await new Promise((resolve, reject) => {
  const build = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'build'], {
    stdio: 'inherit',
    env: testEnv,
  });
  build.on('exit', (code) =>
    code === 0 ? resolve() : reject(new Error(`Test build failed: ${code}`)),
  );
});
const harnessHtml = await readFile('dist/tests/workspace/harness.html', 'utf8');
const harnessUrl = `http://127.0.0.1:${port}${harnessHtml.match(/src="([^" ]+\.js)"/)[1]}`;
const server = spawn(
  process.execPath,
  [
    'node_modules/vite/bin/vite.js',
    'preview',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--strictPort',
  ],
  { stdio: 'pipe', env: testEnv },
);
server.stderr.on('data', (data) => process.stderr.write(data));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check, description, timeout = 30000) => {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await check()) return;
    await delay(150);
  }
  throw new Error(`Timed out: ${description}`);
};
const chooseAlpha = async (page) => {
  const selected = page.getByRole('button', { name: 'Select Alpha stop', exact: true });
  if (await selected.count()) await selected.click();
  else await page.locator('.stop-list').getByText('Alpha stop', { exact: true }).click();
};
const openNotes = async (page) => {
  if ((await page.locator('#stop-extra-details').getAttribute('open')) === null)
    await page.locator('#stop-extra-details > summary').click();
};
const contexts = [];
let passed = false;
const context = async () => {
  const profile = await mkdtemp(join(tmpdir(), 'ebird-workspace-'));
  const browser = await chromium.launchPersistentContext(profile, {
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    viewport: { width: 1440, height: 1000 },
  });
  await browser.addInitScript((url) => {
    window.workspaceHarnessReady = import(url);
  }, harnessUrl);
  await browser.route('https://tripreport.raphaelnussbaumer.com/**', async (route) => {
    const url = route.request().url();
    const json = url.includes('taxon-list')
      ? [
          {
            speciesCode: 'osprey',
            commonName: 'Osprey',
            sciName: 'Pandion haliaetus',
            category: 'species',
            numIndividuals: 2,
            numChecklists: 1,
          },
        ]
      : url.includes('taxon-detail')
        ? { checklists: [{ subId: 'S1', howMany: 2 }] }
        : [
            {
              subId: 'S1',
              locId: 'L1',
              loc: { name: 'Alpha stop', longitude: 54.1, latitude: 17.1, isHotspot: true },
              isoObsDate: '2026-02-16 06:00',
              numSpecies: 1,
            },
          ];
    await route.fulfill({ json });
  });
  browser.on('page', (page) =>
    page.on('pageerror', (error) => console.error('Browser page error:', error.stack)),
  );
  browser.pages()[0].on('pageerror', (error) => console.error('Browser page error:', error.stack));
  contexts.push(browser);
  return browser;
};
const login = async (page, subject) =>
  page.evaluate(async (subject) => {
    await window.workspaceHarnessReady;
    const { initCloud, signInWithCredential, GoogleAuthProvider } = window.workspaceTest;
    const jwt = JSON.stringify({
      sub: subject,
      email: `${subject}@example.com`,
      email_verified: true,
      name: subject,
    });
    const { auth } = await initCloud();
    return (await signInWithCredential(auth, GoogleAuthProvider.credential(jwt))).user.uid;
  }, subject);
// Admin write through the Firestore emulator REST API ("Bearer owner" bypasses security rules).
const setTripSlots = async (uid, tripSlots) => {
  const url = `http://127.0.0.1:8080/v1/projects/${testEnv.VITE_FIREBASE_PROJECT_ID}/databases/(default)/documents/cloudAccounts/${uid}`;
  const response = await fetch(url, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: { tripSlots: { integerValue: String(tripSlots) } } }),
  });
  assert.ok(response.ok, `set tripSlots: ${response.status} ${await response.text()}`);
};
const state = (page) =>
  page.evaluate(async () => {
    await window.workspaceHarnessReady;
    const { db } = window.workspaceTest;
    const tripId = localStorage.getItem('selectedTripId');
    return {
      trip: await db.trips.get(tripId),
      sync: await db.workspaceSync.get(tripId),
      visits: await db.visits.where('tripId').equals(tripId).toArray(),
      recoveries: await db.workspaceRecovery.where('tripId').equals(tripId).toArray(),
    };
  });
const waitSaved = (page) =>
  until(
    async () =>
      (await page.getByRole('status').allTextContents()).some((text) => text === 'Saved to cloud'),
    'cloud acknowledgement',
  );
try {
  await until(async () => {
    try {
      return (await fetch(`${base}/`)).ok;
    } catch {
      return false;
    }
  }, 'Vite');
  console.log('Checking trip library creation, EBD import and backups…');
  // The new library is the landing page; all creation/import workflows use it.
  const libraryContext = await context();
  const libraryPage = libraryContext.pages()[0];
  const libraryErrors = [];
  libraryPage.on('pageerror', (error) => libraryErrors.push(error.message));
  await libraryPage.goto(`${base}/`);
  await libraryPage.getByRole('heading', { name: 'My trips', exact: true }).waitFor();
  await libraryPage.getByRole('button', { name: 'New trip', exact: true }).click();
  assert.equal(await libraryPage.locator('#new-trip-name').count(), 0);
  assert.equal(await libraryPage.locator('#new-trip-zone').count(), 0);
  assert.equal(
    await libraryPage.getByRole('button', { name: 'Create empty trip', exact: true }).count(),
    0,
  );
  assert.equal(
    await libraryPage.getByRole('button', { name: 'Create Trip', exact: true }).count(),
    0,
  );
  await libraryPage.locator('#fileInput').setInputFiles({
    ...ebdFile,
    buffer: Buffer.from(
      [
        COLUMNS,
        makeRow(),
        makeRow({
          'ALL SPECIES REPORTED': '0',
          'SAMPLING EVENT IDENTIFIER': 'S2',
          'LOCALITY ID': 'L2',
          'LOCALITY TYPE': 'P',
          LOCALITY: 'Incomplete marsh',
        }),
      ]
        .map((row) => row.join('\t'))
        .join('\n'),
    ),
  });
  assert.equal(
    await libraryPage.getByRole('button', { name: 'Create Trip', exact: true }).isEnabled(),
    false,
  );
  await libraryPage.locator('#new-trip-name').fill('EBD library trip');
  await libraryPage.locator('#yearMaxFilter').fill('1900');
  await libraryPage.getByRole('button', { name: 'Create Trip', exact: true }).click();
  await libraryPage.getByText(/No eBird locations match these filters/).waitFor();
  assert.equal(await libraryPage.evaluate(async () => window.workspaceTest.db.trips.count()), 0);
  await libraryPage.locator('#yearMaxFilter').fill('');
  await libraryPage.getByRole('button', { name: 'Create Trip', exact: true }).click();
  await libraryPage.getByRole('button', { name: '+ Stop', exact: true }).waitFor();
  const incomplete = await libraryPage.evaluate(async () => {
    const { db } = window.workspaceTest;
    const id = localStorage.getItem('selectedTripId');
    return {
      location: (await db.ebd.get(id)).locations.find((location) => location.locality_id === 'L2'),
      checklists: (await db.checklists.get([id, 'L2'])).checklist,
    };
  });
  assert.equal(incomplete.location.checklist_count_complete, 0);
  assert.equal(incomplete.location.checklist_count_incomplete, 1);
  assert.equal(incomplete.checklists[0].checklist_id, 'S2');
  assert.equal(incomplete.checklists[0].all_species_reported, false);
  await libraryPage.getByRole('button', { name: '+ Stop', exact: true }).click();
  await until(async () => (await state(libraryPage)).visits.length === 1, 'EBD trip editing');
  assert.equal((await state(libraryPage)).trip.timeZone, '');
  await libraryPage.evaluate(async () => {
    const { db } = window.workspaceTest;
    const visit = (await db.visits.toArray())[0];
    await db.visits.update(visit.id, { latitude: 17, longitude: 54, dateTime: '2026-02-16T07:00' });
  });
  await libraryPage.reload();
  await libraryPage.getByRole('button', { name: 'Trip settings', exact: true }).click();
  await libraryPage.locator('.timezone-settings summary').click();
  assert.equal(
    await libraryPage.locator('#workspace-time-zone').getAttribute('placeholder'),
    'Asia/Muscat',
  );
  await libraryPage.locator('#workspace-time-zone').fill('Europe/Paris');
  await libraryPage.getByRole('button', { name: 'Save time zone', exact: true }).click();
  await until(
    async () => (await state(libraryPage)).trip.timeZone === 'Europe/Paris',
    'time zone override',
  );
  await libraryPage.locator('#workspace-time-zone').fill('');
  await libraryPage.getByRole('button', { name: 'Save time zone', exact: true }).click();
  await until(
    async () => (await state(libraryPage)).trip.timeZone === '',
    'automatic time zone reset',
  );
  assert.equal((await state(libraryPage)).visits[0].dateTime, '2026-02-16T07:00');
  await libraryPage.locator('#settings-close').click();
  await libraryPage.getByRole('link', { name: 'My trips', exact: true }).click();
  await libraryPage.getByRole('button', { name: 'New trip', exact: true }).click();
  await libraryPage.locator('#fileInput').setInputFiles(ebdFile);
  await libraryPage.locator('#new-trip-name').fill('Raw EBD library trip');
  await libraryPage.getByRole('button', { name: 'Create Trip', exact: true }).click();
  await libraryPage
    .getByRole('textbox', { name: 'Stop name', exact: true })
    .waitFor({ state: 'hidden' });
  await libraryPage.getByRole('link', { name: 'My trips', exact: true }).waitFor();
  const raw = await libraryPage.evaluate(async () => {
    await window.workspaceHarnessReady;
    const { db } = window.workspaceTest;
    const trip = (await db.trips.toArray()).find((t) => t.name === 'Raw EBD library trip');
    return { ebd: await db.ebd.get(trip.id), comments: await db.comments.get(trip.id) };
  });
  assert.equal(raw.ebd.locations.length, 1);
  assert.equal(raw.comments.entries[0].checklist_comment, 'Library import comment');
  await libraryPage.getByRole('link', { name: 'My trips', exact: true }).click();
  const rawCard = libraryPage.locator('.trip-card').filter({
    has: libraryPage.getByRole('heading', { name: 'Raw EBD library trip', exact: true }),
  });
  await rawCard.locator('summary').click();
  await libraryPage.getByRole('heading', { name: 'My trips', exact: true }).click();
  assert.equal(await libraryPage.locator('.trip-card-menu[open]').count(), 0);
  await rawCard.locator('summary').click();
  await libraryPage.keyboard.press('Escape');
  assert.equal(await libraryPage.locator('.trip-card-menu[open]').count(), 0);
  await rawCard.locator('summary').click();
  await libraryPage
    .locator('.trip-card')
    .filter({ has: libraryPage.getByRole('heading', { name: 'EBD library trip', exact: true }) })
    .locator('summary')
    .click();
  assert.equal(await libraryPage.locator('.trip-card-menu[open]').count(), 1);
  assert.equal(await rawCard.locator('details[open]').count(), 0);
  await rawCard.locator('summary').click();
  const backupDownload = libraryPage.waitForEvent('download');
  await rawCard.getByRole('button', { name: 'Export trip (.ebirdtrip)', exact: true }).click();
  const backupPath = await (await backupDownload).path();
  assert.equal(await libraryPage.locator('.trip-card-menu[open]').count(), 0);
  await libraryPage.locator('#trip-file-picker').setInputFiles({
    name: 'invalid.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{"unrelated":true}'),
  });
  await libraryPage.getByRole('alert').waitFor();
  assert.equal(
    await libraryPage
      .locator('dialog[open]')
      .getByRole('button', { name: 'Import trip', exact: true })
      .count(),
    0,
  );
  await libraryPage.locator('#trip-archive-input').setInputFiles(backupPath);
  await libraryPage
    .locator('dialog[open]')
    .getByRole('button', { name: 'Import trip', exact: true })
    .click();
  await libraryPage.getByRole('link', { name: 'My trips', exact: true }).waitFor();
  await libraryPage.getByRole('link', { name: 'My trips', exact: true }).click();
  await until(
    async () => (await libraryPage.locator('.trip-card').count()) === 3,
    'backup import keeps the original trip',
  );
  const importedCard = libraryPage.locator('.trip-card').filter({
    has: libraryPage.getByRole('heading', { name: 'Raw EBD library trip 2', exact: true }),
  });
  await importedCard.getByRole('button', { name: 'Open trip', exact: true }).click();
  await libraryPage.getByRole('button', { name: 'Trip settings', exact: true }).click();
  await libraryPage.locator('#workspace-name').fill(' ebd library TRIP ');
  await libraryPage.getByRole('button', { name: 'Save trip name', exact: true }).click();
  await libraryPage
    .getByText('Choose a different trip name; this name is already used.', { exact: true })
    .waitFor();
  assert.equal((await state(libraryPage)).trip.name, 'Raw EBD library trip 2');
  await libraryPage.getByLabel('Close settings', { exact: true }).click();
  await libraryPage.getByRole('link', { name: 'My trips', exact: true }).click();
  // Older JSON archives retain stop IDs, notes, targets and report links through import.
  const older = {
    version: 1,
    trip: {
      id: 'old-trip',
      name: 'Old saved trip',
      tripReportId: '468402',
      timeZone: 'Asia/Muscat',
    },
    visits: [
      {
        id: 1,
        name: 'Old stop',
        type: 'birding',
        dateTime: '2026-02-16T06:00',
        durationMin: 1,
        radiusKm: 0.5,
        longitude: 54.1,
        latitude: 17.1,
        note: 'Keep this note',
        targetSpecies: ['osprey'],
      },
    ],
    lists: [],
    checklists: [],
    comments: [],
  };
  older.workspaceReport = {
    reportId: '468402',
    // Fresh, so opening this past trip keeps the imported copy instead of refreshing it.
    updatedAt: Date.now(),
    details: true,
    taxa: [
      {
        speciesCode: 'osprey',
        commonName: 'Osprey',
        sciName: 'Pandion haliaetus',
        category: 'species',
      },
    ],
    checklists: [
      {
        id: 'cached-S1',
        locId: 'L1',
        name: 'Old stop',
        coords: [54.1, 17.1],
        hotspot: true,
        date: '2026-02-16T06:00',
        species: { osprey: 2 },
      },
    ],
  };
  await libraryPage.locator('#trip-file-picker').setInputFiles({
    name: 'old.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(older)),
  });
  await libraryPage
    .locator('dialog[open]')
    .getByRole('button', { name: 'Import trip', exact: true })
    .click();
  await libraryPage
    .getByRole('heading', { name: 'Add eBird data to start planning', exact: true })
    .waitFor();
  assert.equal(await libraryPage.getByRole('button', { name: '+ Stop', exact: true }).count(), 0);
  await libraryPage.locator('#fileInput').setInputFiles(ebdFile);
  await libraryPage.getByRole('button', { name: 'Add eBird data', exact: true }).click();
  await libraryPage.getByRole('textbox', { name: 'Stop name', exact: true }).waitFor();
  older.ebd = await libraryPage.evaluate(async () =>
    window.workspaceTest.db.ebd.get(localStorage.getItem('selectedTripId')),
  );
  const oldState = await state(libraryPage);
  assert.equal(oldState.visits[0].note, 'Keep this note');
  assert.deepEqual(oldState.visits[0].targetSpecies, ['osprey']);
  assert.equal(oldState.trip.tripReportId, '468402');
  assert.equal(
    await libraryPage.evaluate(
      async () => (await window.workspaceTest.db.workspaceReports.get('468402')).checklists[0].id,
    ),
    'cached-S1',
  );
  await libraryPage.goto(`${base}/speciesList`);
  await libraryPage.locator('#species-panel').waitFor();
  assert.equal(new URL(libraryPage.url()).pathname.endsWith('/workspace'), true);
  await libraryPage.goto(`${base}/create`);
  await libraryPage.getByRole('heading', { name: 'My trips', exact: true }).waitFor();
  await libraryPage.setViewportSize({ width: 390, height: 844 });
  assert.equal(
    await libraryPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    true,
  );
  await mkdir('output/playwright', { recursive: true });
  await libraryPage.screenshot({ path: 'output/playwright/trip-library-mobile-test.png' });
  assert.deepEqual(libraryErrors, []);
  await libraryPage.setViewportSize({ width: 1440, height: 1000 });
  console.log('Checking signed-in creation and old cloud archive migration…');
  const libraryUid = await login(libraryPage, 'library-owner');
  // Limit this account to one slot so the second creation exercises the full-allowance fallback.
  await setTripSlots(libraryUid, 1);
  await libraryPage.getByRole('button', { name: 'New trip', exact: true }).click();
  await libraryPage.locator('#fileInput').setInputFiles(ebdFile);
  await libraryPage.locator('#new-trip-name').fill('New cloud trip');
  await libraryPage.getByRole('button', { name: 'Create Trip', exact: true }).click();
  await waitSaved(libraryPage);
  assert.ok((await state(libraryPage)).sync.cloudId, 'signed-in creation enables autosave');
  assert.equal((await state(libraryPage)).trip.timeZone, '', 'EBD trips sync in automatic mode');
  // A full cloud allowance must leave the newly created local trip visible and explain why.
  await libraryPage.getByRole('link', { name: 'My trips', exact: true }).click();
  await libraryPage.getByRole('button', { name: 'New trip', exact: true }).click();
  await libraryPage.locator('#fileInput').setInputFiles(ebdFile);
  await libraryPage.locator('#new-trip-name').fill('Cloud quota fallback');
  await libraryPage.getByRole('button', { name: 'Create Trip', exact: true }).click();
  await libraryPage
    .getByRole('alert')
    .filter({ hasText: 'Your cloud allowance is full' })
    .waitFor();
  const fallbackCard = libraryPage.locator('.trip-card').filter({
    has: libraryPage.getByRole('heading', { name: 'Cloud quota fallback', exact: true }),
  });
  await fallbackCard.getByRole('button', { name: 'Open trip', exact: true }).click();
  await libraryPage.getByRole('button', { name: '+ Stop', exact: true }).click();
  await until(async () => (await state(libraryPage)).visits.length === 1, 'quota fallback editing');
  assert.equal((await state(libraryPage)).sync.cloudId, '');
  await libraryPage.getByRole('link', { name: 'My trips', exact: true }).click();
  await libraryPage.locator('#trip-file-picker').setInputFiles(backupPath);
  await libraryPage
    .locator('dialog[open]')
    .getByRole('button', { name: 'Import trip', exact: true })
    .click();
  await libraryPage
    .getByRole('alert')
    .filter({ hasText: 'Your cloud allowance is full' })
    .waitFor();
  assert.equal(await libraryPage.locator('dialog[open]').count(), 0);
  // Signed-in users can also create and reopen trips entirely offline.
  await libraryPage.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await until(
    () => libraryPage.evaluate(() => Boolean(navigator.serviceWorker.controller)),
    'library offline shell',
  );
  await libraryContext.setOffline(true);
  await libraryPage.getByRole('button', { name: 'New trip', exact: true }).click();
  await libraryPage.locator('#fileInput').setInputFiles(ebdFile);
  await libraryPage.locator('#new-trip-name').fill('Created offline');
  await libraryPage.getByRole('button', { name: 'Create Trip', exact: true }).click();
  await libraryPage.getByRole('button', { name: '+ Stop', exact: true }).click();
  await until(async () => (await state(libraryPage)).visits.length === 1, 'offline creation');
  await libraryPage.reload();
  await libraryPage.getByRole('textbox', { name: 'Stop name', exact: true }).waitFor();
  assert.equal((await state(libraryPage)).trip.name, 'Created offline');
  assert.equal((await state(libraryPage)).sync.cloudId, '');
  await libraryContext.setOffline(false);
  // An existing cloud archive opens intact and upgrades only through an explicit action.
  const legacyContext = await context();
  const legacyPage = legacyContext.pages()[0];
  await legacyPage.goto(`${base}/trips`);
  await login(legacyPage, 'legacy-owner');
  const legacyId = await legacyPage.evaluate(async (payload) => {
    const { saveCloudTrip, encodeTripArchive } = window.workspaceTest;
    const trip = await saveCloudTrip(await encodeTripArchive(payload), {
      name: payload.trip.name,
      localUpdatedAt: 1,
      visitCount: 1,
    });
    return trip.id;
  }, older);
  const legacyRevision = await legacyPage.evaluate(
    async (id) => (await window.workspaceTest.getCloudTrip(id)).revision,
    legacyId,
  );
  const legacyCard = legacyPage
    .locator('.trip-card')
    .filter({ has: legacyPage.getByRole('heading', { name: 'Old saved trip', exact: true }) });
  await legacyCard.getByRole('button', { name: 'Open trip', exact: true }).click();
  try {
    await legacyPage.getByRole('textbox', { name: 'Stop name', exact: true }).waitFor();
  } catch (error) {
    console.error(
      'Legacy open state',
      await legacyPage.evaluate(async () => ({
        text: document.body.innerText,
        selected: localStorage.getItem('selectedTripId'),
        trips: await window.workspaceTest.db.trips.toArray(),
        visits: await window.workspaceTest.db.visits.toArray(),
      })),
    );
    throw error;
  }
  assert.equal((await state(legacyPage)).visits[0].note, 'Keep this note');
  assert.equal(
    await legacyPage.evaluate(
      async (id) => (await window.workspaceTest.getCloudTrip(id)).revision,
      legacyId,
    ),
    legacyRevision,
    'opening preserves the old cloud file',
  );
  await legacyPage.getByRole('button', { name: 'Enable cloud autosave', exact: true }).click();
  await waitSaved(legacyPage);
  assert.equal((await state(legacyPage)).sync.basePlan.reportId, '468402');
  assert.equal((await state(legacyPage)).sync.basePlan.stops[0].note, 'Keep this note');
  console.log('Trip library checks passed; checking cloud and offline editing…');
  const ownerContext = await context();
  const page = ownerContext.pages()[0];
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/workspace`);
  await login(page, 'workspace-owner');
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await until(
    () => page.evaluate(() => Boolean(navigator.serviceWorker.controller)),
    'offline app shell activation',
  );
  await page.evaluate(async () => {
    await window.workspaceHarnessReady;
    const { db } = window.workspaceTest;
    const { refreshTrips, selectedTripId } = window.workspaceTest;
    const now = Date.now();
    await db.trips.put({
      id: 'workspace-test',
      name: 'Oman test',
      tripReportId: '468402',
      createdAt: now,
      updatedAt: now,
    });
    await db.ebd.put({
      tripId: 'workspace-test',
      updatedAt: now,
      region: { code: 'OM', name: 'Oman' },
      filters: {},
      speciesList: [
        {
          code: 'osprey',
          commonName: 'Osprey',
          scientificName: 'Pandion haliaetus',
          liferWorld: true,
          liferRegion: true,
          category: 'species',
        },
      ],
      locations: [
        {
          locality_id: 'L1',
          locality: 'Alpha stop',
          longitude: 54.1,
          latitude: 17.1,
          checklist_count: 10,
          species_checklist_counts: [['osprey', 5]],
          checklist_durations: [30],
          checklist_distances_km: [1],
        },
      ],
    });
    await db.visits.bulkAdd([
      {
        tripId: 'workspace-test',
        name: 'Alpha stop',
        dateTime: '2026-02-16T06:00',
        longitude: 54.1,
        latitude: 17.1,
        durationMin: 1.5,
        radiusKm: 0.5,
        note: 'Meet at gate',
        type: 'birding',
        targetSpecies: ['osprey'],
        updatedAt: now,
      },
      {
        tripId: 'workspace-test',
        name: 'Beta stop',
        dateTime: '2026-02-16T10:00',
        longitude: 54.15,
        latitude: 17.15,
        durationMin: 1,
        radiusKm: 0.5,
        note: '',
        type: 'birding',
        targetSpecies: [],
        updatedAt: now,
      },
    ]);
    await refreshTrips();
    selectedTripId.value = 'workspace-test';
  });
  // The empty device was sent from /workspace to the trip list; open the seeded trip.
  await page.goto(`${base}/workspace`);
  const noWebgl = await ownerContext.newPage();
  await noWebgl.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
      return type === 'webgl2' || type === 'webgl' ? null : getContext.call(this, type, ...args);
    };
  });
  await noWebgl.goto(`${base}/workspace`);
  await noWebgl.getByRole('heading', { name: 'Could not open the map' }).waitFor();
  assert.equal(
    await noWebgl.getByRole('button', { name: 'Reload', exact: true }).isVisible(),
    true,
  );
  await noWebgl.getByRole('link', { name: 'My trips', exact: true }).click();
  await noWebgl.getByRole('heading', { name: 'Oman test', exact: true }).waitFor();
  assert.equal((await state(noWebgl)).visits.length, 2);
  await noWebgl.close();
  await page.evaluate(async () => {
    const { db } = window.workspaceTest;
    const ebd = await db.ebd.get('workspace-test');
    delete ebd.locations[0].checklist_distances_km;
    await db.ebd.put(ebd);
    await db.checklists.put({
      tripId: 'workspace-test',
      localityId: 'L1',
      checklist: [
        { checklist_id: 'S1001', effort_distance_km: 0 },
        { checklist_id: 'S1002', effort_distance_km: 1 },
        { checklist_id: 'S1003', effort_distance_km: 3 },
        { checklist_id: 'S1004' },
      ],
    });
  });
  await page.reload();
  await page.getByRole('textbox', { name: 'Stop name', exact: true }).waitFor();
  await openNotes(page);
  await page.locator('#historical-stats').getByText('2.0 km', { exact: true }).waitFor();
  assert.equal(await page.locator('.mapboxgl-ctrl-scale').count(), 1);
  // Species scope is independent of itinerary selection.
  await page.getByRole('button', { name: 'Species', exact: true }).click();
  const speciesScope = page.getByRole('group', { name: 'Species list scope' });
  await speciesScope.getByRole('button', { name: 'Entire trip', exact: true }).click();
  assert.equal(await page.locator('#min-rate').isVisible(), false);
  assert.equal(
    await page.locator('#species-columns').getByText('Dataset', { exact: true }).count(),
    0,
  );
  assert.equal(
    await page.getByRole('textbox', { name: 'Stop name', exact: true }).inputValue(),
    'Alpha stop',
  );
  await speciesScope.getByRole('button', { name: 'Selected stop', exact: true }).click();
  assert.equal(await page.locator('#min-rate').isVisible(), true);
  await page.getByRole('button', { name: 'Map', exact: true }).click();
  assert.equal(
    await page.getByRole('textbox', { name: 'Stop name', exact: true }).inputValue(),
    'Alpha stop',
  );
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  // Preview reads as a review: the selected stop shows how its targets turned out.
  const previewDetails = page.locator('#stop-list .review-details .target-outcomes');
  await previewDetails.getByText('Osprey').waitFor();
  assert.equal(await page.locator('#selection-stats').isVisible(), false);
  assert.equal(await page.locator('#visitor-details').isVisible(), false);
  await page.getByRole('button', { name: 'Edit trip', exact: true }).click();

  await page.evaluate(async () => {
    const { db } = window.workspaceTest;
    const ebd = await db.ebd.get('workspace-test');
    ebd.locations[0].checklist_distances_km = [1];
    await db.ebd.put(ebd);
    await db.checklists.delete(['workspace-test', 'L1']);
  });
  await page.getByRole('button', { name: 'Enable cloud autosave', exact: true }).click();
  await waitSaved(page);
  assert.equal(
    (await state(page)).sync.basePlan.timeZone,
    '',
    'legacy trips sync without choosing a zone',
  );
  const roadGeometry = {
    type: 'LineString',
    coordinates: Array.from({ length: 2001 }, (_, i) => [
      Number((54.1 + i / 40000).toFixed(6)),
      Number((17.1 + i / 40000 + Math.sin((Math.PI * i) / 2000) / 2).toFixed(6)),
    ]),
  };
  await ownerContext.route('https://api.mapbox.com/directions/v5/**', async (route) => {
    const query = new URL(route.request().url()).searchParams;
    assert.equal(query.get('overview'), 'full');
    assert.equal(query.get('geometries'), 'polyline6');
    assert.equal(query.get('arrive_by'), '2026-02-16T06:00:00Z');
    assert.equal(query.get('radiuses'), '1000;1000');
    await route.fulfill({
      json: {
        routes: [
          { geometry: polyline.fromGeoJSON(roadGeometry, 6), distance: 100000, duration: 99240 },
        ],
      },
    });
  });
  await page.getByRole('button', { name: 'Compute drive to Beta stop', exact: true }).click();
  await until(
    async () =>
      (await state(page)).visits.find((visit) => visit.name === 'Beta stop')?.routeDistanceM ===
      100000,
    'compact directions response',
  );
  const road = (await state(page)).visits.find((visit) => visit.name === 'Beta stop');
  assert.equal(road.routeDurationS, 99240);
  assert.ok(road.routeGeometry.coordinates.length < roadGeometry.coordinates.length / 2);
  assert.deepEqual(road.routeGeometry.coordinates[0], roadGeometry.coordinates[0]);
  assert.deepEqual(road.routeGeometry.coordinates.at(-1), roadGeometry.coordinates.at(-1));
  await waitSaved(page);
  const marker = page.getByRole('button', { name: /Alpha stop.*drag to move/ });
  const originalLatitude = (await state(page)).visits.find(
    (visit) => visit.name === 'Alpha stop',
  ).latitude;
  await marker.press('ArrowUp');
  await until(
    async () =>
      (await state(page)).visits.find((visit) => visit.name === 'Alpha stop').latitude !==
      originalLatitude,
    'small stop move',
  );
  assert.equal(
    (await state(page)).visits.find((visit) => visit.name === 'Beta stop').routeDistanceM,
    100000,
  );
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await until(
    async () =>
      (await state(page)).visits.find((visit) => visit.name === 'Alpha stop').latitude ===
      originalLatitude,
    'undo small stop move',
  );
  await marker.press('Shift+ArrowUp');
  await until(
    async () =>
      !(await state(page)).visits.find((visit) => visit.name === 'Beta stop').routeGeometry,
    'route invalidation after moving a kilometre',
  );
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await until(
    async () =>
      (await state(page)).visits.find((visit) => visit.name === 'Beta stop').routeDistanceM ===
      100000,
    'undo route invalidation',
  );
  assert.equal(await page.locator('.day').count(), 1, 'days without stops are omitted');
  assert.match(await page.locator('.day').innerText(), /Mon,? 16 Feb/);
  assert.match(await page.locator('.day').innerText(), /1d3h34min driving/);
  assert.equal(await page.locator('.day button, button.day').count(), 0);
  await page.getByLabel('Stop date', { exact: true }).focus();
  await page.getByLabel('Stop date', { exact: true }).fill('2026-02-18');
  assert.equal(await page.locator('.day').count(), 1, 'editing a date must not reorder stops');
  await page.getByLabel('Stop time', { exact: true }).fill('22:00');
  assert.equal(
    await page.locator('.day').count(),
    1,
    'moving from date to time must not reorder stops',
  );
  await page.getByLabel('Stop time', { exact: true }).press('Enter');
  assert.equal(await page.locator('.day').count(), 2);
  assert.equal(await page.locator('.stop-row').count(), 2);
  assert.equal(await page.locator('.stop-row').first().isVisible(), true);
  assert.equal(await page.locator('.stop-row').last().isVisible(), true);
  assert.match(await page.locator('.day').last().innerText(), /Wed,? 18 Feb/);
  await page.getByLabel('Stop date', { exact: true }).fill('2026-02-16');
  await page.getByLabel('Stop time', { exact: true }).fill('06:00');
  await page.getByLabel('Stop time', { exact: true }).focus();
  await page.getByRole('textbox', { name: 'Stop name', exact: true }).focus();
  await until(
    async () =>
      (await state(page)).visits.find((visit) => visit.name === 'Alpha stop').dateTime ===
      '2026-02-16T06:00',
    'date and time commit after leaving the timing fields',
  );
  assert.equal(await page.getByLabel('Workspace trip', { exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Trip settings', exact: true }).click();
  assert.equal(await page.locator('#settings-dialog #life-upload').count(), 1);
  assert.equal(await page.locator('#settings-dialog #region-upload').count(), 1);
  assert.equal(await page.locator('#settings-dialog #report-link').isVisible(), true);
  assert.equal(await page.getByText('Download trip backup', { exact: true }).count(), 0);
  await page.getByLabel('Close settings', { exact: true }).click();
  await page.getByLabel('Stop type', { exact: true }).selectOption('Airport');
  assert.equal(await page.getByLabel('Stop date', { exact: true }).isVisible(), true);
  assert.equal(await page.getByLabel('Stop time', { exact: true }).isVisible(), true);
  assert.equal(await page.locator('#stop-extra-details').isVisible(), false);
  assert.equal(await page.locator('#remove').isVisible(), true);
  assert.equal(await page.locator('#note').isVisible(), true);
  for (const field of [
    'duration-field',
    'interest-details',
    'historical-stats',
    'recorded-stats',
    'comments-panel',
  ])
    assert.equal(await page.locator('#' + field).isVisible(), false, field + ' hidden for airport');
  await page.getByLabel('Stop type', { exact: true }).selectOption('Birding');
  assert.equal(await page.locator('#stop-extra-details').isVisible(), true);
  assert.equal(await page.locator('#duration').isVisible(), true);
  await waitSaved(page);
  // Display choices move existing inputs without editing the shared itinerary.
  const displayPlan = (await state(page)).sync.basePlan;
  await page.getByRole('button', { name: 'Trip settings', exact: true }).click();
  await page
    .locator('.display-settings')
    .filter({ has: page.getByText('Stop display', { exact: true }) })
    .locator('summary')
    .click();
  await page.locator('#display-note-details').selectOption('default');
  await page.locator('#display-duration-field').selectOption('hidden');
  await page.getByLabel('Close settings', { exact: true }).click();
  assert.equal(await page.locator('#stop-default-body #note').isVisible(), true);
  assert.equal(await page.locator('#duration').isVisible(), false);
  assert.deepEqual((await state(page)).sync.basePlan, displayPlan);
  await page.reload();
  await page.locator('#stop-default-body #note').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#stop-default-body #note').isVisible(), true);
  assert.equal(await page.locator('#duration').isVisible(), false);
  await page.getByRole('button', { name: 'Trip settings', exact: true }).click();
  await page
    .locator('.display-settings')
    .filter({ has: page.getByText('Stop display', { exact: true }) })
    .locator('summary')
    .click();
  await page.locator('#reset-display').click();
  await page.getByLabel('Close settings', { exact: true }).click();
  assert.equal(await page.locator('#duration').isVisible(), true);
  assert.equal(await page.locator('#redo').isVisible(), false);
  // Real geometry controls and undo persist through the reviewed interface.
  await page.getByRole('button', { name: 'Resize stop area north', exact: true }).press('ArrowUp');
  await until(
    async () => Math.abs((await state(page)).visits[0].radiusKm - 0.6) < 0.00001,
    'area handle persistence',
  );
  await page
    .getByRole('button', { name: 'Resize stop area north', exact: true })
    .press('ControlOrMeta+z');
  await until(async () => (await state(page)).visits[0].radiusKm === 0.5, 'geometry undo');
  assert.equal(await page.locator('#redo').isVisible(), true);
  await page.getByRole('button', { name: 'Redo', exact: true }).click();
  await until(
    async () => Math.abs((await state(page)).visits[0].radiusKm - 0.6) < 0.00001,
    'direct redo',
  );
  assert.equal(await page.locator('#redo').isVisible(), false);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await until(async () => (await state(page)).visits[0].radiusKm === 0.5, 'direct undo');
  await page
    .locator('.stop-list')
    .getByText('Beta stop', { exact: true })
    .click({ modifiers: ['ControlOrMeta'] });
  await page.getByLabel('Shift amount', { exact: true }).fill('1');
  await page.getByRole('button', { name: 'Apply shift', exact: true }).click();
  await until(
    async () =>
      (await state(page)).visits[0].dateTime.endsWith('07:00') &&
      (await state(page)).visits[1].dateTime.endsWith('11:00'),
    'bulk time shift',
  );
  await page.getByLabel('Shift amount', { exact: true }).press('ControlOrMeta+z');
  await until(
    async () => (await state(page)).visits[0].dateTime.endsWith('06:00'),
    'bulk shift undo',
  );
  await chooseAlpha(page);
  const original = await state(page);
  const cloudId = original.sync.cloudId;
  assert.ok(cloudId);
  assert.equal(original.sync.basePlan.stops[0].durationMinutes, 90);
  // Real editor input -> IndexedDB -> compact cloud plan.
  await chooseAlpha(page);
  await openNotes(page);
  await page
    .getByRole('textbox', { name: 'Stop notes', exact: true })
    .fill('Saved through the editor');
  assert.equal(
    await page.locator('.app-header').count(),
    0,
    'the old app navigation must not surround the prototype',
  );
  assert.equal(await page.getByRole('separator', { name: 'Resize itinerary width' }).count(), 1);
  await until(
    async () => (await state(page)).sync.basePlan.stops[0].note === 'Saved through the editor',
    'edited note autosave',
  );
  assert.equal((await state(page)).sync.basePlan.stops.length, 2);
  assert.equal(
    (await state(page)).visits[1].updatedAt,
    original.visits[1].updatedAt,
    'editing one stop must not rewrite unrelated stops',
  );
  const datasetRevision = await page.evaluate(
    async (cloudId) => (await window.workspaceTest.getCloudTrip(cloudId)).revision,
    cloudId,
  );
  await page.getByRole('button', { name: 'Species', exact: true }).click();
  await page.getByText('Osprey', { exact: true }).first().waitFor();
  await page.getByRole('button', { name: 'Map', exact: true }).click();
  await chooseAlpha(page);
  await page.getByRole('button', { name: 'Trip settings', exact: true }).click();
  await page.locator('#sync-report').click();
  await page.locator('#report-progress').getByText('Updated', { exact: true }).waitFor();
  await page.getByLabel('Close settings', { exact: true }).click();
  await openNotes(page);
  await page
    .locator('.recorded-stats')
    .getByText('1 checklists · 1 species seen', { exact: true })
    .waitFor();
  // The reporting-rate map runs its original computation in a worker.
  await page.locator('#layers > summary').click();
  await page.locator('#cluster-settings').click();
  await page.locator('#cluster-species').fill('Osprey');
  await page
    .locator('#cluster-species-options')
    .getByRole('option', { name: /Osprey/ })
    .click();
  await page.locator('#cluster-minimum').fill('1');
  await page.getByRole('button', { name: 'Compute reporting rates', exact: true }).click();
  await until(
    async () =>
      /Osprey · 1 (groups|locations)/.test(await page.locator('#cluster-status').textContent()),
    'worker clustering result',
  );
  // Go offline, edit in the real form, switch views and reload without losing changes.
  await ownerContext.setOffline(true);
  await openNotes(page);
  await page.getByRole('textbox', { name: 'Stop notes', exact: true }).fill('Offline field edit');
  await until(
    async () => (await state(page)).visits[0].note === 'Offline field edit',
    'offline IndexedDB write',
  );
  await page.reload();
  await page.getByRole('textbox', { name: 'Stop name', exact: true }).waitFor();
  assert.equal((await state(page)).visits[0].note, 'Offline field edit');
  await page.getByRole('link', { name: 'My trips', exact: true }).click();
  await ownerContext.setOffline(false);
  await until(
    async () => (await state(page)).sync.basePlan.stops[0].note === 'Offline field edit',
    'offline reconnect sync',
  );
  await page
    .locator('.trip-card')
    .filter({
      has: page.getByRole('heading', { name: 'Oman test', exact: true }),
    })
    .getByRole('button', { name: 'Open trip', exact: true })
    .click();
  await page.getByRole('textbox', { name: 'Stop name', exact: true }).waitFor();
  assert.equal(
    await page.evaluate(
      async (cloudId) => (await window.workspaceTest.getCloudTrip(cloudId)).revision,
      cloudId,
    ),
    datasetRevision,
    'small edits must not re-upload the source dataset',
  );
  await page.getByRole('link', { name: 'My trips', exact: true }).click();
  await page.evaluate(() => localStorage.removeItem('firebaseCloudTrips'));
  await page.reload();
  await page.getByRole('heading', { name: 'Oman test', exact: true }).waitFor();
  await until(
    async () => (await page.getByText('Cloud autosave', { exact: true }).count()) === 1,
    'durable cloud identity in library',
  );
  assert.equal(
    await page
      .locator('.trip-card')
      .filter({ has: page.getByRole('heading', { name: 'Oman test', exact: true }) })
      .count(),
    1,
  );
  await page
    .getByRole('heading', { name: 'Oman test', exact: true })
    .locator('..')
    .getByRole('button', { name: 'Open trip', exact: true })
    .click();
  await page.getByRole('textbox', { name: 'Stop name', exact: true }).waitFor();
  // A cloud-only backup must join the current plan with the source dataset.
  const cloudLibraryContext = await context();
  const cloudLibraryPage = cloudLibraryContext.pages()[0];
  await cloudLibraryPage.goto(`${base}/trips`);
  await login(cloudLibraryPage, 'workspace-owner');
  const cloudCard = cloudLibraryPage
    .locator('.trip-card')
    .filter({ has: cloudLibraryPage.getByRole('heading', { name: 'Oman test', exact: true }) });
  await cloudCard.locator('summary').click();
  const cloudBackupDownload = cloudLibraryPage.waitForEvent('download');
  await cloudCard.getByRole('button', { name: 'Export trip (.ebirdtrip)', exact: true }).click();
  const cloudBackup = JSON.parse(
    gunzipSync(await readFile(await (await cloudBackupDownload).path())).toString(),
  );
  assert.equal(cloudBackup.visits.length, 2, 'cloud backup includes the live itinerary');
  assert.equal(cloudBackup.visits[0].note, 'Offline field edit');
  assert.equal(cloudBackup.trip.tripReportId, '468402');
  // Public sharing uses only the plan; anonymous viewers never fetch an archive.
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  assert.equal(
    await page.getByRole('checkbox', { name: 'Public trip', exact: true }).isChecked(),
    true,
  );
  await page.getByRole('checkbox', { name: 'Public trip', exact: true }).uncheck();
  await page
    .getByRole('dialog', { name: 'Share your trip' })
    .getByText('Saved', { exact: true })
    .waitFor();
  await page.getByRole('checkbox', { name: 'Public trip', exact: true }).check();
  await page
    .getByRole('dialog', { name: 'Share your trip' })
    .getByText('Saved', { exact: true })
    .waitFor();
  await page.getByLabel('Google account email').fill('workspace-editor@example.com');
  await page.getByRole('button', { name: 'Add editor', exact: true }).click();
  await page.getByRole('button', { name: 'Remove workspace-editor@example.com' }).waitFor();
  await page
    .getByRole('dialog', { name: 'Share your trip' })
    .screenshot({ path: 'output/playwright/workspace-share-dialog.png' });
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  const visitorContext = await context();
  const visitor = visitorContext.pages()[0];
  const visitorRequests = [];
  visitor.on('request', (request) => visitorRequests.push(request.url()));
  await visitor.goto(`${base}/workspace?cloud=${cloudId}`);
  await visitor.getByText('visitor view', { exact: true }).waitFor();
  await visitor.locator('.stop-list .stop-row').getByText('Alpha stop', { exact: true }).click();
  await visitor.getByText('Offline field edit', { exact: true }).waitFor();
  assert.equal(
    visitorRequests.some((url) => url.includes('.ebirdtrip')),
    false,
  );
  assert.equal(await visitor.getByRole('button', { name: 'Sync', exact: true }).count(), 0);
  await visitor.getByRole('button', { name: 'Trip settings', exact: true }).click();
  assert.equal(await visitor.locator('#report-link').isVisible(), false);
  assert.equal(await visitor.locator('#display-note-details').isVisible(), false);
  assert.equal(await visitor.locator('#map-style').isVisible(), true);
  await visitor.getByLabel('Close settings', { exact: true }).click();
  await visitor.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await until(
    () => visitor.evaluate(() => Boolean(navigator.serviceWorker.controller)),
    'visitor offline shell',
  );
  await visitorContext.setOffline(true);
  await visitor.reload();
  await visitor.getByText('visitor view', { exact: true }).waitFor();
  await visitor.locator('.stop-list .stop-row').getByText('Alpha stop', { exact: true }).click();
  await visitor.getByText('Offline field edit', { exact: true }).waitFor();
  await visitorContext.setOffline(false);
  // Invited editor has a separate device and personal lists are absent in its dataset.
  const editorContext = await context();
  const editor = editorContext.pages()[0];
  await editor.goto(`${base}/workspace`);
  await login(editor, 'workspace-editor');
  await editor.goto(`${base}/workspace?cloud=${cloudId}`);
  await editor.getByRole('textbox', { name: 'Stop name', exact: true }).waitFor();
  assert.equal(
    await editor.evaluate(() => window.workspaceTest.db.trips.count()),
    1,
    'one shared device copy',
  );
  await editor.reload();
  await editor.getByRole('textbox', { name: 'Stop name', exact: true }).waitFor();
  assert.equal(
    await editor.evaluate(() => window.workspaceTest.db.trips.count()),
    1,
    'editing link reuses the device copy',
  );
  assert.equal(
    await editor.evaluate(async () => {
      await window.workspaceHarnessReady;
      const { db } = window.workspaceTest;
      return (await db.ebd.get(localStorage.getItem('selectedTripId'))).speciesList[0].liferWorld;
    }),
    undefined,
  );
  console.log('Checking private lists across accounts, devices, and offline clears…');
  const personalLists = (target) =>
    target.evaluate(async () => {
      await window.workspaceHarnessReady;
      const { readPersonalLists, selectedTripId } = window.workspaceTest;
      return readPersonalLists(selectedTripId.value);
    });
  const replaceList = (target, kind, value) =>
    target.evaluate(
      async ({ kind, value }) => {
        const { savePersonalList, selectedTripId } = window.workspaceTest;
        await savePersonalList(
          selectedTripId.value,
          kind,
          new Map([['osprey', { code: 'osprey', [kind]: value }]]),
        );
      },
      { kind, value },
    );
  await until(
    async () => (await personalLists(page)).some((list) => list.kind === 'life' && !list.dirty),
    'legacy list migration sync',
  );
  assert.equal(
    (await personalLists(page)).find((list) => list.kind === 'life').values.osprey,
    true,
  );
  assert.equal((await personalLists(editor)).length, 0, 'collaborator has no owner lists');
  await replaceList(editor, 'life', false);
  await until(
    async () => (await personalLists(editor)).some((list) => list.kind === 'life' && !list.dirty),
    'editor private list upload',
  );
  assert.equal(
    (await personalLists(page)).find((list) => list.kind === 'life').values.osprey,
    true,
  );
  const sameOwnerContext = await context();
  const sameOwner = sameOwnerContext.pages()[0];
  await sameOwner.goto(`${base}/workspace`);
  await login(sameOwner, 'workspace-owner');
  await sameOwner.goto(`${base}/workspace?cloud=${cloudId}`);
  await sameOwner.getByRole('textbox', { name: 'Stop name', exact: true }).waitFor();
  await until(
    async () =>
      (await personalLists(sameOwner)).some(
        (list) => list.kind === 'life' && list.values.osprey === true,
      ),
    'same account downloads private lists',
  );
  await sameOwnerContext.setOffline(true);
  await replaceList(sameOwner, 'life', null);
  await sameOwner.reload();
  await sameOwner.getByRole('textbox', { name: 'Stop name', exact: true }).waitFor();
  assert.deepEqual(
    (await personalLists(sameOwner)).find((list) => list.kind === 'life').values,
    {},
  );
  await sameOwnerContext.setOffline(false);
  await until(
    async () =>
      (await personalLists(sameOwner)).some((list) => list.kind === 'life' && !list.dirty),
    'offline clear uploads',
  );
  await page.bringToFront();
  await until(
    async () =>
      Object.keys((await personalLists(page)).find((list) => list.kind === 'life').values)
        .length === 0,
    'clear reaches other device',
  );
  assert.equal(
    (await personalLists(page)).find((list) => list.kind === 'region').values.osprey,
    true,
    'clearing life preserves region',
  );
  assert.equal(
    (await personalLists(editor)).find((list) => list.kind === 'life').values.osprey,
    false,
    'clearing owner list preserves collaborator list',
  );
  await sameOwnerContext.close();
  // Edits to different fields of one stop merge on both devices without a recovery copy,
  // and the collaborator's open editor shows the result live, without a reload.
  await chooseAlpha(page);
  await chooseAlpha(editor);
  await openNotes(page);
  await openNotes(editor);
  const duration = (target) => target.getByLabel('Duration hours', { exact: true });
  const notes = (target) => target.getByRole('textbox', { name: 'Stop notes', exact: true });
  await ownerContext.setOffline(true);
  await notes(page).fill('Owner merged note');
  await duration(editor).fill('2.5');
  await duration(editor).press('Tab');
  await until(
    async () => (await state(editor)).sync.basePlan.stops[0].durationMinutes === 150,
    'collaborator duration saved',
  );
  await ownerContext.setOffline(false);
  await until(async () => {
    const [stop] = (await state(editor)).sync.basePlan.stops;
    return stop.note === 'Owner merged note' && stop.durationMinutes === 150;
  }, 'merged commit from both devices');
  await until(async () => (await notes(editor).inputValue()) === 'Owner merged note', 'live note');
  await until(async () => (await duration(page).inputValue()) === '2.5', 'merged duration');
  assert.equal((await state(page)).recoveries.length, 0);
  assert.equal((await state(editor)).recoveries.length, 0);
  await ownerContext.setOffline(true);
  await chooseAlpha(page);
  await openNotes(page);
  await page.getByRole('textbox', { name: 'Stop notes', exact: true }).fill('My offline conflict');
  await chooseAlpha(editor);
  await openNotes(editor);
  await editor
    .getByRole('textbox', { name: 'Stop notes', exact: true })
    .fill('Co-traveler cloud edit');
  await until(
    async () => (await state(editor)).sync.basePlan.stops[0].note === 'Co-traveler cloud edit',
    'second editor save',
  );
  await ownerContext.setOffline(false);
  await until(async () => (await state(page)).recoveries.length === 1, 'conflict recovery copy');
  const conflict = await state(page);
  assert.equal(conflict.recoveries[0].plan.stops[0].note, 'My offline conflict');
  assert.equal(conflict.visits[0].note, 'Co-traveler cloud edit');
  await page
    .getByLabel('Local recovery copies', { exact: true })
    .selectOption(String(conflict.recoveries[0].id));
  await page.getByText('My offline conflict', { exact: true }).waitFor();
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download recovery copy', exact: true }).click();
  assert.match((await downloadPromise).suggestedFilename(), /trip-recovery/);
  await page
    .getByRole('dialog', { name: 'Recovery copy' })
    .getByRole('button', { name: 'Close', exact: true })
    .click();
  // A lost acknowledgement must not produce a false recovery or duplicate revision.
  await page.evaluate(async () => {
    await window.workspaceHarnessReady;
    const { db } = window.workspaceTest;
    const { publishWorkspacePlan } = window.workspaceTest;
    const tripId = localStorage.getItem('selectedTripId');
    const state = await db.workspaceSync.get(tripId);
    const plan = structuredClone(state.basePlan);
    plan.stops[0].note = 'Commit whose acknowledgement was lost';
    const commitId = crypto.randomUUID();
    await db.transaction('rw', db.trips, db.visits, db.workspaceSync, async () => {
      const { applyWorkspacePlan } = window.workspaceTest;
      await applyWorkspacePlan(tripId, plan);
      await db.workspaceSync.update(tripId, { pending: { commitId, plan } });
    });
    await publishWorkspacePlan(state.cloudId, state.revision, commitId, plan);
  });
  assert.equal(await page.getByRole('button', { name: 'Sync', exact: true }).count(), 0);
  await until(
    async () =>
      (await state(page)).sync.basePlan.stops[0].note === 'Commit whose acknowledgement was lost',
    'automatic lost-ack recovery',
  );
  assert.equal((await state(page)).recoveries.length, 1);
  await page.reload();
  await page.getByLabel('Local recovery copies', { exact: true }).waitFor();
  await mkdir('output/playwright', { recursive: true });
  await page.screenshot({ path: 'output/playwright/workspace-editor.png', fullPage: true });
  // Expiry only removes old local recovery copies, never the current plan or recent copies.
  await page.evaluate(async () => {
    const { db } = window.workspaceTest;
    const tripId = localStorage.getItem('selectedTripId');
    const { id, ...copy } = (
      await db.workspaceRecovery.where('tripId').equals(tripId).toArray()
    )[0];
    await db.workspaceRecovery.add({ ...copy, createdAt: Date.now() - 15 * 86400000 });
  });
  await page.reload();
  await page.getByLabel('Local recovery copies', { exact: true }).waitFor();
  assert.equal((await state(page)).recoveries.length, 1);
  await page
    .getByLabel('Local recovery copies', { exact: true })
    .selectOption(String(conflict.recoveries[0].id));
  await page.getByRole('button', { name: 'Delete copy', exact: true }).click();
  await until(async () => (await state(page)).recoveries.length === 0, 'manual recovery deletion');
  assert.equal((await state(page)).visits[0].note, 'Commit whose acknowledgement was lost');
  // At most five copies are kept (trimmed when the trip opens) and all can be deleted at once.
  await page.evaluate(async () => {
    const { db } = window.workspaceTest;
    const tripId = localStorage.getItem('selectedTripId');
    const { basePlan: plan } = await db.workspaceSync.get(tripId);
    await db.workspaceRecovery.bulkAdd(
      Array.from({ length: 7 }, (_, i) => ({
        tripId,
        createdAt: Date.now() - (i + 1) * 60000,
        name: 'Older copy',
        plan,
      })),
    );
  });
  await page.reload();
  await page.getByLabel('Local recovery copies', { exact: true }).waitFor();
  assert.equal((await state(page)).recoveries.length, 5);
  await page.getByRole('button', { name: 'Delete all', exact: true }).click();
  await page.getByRole('button', { name: 'Delete 5 copies', exact: true }).click();
  await until(async () => (await state(page)).recoveries.length === 0, 'recovery copies deleted');

  await visitor.setViewportSize({ width: 390, height: 844 });
  await visitor.reload();
  await visitor.getByText('visitor view', { exact: true }).waitFor();
  assert.equal(
    await visitor.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    true,
  );
  await visitor.screenshot({
    path: 'output/playwright/workspace-visitor-mobile.png',
    fullPage: true,
  });
  // Revocation blocks the cloud, but must not hide an existing device copy.
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Public trip', exact: true }).uncheck();
  await page
    .getByRole('dialog', { name: 'Share your trip' })
    .getByText('Saved', { exact: true })
    .waitFor();
  await page.getByRole('button', { name: 'Remove workspace-editor@example.com' }).click();
  await page.getByRole('button', { name: 'Remove workspace-editor@example.com' }).waitFor({
    state: 'detached',
  });
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await visitor.reload();
  await visitor.getByRole('alert').waitFor();
  assert.equal(await visitor.getByText('visitor view', { exact: true }).count(), 0);
  await editor.goto(`${base}/trips`);
  await editor
    .locator('.trip-card')
    .filter({
      has: editor.getByRole('heading', { name: 'Oman test', exact: true }),
    })
    .getByRole('button', { name: 'Open trip', exact: true })
    .click();
  await editor.getByRole('textbox', { name: 'Stop name', exact: true }).waitFor();
  await chooseAlpha(editor);
  await openNotes(editor);
  await editor
    .getByRole('textbox', { name: 'Stop notes', exact: true })
    .fill('Kept after revocation');
  await until(
    async () => (await state(editor)).visits[0].note === 'Kept after revocation',
    'revoked device copy remains editable',
  );
  // Personal-location popups link directly to their imported checklists.
  const popupContext = await context();
  const popupPage = popupContext.pages()[0];
  await popupContext.route('https://api.mapbox.com/**', (route) =>
    route.fulfill({
      json: route.request().url().includes('/styles/')
        ? {
            version: 8,
            glyphs: 'mapbox://fonts/mapbox/{fontstack}/{range}.pbf',
            sources: {},
            layers: [
              { id: 'background', type: 'background', paint: { 'background-color': '#e5ece6' } },
            ],
          }
        : {},
    }),
  );
  await popupPage.goto(`${base}/trips`);
  await popupPage.evaluate(async () => {
    await window.workspaceHarnessReady;
    const { db } = window.workspaceTest;
    await db.trips.put({ id: 'popup', name: 'Personal location links', updatedAt: Date.now() });
    await db.ebd.put({
      tripId: 'popup',
      speciesList: [],
      locations: [
        {
          locality_id: 'Lpersonal',
          locality: 'Personal marsh',
          longitude: 0,
          latitude: 20,
          locality_hotspot: false,
          checklist_count: 0,
          checklist_count_complete: 0,
          checklist_count_incomplete: 7,
          species_checklist_counts: [],
        },
      ],
    });
    await db.checklists.put({
      tripId: 'popup',
      localityId: 'Lpersonal',
      checklist: Array.from({ length: 7 }, (_, i) => ({
        checklist_id: 'S' + (123 + i),
        date: '2026-11-' + String(15 - i).padStart(2, '0'),
        time: '06:30',
        all_species_reported: false,
      })),
    });
    localStorage.setItem('selectedTripId', 'popup');
  });
  await popupPage.goto(`${base}/workspace`);
  await popupPage.locator('#layers > summary').click();
  await popupPage.locator('#personal-locations').check();
  await popupPage.locator('#layers > summary').click();
  const canvas = await popupPage.locator('#map canvas').boundingBox();
  await until(async () => {
    await popupPage.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
    return (await popupPage.locator('.hover-popup .location-checklists a').count()) === 5;
  }, 'personal location hover checklists');
  const hoverSize = await popupPage.locator('.mapboxgl-popup-content').boundingBox();

  await until(async () => {
    if (await popupPage.locator('.pinned-popup a[href="https://ebird.org/checklist/S123"]').count())
      return true;
    await popupPage.mouse.click(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
    return false;
  }, 'personal location checklist links');
  assert.equal(await popupPage.locator('.pinned-popup .location-checklists a').count(), 5);
  assert.equal(
    await popupPage.locator('.pinned-popup .location-checklists a').first().innerText(),
    'S123',
  );
  assert.equal(await popupPage.getByTitle('7 incomplete checklists', { exact: true }).count(), 1);
  const pinnedSize = await popupPage.locator('.mapboxgl-popup-content').boundingBox();
  // Pinning keeps the width and only adds the Directions link below the same content.
  assert.equal(pinnedSize.width, hoverSize.width);
  assert.equal(await popupPage.locator('.pinned-popup .directions-link').isVisible(), true);
  assert.ok(pinnedSize.height >= hoverSize.height);
  await popupPage
    .locator('.mapboxgl-popup-content')
    .screenshot({ path: 'output/playwright/personal-location-popup.png' });
  assert.doesNotMatch(
    await popupPage.locator('.pinned-popup').innerText(),
    /Personal location|0 species|2026-/,
  );
  assert.equal(await popupPage.locator('.pinned-popup .location-dot.personal').count(), 1);
  assert.equal(
    await popupPage.locator('.pinned-popup a').last().getAttribute('href'),
    'https://ebird.org/checklist/S127',
  );
  assert.equal(
    await popupPage.getByRole('button', { name: 'Rename stop', exact: true }).count(),
    0,
  );
  await popupPage.evaluate(async () => {
    const { db } = window.workspaceTest;
    const ebd = await db.ebd.get('popup');
    ebd.locations[0].locality_hotspot = true;
    ebd.locations[0].locality = 'Camino a Laguna de Muyil';
    await db.comments.put({
      tripId: 'popup',
      entries: [
        {
          locality_id: 'Lpersonal',
          checklist_id: 'S123',
          date: '2026-11-15',
          checklist_comment: 'Birds by the boardwalk',
        },
      ],
    });

    ebd.locations[0].checklist_count = 114;
    ebd.locations[0].checklist_count_complete = 100;
    ebd.locations[0].checklist_count_incomplete = 14;
    ebd.locations[0].species_checklist_counts = Array.from({ length: 205 }, (_, i) => [
      'sp' + i,
      1,
    ]);
    await db.ebd.put(ebd);
  });
  await popupPage.reload();
  await until(async () => {
    await popupPage.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
    return (await popupPage.locator('.hover-popup .location-name').count()) === 1;
  }, 'hotspot name link');
  assert.equal(
    await popupPage.locator('.location-name').getAttribute('href'),
    'https://ebird.org/hotspot/Lpersonal',
  );
  assert.equal(await popupPage.locator('.location-checklists').count(), 0);
  assert.match(await popupPage.locator('.location-popup').innerText(), /205 species/);
  assert.match(await popupPage.locator('.location-popup').innerText(), /114 checklists/);
  await popupPage
    .locator('.mapboxgl-popup-content')
    .screenshot({ path: 'output/playwright/hotspot-popup.png' });
  assert.equal(
    await popupPage
      .locator('.hover-popup')
      .getByRole('button', { name: 'Download', exact: true })
      .count(),
    0,
  );
  await popupPage.mouse.click(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
  const hotspotDownload = popupPage.waitForEvent('download');
  await popupPage
    .locator('.pinned-popup')
    .getByRole('button', { name: 'Download', exact: true })
    .click();
  await popupPage
    .locator('.pinned-popup')
    .getByRole('button', { name: 'Download', exact: true })
    .locator('.bi-check-lg')
    .waitFor();
  const markdown = await readFile(await (await hotspotDownload).path(), 'utf8');
  assert.match(markdown, /Camino a Laguna de Muyil/);
  assert.match(markdown, /Birds by the boardwalk/);
  assert.match(markdown, /https:\/\/ebird.org\/checklist\/S123/);
  await popupPage.locator('.mapboxgl-popup-close-button').click();
  await popupPage.locator('#layers > summary').click();
  await popupPage.getByLabel('Highlight access features').check();
  await popupPage.locator('#basemap-satellite').click();
  assert.equal(await popupPage.locator('#basemap-satellite').getAttribute('aria-pressed'), 'true');
  assert.equal(await popupPage.getByLabel('Highlight access features').isChecked(), true);
  await popupPage.getByLabel('Highlight access features').uncheck();
  assert.equal(await popupPage.locator('#basemap-satellite').getAttribute('aria-pressed'), 'true');
  assert.equal(await popupPage.locator('#overlay-habitat').count(), 0);
  await popupPage.screenshot({ path: 'output/playwright/access-basemap-selector.png' });
  assert.deepEqual(errors, []);
  passed = true;
  console.log(
    'Workspace browser flow passed: migration, editor autosave, species view, offline edit/reload/reconnect, immutable dataset, visitor access, concurrent edit merge and live update, co-traveler conflict recovery, download and lost acknowledgements.',
  );
} catch (error) {
  console.error(error);
  throw error;
} finally {
  if (!passed) {
    await mkdir('output/playwright', { recursive: true });
    for (const [index, browser] of contexts.entries())
      await browser
        .pages()[0]
        ?.screenshot({ path: `output/playwright/transition-failure-${index}.png` })
        .catch(() => {});
  }
  await Promise.all(contexts.map((context) => context.close()));
  server.kill('SIGTERM');
}
