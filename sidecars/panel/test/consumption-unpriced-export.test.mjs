import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildConsumptionUnpricedAuditRows,
  buildConsumptionXlsx,
} from '../src/reports/consumptionReport.js';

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

test('buildConsumptionUnpricedAuditRows filters strictly by explicit unpricedCalls, preserves raw distinct models, excludes safety rows, and handles $0 vs blank', () => {
  const rawModels = [
    // Fully priced (even at genuine $0.00 cost) -> MUST NOT appear
    {
      label: 'Free Tier Model',
      modelKey: 'MODEL_FREE',
      modelKeys: ['MODEL_FREE'],
      calls: 40,
      unpricedCalls: 0,
      costUsd: 0,
    },
    // Safety monitor estimated row -> MUST NOT appear even if unpricedCalls set
    {
      label: 'Safety Sonar',
      modelKey: 'MODEL_SAFETY',
      isSafetyMonitor: true,
      isEstimated: true,
      calls: 15,
      unpricedCalls: 15,
      costUsd: 0,
    },
    // Partially unpriced with real known cost
    {
      label: 'Shared Display Name',
      modelKey: 'MODEL_ALPHA',
      modelKeys: ['MODEL_ALPHA', 'MODEL_ALPHA_V2'],
      calls: 120,
      unpricedCalls: 24,
      costUsd: 3.42,
    },
    // Same display name, different modelKey, 100% unpriced -> knownCostUsd must be null (blank)
    {
      label: 'Shared Display Name',
      modelKey: 'MODEL_BETA',
      modelKeys: ['MODEL_BETA'],
      calls: 35,
      unpricedCalls: 35,
      costUsd: 0,
    },
    // Partially unpriced where priced calls genuinely cost $0.00 -> knownCostUsd stays 0 (not blank)
    {
      label: 'Zero Priced Hybrid',
      modelKey: 'MODEL_ZERO_HYBRID',
      calls: 10,
      unpricedCalls: 2,
      costUsd: 0,
    },
  ];

  const rows = buildConsumptionUnpricedAuditRows(rawModels);
  assert.equal(rows.length, 3);

  // Sorted by unpricedCalls descending: MODEL_BETA (35) -> MODEL_ALPHA (24) -> MODEL_ZERO_HYBRID (2)
  assert.deepEqual(rows[0], {
    model: 'Shared Display Name',
    modelKeys: 'MODEL_BETA',
    calls: 35,
    unpricedCalls: 35,
    pricedCalls: 0,
    pricingCoverage: 0,
    knownCostUsd: null,
  });
  assert.deepEqual(rows[1], {
    model: 'Shared Display Name',
    modelKeys: 'MODEL_ALPHA, MODEL_ALPHA_V2',
    calls: 120,
    unpricedCalls: 24,
    pricedCalls: 96,
    pricingCoverage: 0.8,
    knownCostUsd: 3.42,
  });
  assert.deepEqual(rows[2], {
    model: 'Zero Priced Hybrid',
    modelKeys: 'MODEL_ZERO_HYBRID',
    calls: 10,
    unpricedCalls: 2,
    pricedCalls: 8,
    pricingCoverage: 0.8,
    knownCostUsd: 0,
  });
});

test('buildConsumptionXlsx omits Pricing Audit sheet when all models are priced or empty, and appends it after existing sheets when unpriced calls exist', () => {
  const baseConsumption = {
    selectedRange: { key: '7d', label: '7d' },
    account: { calls: 155, inputTokens: 1000, cacheReadTokens: 2000, outputTokens: 500, totalTokens: 3500, costUsd: 3.42 },
    topWorkspaces: [{ label: 'proj', sessionCount: 1, calls: 155, totalTokens: 3500, costUsd: 3.42 }],
    topConversations: [{ title: 'sess', calls: 155, totalTokens: 3500, costUsd: 3.42 }],
    trendSeries: [{ label: '2026-12-26', calls: 155, tokens: 3500, costUsd: 3.42 }],
    sourcesBreakdown: [{ name: 'CLI', calls: 155, totalTokens: 3500, costUsd: 3.42 }],
  };

  // 1. Empty / fully priced -> no extra sheet
  const emptyEntries = parseZipStoreEntries(buildConsumptionXlsx({ selectedRange: { key: '7d' }, account: {} }, [], { locale: 'en-US' }));
  assert.deepEqual(extractSheetNames(emptyEntries.get('xl/workbook.xml')), ['Overview']);

  const allPricedEntries = parseZipStoreEntries(
    buildConsumptionXlsx(
      baseConsumption,
      [{ label: 'Priced Model', modelKey: 'M1', calls: 10, unpricedCalls: 0, costUsd: 1.5 }],
      { locale: 'en-US' }
    )
  );
  assert.deepEqual(extractSheetNames(allPricedEntries.get('xl/workbook.xml')), [
    'Overview',
    'Models',
    'Projects',
    'Sessions',
    'Trend',
    'Client Sources',
  ]);

  // 2. With unpriced calls -> appended as 7th sheet preserving exact original sheet order
  const unpricedModels = [
    { label: 'Model A', modelKey: 'MODEL_A', modelKeys: ['MODEL_A'], calls: 120, unpricedCalls: 24, costUsd: 3.42 },
    { label: 'Model B', modelKey: 'MODEL_B', modelKeys: ['MODEL_B'], calls: 35, unpricedCalls: 35, costUsd: 0 },
  ];
  const zhEntries = parseZipStoreEntries(buildConsumptionXlsx(baseConsumption, unpricedModels, { locale: 'zh-CN' }));
  assert.deepEqual(extractSheetNames(zhEntries.get('xl/workbook.xml')), [
    '用量总览',
    '模型排行',
    '项目排行',
    '会话排行',
    '时间趋势',
    '客户端来源',
    '定价审计',
  ]);
  const zhAuditXml = zhEntries.get('xl/worksheets/sheet7.xml');
  assert.ok(zhAuditXml.includes('MODEL_B'));
  assert.ok(zhAuditXml.includes('MODEL_A'));
  // Row 2 is Model B (35 unpriced, 100% unpriced -> F2 is blank self-closing cell!)
  assert.match(zhAuditXml, /<c r="F2" s="\d+"\/>/);
  // Row 3 is Model A (known cost 3.42 -> F3 has numeric value 3.42)
  assert.match(zhAuditXml, /<c r="F3" s="\d+"><v>3\.42<\/v><\/c>/);
  // Summary row 4 excluded from AutoFilter (A1:F3)
  assert.match(zhAuditXml, /<autoFilter ref="A1:F3"\/>/);

  // 3. All-unpriced workbook leaves total knownCostUsd blank too
  const allUnpricedEn = parseZipStoreEntries(
    buildConsumptionXlsx(
      baseConsumption,
      [{ label: 'Opaque Model', modelKey: 'MODEL_OPAQUE', calls: 12, unpricedCalls: 12, costUsd: 0 }],
      { locale: 'en-US' }
    )
  );
  assert.equal(extractSheetNames(allUnpricedEn.get('xl/workbook.xml')).at(-1), 'Pricing Audit');
  const enAuditXml = allUnpricedEn.get('xl/worksheets/sheet7.xml');
  assert.match(enAuditXml, /<c r="F2" s="\d+"\/>/);
  assert.match(enAuditXml, /<c r="F3" s="\d+"\/>/);
});
