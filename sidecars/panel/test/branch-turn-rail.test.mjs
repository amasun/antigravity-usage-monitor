import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createMockDom } from './mock-dom.mjs';
import { attachMultiAgentRailRelations } from '../backend/metrics/rail-relations.mjs';
import { backendHarness } from './backend-harness.mjs';
import {
  BRANCH_LANE_STEP_PX,
  buildBranchRailTooltipData,
  computeStepBranchRailLayout,
  computeVisibleMaxRailLanes,
  isSameBranchRailInput,
} from '../src/features/steps/stepBranchRail.js';
import {
  LOCAL_ENDPOINT_ID,
  WINDOW_BRIDGE_ENDPOINT_KEY,
  WINDOW_BRIDGE_KEY,
} from '../shared/window-bridge-protocol.mjs';
import { StepTableWidget } from '../src/components/widgets/StepTableWidget.js';
import { DEFAULT_STEP_COLUMN_KEYS } from '../src/registries/stepColumnRegistry.js';
import { i18nStore, setI18nLanguage } from '../src/i18n/index.js';
import { isEquivalentTelemetry } from '../src/store/telemetryReconcile.js';

function makeStep(overrides = {}) {
  return {
    stepIndex: 1,
    agentId: 'main',
    agentIndex: 0,
    agentKind: 'main',
    agentBadge: '主',
    agentLabel: '主代理',
    isSubagent: false,
    isSideQuestion: false,
    createdAtMs: 1795600000000,
    totalDurationSec: 2.0,
    modelShort: '4-carbon',
    modelLabel: 'Gemini 4 Carbon',
    tokPerSec: 65,
    ttftSec: 1.2,
    inputTokens: 2000,
    cacheReadTokens: 8000,
    outputTokens: 500,
    thinkingTokens: 100,
    responseTokens: 400,
    totalTokens: 10500,
    contextTokens: 10500,
    cacheHitPct: 80,
    costUsd: 0.01,
    turnIndex: 1,
    rootTurnIndex: 1,
    isTurnStart: false,
    isRootTurnStart: false,
    isLatestTurn: true,
    isRootLatestTurn: true,
    turnPrompt: '核查模型排行异常',
    rootTurnPrompt: '核查模型排行异常',
    ...overrides,
  };
}

