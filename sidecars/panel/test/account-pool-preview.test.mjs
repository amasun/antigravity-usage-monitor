import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { BACKEND_MODULE_FILES, backendHarness } from './backend-harness.mjs';

const NOW = Date.UTC(2026, 11, 1, 12);
const HOST = 'host@example.com';
const BACKUP = 'backup@example.com';
const sourceText = BACKEND_MODULE_FILES.map((file) =>
  readFileSync(new URL(file, import.meta.url), 'utf8')
).join('\n') + `
  dispatchBridgeApiRequest.setupAccounts = (mocks) => {
    const originalAction = handleAccountCredentialAction;
    handleAccountCredentialAction = (data) => {
      if (data.action === 'switch') return mocks.switchAccount(data);
      return originalAction(data, { store: mocks.store });
    };
    resolveGoogleCredential = mocks.oauth;
    retrieveCredentialQuota = mocks.liveQuota;
    triggerDesktopHostRelaunch = mocks.relaunch;
    return recordAccountQuotaSnapshot;
  };
`;

function snapshot(remainingPct, weeklyRemainingPct, extra = {}) {
  return {
    fetchedAt: NOW - 60_000,
    pools: [{ poolKey: 'Gemini', remainingPct, weeklyRemainingPct, ...extra }],
  };
}

function setup(t, { knownHost = true, threshold = 0 } = {}) {
  const settings = {
    developerModeEnabled: true,
    riskyFeaturesEnabled: true,
    riskyAccountEnabled: true,
    accountSwitchRiskAccepted: true,
    accountAutoSwitchThreshold: threshold,
  };
  const vault = {
    accounts: [HOST, BACKUP],
    selectedEmail: BACKUP,
    quotas: { [BACKUP]: snapshot(85, 40) },
  };
  const mocks = {
    store: t.mock.fn(() => vault),
    oauth: t.mock.fn(),
    liveQuota: t.mock.fn(),
    switchAccount: t.mock.fn(),
    relaunch: t.mock.fn(),
  };
  const api = backendHarness({ sourceText, settings, clock: () => NOW });
  const record = api.dispatchBridgeApiRequest.setupAccounts(mocks);
  if (knownHost) record(HOST, snapshot(100, 100).pools, NOW, { isActiveHost: true });

  t.after(() => {
    assert.equal(mocks.oauth.mock.callCount(), 0, 'no OAuth refresh');
    assert.equal(mocks.liveQuota.mock.callCount(), 0, 'no live quota request');
    assert.equal(mocks.switchAccount.mock.callCount(), 0, 'no account switch');
    assert.equal(mocks.relaunch.mock.callCount(), 0, 'no host relaunch');
    for (const call of mocks.store.mock.calls) {
      assert.equal(call.arguments[0].action, 'list', 'no credential reads, writes or scheduleSwitch');
    }
    assert.deepEqual(api.state.saves, []);
  });

  async function preview(data = { poolKey: 'Gemini' }, status = 200, opts = {}) {
    const response = await api.dispatchBridgeApiRequest(
      '/api/accounts/update', 'POST', { action: 'preview_pool', ...data }, opts
    );
    assert.equal(response.status, status);
    assert.equal(response.contentType, 'application/json');
    assert.equal(response.headers['Cache-Control'], 'no-store');
    return JSON.parse(response.body);
  }
  return { api, preview, record, settings, store: mocks.store, vault };
}

test('preview_pool excludes the recorded host and ranks merged backups by both windows', async (t) => {
  const { preview, record, store, vault } = setup(t, { threshold: 98 });
  vault.accounts = [HOST, 'weekly@example.com', 'inferred@example.com', BACKUP];
  vault.quotas['weekly@example.com'] = snapshot(99, 50);
  vault.quotas['inferred@example.com'] = snapshot(0, 66, { resetTime: NOW - 1 });
  record(BACKUP, snapshot(85, 65).pools, NOW - 1000);
  record('not-saved@example.com', snapshot(100, 100).pools, NOW);

  const result = await preview({ poolKey: ' Gemini ', activeEmail: BACKUP });
  assert.equal(store.mock.callCount(), 1);
  assert.deepEqual(result, {
    ok: true, snapshotOnly: true, poolKey: 'Gemini', threshold: 98, excludedEmail: HOST,
    candidate: {
      email: BACKUP,
      usableRemainingPct: 65,
      effective5hRemainingPct: 85,
      effectiveWeeklyRemainingPct: 65,
      inferredReset: false,
      fetchedAt: NOW - 1000,
    },
  });
});

test('preview_pool infers elapsed resets and exposes only public candidate fields', async (t) => {
  const { preview, vault } = setup(t);
  vault.quotas[BACKUP] = snapshot(0, 30, {
    resetTime: NOW - 1,
    weeklyResetTime: NOW + 1,
    refresh_token: 'private',
  });
  vault.quotas[BACKUP].credential = 'private';
  assert.deepEqual(await preview(), {
    ok: true, snapshotOnly: true, poolKey: 'Gemini', threshold: 95, excludedEmail: HOST,
    candidate: {
      email: BACKUP,
      usableRemainingPct: 30,
      effective5hRemainingPct: 100,
      effectiveWeeklyRemainingPct: 30,
      inferredReset: true,
      fetchedAt: NOW - 60_000,
    },
  });
  vault.quotas[BACKUP] = snapshot(60, 0, { weeklyResetTime: new Date(NOW - 1).toISOString() });
  const { candidate } = await preview();
  assert.equal(candidate.inferredReset, true);
  assert.equal(candidate.effectiveWeeklyRemainingPct, 100);
  assert.equal(candidate.usableRemainingPct, 60);
});

