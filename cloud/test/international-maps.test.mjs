import assert from 'node:assert/strict';
import test from 'node:test';
import '../../assets/offline-catalog.js';
import '../../assets/voice-guidance.js';
import { publicationPlan } from '../../tools/offline-maps/prepare-map-publication.mjs';

const { availablePackages, packageBytes, group, alongRoute, mapUnits } = globalThis.routeWeatherMapCatalog;
const file = { url: 'https://maps.example/maps/E30_N30.rd5', sha256: 'a'.repeat(64), sizeBytes: 130_000_000 };
const canada = { id: 'canada', region: 'north-america/usa/canada', files: [file] };
const india = { id: 'in-north-east', area: 'Asia', country: 'India', countryCode: 'IN', name: 'North-Eastern Zone',
  files: [file], bbox: [89, 23, 97, 30] };
const israel = { id: 'il-ps', area: 'Middle East', country: 'Israel and Palestine',
  countryCodes: ['IL', 'PS'], name: 'Israel and Palestine', files: [file], bbox: [34, 29, 36, 34] };

test('library reads geography from the catalog and accepts old North America package IDs', () => {
  const items = availablePackages({ packages: [canada, india, israel, { ...india, id: 'future', available: false }] });
  assert.deepEqual(items.map(pkg => pkg.id), ['canada', 'in-north-east', 'il-ps']);
  const [northAmerica, asia, middleEast] = group(items, '');
  assert.equal(northAmerica.children.get('Canada').packages[0], canada);
  assert.equal(asia.children.get('India').flag, '🇮🇳');
  assert.equal(middleEast.children.get('Israel and Palestine').flag, '🇮🇱 🇵🇸');
  assert.equal(group(items, 'india eastern')[0].children.get('India').packages[0], india);
  assert.equal(packageBytes(india), file.sizeBytes);
});

test('planned route matches crossing segments without suggesting installed maps', () => {
  const route = [[32, 31], [37, 31]];
  assert.deepEqual(alongRoute([india, israel], new Map(), route), [israel]);
  assert.deepEqual(alongRoute([india, israel], new Map([[israel.id, israel]]), route), []);
  const dateLine = { ...india, bbox: [178, -20, -178, -10] };
  assert.deepEqual(alongRoute([dateLine], new Map(), [[177, -15], [-177, -15]]), [dateLine]);
});

test('package coverage overrides device units and metric turns use meters', () => {
  assert.equal(mapUnits([{ ...india, units: 'metric' }], [91.9, 25.6], 'en-US'), 'metric');
  assert.equal(mapUnits([], null, 'en-GB'), 'imperial');
  const tracker = globalThis.routeVoice.createTracker([{ offset: 150, text: 'Turn left.' }]);
  assert.equal(tracker.update({ distance: 0, offRouteMeters: 0, accuracy: 10, speed: 10,
    time: 1000, units: 'metric' }).text, 'In about 150 meters, Turn left.');
});

test('publication retains legacy packages, counts shared objects once, and blocks exceeding the account cap', () => {
  const candidate = { releaseVersion: 'pilot', packages: [india, israel] };
  const live = { schemaVersion: 1, minEngineVersion: '0.33', packages: [canada] };
  const inventory = { accountBytes: 7_000_000_000, catalogBytes: 1000, objects: {}, monthlyClassA: 1000, monthlyClassB: 10_000 };
  const { report, encoded } = publicationPlan(candidate, live, inventory, undefined, 30);
  assert.equal(report.uniqueFiles, 1);
  assert.equal(report.peakBytes, 7_130_000_000 + report.catalogBytes);
  assert.equal(report.classA, 7);
  assert.equal(report.classB, 61);
  assert.equal(report.costUsd, 0);
  assert.deepEqual(JSON.parse(encoded).packages.map(pkg => pkg.id), [canada.id, india.id, israel.id]);
  assert.throws(() => publicationPlan(candidate, live, { ...inventory, accountBytes: 8_950_000_000 }), /exceeds/);
  assert.throws(() => publicationPlan(candidate, live, { ...inventory, monthlyClassB: 9_999_999 }, undefined, 30), /cost/);
  assert.throws(() => publicationPlan({ packages: [canada] }, live, inventory), /already exists/);
});
