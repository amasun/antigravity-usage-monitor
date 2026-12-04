import test from 'node:test';
import assert from 'node:assert/strict';
import { backendHarness } from './backend-harness.mjs';

test('consumption accountFilter isolates totals, models, monthlySeries, and consumption scopes per OAuth account without altering Live Overview presets', async () => {
  const nowMs = Date.now();
  const makeStep = (inTok, outTok, offsetMs, model = 'MODEL_PLACEHOLDER_M318') => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex: 1 },
      createdAt: new Date(nowMs - offsetMs).toISOString(),
      completedAt: new Date(nowMs - offsetMs + 1000).toISOString(),
      modelUsage: {
        model,
        inputTokens: String(inTok),
        cacheReadTokens: '0',
        outputTokens: String(outTok),
      },
    },
  });

  const h = backendHarness({
    userStatus: null,
    summaries: {
      'conv-legacy': {
        stepCount: 1,
        lastModifiedTime: new Date(nowMs - 30_000).toISOString(),
        status: 'IDLE',
      },
    },
    trajectories: {
      'conv-legacy': { trajectory: { steps: [makeStep(4_000, 1_000, 30_000)] } },
    },
  });

  const fetchTel = async (query) => {
    const res = await h.executeTelemetryAction(query);
    return JSON.parse(res.body);
  };

  // Seed legacy unattributed step (5,000 tokens), then Alice (12,000 tokens), then Bob (35,000 tokens)
  await fetchTel({ range: 'all' });

  h.state.userStatus = { email: 'alice@example.com', userTier: { name: 'Google AI Ultra' } };
  h.state.summaries['conv-alice'] = {
    stepCount: 1,
    lastModifiedTime: new Date(nowMs - 20_000).toISOString(),
    status: 'IDLE',
  };
  h.state.trajectories['conv-alice'] = {
    trajectory: { steps: [makeStep(10_000, 2_000, 20_000)] },
  };
  await fetchTel({ range: 'all' });

  h.state.userStatus = { email: 'bob@example.com', userTier: { name: 'Google AI Ultra' } };
  h.state.summaries['conv-bob'] = {
    stepCount: 1,
    lastModifiedTime: new Date(nowMs - 10_000).toISOString(),
    status: 'IDLE',
  };
  h.state.trajectories['conv-bob'] = {
    trajectory: { steps: [makeStep(30_000, 5_000, 10_000)] },
  };
  await fetchTel({ range: 'all' });

  // Switch active user back to Alice so 'current' = alice@example.com
  h.state.userStatus = { email: 'alice@example.com', userTier: { name: 'Google AI Ultra' } };

  // 1. Default 'all' sums all 3 accounts and exposes availableAccounts + hasUnattributedAccounts
  const pAll = await fetchTel({ range: 'all', accountFilter: 'all' });
  assert.equal(pAll.consumption.accountFilter, 'all');
  assert.deepEqual(pAll.consumption.availableAccounts, ['alice@example.com', 'bob@example.com']);
  assert.equal(pAll.consumption.hasUnattributedAccounts, true);
  assert.equal(pAll.consumption.account.calls, 3);
  assert.equal(pAll.consumption.account.totalTokens, 52_000);

  // 2. 'current' filters consumption to Alice (12k) while Live Overview today preset stays unfiltered (52k)
  const pCurrent = await fetchTel({ range: 'all', accountFilter: 'current' });
  assert.equal(pCurrent.consumption.accountFilter, 'current');
  assert.equal(pCurrent.consumption.account.calls, 1);
  assert.equal(pCurrent.consumption.account.totalTokens, 12_000);
  assert.equal(pCurrent.consumption.presets.today.account.calls, 3);
  assert.equal(pCurrent.consumption.presets.today.account.totalTokens, 52_000);
  const curMonthIdx = new Date(nowMs).getMonth();
  assert.equal(pCurrent.consumption.monthlySeries[curMonthIdx].calls, 1);
  assert.equal(pCurrent.consumption.monthlySeries[curMonthIdx].totalTokens, 12_000);

  // 3. Fast scope='consumption' and scope='consumption-presets' for specific email 'bob@example.com'
  const fastBob = await fetchTel({
    scope: 'consumption',
    range: 'today',
    accountFilter: 'bob@example.com',
  });
  assert.equal(fastBob.scope, 'consumption');
  assert.equal(fastBob.consumption.accountFilter, 'bob@example.com');
  assert.equal(fastBob.consumption.account.calls, 1);
  assert.equal(fastBob.consumption.account.totalTokens, 35_000);
  assert.equal(fastBob.consumption.monthlySeries[curMonthIdx].totalTokens, 35_000);

  const presetsBob = await fetchTel({
    scope: 'consumption-presets',
    accountFilter: 'bob@example.com',
  });
  assert.equal(presetsBob.scope, 'consumption-presets');
  assert.equal(presetsBob.accountFilter, 'bob@example.com');
  assert.equal(presetsBob.ranges.today.account.totalTokens, 35_000);
  assert.equal(presetsBob.ranges.cycle.account.totalTokens, 35_000);
  assert.equal(presetsBob.ranges.all.account.calls, 1);

  const cycleBobFull = await fetchTel({ range: 'cycle', accountFilter: 'bob@example.com' });
  assert.equal(cycleBobFull.consumption.account.calls, 1);
  assert.equal(cycleBobFull.consumption.account.totalTokens, 35_000);

  const cycleBobFast = await fetchTel({
    scope: 'consumption',
    range: 'cycle',
    accountFilter: 'bob@example.com',
  });
  assert.equal(cycleBobFast.consumption.account.calls, 1);
  assert.equal(cycleBobFast.consumption.account.totalTokens, 35_000);

  // 4. '__unattributed__' isolates legacy unattributed steps
  const fastUnattr = await fetchTel({
    scope: 'consumption',
    range: 'all',
    accountFilter: '__unattributed__',
  });
  assert.equal(fastUnattr.consumption.account.calls, 1);
  assert.equal(fastUnattr.consumption.account.totalTokens, 5_000);
});

