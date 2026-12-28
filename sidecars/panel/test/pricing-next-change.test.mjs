import test from 'node:test';
import assert from 'node:assert/strict';
import { resolvePricingAt } from '../backend/pricing/model-pricing.mjs';
import { backendHarness } from './backend-harness.mjs';

const JAN = '2027-01-01T00:00:00Z';
const FEB = '2027-02-01T00:00:00Z';
const MAR = '2027-03-01T00:00:00Z';
const base = { input: 1, cache: 0.1, output: 5 };
const promo = { input: 0.5, cache: 0.05, output: 2.5 };
const model = { ...base, short: 'fixture', family: 'Gemini' };

function ratesAt(entry, ms) {
  const { input, cache, output } = resolvePricingAt(entry, ms);
  return [input, cache, output];
}

function checkChange(h, at, expectedGroups) {
  const change = structuredClone(h.getCloudStatus().nextPricingChange);
  const ms = Date.parse(at);
  assert.equal(change?.effectiveAt, new Date(ms).toISOString());
  assert.equal(change.affectedCount, expectedGroups.flat().length);
  assert.deepEqual(change.groups.map(group => group.modelKeys), expectedGroups);
  for (const { modelKeys, before, after } of change.groups) {
    assert.notDeepEqual(before, after);
    for (const key of modelKeys) {
      const { pricing } = h.resolveModelInfo(key);
      assert.deepEqual(before, ratesAt(pricing, ms - 1), key);
      assert.deepEqual(after, ratesAt(pricing, ms), key);
    }
  }
  return change;
}

test('bundled update-status groups the 13 Flash changes and clears the notice at Jan 1', async () => {
  let now = Date.parse(JAN) - 1;
  const h = backendHarness({ clock: () => now });
  const change = checkChange(h, JAN, [[
    'gemini-3.6-flash', 'gemini-3.6-flash-high', 'gemini-3.6-flash-medium',
    'gemini-3.7-flash', 'gemini-3.7-flash-high', 'gemini-3.7-flash-medium',
    'gemini-3.7-flash-safety-le', 'gemini-3.7-flash-tiered',
    'gemini-3.8-flash', 'gemini-3.8-flash-high', 'gemini-3.8-flash-medium',
    'gemini-3.8-flash-n', 'gemini-3.8-flash-tiered',
  ]]);
  assert.deepEqual(change.groups[0].before, [0.75, 0.075, 3.75]);
  assert.deepEqual(change.groups[0].after, [1.5, 0.15, 7.5]);
  const result = await h.executeTelemetryAction({ scope: 'update-status' });
  assert.deepEqual(JSON.parse(result.body).cloudStatus.nextPricingChange, change);
  now = Date.parse(JAN);
  assert.equal(h.getCloudStatus().nextPricingChange, null);
  now = Date.parse(FEB);
  assert.equal(h.getCloudStatus().nextPricingChange, null);
});

test('identical adjacent phases are skipped and both rate triples determine each group', () => {
  const adjacent = {
    ...model,
    phases: [{ until: JAN, ...promo }, { from: JAN, until: FEB, ...promo }],
  };
  const h = backendHarness({
    clock: () => Date.parse(JAN) - 1,
    localCatalog: { pricing: {
      z: adjacent,
      b: { ...model, phases: [{ until: FEB, ...promo, cache: 0 }] },
      c: { ...model, output: 6, phases: [{ until: FEB, ...promo }] },
      a: adjacent,
      flat: model,
    } },
  });
  checkChange(h, FEB, [['a', 'z'], ['b'], ['c']]);
});

test('an until boundary restores base rates in a gap before the next phase starts', () => {
  let now = Date.parse(JAN) - 1;
  const h = backendHarness({
    clock: () => now,
    localCatalog: { pricing: {
      gap: { ...model, phases: [{ until: JAN, ...promo }, { from: FEB, ...base, cache: 0 }] },
    } },
  });
  const end = checkChange(h, JAN, [['gap']]);
  assert.deepEqual(end.groups[0].after, [1, 0.1, 5]);
  now = Date.parse(JAN);
  const start = checkChange(h, FEB, [['gap']]);
  assert.deepEqual(start.groups[0].before, end.groups[0].after);
  assert.deepEqual(start.groups[0].after, [1, 0, 5]);
});

test('overlapping phases use the first match in catalog order and reveal the next match on expiry', () => {
  let now = Date.parse(JAN);
  const h = backendHarness({
    clock: () => now,
    localCatalog: { pricing: {
      overlap: { ...model, phases: [
        { from: FEB, until: MAR, ...promo },
        { from: JAN, ...base, input: 2 },
        { from: FEB, ...base, input: 3 },
      ] },
    } },
  });
  checkChange(h, FEB, [['overlap']]);
  now = Date.parse(FEB);
  checkChange(h, MAR, [['overlap']]);
});

test('image pricing is inherited across layers and phases without triggering image-only notices', () => {
  const h = backendHarness({
    clock: () => Date.parse(JAN) - 1,
    localCatalog: { pricing: { image: { ...model, imageOutput: 60 } } },
    remoteCatalog: { pricing: {
      image: { ...model, phases: [
        { from: JAN, until: FEB, ...base, imageOutput: 90 },
        { from: FEB, ...promo },
      ] },
    } },
  });
  checkChange(h, FEB, [['image']]);
  const { pricing } = h.resolveModelInfo('image');
  assert.equal(pricing.imageOutput, 60);
  assert.equal(resolvePricingAt(pricing, Date.parse(FEB) - 1).imageOutput, 90);
  assert.equal(resolvePricingAt(pricing, Date.parse(FEB)).imageOutput, 60);
});

test('polls reuse the notice until a sync, reload or phase transition invalidates it', async () => {
  let now = Date.parse(JAN) - 1000;
  const h = backendHarness({
    clock: () => now,
    localCatalog: { pricing: { item: { ...model, phases: [{ from: JAN, ...promo }] } } },
    remoteFetch: async () => ({
      ok: true,
      json: async () => ({
        pricing: { item: { ...model, phases: [{ from: JAN, until: FEB, ...base, output: 7 }] } },
        placeholders: { ITEM: { modelId: 'item', label: 'Item' } },
      }),
    }),
  });
  const initial = h.getCloudStatus();
  now++;
  assert.equal(h.getCloudStatus().nextPricingChange, initial.nextPricingChange);
  const synced = await h.syncCloudCatalog({ force: true });
  assert.equal(synced.lastSyncError, null);
  assert.equal(synced.modelCount, 1);
  assert.equal(synced.placeholderCount, 1);
  assert.notEqual(synced.nextPricingChange, initial.nextPricingChange);
  assert.deepEqual(checkChange(h, JAN, [['item']]).groups[0].after, [1, 0.1, 7]);
  now = Date.parse(JAN);
  checkChange(h, FEB, [['item']]);
  h.state.remoteCatalog = null;
  h.rebuildActiveCatalog();
  assert.equal(h.getCloudStatus().placeholderCount, 0);
  assert.equal(h.getCloudStatus().nextPricingChange, null);
  now--;
  assert.deepEqual(checkChange(h, JAN, [['item']]), structuredClone(initial.nextPricingChange));
});
