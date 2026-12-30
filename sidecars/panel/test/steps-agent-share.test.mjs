import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildStepsXlsx,
  summarizeStepsByAgent,
} from '../src/reports/stepsReport.js';

function parseZipStoreEntries(bytes) {
  assert.equal(bytes instanceof Uint8Array, true);
  assert.equal(bytes[0], 0x50);
  assert.equal(bytes[1], 0x4b);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = new Map();
  let pos = 0;
  while (pos + 30 <= bytes.length) {
    const sig = view.getUint32(pos, true);
    if (sig !== 0x04034b50) break;
    const compSize = view.getUint32(pos + 18, true);
    const nameLen = view.getUint16(pos + 26, true);
    const extraLen = view.getUint16(pos + 28, true);
    const nameStart = pos + 30;
    const name = Buffer.from(bytes.subarray(nameStart, nameStart + nameLen)).toString('utf8');
    const dataStart = nameStart + nameLen + extraLen;
    entries.set(name, Buffer.from(bytes.subarray(dataStart, dataStart + compSize)).toString('utf8'));
    pos = dataStart + compSize;
  }
  return entries;
}

function extractSheetNames(workbookXml) {
  return [...workbookXml.matchAll(/<sheet\s+name="([^"]+)"/g)].map((m) => m[1]);
}

test('summarizeStepsByAgent separates identical-label agents by real ID, distinguishes all 4 kinds, excludes failed attempts, and tracks unpriced calls', () => {
  const steps = [
    {
      stepIndex: 1,
      agentId: 'main',
      agentKind: 'main',
      inputTokens: 1000,
      cacheReadTokens: 4000,
      outputTokens: 500,
      costUsd: 0.6,
    },
    // Failed attempt on main must NOT count in billable calls, tokens, or cost
    {
      stepIndex: 2,
      agentId: 'main',
      agentKind: 'main',
      isFailedAttemptStep: true,
      inputTokens: 9999,
      cacheReadTokens: 0,
      outputTokens: 100,
      costUsd: 5.0,
    },
    // Two distinct subagents with identical display label
    {
      stepIndex: 3,
      agentId: 'sub-uuid-1',
      agentKind: 'subagent',
      isSubagent: true,
      agentLabel: 'Code Reviewer',
      inputTokens: 500,
      cacheReadTokens: 1000,
      outputTokens: 200,
      costUsd: 0.2,
    },
    {
      stepIndex: 4,
      agentId: 'sub-uuid-2',
      agentKind: 'subagent',
      isSubagent: true,
      agentLabel: 'Code Reviewer',
      inputTokens: 300,
      cacheReadTokens: 0,
      outputTokens: 100,
      costUsd: null,
    },
    // Swarm worker with partial pricing
    {
      stepIndex: 5,
      agentId: 'swarm-uuid-1',
      agentKind: 'swarm_worker',
      isSubagent: true,
      agentOrdinal: 1,
      agentCustomRole: 'worker-a',
      inputTokens: 400,
      cacheReadTokens: 600,
      outputTokens: 150,
      costUsd: 0.15,
    },
    {
      stepIndex: 6,
      agentId: 'swarm-uuid-1',
      agentKind: 'swarm_worker',
      isSubagent: true,
      agentOrdinal: 1,
      agentCustomRole: 'worker-a',
      inputTokens: 200,
      cacheReadTokens: 0,
      outputTokens: 50,
      costUsd: undefined,
    },
    // Side question
    {
      stepIndex: 7,
      agentId: 'side-uuid-1',
      agentKind: 'side_question',
      isSideQuestion: true,
      sideIndex: 1,
      inputTokens: 100,
      cacheReadTokens: 200,
      outputTokens: 50,
      costUsd: 0.05,
    },
  ];

  const summary = summarizeStepsByAgent(steps, { locale: 'en-US' });
  assert.equal(summary.rows.length, 5, 'two same-label subagents remain separate rows');
  assert.equal(summary.totals.calls, 6);
  assert.equal(summary.totals.unpricedCalls, 2);
  assert.equal(summary.totals.knownCostUsd, 1.0);
  assert.equal(summary.totals.knownCostSharePct, 1);

  const byKey = new Map(summary.rows.map((r) => [r.groupKey, r]));
  assert.equal(byKey.get('main:main').knownCostSharePct, 0.6);
  assert.equal(byKey.get('subagent:sub-uuid-1').knownCostSharePct, 0.2);
  assert.equal(byKey.get('subagent:sub-uuid-2').knownCostUsd, null);
  assert.equal(byKey.get('subagent:sub-uuid-2').knownCostSharePct, null);
  assert.equal(byKey.get('subagent:sub-uuid-2').unpricedCalls, 1);
  assert.equal(byKey.get('swarm_worker:swarm-uuid-1').calls, 2);
  assert.equal(byKey.get('swarm_worker:swarm-uuid-1').unpricedCalls, 1);
  assert.equal(byKey.get('swarm_worker:swarm-uuid-1').knownCostSharePct, 0.15);
  assert.equal(byKey.get('side_question:side-uuid-1').knownCostSharePct, 0.05);

  // Filtered subset recalculates share denominator against the filtered scope only
  const filteredOnlySub = summarizeStepsByAgent(
    steps.filter((s) => s.agentId === 'sub-uuid-1' || s.agentId === 'side-uuid-1'),
    { locale: 'en-US' }
  );
  assert.equal(filteredOnlySub.totals.knownCostUsd, 0.25);
  assert.equal(filteredOnlySub.rows[0].knownCostSharePct, 0.8);
  assert.equal(filteredOnlySub.rows[1].knownCostSharePct, 0.2);
});