test('attachMultiAgentRailRelations links subagent spawn, send_message follow-up, return/receive, and read-only side questions', () => {
  const base = 1795600000000;
  const sub1Id = '11111111-1111-4111-8111-111111111111';
  const sideId = '22222222-2222-4222-8222-222222222222';

  const m1 = makeStep({ stepIndex: 1, createdAtMs: base, isTurnStart: true, isRootTurnStart: true });
  const c1 = makeStep({
    stepIndex: 1, agentId: sub1Id, agentIndex: 1, agentKind: 'subagent', agentBadge: '子1', agentLabel: '子代理 #1 · 代码调研',
    isSubagent: true, createdAtMs: base + 5_000, turnIndex: 1, isTurnStart: true, turnPromptClean: '检查前端分组键',
  });
  const s1 = makeStep({
    stepIndex: 1, agentId: sideId, agentIndex: 2, agentKind: 'side_question', agentBadge: '旁1', agentLabel: '旁路提问 #1',
    isSubagent: true, isSideQuestion: true, createdAtMs: base + 12_000, turnIndex: 1, isTurnStart: true, turnPromptClean: '汇率默认是多少',
  });
  const m2 = makeStep({ stepIndex: 2, createdAtMs: base + 18_000 });
  const c2 = makeStep({
    stepIndex: 2, agentId: sub1Id, agentIndex: 1, agentKind: 'subagent', agentBadge: '子1', agentLabel: '子代理 #1 · 代码调研',
    isSubagent: true, createdAtMs: base + 22_000, turnIndex: 2, isTurnStart: true, turnPromptClean: '顺便查旧缓存',
  });
  const m3 = makeStep({ stepIndex: 3, createdAtMs: base + 30_000 });

  const allCombined = [m1, c1, s1, m2, c2, m3];
  attachMultiAgentRailRelations({
    activeCascadeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    mainStepsForFamily: [m1, m2, m3],
    subagentSummaries: [
      { cascadeId: sub1Id, parentConversationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', createdTimeMs: base + 4_000 },
      { cascadeId: sideId, parentConversationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', isSideQuestion: true, createdTimeMs: base + 11_000 },
    ],
    subAgentTelemetries: [
      { agentId: sub1Id, badgeText: '子1', agentLabel: '子代理 #1 · 代码调研', agentKind: 'subagent', isRunning: false },
      { agentId: sideId, badgeText: '旁1', agentLabel: '旁路提问 #1', agentKind: 'side_question', isSideQuestion: true, isRunning: false },
    ],
    allCombinedEnrichedSteps: allCombined,
  });

  assert.equal(m1.railEvent?.kind, 'spawn');
  assert.deepEqual(m1.railEvent?.targets.map((x) => x.id), [sub1Id]);
  assert.equal(c1.railIncoming?.fromId, 'main');

  assert.equal(m2.railEvent?.kind, 'message');
  assert.deepEqual(m2.railEvent?.targets.map((x) => x.id), [sub1Id]);
  assert.equal(c2.railIncoming?.fromId, 'main');

  assert.equal(c2.railEvent?.kind, 'return');
  assert.equal(m3.railEvent?.kind, 'receive');
  assert.deepEqual(m3.railEvent?.froms.map((x) => x.id), [sub1Id]);

  assert.equal(s1.railEvent?.kind, 'side');
  assert.equal(s1.railEvent?.targets.length, 0, 'Side question must never emit a return edge to main');
  assert.ok(m1.railSig && c2.railSig && m3.railSig);

  // Subagent wrap-up step (with multi-second totalDurationSec) whose parent wakes +302ms after createdAtMs
  // must attach to that same-turn parent step rather than skipping into a later user turn
  const subWrapId = '55555555-5555-4555-8555-555555555555';
  const mw0 = makeStep({ stepIndex: 15510, createdAtMs: base, totalDurationSec: 20, turnIndex: 320, rootTurnIndex: 320, isTurnStart: true, isRootTurnStart: true });
  const sw1 = makeStep({
    stepIndex: 1, agentId: subWrapId, agentIndex: 3, agentKind: 'subagent', agentBadge: '子12', agentLabel: '子代理 #12',
    isSubagent: true, createdAtMs: base + 21_000, totalDurationSec: 6, turnIndex: 1, rootTurnIndex: 320, isTurnStart: true,
  });
  const sw2 = makeStep({
    stepIndex: 43, agentId: subWrapId, agentIndex: 3, agentKind: 'subagent', agentBadge: '子12', agentLabel: '子代理 #12',
    isSubagent: true, createdAtMs: base + 80_000, totalDurationSec: 3.83, turnIndex: 1, rootTurnIndex: 320,
  });
  const mw1 = makeStep({ stepIndex: 15524, createdAtMs: base + 80_302, totalDurationSec: 35, turnIndex: 320, rootTurnIndex: 320 });
  const mw2 = makeStep({ stepIndex: 15526, createdAtMs: base + 353_000, totalDurationSec: 11, turnIndex: 321, rootTurnIndex: 321, isTurnStart: true, isRootTurnStart: true, turnPromptClean: '先给我排好顺序' });
  attachMultiAgentRailRelations({
    activeCascadeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    mainStepsForFamily: [mw0, mw1, mw2],
    subagentSummaries: [{ cascadeId: subWrapId, parentConversationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', createdTimeMs: base + 20_500 }],
    subAgentTelemetries: [{ agentId: subWrapId, badgeText: '子12', agentLabel: '子代理 #12', agentKind: 'subagent', isRunning: false }],
    allCombinedEnrichedSteps: [mw0, sw1, sw2, mw1, mw2],
  });
  assert.equal(sw2.railEvent?.kind, 'return');
  assert.equal(mw1.railEvent?.kind, 'receive', 'Subagent return must land on the same-turn parent step (+302ms)');
  assert.deepEqual(mw1.railEvent?.froms.map((x) => x.id), [subWrapId]);
  assert.equal(mw2.railEvent, undefined, 'Next user turn (+4.5m) must not falsely inherit previous turn subagent return');
});

test('attachMultiAgentRailRelations aligns Swarm board.jsonl #seq cross-exam and return messages', () => {
  const base = 1795600000000;
  const w1Id = '33333333-3333-4333-8333-333333333333';
  const w2Id = '44444444-4444-4444-8444-444444444444';

  // 模拟高思考步耗时 200s 后在结束时刻派发 brief，验证按 stepEndMs 对齐而非仅按 createdAtMs
  const c1 = makeStep({ stepIndex: 1, createdAtMs: base - 200_000, totalDurationSec: 200, isTurnStart: true, isRootTurnStart: true });
  const a1 = makeStep({
    stepIndex: 1, agentId: w1Id, agentIndex: 1, agentKind: 'swarm_worker', agentBadge: '蜂1', agentLabel: '蜂群 #1 · @auditor',
    isSubagent: true, createdAtMs: base + 15_000, isTurnStart: true, turnPromptClean: '#1 @auditor · 审计后端',
  });
  const p1 = makeStep({
    stepIndex: 1, agentId: w2Id, agentIndex: 2, agentKind: 'swarm_worker', agentBadge: '蜂2', agentLabel: '蜂群 #2 · @critic',
    isSubagent: true, createdAtMs: base + 35_000, isTurnStart: true, turnPromptClean: '[swarm] #2',
  });
  const c2 = makeStep({ stepIndex: 2, createdAtMs: base + 55_000 });

  attachMultiAgentRailRelations({
    activeCascadeId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    mainStepsForFamily: [c1, c2],
    subagentSummaries: [
      { cascadeId: w1Id, isSwarmWorker: true, swarmMemberName: 'auditor' },
      { cascadeId: w2Id, isSwarmWorker: true, swarmMemberName: 'critic' },
    ],
    subAgentTelemetries: [
      { agentId: w1Id, badgeText: '蜂1', agentLabel: '蜂群 #1 · @auditor', customRole: '@auditor', agentKind: 'swarm_worker' },
      { agentId: w2Id, badgeText: '蜂2', agentLabel: '蜂群 #2 · @critic', customRole: '@critic', agentKind: 'swarm_worker' },
    ],
    allCombinedEnrichedSteps: [c1, a1, p1, c2],
    swarmBoard: {
      sig: '1:100',
      entries: [
        { seq: 1, agent: 'coordinator', targets: ['auditor'], timeMs: base + 3_000, kind: 'brief', snippet: '审计后端' },
        { seq: 2, agent: 'auditor', targets: ['critic'], timeMs: base + 20_000, kind: '', snippet: '提交首轮初稿' },
        { seq: 3, agent: 'critic', targets: ['coordinator'], timeMs: base + 42_000, kind: '', snippet: '终局汇总结论' },
      ],
    },
  });

  assert.equal(c1.railEvent?.kind, 'spawn');
  assert.deepEqual(c1.railEvent?.seqs, [1]);
  assert.equal(a1.railEvent?.kind, 'message');
  assert.deepEqual(a1.railEvent?.targets.map((x) => x.id), [w2Id]);
  assert.deepEqual(a1.railEvent?.seqs, [2]);
  assert.equal(p1.railIncoming?.fromId, w1Id);
  assert.equal(p1.railEvent?.kind, 'return');
  assert.deepEqual(p1.railEvent?.seqs, [3]);
  assert.equal(c2.railEvent?.kind, 'receive');
  assert.deepEqual(c2.railEvent?.froms.map((x) => x.id), [w2Id]);
});

test('StepTableWidget renders SVG multi-lane branch rail, hover tips, debounced width sync, and keeps single-agent rail untouched', async (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevLocale = i18nStore.getState().locale;
  const dom = createMockDom();
  globalThis.document = dom.document;
  globalThis.window = dom.window;
  setI18nLanguage('zh-CN');
  t.after(() => {
    setI18nLanguage(prevLocale);
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  const table = StepTableWidget({ standalone: true, disableVirtualization: true });
  t.after(() => table.destroy());

  // 1. Single-agent session keeps classic single rail with top cap, intermediate dot, and hollow origin ring
  const singleSteps = [
    makeStep({ stepIndex: 3, createdAtMs: 1795600020000 }),
    makeStep({ stepIndex: 2, createdAtMs: 1795600010000 }),
    makeStep({ stepIndex: 1, createdAtMs: 1795600000000, isTurnStart: true, isRootTurnStart: true }),
  ];
  table.refs.renderStepTable(singleSteps, 'conv-single', DEFAULT_STEP_COLUMN_KEYS, 'zh-CN', {
    hasSubagents: false,
    isMergedMultiAgents: false,
    showStepTurnRail: true,
    showStepAgentBadge: false,
  });
  assert.equal(table.refs.stepsTableEl.classList.contains('has-turn-rail'), true);
  assert.equal(table.refs.stepsTableEl.classList.contains('has-branch-rail'), false);
  const singleRail = table.refs.stepsTbody.children[0].querySelector('.turn-rail');
  const singleMidRail = table.refs.stepsTbody.children[1].querySelector('.turn-rail');
  const singleStartRail = table.refs.stepsTbody.children[2].querySelector('.turn-rail');
  assert.equal(singleRail.classList.contains('is-branch'), false);
  assert.equal(singleRail.firstChild, null);
  assert.equal(singleRail.classList.contains('is-cap'), true);
  assert.equal(singleRail.classList.contains('has-down'), true);
  assert.equal(singleMidRail.classList.contains('has-up'), true);
  assert.equal(singleMidRail.classList.contains('has-down'), true);
  assert.equal(singleMidRail.classList.contains('is-cap'), false);
  assert.equal(singleMidRail.classList.contains('is-origin'), false);
  assert.equal(singleStartRail.classList.contains('is-origin'), true);
  assert.equal(singleStartRail.classList.contains('has-up'), true);
  const tablesCss = readFileSync(new URL('../src/styles/views-tables.css', import.meta.url), 'utf8');
  assert.match(
    tablesCss,
    /\.turn-rail:not\(\.is-branch\)\.has-up\.has-down:not\(\.is-origin\):not\(\.is-cap\)::after\s*\{[^}]*width:\s*4\.5px;[^}]*height:\s*4\.5px;/,
    'Single-agent intermediate rail steps must render unified 4.5px dot without leaking onto branch rails'
  );
  const singleFirstTd = table.refs.stepsTbody.children[0].children[0];
  const singleStepText = singleFirstTd.children[singleFirstTd.children.length - 1];
  singleFirstTd.onmouseenter({ target: singleStepText });
  assert.equal(table.refs.turnTipEl.hasAttribute('hidden'), true, 'Hovering step number text must not trigger turn rail tip');
  singleFirstTd.onmouseenter({ target: singleRail });
  assert.equal(table.refs.turnTipEl.hasAttribute('hidden'), false);
  assert.equal(table.refs.turnTipEl.classList.contains('is-branch-card'), false, 'Single-agent rail must keep classic plain prompt tip');
  assert.equal(table.refs.turnTipEl.textContent, '核查模型排行异常');
  singleFirstTd.onmouseleave();
  assert.equal(table.refs.turnTipEl.hasAttribute('hidden'), true);

  // 2. Multi-agent merged session activates branch rail SVG, edge chips, and hover/pin chain highlighting
  const sub1 = '11111111-1111-4111-8111-111111111111';
  const sub2 = '22222222-2222-4222-8222-222222222222';
  // Display order: newest at index 0, oldest at bottom
  const multiSteps = [
    makeStep({
      stepIndex: 3, createdAtMs: 1795600040000,
      railEvent: { kind: 'receive', targets: [], froms: [{ id: sub1, badge: '子1', label: '子代理 #1' }], seqs: [], summary: '' },
      railSig: `receive::${sub1}:`,
    }),
    makeStep({
      stepIndex: 2, agentId: sub1, agentIndex: 1, agentKind: 'subagent', agentBadge: '子1', agentLabel: '子代理 #1', isSubagent: true, parentAgentId: 'main',
      createdAtMs: 1795600030000,
      railEvent: { kind: 'return', targets: [{ id: 'main', badge: '主', label: '主代理' }], froms: [], seqs: [], summary: '' },
      railSig: 'return:main::',
    }),
    makeStep({
      stepIndex: 1, agentId: sub2, agentIndex: 2, agentKind: 'subagent', agentBadge: '子2', agentLabel: '子代理 #2', isSubagent: true, parentAgentId: 'main',
      createdAtMs: 1795600020000,
      turnPrompt: '抽样核对 SQLite 聚合结果',
      turnPromptClean: '抽样核对 SQLite 聚合结果',
    }),
    makeStep({
      stepIndex: 1, agentId: sub1, agentIndex: 1, agentKind: 'subagent', agentBadge: '子1', agentLabel: '子代理 #1', isSubagent: true, parentAgentId: 'main',
      createdAtMs: 1795600010000,
      turnPrompt: '定位模型分组遗漏字段',
      turnPromptClean: '定位模型分组遗漏字段',
    }),
    makeStep({
      stepIndex: 1, createdAtMs: 1795600000000, isTurnStart: true, isRootTurnStart: true,
      railEvent: {
        kind: 'spawn',
        targets: [
          { id: sub1, badge: '子1', label: '子代理 #1' },
          { id: sub2, badge: '子2', label: '子代理 #2' },
        ],
        froms: [],
        seqs: [],
        summary: '并行调研',
      },
      railSig: `spawn:${sub1},${sub2}::`,
    }),
  ];

  const layout = computeStepBranchRailLayout(multiSteps, { isBranchMode: true, useRootTurn: true });
  assert.equal(layout.laneCount, 3, 'Main + 2 concurrent subagents should use exactly 3 lanes');
  assert.ok(layout.rows[4].connectors.some((c) => c.type === 'fork'), 'Spawn row must draw fork curve');
  assert.ok(layout.rows[0].connectors.some((c) => c.type === 'merge'), 'Receive row must draw merge curve');
  assert.equal(layout.rows[2].relationLine, '', 'Ordinary child step must not attach relation line');
  assert.equal(layout.rows[2].nodeKind, 'cap', 'Unmerged child branch top step must use terminus cap');
  assert.match(layout.rows[4].relationLine, /派发 → 子代理 #1 · 子代理 #2/);

  table.refs.renderStepTable(multiSteps, 'conv-multi', DEFAULT_STEP_COLUMN_KEYS, 'zh-CN', {
    hasSubagents: true,
    isMergedMultiAgents: true,
    showStepTurnRail: true,
    showStepAgentBadge: true,
  });

  assert.equal(table.refs.stepsTableEl.classList.contains('has-branch-rail'), true);

  const rows = table.refs.stepsTbody.children;
  assert.equal(rows.length, 5);
  assert.equal(rows[4].classList.contains('row-lanes-3'), true, 'Spawn row spanning 3 lanes must use row-lanes-3');
  const spawnRail = rows[4].querySelector('.turn-rail');
  assert.equal(spawnRail.classList.contains('is-branch'), true);
  assert.equal(spawnRail.firstChild.tagName.toLowerCase(), 'svg');
  assert.equal(spawnRail.firstChild.getAttribute('width'), '30');
  assert.ok(spawnRail.querySelector('.rail-node-dot'), 'Branch rail must render un-squashed 1:1 HTML node dot');
  assert.equal(table.refs.stepsTbody.querySelector('.rail-edge-chip'), null, 'Inline rail-edge-chip pills must not be rendered');

  // Minimalist branch rail hover tip: triggers strictly on the rail, NOT on step number text or badge
  const spawnTd = rows[4].children[0];
  const spawnStepText = spawnTd.children[spawnTd.children.length - 1];
  spawnTd.getBoundingClientRect = () => ({ left: 100, top: 0, right: 200, bottom: 32, width: 100, height: 32 });
  spawnTd.onmouseenter({ target: spawnStepText, clientX: 160 });
  assert.equal(table.refs.turnTipEl.hasAttribute('hidden'), true, 'Hovering step text must not open branch rail tip');
  spawnTd.onmousemove({ target: spawnTd, clientX: 180 });
  assert.equal(table.refs.turnTipEl.hasAttribute('hidden'), true, 'Hovering blank cell area outside rail width must stay quiet');
  spawnTd.onmouseenter({ target: spawnRail, clientX: 112 });
  assert.equal(table.refs.turnTipEl.hasAttribute('hidden'), false, 'Hovering branch rail opens hover tip');
  assert.equal(table.refs.turnTipEl.classList.contains('is-branch-card'), true);
  assert.match(table.refs.turnTipEl.querySelector('.rail-tip-rel')?.textContent || '', /派发 → 子代理 #1 · 子代理 #2/);
  assert.equal(table.refs.turnTipEl.querySelector('.rail-tip-content')?.textContent, '并行调研');
  assert.equal(table.refs.turnTipEl.querySelector('.rail-tip-context-text')?.textContent, '主轮：核查模型排行异常');
  assert.equal(table.refs.turnTipEl.querySelectorAll('.rail-tip-lane-item').length, 3, '3 active lanes must appear in legend');

  // Hovering an ordinary subagent row shows inline parent lineage + its OWN task prompt + muted root context
  const sub2Td = rows[2].children[0];
  const sub2Rail = sub2Td.querySelector('.turn-rail');
  const sub2Badge = sub2Td.querySelector('.agent-badge');
  sub2Td.onmouseenter({ target: sub2Badge });
  assert.equal(table.refs.turnTipEl.hasAttribute('hidden'), true, 'Hovering agent badge must stay quiet');
  sub2Td.onmousemove({ target: sub2Rail.firstChild || sub2Rail });
  assert.equal(table.refs.turnTipEl.hasAttribute('hidden'), false, 'Sliding from badge back to rail must open hover tip');
  assert.match(table.refs.turnTipEl.querySelector('.rail-tip-name')?.textContent || '', /子代理 #2/);
  assert.equal(table.refs.turnTipEl.querySelector('.rail-tip-origin')?.textContent, '← 主代理');
  assert.equal(table.refs.turnTipEl.querySelector('.rail-tip-content')?.textContent, '抽样核对 SQLite 聚合结果');
  assert.equal(table.refs.turnTipEl.querySelector('.rail-tip-context-text')?.textContent, '主轮：核查模型排行异常');
  assert.equal(table.refs.turnTipEl.querySelectorAll('.rail-tip-lane-item').length, 3);
  sub2Td.onmouseleave();
  assert.equal(table.refs.turnTipEl.hasAttribute('hidden'), true);

  // Visual fallback: when steps lack backend railEvent, computeStepBranchRailLayout still infers fork/merge curves
  const bareSteps = multiSteps.map((s) => {
    const copy = { ...s };
    delete copy.railEvent;
    delete copy.railIncoming;
    delete copy.railSig;
    return copy;
  });
  const fallbackLayout = computeStepBranchRailLayout(bareSteps, { isBranchMode: true, useRootTurn: true });
  assert.ok(fallbackLayout.rows[4].connectors.some((c) => c.type === 'fork'), 'Fallback must still infer fork curve');
  assert.ok(fallbackLayout.rows[0].connectors.some((c) => c.type === 'merge'), 'Fallback must still infer merge curve');
  assert.match(fallbackLayout.rows[4].relationLine || '', /派发 → 子代理 #1 · 子代理 #2/);

  // Branch rail keeps default table row hover without dimming sibling rows or pinning chains
  assert.equal(rows[1].onmouseenter, null, 'Ordinary branch rail row must not attach row-dimming hover handler');
  assert.equal(table.refs.stepsTableEl.classList.contains('is-rail-focusing'), false);
  assert.equal(table.refs.stepsTableEl.classList.contains('is-rail-pinned'), false);

  // Instant col-0-only width expansion/retraction without distorting sibling columns
  const longSteps = [];
  for (let i = 0; i < 120; i += 1) {
    longSteps.push(makeStep({
      stepIndex: 500 - i,
      createdAtMs: 1795700000000 - i * 5000,
      turnIndex: 10,
      rootTurnIndex: 10,
      isLatestTurn: true,
      isRootLatestTurn: true,
    }));
  }
  longSteps.push(...multiSteps);
  const longLayout = computeStepBranchRailLayout(longSteps, { isBranchMode: true, useRootTurn: true });
  assert.equal(longLayout.rows[0].rowLaneSpan, 1, 'Recent pure-main row must use rowLaneSpan=1');
  assert.equal(longLayout.rows[0].rowRailWidthPx, 12, 'Recent pure-main SVG width must stay 12px');
  assert.equal(computeVisibleMaxRailLanes(longLayout, 0, 20), 1, 'Top visible rows need only 1 lane');
  assert.equal(computeVisibleMaxRailLanes(longLayout, 118, 124), 3, 'Multi-agent visible rows need 3 lanes');

  // Cross-turn boundaries must NOT connect main lane 0 across distinct turns
  const crossTurnSteps = [
    makeStep({ stepIndex: 15, createdAtMs: 1795700050000, turnIndex: 3, rootTurnIndex: 3, isTurnStart: true, isRootTurnStart: true }),
    makeStep({ stepIndex: 14, createdAtMs: 1795700040000, turnIndex: 2, rootTurnIndex: 2 }),
    makeStep({ stepIndex: 13, createdAtMs: 1795700030000, turnIndex: 2, rootTurnIndex: 2, isTurnStart: true, isRootTurnStart: true }),
    makeStep({ stepIndex: 12, createdAtMs: 1795700020000, turnIndex: 1, rootTurnIndex: 1 }),
    makeStep({
      stepIndex: 1, agentId: sub1, agentIndex: 1, agentKind: 'subagent', agentBadge: '子1', agentLabel: '子代理 #1',
      isSubagent: true, parentAgentId: 'main', createdAtMs: 1795700010000, turnIndex: 1, rootTurnIndex: 1,
    }),
    makeStep({ stepIndex: 11, createdAtMs: 1795700000000, turnIndex: 1, rootTurnIndex: 1, isTurnStart: true, isRootTurnStart: true }),
  ];
  const crossLayout = computeStepBranchRailLayout(crossTurnSteps, { isBranchMode: true, useRootTurn: true });
  const hasLane0 = (entries) => entries.some(([l]) => l === 0);
  // Single-step Turn 3: standalone origin node with neither up nor down line
  assert.equal(hasLane0(crossLayout.rows[0].upEntries), false, 'Single-step turn must have no up segment');
  assert.equal(hasLane0(crossLayout.rows[0].downEntries), false, 'Single-step turn must not connect down to Turn 2');
  assert.equal(crossLayout.rows[0].nodeKind, 'origin');
  // Turn 2: connected internally (row 1 -> row 2), broken above row 1 and below row 2
  assert.equal(hasLane0(crossLayout.rows[1].upEntries), false, 'Turn 2 top must not connect up to Turn 3');
  assert.equal(hasLane0(crossLayout.rows[1].downEntries), true, 'Turn 2 top connects down within Turn 2');
  assert.equal(crossLayout.rows[1].nodeKind, 'cap', 'Turn 2 top must render terminus cap');
  assert.equal(hasLane0(crossLayout.rows[2].upEntries), true, 'Turn 2 start connects up within Turn 2');
  assert.equal(hasLane0(crossLayout.rows[2].downEntries), false, 'Turn 2 start must not connect down to Turn 1');
  assert.equal(crossLayout.rows[2].nodeKind, 'origin');
  // Turn 1: broken above row 3, continuous behind sub1 (row 4), ends cleanly at row 5
  assert.equal(hasLane0(crossLayout.rows[3].upEntries), false, 'Turn 1 top must not connect up to Turn 2');
  assert.equal(hasLane0(crossLayout.rows[3].downEntries), true, 'Turn 1 top connects down within Turn 1');
  assert.equal(crossLayout.rows[3].nodeKind, 'comm', 'Turn 1 top receiving sub1 merge must keep comm node');
  assert.equal(hasLane0(crossLayout.rows[4].upEntries), true, 'Lane 0 passes behind same-turn subagent');
  assert.equal(hasLane0(crossLayout.rows[4].downEntries), true, 'Lane 0 passes behind same-turn subagent');
  assert.equal(hasLane0(crossLayout.rows[5].upEntries), true, 'Turn 1 start connects up within Turn 1');
  assert.equal(hasLane0(crossLayout.rows[5].downEntries), false, 'Turn 1 start has no trailing down line');

  // Rail colorSlot matches agent badge slot (badge-sub-3 -> slot 3) even when placed on physical lane 1
  const sub3 = '33333333-3333-4333-8333-333333333333';
  const badgeColorSteps = [
    makeStep({ stepIndex: 3, createdAtMs: 1795700120000, turnIndex: 1, rootTurnIndex: 1 }),
    makeStep({
      stepIndex: 1, agentId: sub3, agentIndex: 3, agentKind: 'subagent', agentBadge: '子3', agentLabel: '子代理 #3',
      isSubagent: true, parentAgentId: 'main', createdAtMs: 1795700110000, turnIndex: 1, rootTurnIndex: 1,
    }),
    makeStep({ stepIndex: 2, createdAtMs: 1795700100000, turnIndex: 1, rootTurnIndex: 1, isTurnStart: true, isRootTurnStart: true }),
  ];
  const badgeColorLayout = computeStepBranchRailLayout(badgeColorSteps, { isBranchMode: true, useRootTurn: true });
  assert.equal(badgeColorLayout.rows[1].lane, 1, 'Sole subagent sits on physical lane 1');
  assert.equal(badgeColorLayout.rows[1].colorSlot, 3, 'Subagent #3 rail colorSlot matches badge-sub-3');
  assert.equal(badgeColorLayout.rows[2].connectors[0]?.colorSlot, 3, 'Fork curve uses subagent #3 badge colorSlot');
  assert.equal(badgeColorLayout.rows[0].connectors[0]?.colorSlot, 3, 'Merge curve uses subagent #3 badge colorSlot');
  assert.equal(badgeColorLayout.rows[1].upEntries.find(([l]) => l === 1)?.[1], 3, 'Vertical segment uses subagent #3 badge colorSlot');

  let layoutChangeCount = 0;
  let lastLayoutMeta = null;
  let morphOnNextLayout = false;
  const mockPop = document.createElement('div');
  mockPop.className = 'wm-popover-panel';
  const vTable = StepTableWidget({
    standalone: false,
    disableVirtualization: false,
    onLayoutChange: (meta) => {
      layoutChangeCount += 1;
      lastLayoutMeta = meta || null;
      if (morphOnNextLayout) {
        mockPop.classList.add('is-width-morphing');
      }
    },
  });
  mockPop.appendChild(vTable.refs.stepsTablePane);
  t.after(() => vTable.destroy());
  vTable.refs.stepsTablePane.clientHeight = 420;
  vTable.refs.stepsTablePane.clientWidth = 516;
  vTable.refs.stepsTablePane.scrollTop = 0;
  vTable.refs.stepsTablePane.getBoundingClientRect = () => ({ width: 516, height: 420 });
  vTable.refs.syncTableHeaderColumns(DEFAULT_STEP_COLUMN_KEYS);
  const ths = vTable.refs.stepsTheadRow.children;
  const mockThWidths = [90, 110, 62, 46, 108, 48, 52];
  for (let i = 0; i < ths.length; i += 1) {
    const w = mockThWidths[i] || 60;
    ths[i].getBoundingClientRect = () => ({ width: w, height: 28 });
    ths[i].offsetWidth = w;
  }
  vTable.refs.stepsTableEl.getBoundingClientRect = () => ({ width: 516, height: 420 });
  vTable.refs.stepsTableEl.offsetWidth = 516;
  vTable.refs.stepsTableEl.scrollWidth = 516;

  vTable.refs.renderStepTable(longSteps, 'conv-long-multi', DEFAULT_STEP_COLUMN_KEYS, 'zh-CN', {
    hasSubagents: true,
    isMergedMultiAgents: true,
    showStepTurnRail: true,
    showStepAgentBadge: true,
  });

  // Trigger initial baseline lock at scrollTop = 0 (1-lane visible)
  vTable.refs.refreshViewport();
  const baseCol0 = ths[0].style.width;
  const baseCol1 = ths[1].style.width;
  const baseCol2 = ths[2].style.width;
  const baseMinW = vTable.refs.stepsTableEl.style.minWidth;
  assert.equal(baseCol0, '90.00px');
  assert.equal(vTable.refs.stepsTableEl.dataset.railExtraPx, '0');
  assert.equal(layoutChangeCount, 0);

  // Scrolling within pure 1-lane region must not emit spurious layout syncs
  vTable.refs.stepsTablePane.scrollTop = 10 * 28;
  vTable.refs.stepsTablePane.dispatchEvent?.({ type: 'scroll' });
  assert.equal(layoutChangeCount, 0);

  // Fast flick through 3-lane block and back to 1-lane within 500ms debounce window must NOT twitch layout
  vTable.refs.stepsTablePane.scrollTop = 120 * 28;
  vTable.refs.stepsTablePane.dispatchEvent?.({ type: 'scroll' });
  assert.equal(layoutChangeCount, 0, 'Fast scroll into 3-lane block must wait for 500ms debounce before widening');
  assert.equal(vTable.refs.stepsTableEl.dataset.railExtraPx, '0');
  vTable.refs.stepsTablePane.scrollTop = 0;
  vTable.refs.stepsTablePane.dispatchEvent?.({ type: 'scroll' });
  await new Promise((r) => setTimeout(r, 550));
  assert.equal(layoutChangeCount, 0, 'Passing through 3-lane block back to 1-lane must cancel pending widen');
  assert.equal(vTable.refs.stepsTableEl.dataset.railExtraPx, '0');

  // Scroll into 3-lane block and settle: onLayoutChange fires after 500ms idle debounce, only col 0 expands
  vTable.refs.stepsTablePane.scrollTop = 120 * 28;
  vTable.refs.stepsTablePane.dispatchEvent?.({ type: 'scroll' });
  await new Promise((r) => setTimeout(r, 550));
  assert.equal(layoutChangeCount, 1, 'onLayoutChange must fire once scroll settles on wider branch lanes');
  assert.equal(vTable.refs.stepsTableEl.dataset.railExtraPx, String(2 * BRANCH_LANE_STEP_PX));
  assert.equal(ths[0].style.width, `${(90 + 2 * BRANCH_LANE_STEP_PX).toFixed(2)}px`);
  assert.equal(ths[1].style.width, baseCol1, 'Sibling column 1 must never shift when rail widens');
  assert.equal(ths[2].style.width, baseCol2, 'Sibling column 2 must never shift when rail widens');

  // Simulate auto-width popover widening pane by +18px -> sibling columns stay exact & minWidth clears
  const widenedPaneW = 516 + 2 * BRANCH_LANE_STEP_PX;
  vTable.refs.stepsTablePane.clientWidth = widenedPaneW;
  vTable.refs.stepsTablePane.getBoundingClientRect = () => ({ width: widenedPaneW, height: 420 });
  vTable.refs.refreshViewport();
  assert.equal(ths[0].style.width, `${(90 + 2 * BRANCH_LANE_STEP_PX).toFixed(2)}px`);
  assert.equal(ths[1].style.width, baseCol1, 'Sibling column 1 must stay exact after popover widens');
  assert.equal(ths[2].style.width, baseCol2, 'Sibling column 2 must stay exact after popover widens');
  assert.equal(vTable.refs.stepsTableEl.style.minWidth, '', 'Widened popover must not leave redundant minWidth');

  // Scroll back to 1-lane top and settle: during popover width morph, col 0 releases to auto so sibling columns never jump twice
  morphOnNextLayout = true;
  vTable.refs.stepsTablePane.scrollTop = 0;
  vTable.refs.stepsTablePane.dispatchEvent?.({ type: 'scroll' });
  assert.equal(layoutChangeCount, 1, 'Retraction must wait for 500ms idle delay');
  await new Promise((r) => setTimeout(r, 550));
  assert.equal(layoutChangeCount, 2, 'onLayoutChange must fire once scroll settles back on 1-lane');
  assert.equal(lastLayoutMeta?.sync, true, 'Branch rail layout change must trigger synchronous popover morph');
  assert.equal(vTable.refs.stepsTableEl.dataset.railExtraPx, '0');
  assert.equal(ths[0].style.width, '', 'Col 0 must release to auto during popover width morph to eliminate double-jump');
  assert.equal(ths[1].style.width, baseCol1, 'Sibling column 1 must stay locked during popover width morph');
  assert.equal(vTable.refs.stepsTableEl.style.minWidth, '', 'Table minWidth must clear during popover width morph');
  // Calling refreshViewport mid-morph must not unlock/re-measure at intermediate width
  vTable.refs.stepsTablePane.clientWidth = 524;
  vTable.refs.stepsTablePane.getBoundingClientRect = () => ({ width: 524, height: 420 });
  vTable.refs.refreshViewport();
  assert.equal(ths[0].style.width, '', 'Col 0 stays auto mid-morph');
  assert.equal(ths[1].style.width, baseCol1, 'Sibling column 1 must stay locked mid-morph');
  // Settle morph -> exact baseline restored
  morphOnNextLayout = false;
  mockPop.classList.remove('is-width-morphing');
  vTable.refs.stepsTablePane.clientWidth = 516;
  vTable.refs.stepsTablePane.getBoundingClientRect = () => ({ width: 516, height: 420 });
  vTable.refs.refreshViewport();
  assert.equal(ths[0].style.width, baseCol0, 'Col 0 must retract to exact baseline width');
  assert.equal(ths[1].style.width, baseCol1, 'Sibling column 1 must stay exact after retraction');
  assert.equal(vTable.refs.stepsTableEl.style.minWidth, baseMinW, 'Table minWidth must retract to exact baseline');

  // 3. telemetryReconcile detects railSig changes on live 2s polls
  const makeTel = (railSig) => ({
    activeConversation: {
      cascadeId: 'conv-multi',
      context: {},
      recentSteps: [makeStep({ stepIndex: 1, railSig })],
      agents: [{ agentId: 'main', isMain: true, recentSteps: [] }],
    },
    conversations: [],
    runningConversations: [],
    settings: {},
  });
  assert.equal(isEquivalentTelemetry(makeTel(''), makeTel('spawn:sub1::')), false);
});

test('readSwarmBoardForCascade parses local board.jsonl entries with @mentions and respects cache clear', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ag-swarm-board-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cid = '55555555-5555-4555-8555-555555555555';
  const swarmDir = join(root, 'antigravity', 'brain', cid, '.system_generated', 'swarm');
  mkdirSync(swarmDir, { recursive: true });
  writeFileSync(
    join(swarmDir, 'board.jsonl'),
    [
      JSON.stringify({ seq: 1, agent: 'coordinator', text: '@auditor 请核查模型排行（暂勿 @panel-critic）', time: '2026-12-21 10:00:00', kind: 'brief' }),
      JSON.stringify({ seq: 2, agent: 'auditor', text: '@panel-critic @coordinator 初稿已提交', time: '2026-12-21 10:02:10' }),
    ].join('\n'),
    'utf8'
  );

  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const modUrl = new URL('../backend/scanner/local-sources.mjs', import.meta.url).href;
  const script = `
    const { readSwarmBoardForCascade, clearScannerLiveCascadeIds } = await import(${JSON.stringify(modUrl)});
    const b1 = readSwarmBoardForCascade(${JSON.stringify(cid)});
    const b2 = readSwarmBoardForCascade(${JSON.stringify(cid)});
    clearScannerLiveCascadeIds();
    const b3 = readSwarmBoardForCascade(${JSON.stringify(cid)});
    process.stdout.write(JSON.stringify({ sameMemo: b1 === b2, freshAfterClear: b1 !== b3, entries: b3?.entries || [] }));
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
    env: {
      ...process.env,
      ANTIGRAVITY_GEMINI_DIR: root,
      USAGE_MONITOR_APP_DATA_DIR: join(root, 'antigravity'),
      USAGE_MONITOR_DATA_DIR: join(root, 'data'),
      ANTIGRAVITY_LS_ADDRESS: 'test.invalid',
    },
  });
  const res = JSON.parse(stdout);
  assert.equal(res.sameMemo, true);
  assert.equal(res.freshAfterClear, true);
  assert.equal(res.entries.length, 2);
  assert.deepEqual(res.entries[0].targets, ['auditor']);
  assert.equal(res.entries[0].kind, 'brief');
  assert.deepEqual(res.entries[1].targets, ['panel-critic', 'coordinator']);
  assert.equal(res.entries[1].snippet, '初稿已提交');
});

test('executeTelemetryAction preserves railEvent, railIncoming, parentAgentId, and railSig through projectDisplayStep', async () => {
  const rootId = '66666666-6666-4666-8666-666666666666';
  const subId = '77777777-7777-4777-8777-777777777777';
  const t0 = Date.now() - 60_000;
  const iso = (deltaMs) => new Date(t0 + deltaMs).toISOString();

  const runtime = backendHarness({
    trajectories: {
      [rootId]: {
        trajectory: {
          steps: [
            { type: 'CORTEX_STEP_TYPE_USER_INPUT', metadata: { createdAt: iso(0) }, userInput: { items: [{ text: '并行排查' }] } },
            {
              type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              status: 'CORTEX_STEP_STATUS_DONE',
              metadata: { createdAt: iso(1_000), finishedGeneratingAt: iso(3_000), modelUsage: { model: 'MODEL_GEMINI_2_5_PRO', inputTokens: 100, outputTokens: 120 } },
              plannerResponse: {
                response: '派发子代理',
                toolCalls: [{ name: 'invoke_subagent', argumentsJson: JSON.stringify({ role: 'Code Auditor' }) }],
              },
            },
            {
              type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT',
              status: 'CORTEX_STEP_STATUS_DONE',
              metadata: { createdAt: iso(4_000) },
              invokeSubagent: {
                conversationId: subId,
                subagents: [{ role: 'Code Auditor', typeName: 'research' }],
              },
            },
            {
              type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              status: 'CORTEX_STEP_STATUS_DONE',
              metadata: { createdAt: iso(22_000), finishedGeneratingAt: iso(24_000), modelUsage: { model: 'MODEL_GEMINI_2_5_PRO', inputTokens: 200, outputTokens: 150 } },
              plannerResponse: { response: '收到回传并汇总' },
            },
          ],
        },
      },
      [subId]: {
        trajectory: {
          steps: [
            { type: 'CORTEX_STEP_TYPE_USER_INPUT', metadata: { createdAt: iso(4_500) }, userInput: { items: [{ text: '检查分组逻辑' }] } },
            {
              type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              status: 'CORTEX_STEP_STATUS_DONE',
              metadata: { createdAt: iso(5_000), finishedGeneratingAt: iso(15_000), modelUsage: { model: 'MODEL_GEMINI_2_5_PRO', inputTokens: 80, outputTokens: 90 } },
              plannerResponse: { response: '排查完毕' },
            },
          ],
        },
      },
    },
    summaries: {
      [rootId]: { stepCount: 4, lastModifiedTime: iso(24_000), status: 'CASCADE_RUN_STATUS_IDLE' },
      [subId]: { stepCount: 2, lastModifiedTime: iso(15_000), status: 'CASCADE_RUN_STATUS_IDLE', parentConversationId: rootId },
    },
  });

  const res = await runtime.executeTelemetryAction({
    conversationId: rootId,
    range: 'all',
    stepDetails: 'full',
    forceRefresh: true,
  });
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  const mainSteps = body.activeConversation?.recentSteps || [];
  const subAgent = (body.activeConversation?.agents || []).find((a) => !a.isMain);
  const subSteps = subAgent?.recentSteps || [];

  assert.ok(mainSteps.some((s) => s.railEvent?.kind === 'spawn' && s.railSig), 'Main spawn step must survive projectDisplayStep');
  assert.ok(mainSteps.some((s) => s.railEvent?.kind === 'receive' && s.railSig), 'Main receive step must survive projectDisplayStep');
  assert.ok(subSteps.some((s) => s.railEvent?.kind === 'return' && s.parentAgentId === 'main'), 'Subagent return step & parentAgentId must survive projectDisplayStep');
  assert.ok(subSteps.some((s) => s.railIncoming?.fromId === 'main'), 'Subagent railIncoming must survive projectDisplayStep');
});

test('attachMultiAgentRailRelations binary-search correlation, #seq boundary matching, and immutable identity preservation', () => {
  const base = 1795600000000;
  const sub1Id = '88888888-8888-4888-8888-888888888881';
  const sub2Id = '88888888-8888-4888-8888-888888888882';

  // Tie-breaking on equal timestamps + out-of-order endMs + #1 must NOT match #10/#1a/#01
  const m1 = makeStep({ stepIndex: 1, createdAtMs: base, totalDurationSec: 40, turnIndex: 1, rootTurnIndex: 1, isTurnStart: true });
  const m2 = makeStep({ stepIndex: 2, createdAtMs: base + 10_000, totalDurationSec: 5, turnIndex: 1, rootTurnIndex: 1 });
  const m3 = makeStep({ stepIndex: 3, createdAtMs: base + 10_000, totalDurationSec: 5, turnIndex: 1, rootTurnIndex: 1 });
  const mPlain = makeStep({ stepIndex: 4, createdAtMs: base + 12_000, totalDurationSec: 1, turnIndex: 1, rootTurnIndex: 1 });
  const w1False = makeStep({
    stepIndex: 1, agentId: sub1Id, agentIndex: 1, agentKind: 'swarm_worker', isSubagent: true,
    createdAtMs: base + 16_000, isTurnStart: true, turnPromptClean: 'Refs #10 #1a #01 should not match seq 1',
  });
  const w1True = makeStep({
    stepIndex: 2, agentId: sub1Id, agentIndex: 1, agentKind: 'swarm_worker', isSubagent: true,
    createdAtMs: base + 17_000, isTurnStart: true, turnPromptClean: 'Board post #1 arrives here',
  });
  const s2a = makeStep({
    stepIndex: 1, agentId: sub2Id, agentIndex: 2, agentKind: 'subagent', isSubagent: true,
    createdAtMs: base + 42_000, totalDurationSec: 2, turnIndex: 1, rootTurnIndex: 1, isTurnStart: true,
  });
  const m4 = makeStep({ stepIndex: 5, createdAtMs: base + 50_000, totalDurationSec: 2, turnIndex: 1, rootTurnIndex: 1 });

  const origCombined1 = [m1, m2, m3, mPlain, w1False, w1True, s2a, m4];
  const combined1 = origCombined1.slice();
  const map1 = attachMultiAgentRailRelations({
    activeCascadeId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    mainStepsForFamily: [m1, m2, m3, mPlain, m4],
    subagentSummaries: [
      { cascadeId: sub1Id, isSwarmWorker: true, swarmMemberName: 'alpha' },
      { cascadeId: sub2Id, parentConversationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', createdTimeMs: base + 41_500 },
    ],
    subAgentTelemetries: [
      { agentId: sub1Id, badgeText: '蜂1', agentLabel: '蜂群 #1 · @alpha', customRole: '@alpha', agentKind: 'swarm_worker' },
      { agentId: sub2Id, badgeText: '子1', agentLabel: '子代理 #1', agentKind: 'subagent', isRunning: false },
    ],
    allCombinedEnrichedSteps: combined1,
    swarmBoard: {
      sig: 'b1',
      entries: [
        { seq: 1, agent: 'coordinator', targets: ['alpha'], timeMs: base + 15_000, kind: 'brief', snippet: 'start alpha' },
      ],
    },
    immutable: true,
  });

  // Orig objects remain completely unmutated in immutable mode
  assert.equal(m1.railEvent, undefined);
  assert.equal(s2a.parentAgentId, undefined);
  // Equal endMs tie (m2 & m3 both end at base + 15_000) picks the later step (m3)
  assert.equal(combined1[1], m2, 'Unannotated m2 keeps original object reference');
  assert.equal(combined1[2].railEvent?.kind, 'spawn', 'Equal endMs tie-break selects last step m3');
  assert.equal(combined1[3], mPlain, 'Unannotated mPlain keeps original object reference');
  // Out-of-order endMs (m1 ends at base+40_000 > m3's base+15_000) accurately matches s2a spawn at base+42_000
  assert.equal(combined1[0].railEvent?.kind, 'spawn', 'Out-of-order endMs step m1 matches s2a spawn via sorted end index');
  assert.deepEqual(combined1[0].railEvent?.targets.map((x) => x.id), [sub2Id]);
  // #1 boundary check skips #10/#1a/#01 on w1False and lands on w1True
  assert.equal(combined1[4].railIncoming, undefined, '#1 must not match #10, #1a, or #01');
  assert.equal(combined1[5].railIncoming?.seq, 1, '#1 matches exact token on w1True');
  assert.equal(combined1[6].railEvent?.kind, 'return');
  assert.equal(combined1[7].railEvent?.kind, 'receive');

  // Second rebuild appending an unrelated tail main step preserves object identity via previous WeakMap
  const m5 = makeStep({ stepIndex: 6, createdAtMs: base + 90_000, totalDurationSec: 2, turnIndex: 2, rootTurnIndex: 2, isTurnStart: true });
  const combined2 = [...origCombined1, m5];
  const map2 = attachMultiAgentRailRelations({
    activeCascadeId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    mainStepsForFamily: [m1, m2, m3, mPlain, m4, m5],
    subagentSummaries: [
      { cascadeId: sub1Id, isSwarmWorker: true, swarmMemberName: 'alpha' },
      { cascadeId: sub2Id, parentConversationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', createdTimeMs: base + 41_500 },
    ],
    subAgentTelemetries: [
      { agentId: sub1Id, badgeText: '蜂1', agentLabel: '蜂群 #1 · @alpha', customRole: '@alpha', agentKind: 'swarm_worker' },
      { agentId: sub2Id, badgeText: '子1', agentLabel: '子代理 #1', agentKind: 'subagent', isRunning: false },
    ],
    allCombinedEnrichedSteps: combined2,
    swarmBoard: {
      sig: 'b1',
      entries: [
        { seq: 1, agent: 'coordinator', targets: ['alpha'], timeMs: base + 15_000, kind: 'brief', snippet: 'start alpha' },
      ],
    },
    immutable: true,
    previous: map1,
  });

  for (let i = 0; i < combined1.length; i += 1) {
    assert.equal(combined2[i], combined1[i], `Prefix step ${i} must preserve exact object identity across rebuilds`);
  }
  assert.equal(combined2[8], m5);
  assert.equal(map2.get(s2a), map1.get(s2a), 'Subagent step reuses previous annotated object reference');
});

test('concurrent spawn and message on the same parent step preserve both fork and cross connectors regardless of order', () => {
  const base = 1795600000000;
  const workerA = '99999999-9999-4999-8999-999999999991';
  const workerB = '99999999-9999-4999-8999-999999999992';

  for (const order of ['message-then-spawn', 'spawn-then-message']) {
    const c1 = makeStep({ stepIndex: 1, createdAtMs: base, totalDurationSec: 5, isTurnStart: true, isRootTurnStart: true });
    const a1 = makeStep({
      stepIndex: 1, agentId: workerA, agentIndex: 1, agentKind: 'swarm_worker', agentBadge: '蜂1', agentLabel: '蜂群 #1 · @alpha',
      isSubagent: true, createdAtMs: base + 8_000, isTurnStart: true, turnPromptClean: '#1 brief alpha',
    });
    const c2 = makeStep({ stepIndex: 2, createdAtMs: base + 20_000, totalDurationSec: 5 });
    const a2 = makeStep({
      stepIndex: 2, agentId: workerA, agentIndex: 1, agentKind: 'swarm_worker', agentBadge: '蜂1', agentLabel: '蜂群 #1 · @alpha',
      isSubagent: true, createdAtMs: base + 28_000, isTurnStart: true, turnIndex: 2, turnPromptClean: '#2 ping alpha',
    });
    const b1 = makeStep({
      stepIndex: 1, agentId: workerB, agentIndex: 2, agentKind: 'swarm_worker', agentBadge: '蜂2', agentLabel: '蜂群 #2 · @beta',
      isSubagent: true, createdAtMs: base + 30_000, isTurnStart: true, turnPromptClean: '#3 brief beta',
    });

    const msgEntry = { seq: 2, agent: 'coordinator', targets: ['alpha'], timeMs: base + 25_500, kind: '', snippet: '追问 alpha' };
    const spawnEntry = { seq: 3, agent: 'coordinator', targets: ['beta'], timeMs: base + 26_000, kind: 'brief', snippet: '派发 beta' };
    const entries =
      order === 'message-then-spawn'
        ? [{ seq: 1, agent: 'coordinator', targets: ['alpha'], timeMs: base + 5_000, kind: 'brief', snippet: '启动 alpha' }, msgEntry, spawnEntry]
        : [{ seq: 1, agent: 'coordinator', targets: ['alpha'], timeMs: base + 5_000, kind: 'brief', snippet: '启动 alpha' }, spawnEntry, msgEntry];

    attachMultiAgentRailRelations({
      activeCascadeId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      mainStepsForFamily: [c1, c2],
      subagentSummaries: [
        { cascadeId: workerA, isSwarmWorker: true, swarmMemberName: 'alpha' },
        { cascadeId: workerB, isSwarmWorker: true, swarmMemberName: 'beta' },
      ],
      subAgentTelemetries: [
        { agentId: workerA, badgeText: '蜂1', agentLabel: '蜂群 #1 · @alpha', customRole: '@alpha', agentKind: 'swarm_worker', isRunning: true },
        { agentId: workerB, badgeText: '蜂2', agentLabel: '蜂群 #2 · @beta', customRole: '@beta', agentKind: 'swarm_worker', isRunning: true },
      ],
      allCombinedEnrichedSteps: [c1, a1, c2, a2, b1],
      swarmBoard: { sig: order, entries },
    });

    assert.equal(c2.railEvent?.kind, 'spawn', `${order}: primary kind stays deterministic`);
    assert.equal(c2.railEvent?.events?.length, 2, `${order}: both spawn and message events must be preserved`);
    assert.deepEqual(
      c2.railEvent.events.map((e) => [e.kind, e.targets.map((t) => t.id)]),
      [['spawn', [workerB]], ['message', [workerA]]],
      `${order}: spawn targets and message targets must remain separated`
    );

    // Display order (newest first): [b1, a2, c2, a1, c1]
    const displaySteps = [b1, a2, c2, a1, c1];
    const layout = computeStepBranchRailLayout(displaySteps, { isBranchMode: true, useRootTurn: true });
    const c2Row = layout.rows[2];
    const laneA = layout.childSpans.get(workerA).lane;
    const laneB = layout.childSpans.get(workerB).lane;
    assert.ok(
      c2Row.connectors.some((c) => c.type === 'fork' && c.fromLane === 0 && c.toLane === laneB),
      `${order}: coordinator step must draw fork curve to newly spawned worker B`
    );
    assert.ok(
      c2Row.connectors.some((c) => c.type === 'cross' && c.fromLane === 0 && c.toLane === laneA),
      `${order}: coordinator step must ALSO draw horizontal cross to messaged worker A`
    );
    assert.equal(
      c2Row.connectors.some((c) => c.type === 'cross' && c.toLane === laneB),
      false,
      `${order}: spawned worker B must not get a bogus cross connector`
    );
    const prevLocale = i18nStore.getState().locale;
    setI18nLanguage('zh-CN');
    try {
      const tip = buildBranchRailTooltipData(layout, displaySteps, 2);
      assert.match(tip.relationText, /派发 → 蜂群 #2/, `${order}: tooltip must mention spawn`);
      assert.match(tip.relationText, /发送消息 → 蜂群 #1/, `${order}: tooltip must mention message`);
    } finally {
      setI18nLanguage(prevLocale);
    }
  }
});

test('missing or filtered-out parentAgentId falls back to lane 0 matching tooltip instead of unrelated lane 1', () => {
  const prevLocale = i18nStore.getState().locale;
  setI18nLanguage('zh-CN');
  try {
    const unrelatedSub = 'aaaaaaaa-1111-4111-8111-111111111111';
    const missingParent = 'bbbbbbbb-2222-4222-8222-222222222222';
    const nestedChild = 'cccccccc-3333-4333-8333-333333333333';
    const nestedSide = 'dddddddd-4444-4444-8444-444444444444';

    // Display order (newest first): unrelatedSub sits on lane 1; nestedChild & nestedSide have filtered-out parentAgentId
    const displaySteps = [
      makeStep({
        stepIndex: 5, createdAtMs: 1795600050000,
        railEvent: { kind: 'receive', targets: [], froms: [{ id: nestedChild, badge: '子2', label: '子代理 #2' }], seqs: [], summary: '' },
        railSig: `receive::${nestedChild}:`,
      }),
      makeStep({
        stepIndex: 1, agentId: nestedSide, agentIndex: 3, agentKind: 'side_question', agentBadge: '旁1', agentLabel: '旁路提问 #1',
        isSubagent: true, isSideQuestion: true, parentAgentId: missingParent, createdAtMs: 1795600040000,
        railEvent: { kind: 'side', targets: [], froms: [{ id: missingParent, badge: '子0', label: '已筛选父代理' }], seqs: [], summary: '' },
        railSig: `side::${missingParent}:`,
      }),
      makeStep({
        stepIndex: 1, agentId: nestedChild, agentIndex: 2, agentKind: 'subagent', agentBadge: '子2', agentLabel: '子代理 #2',
        isSubagent: true, parentAgentId: missingParent, createdAtMs: 1795600030000,
        railEvent: { kind: 'message', targets: [{ id: missingParent, badge: '子0', label: '已筛选父代理' }], froms: [], seqs: [], summary: '' },
        railSig: `message:${missingParent}::`,
      }),
      makeStep({
        stepIndex: 1, agentId: unrelatedSub, agentIndex: 1, agentKind: 'subagent', agentBadge: '子1', agentLabel: '子代理 #1',
        isSubagent: true, parentAgentId: 'main', createdAtMs: 1795600020000,
      }),
      makeStep({
        stepIndex: 1, createdAtMs: 1795600010000, isTurnStart: true, isRootTurnStart: true,
        railEvent: {
          kind: 'spawn',
          targets: [
            { id: unrelatedSub, badge: '子1', label: '子代理 #1' },
            { id: nestedChild, badge: '子2', label: '子代理 #2' },
          ],
          froms: [],
          seqs: [],
          summary: '',
        },
        railSig: `spawn:${unrelatedSub},${nestedChild}::`,
      }),
    ];

    const layout = computeStepBranchRailLayout(displaySteps, { isBranchMode: true, useRootTurn: true });
    const laneUnrelated = layout.childSpans.get(unrelatedSub).lane;
    const laneNested = layout.childSpans.get(nestedChild).lane;
    const laneSide = layout.childSpans.get(nestedSide).lane;
    assert.equal(laneUnrelated, 1);
    assert.notEqual(laneNested, laneUnrelated);

    const forkToNested = layout.rows[4].connectors.find((c) => c.type === 'fork' && c.toLane === laneNested);
    assert.ok(forkToNested, 'Fork curve to nestedChild must exist');
    assert.equal(forkToNested.fromLane, 0, 'Filtered-out parent must fork from lane 0 (Main), not unrelated lane 1');

    const mergeFromNested = layout.rows[0].connectors.find((c) => c.type === 'merge' && c.fromLane === laneNested);
    assert.ok(mergeFromNested, 'Merge curve from nestedChild must exist');
    assert.equal(mergeFromNested.toLane, 0, 'Filtered-out parent must merge into lane 0 (Main), not unrelated lane 1');

    const sideConn = layout.rows[1].connectors.find((c) => c.type === 'side' && c.toLane === laneSide);
    assert.ok(sideConn, 'Side connector must exist');
    assert.equal(sideConn.fromLane, 0, 'Side question with filtered-out parent must attach to lane 0');

    // Message to filtered-out non-main agent must not draw a bogus cross connector to unrelated lane 1 or lane 0
    assert.equal(
      layout.rows[2].connectors.some((c) => c.type === 'cross'),
      false,
      'Message targeting a filtered-out non-main agent must not draw a bogus cross connector'
    );

    const tip = buildBranchRailTooltipData(layout, displaySteps, 2);
    assert.ok(tip, 'Tooltip data must render cleanly');
  } finally {
    setI18nLanguage(prevLocale);
  }
});

test('telemetryActions bounds stepsOmitted retry to at most 1 retry across fetchTelemetry and selectConversation', async () => {
  const prevWin = globalThis.window;
  const prevFetch = globalThis.fetch;
  const requests = [];

  try {
    globalThis.window = {
      location: { protocol: 'http:', origin: 'http://127.0.0.1:41000', pathname: '/' },
      [WINDOW_BRIDGE_KEY]: {
        port: 49993,
        token: 'tok-bounded-retry',
        transportMode: 'http',
        [WINDOW_BRIDGE_ENDPOINT_KEY]: LOCAL_ENDPOINT_ID,
      },
    };
    globalThis.fetch = async (url) => {
      const urlStr = String(url);
      requests.push(urlStr);
      const isConvScope = urlStr.includes('scope=conversation');
      const bodyObj = {
        endpoint: { id: LOCAL_ENDPOINT_ID, isRemote: false, label: '' },
        ...(isConvScope ? { scope: 'conversation' } : {}),
        stepsOmitted: true,
        activeConversation: {
          cascadeId: 'bounded-cid',
          stepCount: 3,
          recentSteps: undefined,
        },
        conversations: [{ cascadeId: 'bounded-cid' }],
        quotas: { pools: [] },
      };
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => bodyObj,
        text: async () => JSON.stringify(bodyObj),
      };
    };

    const {
      fetchTelemetry,
      selectConversation,
      setOverlayStepsDemand,
      invalidateTelemetryPoll,
      resetTelemetryForEndpointSwitch,
    } = await import('../src/store/telemetryActions.js');

    resetTelemetryForEndpointSwitch();
    setOverlayStepsDemand(true);

    // 1. Normal poll: initial request + at most 1 retry = 2 requests total
    requests.length = 0;
    await fetchTelemetry({ force: false });
    assert.equal(requests.length, 2, 'fetchTelemetry(force:false) must cap persistent stepsOmitted retries at 1');

    // 2. Force poll: initial request + at most 1 deferred retry = 2 requests total
    requests.length = 0;
    await fetchTelemetry({ force: true });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(requests.length, 2, 'fetchTelemetry(force:true) must cap persistent stepsOmitted retries at 1');

    // 3. selectConversation: initial scope=conversation request + at most 1 fallback fetch = 2 requests total
    requests.length = 0;
    await selectConversation('bounded-cid');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(requests.length, 2, 'selectConversation must cap persistent stepsOmitted retries at 1');

    setOverlayStepsDemand(false);
    invalidateTelemetryPoll();
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    globalThis.fetch = prevFetch;
  }
});

test('large-session branch rail layout stays fast with sweep-line and caches unchanged rail inputs', () => {
  const N = 9000;
  const subCount = 24;
  const base = 1795600000000;
  const steps = new Array(N);
  // Build 9,000 steps in display order (newest at index 0, oldest at N-1) with 24 staggered subagents
  for (let i = 0; i < N; i += 1) {
    const chrono = N - 1 - i;
    const turnIndex = Math.floor(chrono / 150) + 1;
    const isStart = chrono % 150 === 0;
    const subBucket = chrono % 15 === 3 ? (Math.floor(chrono / 375) % subCount) + 1 : 0;
    if (subBucket > 0) {
      steps[i] = makeStep({
        stepIndex: chrono + 1,
        agentId: `sub-${subBucket}`,
        agentIndex: subBucket,
        agentKind: 'subagent',
        agentBadge: `子${subBucket}`,
        agentLabel: `子代理 #${subBucket}`,
        isSubagent: true,
        parentAgentId: 'main',
        createdAtMs: base + chrono * 1000,
        turnIndex: 1,
        rootTurnIndex: turnIndex,
        isTurnStart: false,
        isRootTurnStart: false,
      });
    } else {
      steps[i] = makeStep({
        stepIndex: chrono + 1,
        createdAtMs: base + chrono * 1000,
        turnIndex,
        rootTurnIndex: turnIndex,
        isTurnStart: isStart,
        isRootTurnStart: isStart,
      });
    }
  }

  const t0 = performance.now();
  const layout = computeStepBranchRailLayout(steps, { isBranchMode: true, useRootTurn: true });
  const elapsedMs = performance.now() - t0;

  assert.ok(layout, 'Layout must be produced for 9,000-step multi-agent session');
  assert.equal(layout.rows.length, N);
  assert.ok(layout.laneCount >= 2 && layout.laneCount <= 4);
  assert.ok(elapsedMs < 500, `9,000-step sweep-line rail layout should finish well under 500ms, got ${elapsedMs.toFixed(1)}ms`);

  // Structural rail input equality check detects unchanged copy vs rail-relevant mutation
  const clonedWithMetricUpdate = steps.slice();
  clonedWithMetricUpdate[0] = { ...steps[0], costUsd: 9.99, tokPerSec: 120 };
  assert.equal(
    isSameBranchRailInput(steps, clonedWithMetricUpdate, true),
    true,
    'Non-rail metric updates in a fresh array must reuse cached branchRailLayout'
  );
  const clonedWithRailChange = steps.slice();
  clonedWithRailChange[0] = { ...steps[0], railSig: 'spawn:sub-1::' };
  assert.equal(
    isSameBranchRailInput(steps, clonedWithRailChange, true),
    false,
    'Rail-relevant changes must invalidate cached branchRailLayout'
  );
});

test('activity-only polls reuse family turns, rails and metrics while refreshing the active agent', async (t) => {
  const { buildActiveConversationAssembly, clearConversationAssemblyMemo } = await import('../backend/telemetry/agents.mjs');
  const { createStepModelResolver } = await import('../backend/pricing/model-pricing.mjs');
  t.after(clearConversationAssemblyMemo);
  const running = 'CASCADE_RUN_STATUS_RUNNING';
  const start = 1795600000000;
  const step = (i, delta) => makeStep({
    stepIndex: i, createdAtMs: start + delta, isTurnStart: i === 0, modelKey: 'MODEL_PLACEHOLDER_M26', nativeTtftSec: 1,
  });
  const root = { steps: [step(0, 0), step(1, 10000)] };
  const worker = { steps: [step(0, 3000)] };
  const empty = { steps: [] };
  const summary = {
    status: running, liveActivity: { phase: 'thinking' },
    subagents: [
      { cascadeId: 'worker', status: running, parentConversationId: 'root', liveActivity: { phase: 'tool' } },
      { cascadeId: 'empty', status: running, lastModifiedMs: start + 1000 },
    ],
  };
  const modelInputs = { dynamicModelMap: new Map() };
  const read = (endpointId, omitSteps = false) => buildActiveConversationAssembly({
    endpointId, activeCascadeId: 'root', activeConvSummary: summary, activeEntry: root,
    knownUpstreamByModelKey: new Map(), modelInputs, resolveStepModel: createStepModelResolver(modelInputs.dynamicModelMap),
    cacheStore: { getHydratedTrajectoryEntryByLower: cid => ({ entry: cid === 'worker' ? worker : empty }) },
    omitSteps,
  }).activeConversation;
  const first = read('hot');
  assert.equal(first.aggregated.liveActivity.agentId, 'worker');
  assert.equal(first.agents[1].recentSteps[0].parentAgentId, 'main');
  assert.equal(first.agents[1].recentSteps[0].rootTurnIndex, 1);
  summary.liveActivity = { phase: 'waiting', waitingApproval: true };
  summary.subagents[0].liveActivity = { phase: 'thinking', detail: 'working' };
  summary.subagents[1].lastModifiedMs = start + 15000;
  const updated = read('hot', true);
  assert.deepStrictEqual(updated, read('fresh'));
  assert.strictEqual(read('hot'), updated);
  assert.strictEqual(updated.recentSteps, first.recentSteps);
  assert.strictEqual(updated.agents[1].recentSteps, first.agents[1].recentSteps);
  for (const key of ['speedSummary', 'ttftSummary', 'modelBreakdown']) {
    assert.strictEqual(updated.aggregated[key], first.aggregated[key]);
  }
  assert.equal(updated.promptCache.waitingApproval, true);
  assert.equal(first.promptCache.waitingApproval, false);
  assert.equal(updated.agents[1].liveActivity.detail, 'working');
  assert.equal(updated.aggregated.liveActivity.agentId, 'empty');
  assert.equal(updated.aggregated.liveActivity.startedAtMs, start + 15000);
  assert.equal(updated.aggregated.liveActivity.parallelCount, 2);

  summary.status = summary.subagents[0].status = summary.subagents[1].status = 'IDLE';
  const idle = read('hot');
  assert.notStrictEqual(idle.recentSteps, updated.recentSteps);
  assert.equal(idle.aggregated.activeAgentId, 'empty');
  summary.subagents[1].lastModifiedMs = start;
  const moved = read('hot');
  assert.strictEqual(moved.recentSteps, idle.recentSteps);
  assert.equal(moved.aggregated.activeAgentId, 'main');
  assert.deepStrictEqual(moved, read('fresh-idle'));
  summary.subagents[0].parentConversationId = 'empty';
  const reparented = read('hot');
  assert.equal(reparented.agents[1].recentSteps[0].parentAgentId, 'empty');
  assert.notStrictEqual(reparented.recentSteps, moved.recentSteps);
});

test('multi-agent backend rebuild preserves reduceActiveModels prefix cache and accurate modelBreakdown', async () => {
  const rootId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const subId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const t0 = Date.now() - 120_000;
  const iso = (deltaMs) => new Date(t0 + deltaMs).toISOString();

  const rootRawSteps = [
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', metadata: { createdAt: iso(0) }, userInput: { items: [{ text: '分析缓存' }] } },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: iso(1_000), finishedGeneratingAt: iso(3_000), modelUsage: { model: 'MODEL_GEMINI_2_5_PRO', inputTokens: 100, outputTokens: 120 } },
      plannerResponse: { response: '派发调研' },
    },
    {
      type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: iso(4_000) },
      invokeSubagent: { conversationId: subId, subagents: [{ role: 'Auditor', typeName: 'research' }] },
    },
  ];
  const subRawSteps = [
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', metadata: { createdAt: iso(4_500) }, userInput: { items: [{ text: '审计子任务' }] } },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: iso(5_000), finishedGeneratingAt: iso(10_000), modelUsage: { model: 'MODEL_GEMINI_2_5_PRO', inputTokens: 80, outputTokens: 90 } },
      plannerResponse: { response: '完成子任务' },
    },
  ];

  const runtime = backendHarness({
    trajectories: {
      [rootId]: { trajectory: { steps: rootRawSteps } },
      [subId]: { trajectory: { steps: subRawSteps } },
    },
    summaries: {
      [rootId]: { stepCount: rootRawSteps.length, lastModifiedTime: iso(12_000), status: 'CASCADE_RUN_STATUS_RUNNING' },
      [subId]: { stepCount: subRawSteps.length, lastModifiedTime: iso(10_000), status: 'CASCADE_RUN_STATUS_IDLE', parentConversationId: rootId },
    },
  });

  const res1 = await runtime.executeTelemetryAction({ conversationId: rootId, range: 'all', stepDetails: 'full', forceRefresh: true });
  assert.equal(res1.status, 200);
  const body1 = JSON.parse(res1.body);
  assert.equal(body1.activeConversation.aggregated.modelBreakdown[0].calls, 2);

  // Append a receive step to root and rebuild: subagent return/receive activates without corrupting prefix-cached modelBreakdown
  rootRawSteps.push({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: { createdAt: iso(12_000), finishedGeneratingAt: iso(14_000), modelUsage: { model: 'MODEL_GEMINI_2_5_PRO', inputTokens: 200, outputTokens: 150 } },
    plannerResponse: { response: '收到回传' },
  });
  runtime.state.summaries[rootId].stepCount = rootRawSteps.length;
  runtime.state.summaries[rootId].lastModifiedTime = iso(14_000);
  runtime.state.summaries[rootId].status = 'CASCADE_RUN_STATUS_IDLE';

  const res2 = await runtime.executeTelemetryAction({ conversationId: rootId, range: 'all', stepDetails: 'full', forceRefresh: true });
  assert.equal(res2.status, 200);
  const body2 = JSON.parse(res2.body);
  assert.equal(body2.activeConversation.aggregated.modelBreakdown[0].calls, 3);
  assert.ok(body2.activeConversation.recentSteps.some((s) => s.railEvent?.kind === 'receive'));
  const sub2 = body2.activeConversation.agents.find((a) => !a.isMain);
  assert.ok(sub2.recentSteps.some((s) => s.railEvent?.kind === 'return'));

  // Direct pointer-equality check: running reduceActiveModels before rail cloning guarantees === prefix hits
  const { assignFamilyTurns, reduceActiveModels } = await import('../backend/telemetry/prefix.mjs');
  const resolveMockModel = (st) => ({
    key: st.modelKey || 'gemini-2.5-pro',
    label: st.modelLabel || 'Gemini 2.5 Pro',
    short: st.modelShort || '2.5-pro',
    family: 'Gemini',
    upstream: '',
    pricing: { input: 1, output: 2, cacheRead: 0.1 },
  });
  const mainBase = makeStep({ stepIndex: 1, createdAtMs: t0 + 1_000, turnIndex: 1, isTurnStart: true });
  const subBase = makeStep({
    stepIndex: 1, agentId: subId, agentIndex: 1, isSubagent: true, createdAtMs: t0 + 5_000, turnIndex: 1, isTurnStart: true,
  });
  const combinedA = [mainBase, subBase];
  const turnsA = assignFamilyTurns([mainBase], combinedA, null);
  const modelInputA = combinedA.slice();
  const modelsA = reduceActiveModels(modelInputA, resolveMockModel, null);
  const railsA = attachMultiAgentRailRelations({
    activeCascadeId: rootId,
    mainStepsForFamily: [turnsA.get(mainBase) || mainBase],
    subagentSummaries: [{ cascadeId: subId, parentConversationId: rootId }],
    subAgentTelemetries: [{ agentId: subId, badgeText: '子1', agentLabel: '子代理 #1', isRunning: true }],
    allCombinedEnrichedSteps: combinedA,
    immutable: true,
    previous: null,
  });

  // Poll 2: subagent finishes (railEvent changes from none -> return) & root adds a receive step
  const mainRecv = makeStep({ stepIndex: 2, createdAtMs: t0 + 12_000, turnIndex: 1 });
  const combinedB = [mainBase, subBase, mainRecv];
  const turnsB = assignFamilyTurns([mainBase, mainRecv], combinedB, turnsA);
  const modelInputB = combinedB.slice();
  assert.equal(modelInputB[0], modelsA.steps[0], 'Main prefix step keeps exact === identity before reduceActiveModels');
  assert.equal(modelInputB[1], modelsA.steps[1], 'Subagent prefix step keeps exact === identity before reduceActiveModels even when rail annotations will change');
  const modelsB = reduceActiveModels(modelInputB, resolveMockModel, modelsA);
  assert.equal(modelsB.rows[0].calls, 3);
  attachMultiAgentRailRelations({
    activeCascadeId: rootId,
    mainStepsForFamily: [mainBase, mainRecv].map((s) => turnsB.get(s) || s),
    subagentSummaries: [{ cascadeId: subId, parentConversationId: rootId }],
    subAgentTelemetries: [{ agentId: subId, badgeText: '子1', agentLabel: '子代理 #1', isRunning: false }],
    allCombinedEnrichedSteps: combinedB,
    immutable: true,
    previous: railsA,
  });
  assert.equal(combinedB[0], combinedA[0], 'Unchanged spawn main step keeps exact === identity through previous WeakMap');
  assert.equal(combinedB[1].railEvent?.kind, 'return', 'Newly finished subagent step receives return event');
});

test('Virtualized StepTableWidget scopes model column sizer width to visible viewport with 500ms scroll debounce', async (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevLocale = i18nStore.getState().locale;
  const dom = createMockDom();
  globalThis.document = dom.document;
  globalThis.window = dom.window;
  setI18nLanguage('zh-CN');
  t.after(() => {
    setI18nLanguage(prevLocale);
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  let layoutChangeCount = 0;
  let lastLayoutMeta = null;
  const mockHost = document.createElement('div');
  const vTable = StepTableWidget({
    standalone: false,
    disableVirtualization: false,
    onLayoutChange: (meta) => {
      layoutChangeCount += 1;
      lastLayoutMeta = meta || null;
    },
  });
  mockHost.appendChild(vTable.refs.stepsTablePane);
  t.after(() => vTable.destroy());

  const longModelName = 'gemini-4-neon-worker-ultra-extended-experimental-preview-v99';
  const shortModelName = 'gemini-4-neon';
  const rows = [];
  for (let i = 0; i < 180; i += 1) {
    const isRareLong = i === 125;
    rows.push(
      makeStep({
        stepIndex: 180 - i,
        createdAtMs: 1_710_000_000_000 + (180 - i) * 1000,
        modelKey: isRareLong ? longModelName : shortModelName,
        modelLabel: isRareLong ? longModelName : shortModelName,
        modelShort: isRareLong ? longModelName : shortModelName,
        isSubagent: isRareLong,
        agentId: isRareLong ? 'sub-rare' : 'main',
        agentIndex: isRareLong ? 1 : 0,
      })
    );
  }

  vTable.refs.stepsTablePane.clientWidth = 520;
  vTable.refs.stepsTablePane.clientHeight = 320;
  vTable.refs.stepsTablePane.scrollTop = 0;
  vTable.refs.stepsTablePane.getBoundingClientRect = () => ({ width: 520, height: 320 });
  vTable.refs.syncTableHeaderColumns(DEFAULT_STEP_COLUMN_KEYS);

  const readSizerModelText = () => {
    const sizerRow = vTable.refs.stepsTbody.querySelector('tr.step-vsizer');
    const nameEl = sizerRow?.querySelector('.step-model-name');
    return nameEl?.textContent || '';
  };

  const ths = vTable.refs.stepsTheadRow.children || [];
  const mockThWidths = [86, 108, 62, 46, 108, 48, 52];
  for (let i = 0; i < ths.length; i += 1) {
    const baseW = mockThWidths[i] || 60;
    const isModelCol = DEFAULT_STEP_COLUMN_KEYS[i] === 'model';
    ths[i].getBoundingClientRect = () => ({
      width: isModelCol && readSizerModelText() === longModelName ? 220 : baseW,
      height: 28,
    });
    ths[i].offsetWidth = baseW;
  }
  const getMockTableW = () => (readSizerModelText() === longModelName ? 632 : 520);
  vTable.refs.stepsTableEl.getBoundingClientRect = () => ({
    width: getMockTableW(),
    height: 320,
  });
  Object.defineProperty(vTable.refs.stepsTableEl, 'offsetWidth', {
    configurable: true,
    get: getMockTableW,
  });
  Object.defineProperty(vTable.refs.stepsTableEl, 'scrollWidth', {
    configurable: true,
    get: getMockTableW,
  });

  vTable.refs.renderStepTable(rows, 'conv-model-window', DEFAULT_STEP_COLUMN_KEYS, 'zh-CN', {
    hasSubagents: true,
    isMergedMultiAgents: true,
    showStepTurnRail: false,
    showStepAgentBadge: true,
  });

  vTable.refs.refreshViewport();
  const modelColIdx = DEFAULT_STEP_COLUMN_KEYS.indexOf('model');
  assert.equal(readSizerModelText(), shortModelName, 'Off-screen rare long subagent model must not widen initial sizer');
  assert.equal(ths[modelColIdx].style.width, '108.00px');
  assert.equal(layoutChangeCount, 0);

  // Fast flick past rare long model row (index 125; mock-dom tr height calibrates to 26px) and back within 500ms must not widen or trigger layout change
  vTable.refs.stepsTablePane.scrollTop = 122 * 26;
  vTable.refs.stepsTablePane.dispatchEvent?.({ type: 'scroll' });
  assert.equal(readSizerModelText(), shortModelName, 'Fast scroll must defer model width expansion');
  assert.equal(layoutChangeCount, 0);
  vTable.refs.stepsTablePane.scrollTop = 0;
  vTable.refs.stepsTablePane.dispatchEvent?.({ type: 'scroll' });
  await new Promise((r) => setTimeout(r, 550));
  assert.equal(readSizerModelText(), shortModelName, 'Returning within 500ms cancels pending model width expansion');
  assert.equal(layoutChangeCount, 0);

  // Scroll to rare long model row and settle 500ms -> sizer expands to long model name & relocks
  vTable.refs.stepsTablePane.scrollTop = 122 * 26;
  vTable.refs.stepsTablePane.dispatchEvent?.({ type: 'scroll' });
  await new Promise((r) => setTimeout(r, 550));
  assert.equal(readSizerModelText(), longModelName, 'Settling on rare long model expands sizer to fit visible model');
  assert.equal(ths[modelColIdx].style.width, '220.00px');
  assert.equal(layoutChangeCount, 1);
  assert.equal(lastLayoutMeta?.sync, true);

  // Scroll back to short-model top and settle 500ms -> sizer shrinks back cleanly
  vTable.refs.stepsTablePane.scrollTop = 0;
  vTable.refs.stepsTablePane.dispatchEvent?.({ type: 'scroll' });
  await new Promise((r) => setTimeout(r, 550));
  assert.equal(readSizerModelText(), shortModelName, 'Scrolling away shrinks model sizer back to visible model');
  assert.equal(ths[modelColIdx].style.width, '108.00px');
  assert.equal(layoutChangeCount, 2);
});

test('StepTableWidget calibrates row height synchronously on first visible render and isolates overscan models via .is-measuring-cols', async (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const dom = createMockDom();
  const pendingRafs = [];
  globalThis.document = dom.document;
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: () => ({ getPropertyValue: () => '', paddingLeft: '0', paddingRight: '0', transform: 'none' }),
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.requestAnimationFrame = (fn) => {
    pendingRafs.push(fn);
    return pendingRafs.length;
  };
  globalThis.cancelAnimationFrame = () => {};
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  });

  const { StepTableWidget } = await import('../src/components/widgets/StepTableWidget.js');
  const { DEFAULT_STEP_COLUMN_KEYS } = await import('../src/registries/stepColumnRegistry.js');

  const mockPop = dom.document.createElement('div');
  mockPop.className = 'wm-popover-panel';
  dom.document.body.appendChild(mockPop);
  const vTable = StepTableWidget({ standalone: false });
  mockPop.appendChild(vTable.refs.stepsTablePane);
  t.after(() => vTable.destroy());

  // At estimated 28px/row, 400px viewport (minus 28px thead = 372px) covers rows 0..13 (14 rows).
  // At real calibrated 26px/row, 372px covers rows 0..14 (15 rows). Put wider model at row 14 + ultra-long model in overscan row 22.
  const midModel = 'gemini-4-carbon-high';
  const overscanLongModel = 'gemini-4-neon-worker-overscan-only-super-long-v99';
  const rows = [];
  for (let i = 0; i < 120; i += 1) {
    const model = i === 14 ? midModel : i === 22 ? overscanLongModel : 'gemini-4-neon';
    rows.push(
      makeStep({
        stepIndex: 120 - i,
        createdAtMs: 1_710_000_000_000 + (120 - i) * 1000,
        modelKey: model,
        modelLabel: model,
        modelShort: model,
      })
    );
  }

  vTable.refs.stepsTablePane.clientWidth = 520;
  vTable.refs.stepsTablePane.clientHeight = 400;
  vTable.refs.stepsTablePane.scrollTop = 0;
  vTable.refs.stepsTablePane.getBoundingClientRect = () => ({ width: 520, height: 400 });
  vTable.refs.syncTableHeaderColumns(DEFAULT_STEP_COLUMN_KEYS);

  let sawMeasuringClass = false;
  const ths = vTable.refs.stepsTheadRow.children || [];
  for (let i = 0; i < ths.length; i += 1) {
    ths[i].getBoundingClientRect = () => {
      if (vTable.refs.stepsTableEl.classList.contains('is-measuring-cols')) {
        sawMeasuringClass = true;
      }
      return { width: 72, height: 28 };
    };
    ths[i].offsetWidth = 72;
  }
  vTable.refs.stepsTableEl.getBoundingClientRect = () => ({ width: 504, height: 400 });
  Object.defineProperty(vTable.refs.stepsTableEl, 'offsetWidth', { configurable: true, get: () => 504 });
  Object.defineProperty(vTable.refs.stepsTableEl, 'scrollWidth', { configurable: true, get: () => 504 });

  // Render synchronously BEFORE any rAF fires
  vTable.refs.renderStepTable(rows, 'conv-sync-cal', DEFAULT_STEP_COLUMN_KEYS, 'zh-CN', {
    hasSubagents: false,
    isMergedMultiAgents: false,
    showStepTurnRail: false,
    showStepAgentBadge: false,
  });

  const sizerBeforeRaf = vTable.refs.stepsTbody.querySelector('tr.step-vsizer .step-model-name')?.textContent;
  assert.equal(
    sizerBeforeRaf,
    midModel,
    'Synchronous Frame-0 row height calibration must include row 14 immediately without waiting for rAF, while excluding overscan row 22'
  );

  // Locking columns on a non-branch virtualized table still toggles .is-measuring-cols to shield overscan rows
  vTable.refs.refreshViewport();
  assert.equal(sawMeasuringClass, true, 'lockColumnWidthsIfNeeded applies .is-measuring-cols on virtualized tables');
  assert.equal(
    vTable.refs.stepsTableEl.classList.contains('is-measuring-cols'),
    false,
    '.is-measuring-cols is cleaned up immediately after measurement'
  );
});