test('preview_pool reports missing pools and applies the threshold to each window', async (t) => {
  const { preview, settings, vault } = setup(t, { threshold: 98 });
  const none = {
    ok: true, snapshotOnly: true, poolKey: 'Gemini', threshold: 95, excludedEmail: HOST,
    candidate: null, reason: 'no_eligible_candidate',
  };
  assert.deepEqual(await preview({ poolKey: 'Carbon' }), { ...none, poolKey: 'Carbon', threshold: 98 });
  for (const quota of [snapshot(90, 5), snapshot(5, 90)]) {
    vault.quotas[BACKUP] = quota;
    assert.deepEqual(await preview({ poolKey: 'Gemini', threshold: 95 }), none);
    assert.equal((await preview()).candidate.email, BACKUP);
  }
  settings.accountAutoSwitchThreshold = 95;
  assert.deepEqual(await preview(), none);
  for (const threshold of [98, '98%']) {
    assert.equal((await preview({ poolKey: 'Gemini', threshold })).candidate.email, BACKUP);
  }
});

test('preview_pool never guesses the host from a selection, request or backup snapshot', async (t) => {
  const { preview, record } = setup(t, { knownHost: false, threshold: 80 });
  record(HOST, snapshot(90, 90).pools, NOW, { isActiveHost: false });
  assert.deepEqual(await preview({ poolKey: 'Gemini', activeEmail: HOST }), {
    ok: true, snapshotOnly: true, poolKey: 'Gemini', threshold: 95,
    candidate: null, reason: 'host_account_unknown',
  });
});

test('preview_pool rejects invalid inputs before listing accounts', async (t) => {
  const { preview, store } = setup(t);
  for (const data of [{}, { poolKey: '  ' }, { poolKey: 1 }, { poolKey: ['Gemini'] }]) {
    assert.deepEqual(await preview(data, 400), { ok: false, error: 'invalid_pool_key' });
  }
  for (const threshold of [0, 94, 96, 99, null, false, '', 'off', 'bad', [95], {}]) {
    assert.deepEqual(await preview({ poolKey: 'Gemini', threshold }, 400), {
      ok: false, error: 'invalid_threshold',
    });
  }
  assert.equal(store.mock.callCount(), 0);
});

test('preview_pool withholds candidates for locked vaults and pending switches', async (t) => {
  const { preview, vault } = setup(t);
  vault.security = { enabled: true, salt: 'private' };
  assert.deepEqual(await preview(), { ok: false, error: 'vaultLocked', reason: 'vault_locked' });
  delete vault.security;
  for (const state of ['starting', 'written']) {
    vault.switchState = { state, updatedAt: NOW, email: BACKUP };
    assert.deepEqual(await preview(), { ok: false, error: 'busy', reason: 'switch_already_pending' });
  }
  vault.switchState.state = 'failed';
  assert.equal((await preview()).candidate.email, BACKUP);
  vault.error = 'storeFailed';
  assert.deepEqual(await preview(), { ok: false, error: 'storeFailed' });
});

test('preview_pool respects each risk gate and rejects remote endpoints before vault access', async (t) => {
  const { api, preview, settings, store } = setup(t);
  for (const gate of [
    'developerModeEnabled', 'riskyFeaturesEnabled', 'riskyAccountEnabled', 'accountSwitchRiskAccepted',
  ]) {
    settings[gate] = false;
    const result = await preview();
    assert.equal(result.error, 'riskNotAccepted', gate);
    assert.equal(typeof result.actionNonce, 'string');
    settings[gate] = true;
  }
  const remote = api.registerRemoteEndpoint({ id: 'remote:pool-preview' });
  const unsupported = { supported: false, accounts: [], error: 'unsupported' };
  assert.deepEqual(await preview({ poolKey: 'Gemini', endpointId: remote.id }), unsupported);
  const spoofed = await preview({ poolKey: 'Gemini', endpointId: 'local' }, 200, { endpointId: remote.id });
  assert.deepEqual(spoofed, unsupported);
  assert.equal(store.mock.callCount(), 0);
});

test('preview_pool leaves the existing list response and quota history intact', async (t) => {
  const { api, preview } = setup(t);
  async function list() {
    const response = await api.dispatchBridgeApiRequest(
      '/api/accounts/update', 'POST', { action: 'list' }
    );
    const { actionNonce, ...result } = JSON.parse(response.body);
    assert.equal(typeof actionNonce, 'string');
    return result;
  }
  const before = await list();
  assert.deepEqual(before.accounts, [HOST, BACKUP]);
  assert.ok(before.quotaHistory[HOST]);
  await preview();
  assert.deepEqual(await list(), before);
});
