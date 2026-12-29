import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockDom } from './mock-dom.mjs';

test('buildCompactionBoundaryMap isolates interleaved agents, skips failed/reverted steps, handles back-to-back and cross-turn compactions, and caches by reference', async () => {
  const {
    buildCompactionBoundaryMap,
    formatCompactionBoundariesTooltip,
  } = await import('../src/features/steps/StepTurnRollupList.js');
  const { setI18nLanguage } = await import('../src/i18n/index.js');
  setI18nLanguage('zh-CN');

  const allSteps = [
    // Main agent pre-compaction request (#83)
    { stepIndex: 83, agentId: 'main', inputTokens: 8420, cacheReadTokens: 190000 },
    // Interleaved subagent step between #83 and #84 MUST NOT pollute main agent's boundary
    { stepIndex: 83.5, agentId: 'sub-1', isSubagent: true, inputTokens: 1000, cacheReadTokens: 2000 },
    // Compaction step (#84) on main
    { stepIndex: 84, agentId: 'main', isCompactionStep: true, inputTokens: 0, cacheReadTokens: 0 },
    // Failed attempt & reverted step right after compaction MUST be skipped
    { stepIndex: 84.2, agentId: 'main', isFailedAttemptStep: true, inputTokens: 99999, cacheReadTokens: 0 },
    { stepIndex: 84.5, agentId: 'main', isReverted: true, inputTokens: 88888, cacheReadTokens: 0 },
    // Post-compaction request (#85) in next turn (cross-turn boundary!)
    { stepIndex: 85, agentId: 'main', inputTokens: 2310, cacheReadTokens: 40000 },
    // Back-to-back compactions (#90, #91) with no follow-up request yet
    { stepIndex: 90, agentId: 'main', isCompactionStep: true },
    { stepIndex: 91, agentId: 'main', isCompactionStep: true },
  ];

  const map1 = buildCompactionBoundaryMap(allSteps);
  const map2 = buildCompactionBoundaryMap(allSteps);
  assert.equal(map1, map2, 'boundary index caches by step array reference');

  const rec84 = map1.get('main:84');
  assert.deepEqual(rec84, {
    stepIndex: 84,
    agentKey: 'main',
    before: { stepIndex: 83, promptTokens: 198420 },
    after: { stepIndex: 85, promptTokens: 42310 },
    deltaTokens: -156110,
    deltaPct: -78.7,
  });

  // Back-to-back compactions with no subsequent valid request leave `after` and delta null
  const rec90 = map1.get('main:90');
  const rec91 = map1.get('main:91');
  assert.equal(rec90.before.stepIndex, 85);
  assert.equal(rec90.after, null);
  assert.equal(rec90.deltaTokens, null);
  assert.equal(rec91.before.stepIndex, 85);
  assert.equal(rec91.after, null);

  const tip = formatCompactionBoundariesTooltip(
    {
      compactionCount: 2,
      steps: [
        { stepIndex: 84, agentId: 'main', isCompactionStep: true },
        { stepIndex: 90, agentId: 'main', isCompactionStep: true },
      ],
    },
    map1
  );
  assert.ok(tip.includes('#84 压缩'));
  assert.ok(tip.includes('#83 → #85'));
  assert.ok(tip.includes('198,420 → 42,310 tokens'));
  assert.ok(tip.includes('Δ -156,110 (-78.7%)'));
  assert.ok(tip.includes('#90 压缩'));
  assert.ok(tip.includes('#85 → —'));
  assert.ok(tip.includes('42,310 → —'));
});

test('StepTurnRollupList renders compaction boundary tooltip alongside net turn delta and refreshes cache when a follow-up step arrives', async () => {
  const { document } = createMockDom();
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  globalThis.document = document;
  globalThis.window = {
    location: { origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/' },
    addEventListener() {},
    removeEventListener() {},
  };

  let setI18nLanguage;
  try {
    const [{ createStepTurnRollupList }, i18nMod] = await Promise.all([
      import('../src/features/steps/StepTurnRollupList.js'),
      import('../src/i18n/index.js'),
    ]);
    setI18nLanguage = i18nMod.setI18nLanguage;
    setI18nLanguage('zh-CN');

    const turn = {
      turnId: 'turn-1',
      turnNumber: 1,
      isOrphan: false,
      isReverted: false,
      isLatest: true,
      promptText: 'Refactor module',
      promptRaw: 'Refactor module',
      stepCount: 2,
      startTimeMs: 1_798_000_000_000,
      wallClockSec: 12,
      startContextTokens: 185000,
      endContextTokens: 162000,
      contextDeltaTokens: -23000,
      avgCacheHitPct: 95,
      totalPromptTokens: 200000,
      totalCostUsd: 0.12,
      unpricedStepCount: 0,
      hasUnpricedSteps: false,
      allStepsUnpriced: false,
      compactionCount: 1,
      anomalyCount: 0,
      maxAnomalySeverity: 0,
      modelsUsed: ['gemini-4-neon'],
      steps: [
        { stepIndex: 83, agentId: 'main', inputTokens: 8420, cacheReadTokens: 190000 },
        { stepIndex: 84, agentId: 'main', isCompactionStep: true },
      ],
    };

    const list = createStepTurnRollupList({});
    // 1. Before follow-up step #85 arrives -> shows `#83 → —`
    const stepsBefore = [...turn.steps];
    list.render([turn], {
      cascadeId: 'cid-1',
      locale: 'zh-CN',
      tableOpts: { allConversationSteps: stepsBefore },
    });
    const ctxEl1 = list.el.querySelector('td.step-turn-col-ctx');
    assert.ok(ctxEl1, 'context cell rendered');
    const title1 = ctxEl1.getAttribute('title') || '';
    assert.ok(title1.includes('#84'));
    assert.ok(title1.includes('#83 → —'));

    // 2. Same turn object reference, but new post-compaction step #85 arrives in allConversationSteps -> cache refreshes!
    const stepsAfter = [
      ...stepsBefore,
      { stepIndex: 85, agentId: 'main', inputTokens: 2310, cacheReadTokens: 40000 },
    ];
    list.render([turn], {
      cascadeId: 'cid-1',
      locale: 'zh-CN',
      tableOpts: { allConversationSteps: stepsAfter },
    });
    const title2 = list.el.querySelector('td.step-turn-col-ctx').getAttribute('title') || '';
    assert.ok(title2.includes('#83 → #85'));
    assert.ok(title2.includes('198,420 → 42,310 tokens'));
    assert.ok(title2.includes('Δ -156,110 (-78.7%)'));

    list.destroy();
  } finally {
    globalThis.document = origDocument;
    globalThis.window = origWindow;
    setI18nLanguage?.('zh-CN');
  }
});