test('summarizeStepsByAgent leaves cost share blank when total known cost is $0, and buildStepsXlsx appends Agent Spend sheet', () => {
  const zeroCostSteps = [
    { stepIndex: 1, agentId: 'main', agentKind: 'main', inputTokens: 100, outputTokens: 20, costUsd: 0, modelLabel: 'Free' },
    { stepIndex: 2, agentId: 'sub-1', agentKind: 'subagent', isSubagent: true, inputTokens: 50, outputTokens: 10, costUsd: 0, modelLabel: 'Free' },
  ];
  const zeroSummary = summarizeStepsByAgent(zeroCostSteps, { locale: 'zh-CN' });
  assert.equal(zeroSummary.totals.knownCostUsd, 0);
  assert.equal(zeroSummary.totals.knownCostSharePct, null);
  assert.equal(zeroSummary.rows[0].knownCostSharePct, null);

  const zhEntries = parseZipStoreEntries(buildStepsXlsx(zeroCostSteps, { locale: 'zh-CN' }));
  assert.deepEqual(extractSheetNames(zhEntries.get('xl/workbook.xml')), [
    '步骤明细',
    '模型汇总',
    '代理分摊',
  ]);
  const sheet3Xml = zhEntries.get('xl/worksheets/sheet3.xml');
  assert.ok(sheet3Xml.includes('main'));
  assert.ok(sheet3Xml.includes('subagent'));
  // Column I (cost share pct) is blank self-closing cell when total known cost is 0
  assert.match(sheet3Xml, /<c r="I2" s="\d+"\/>/);
  assert.match(sheet3Xml, /<autoFilter ref="A1:J3"\/>/);

  const enEntries = parseZipStoreEntries(
    buildStepsXlsx(
      [{ stepIndex: 1, agentId: 'main', agentKind: 'main', inputTokens: 100, outputTokens: 20, costUsd: 0.4, modelLabel: 'Neon' }],
      { locale: 'en-US' }
    )
  );
  assert.deepEqual(extractSheetNames(enEntries.get('xl/workbook.xml')), [
    'Steps',
    'Model Summary',
    'Agent Spend',
  ]);
  assert.match(enEntries.get('xl/worksheets/sheet3.xml'), /<c r="I2" s="\d+"><v>1<\/v><\/c>/);
});