test('quotas.accountSnapshots records per-account quota snapshots across account switches', async () => {
  const nowMs = Date.now();
  const reset5hIso = new Date(nowMs + 3 * 3600_000).toISOString();
  const resetWkIso = new Date(nowMs + 5 * 24 * 3600_000).toISOString();
  const makeQuota = (rem5h, remWk) => ({
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-5h', window: '5h', remainingFraction: rem5h, resetTime: reset5hIso },
          { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: remWk, resetTime: resetWkIso },
        ],
      },
    ],
  });

  const h = backendHarness({
    userStatus: { email: 'alice@example.com', userTier: { name: 'Google AI Ultra' } },
    quotaSummary: makeQuota(0.8, 0.9),
  });

  const pAlice = JSON.parse((await h.executeTelemetryAction({ range: 'today' })).body);
  assert.equal(pAlice.quotas.accountSnapshots.length, 1);
  assert.equal(pAlice.quotas.accountSnapshots[0].email, 'alice@example.com');
  assert.equal(pAlice.quotas.accountSnapshots[0].pools[0].remainingPct, 80);

  h.state.userStatus = { email: 'bob@example.com', userTier: { name: 'Google AI Pro' } };
  h.state.quotaSummary = makeQuota(0.45, 0.7);
  const pBob = JSON.parse((await h.executeTelemetryAction({ range: 'today' })).body);
  assert.equal(pBob.quotas.accountSnapshots.length, 2);
  assert.equal(pBob.quotas.accountSnapshots[0].email, 'bob@example.com');
  assert.equal(pBob.quotas.accountSnapshots[0].pools[0].remainingPct, 45);
  assert.equal(pBob.quotas.accountSnapshots[1].email, 'alice@example.com');
  assert.equal(pBob.quotas.accountSnapshots[1].pools[0].remainingPct, 80);
  assert.equal(pBob.quotas.accountSnapshots[1].tierName, 'Google AI Ultra');
});

test('buildAccountFilterOptions deduplicates current account and includes email in current option label', async () => {
  const { buildAccountFilterOptions } = await import('../src/views/ConsumptionView.js');
  const { setI18nLanguage } = await import('../src/i18n/index.js');

  setI18nLanguage('zh-CN');
  const opts = buildAccountFilterOptions({
    availableAccounts: ['alice@example.com', 'bob@example.com'],
    hasUnattributedAccounts: true,
    currentAccountEmail: 'Alice@Example.com',
    selectedAccountFilter: 'current',
  });
  assert.deepEqual(
    opts.map((o) => o.value),
    ['all', 'current', 'bob@example.com', '__unattributed__']
  );
  const currentOpt = opts.find((o) => o.value === 'current');
  assert.ok(currentOpt.label.includes('Alice@Example.com'));
  assert.ok(currentOpt.label.includes('当前'));
});
