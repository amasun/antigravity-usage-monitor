import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractLiveActivity,
  isParkedOnSwarmWait,
  parseSwarmWorkerRole,
} from '../backend/metrics/activity.mjs';
import { extractModelSteps } from '../backend/metrics/model-steps.mjs';
import { summarizeToolCall } from '../backend/metrics/tool-summary.mjs';
import { readLocalSqliteTrajectory } from '../backend/storage/sqlite/native-trajectory.mjs';
import { readLocalSummarySnapshot } from '../backend/storage/sqlite/native-summary.mjs';
import { createTrajectoryCacheStore } from '../backend/storage/cache/store.mjs';
import { activeTasksMemo, readCachedActiveBackgroundTasks } from '../backend/scanner/incremental-activity.mjs';
import { clearScannerRuntimeMemos } from '../backend/scanner/scan-conversations.mjs';
import {
  parkedSwarmMemo, readTranscriptParkedState, readTranscriptTailSteps, transcriptTailMemo,
} from '../backend/scanner/transcript-recovery.mjs';
import { buildRunningConversationViews } from '../backend/telemetry/views.mjs';
import { backendHarness } from './backend-harness.mjs';
import { createMockDom } from './mock-dom.mjs';
import { i18nStore, setI18nLanguage } from '../src/i18n/index.js';
import { formatAgentBadgeText, formatAgentLabel, formatConversationMeta, formatLiveActivityLabel } from '../src/domain/agentPresentation.js';
import { isEquivalentTelemetry } from '../src/store/telemetryReconcile.js';
import { resolveHostRouteMatch } from '../src/domain/telemetrySelectors.js';
import { telemetryStore } from '../src/store/telemetryState.js';
import { uiStore } from '../src/store/uiStore.js';
import { LiveActivityWidget } from '../src/components/widgets/LiveActivityWidget.js';
import { TopSessionHeader } from '../src/components/layout/TopSessionHeader.js';

function encodeVarint(val) {
  let v = BigInt(val);
  if (v < 0n) v = BigInt.asUintN(64, v);
  const out = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

function encodeFieldVarint(fieldNo, val) {
  return Buffer.concat([encodeVarint((fieldNo << 3) | 0), encodeVarint(val)]);
}

function encodeFieldBytes(fieldNo, bufOrStr) {
  const b = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8');
  return Buffer.concat([encodeVarint((fieldNo << 3) | 2), encodeVarint(b.length), b]);
}

function encodeTimestamp(sec, nanos = 0) {
  return Buffer.concat([encodeFieldVarint(1, sec), ...(nanos ? [encodeFieldVarint(2, nanos)] : [])]);
}

function encodeStepMeta({
  createdSec,
  finishedSec,
  stepIndex,
  originCascadeId = '',
  modelEnumInt = 0,
  inputTokens = 0,
  cacheReadTokens = 0,
  outputTokens = 0,
  toolCallName = '',
  toolCallArgsJson = '',
}) {
  const parts = [encodeFieldBytes(1, encodeTimestamp(createdSec))];
  if (finishedSec) {
    parts.push(encodeFieldBytes(7, encodeTimestamp(finishedSec)));
  }
  if (modelEnumInt || inputTokens || cacheReadTokens || outputTokens) {
    const muParts = [];
    if (modelEnumInt) muParts.push(encodeFieldVarint(1, modelEnumInt));
    if (inputTokens) muParts.push(encodeFieldVarint(2, inputTokens));
    if (outputTokens) muParts.push(encodeFieldVarint(3, outputTokens));
    if (cacheReadTokens) muParts.push(encodeFieldVarint(5, cacheReadTokens));
    muParts.push(encodeFieldVarint(6, 24));
    parts.push(encodeFieldBytes(9, Buffer.concat(muParts)));
  }
  const siParts = [encodeFieldVarint(2, stepIndex)];
  if (originCascadeId) {
    siParts.push(encodeFieldBytes(4, originCascadeId));
  }
  parts.push(encodeFieldBytes(20, Buffer.concat(siParts)));
  if (toolCallName) {
    const tcParts = [encodeFieldBytes(1, 'call-1'), encodeFieldBytes(2, toolCallName)];
    if (toolCallArgsJson) tcParts.push(encodeFieldBytes(3, toolCallArgsJson));
    parts.push(encodeFieldBytes(4, Buffer.concat(tcParts)));
  }
  return Buffer.concat(parts);
}

function encodeSystemMessagePayload(text) {
  return encodeFieldBytes(114, encodeFieldBytes(1, text));
}

function encodeSummaryBlob({
  title = '',
  stepCount = 0,
  lastModSec = 0,
  statusInt = 1,
  trajectoryType = 0,
  killed = false,
  forkParentId = '',
  parentConversationId = '',
  subagentSpec = null,
  agentName = '',
}) {
  const parts = [];
  if (stepCount > 0) parts.push(encodeFieldVarint(2, stepCount));
  if (lastModSec > 0) parts.push(encodeFieldBytes(3, encodeTimestamp(lastModSec)));
  if (statusInt > 0) parts.push(encodeFieldVarint(5, statusInt));
  if (title) {
    parts.push(encodeFieldBytes(15, encodeFieldBytes(1, title)));
  }
  if (parentConversationId || subagentSpec || agentName) {
    const tmParts = [];
    if (agentName) tmParts.push(encodeFieldBytes(4, encodeFieldBytes(1, agentName)));
    if (parentConversationId) tmParts.push(encodeFieldBytes(5, parentConversationId));
    if (subagentSpec) {
      const specParts = [];
      if (subagentSpec.typeName) specParts.push(encodeFieldBytes(1, subagentSpec.typeName));
      if (subagentSpec.role) specParts.push(encodeFieldBytes(2, subagentSpec.role));
      tmParts.push(encodeFieldBytes(8, Buffer.concat(specParts)));
    }
    parts.push(encodeFieldBytes(17, Buffer.concat(tmParts)));
  }
  if (trajectoryType > 0) parts.push(encodeFieldVarint(22, trajectoryType));
  if (killed) parts.push(encodeFieldVarint(23, 1));
  if (forkParentId) parts.push(encodeFieldBytes(24, forkParentId));
  return Buffer.concat(parts);
}

test('112 parked workers reuse compact decisions without displacing active transcript tails', (t) => {
  const brain = mkdtempSync(join(tmpdir(), 'agy-parked-tails-'));
  clearScannerRuntimeMemos();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    clearScannerRuntimeMemos();
    rmSync(brain, { recursive: true, force: true });
  });
  const parked = JSON.stringify({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    plannerResponse: { toolCalls: [{ name: 'swarm_wait' }] },
  });
  const index = new Map();
  const file = (cid) => join(brain, cid, '.system_generated', 'logs', 'transcript.jsonl');
  for (let i = 0; i < 112; i++) {
    const cid = `aaaaaaaa-1111-4111-8111-${String(i).padStart(12, '0')}`;
    index.set(cid, [brain]);
    mkdirSync(join(brain, cid, '.system_generated', 'logs'), { recursive: true });
    fs.writeFileSync(file(cid), parked);
  }
  let reads = 0;
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (path, ...args) => {
    if (String(path).startsWith(brain)) reads++;
    return read(path, ...args);
  });
  syncBuiltinESMExports();
  const first = index.keys().next().value;
  const tail = readTranscriptTailSteps(first, 24, index);
  for (let poll = 0; poll < 3; poll++) {
    for (const cid of index.keys()) assert.equal(readTranscriptParkedState(cid, index), true);
    assert.equal(reads, index.size);
  }
  assert.equal(parkedSwarmMemo.size, index.size);
  assert.equal(transcriptTailMemo.size, 1);
  assert.equal(readTranscriptTailSteps(first, 24, index), tail);
  fs.appendFileSync(file(first), '\n{"type":"SYSTEM_MESSAGE"}');
  assert.equal(readTranscriptParkedState(first, index), false);
  assert.equal(readTranscriptParkedState(first, index), false);
  assert.equal(reads, index.size + 1);
  clearScannerRuntimeMemos();
  assert.equal(parkedSwarmMemo.size, 0);
  assert.equal(readTranscriptParkedState(first, index), false);
  assert.equal(reads, index.size + 2);
});

test('48 active task databases stay cached until file, WAL, path or scanner reset changes', (t) => {
  const DatabaseSync = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
  if (!DatabaseSync) return t.skip('node:sqlite unavailable');
  const dir = mkdtempSync(join(tmpdir(), 'agy-swarm-tasks-'));
  const previous = globalThis.DatabaseSync;
  clearScannerRuntimeMemos();
  t.after(() => {
    if (previous === undefined) delete globalThis.DatabaseSync;
    else globalThis.DatabaseSync = previous;
    clearScannerRuntimeMemos();
    rmSync(dir, { recursive: true, force: true });
  });
  const seed = join(dir, 'seed.db');
  const db = new DatabaseSync(seed);
  try {
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, task_details BLOB, step_payload BLOB)');
    db.prepare('INSERT INTO steps VALUES (1, 132, 2, NULL, ?, NULL)').run(encodeFieldBytes(1, 'task-1'));
  } finally {
    db.close();
  }
  let opens = 0;
  globalThis.DatabaseSync = class extends DatabaseSync {
    constructor(path, opts) {
      super(path, opts);
      opens++;
    }
  };
  const paths = new Map();
  for (let i = 0; i < 48; i++) {
    const cid = `bbbbbbbb-1111-4111-8111-${String(i).padStart(12, '0')}`;
    const path = join(dir, `${cid}.db`);
    fs.copyFileSync(seed, path);
    paths.set(cid, path);
  }
  for (let poll = 0; poll < 3; poll++) {
    for (const [cid, path] of paths) {
      assert.equal(readCachedActiveBackgroundTasks(cid, path, '1:8192|0:0')[0]?.taskDetails.id, 'task-1');
    }
    assert.equal(opens, paths.size);
  }
  const [cid, path] = paths.entries().next().value;
  readCachedActiveBackgroundTasks(cid, path, '1:8192|2:4096');
  readCachedActiveBackgroundTasks(cid, path, '3:8192|2:4096');
  readCachedActiveBackgroundTasks(cid, seed, '3:8192|2:4096');
  assert.equal(opens, paths.size + 3);
  clearScannerRuntimeMemos();
  assert.equal(activeTasksMemo.size, 0);
  readCachedActiveBackgroundTasks(cid, seed, '3:8192|2:4096');
  assert.equal(opens, paths.size + 4);
});

test('Swarm tool call summaries, parked swarm_wait detection, and worker SYSTEM_MESSAGE wakeup Turn Rail', () => {
  assert.deepEqual(parseSwarmWorkerRole({ role: 'Swarm Worker (bridge-actions)' }), {
    isSwarmWorker: true,
    memberName: 'bridge-actions',
    isMonitor: false,
    isNarrator: false,
    isAuxiliary: false,
  });
  assert.deepEqual(
    parseSwarmWorkerRole({ role: 'Swarm Worker (@monitor)', agentScriptName: 'fallback' }),
    {
      isSwarmWorker: true,
      memberName: 'monitor',
      isMonitor: true,
      isNarrator: false,
      isAuxiliary: true,
    }
  );
  assert.deepEqual(
    parseSwarmWorkerRole({ typeName: 'worker', agentScriptName: 'entry-runtime' }),
    {
      isSwarmWorker: true,
      memberName: 'entry-runtime',
      isMonitor: false,
      isNarrator: false,
      isAuxiliary: false,
    }
  );
  assert.equal(parseSwarmWorkerRole({ role: 'Codebase Researcher' }).isSwarmWorker, false);

  const addSingle = summarizeToolCall({
    name: 'swarm',
    argumentsJson: JSON.stringify({
      action: 'add',
      name: 'bridge-actions',
      brief: 'Audit api-actions.mjs and window-bridge.mjs thoroughly.',
    }),
  });
  assert.equal(addSingle.actionKey, 'swarm_add');
  assert.equal(addSingle.detail, '@bridge-actions');

  const addTasks = summarizeToolCall({
    name: 'swarm',
    argumentsJson: JSON.stringify({
      action: 'add',
      name: 'auditor',
      tasks: ['m1', 'm2', 'm3', 'm4'],
      brief: 'Audit assigned module.',
    }),
  });
  assert.equal(addTasks.actionKey, 'swarm_add');
  assert.equal(addTasks.detail, '@auditor-1..4');

  const addCopies = summarizeToolCall({
    name: 'swarm',
    argumentsJson: JSON.stringify({ action: 'add', name: 'reviewer', n: 3 }),
  });
  assert.equal(addCopies.actionKey, 'swarm_add');
  assert.equal(addCopies.detail, '@reviewer-1..3');

  assert.equal(
    summarizeToolCall({
      name: 'swarm',
      argumentsJson: JSON.stringify({ action: 'title', title: '20x Full Repo Audit' }),
    }).actionKey,
    'swarm_title'
  );
  assert.equal(
    summarizeToolCall({
      name: 'swarm',
      argumentsJson: JSON.stringify({ action: 'kill', name: 'verifier-fe' }),
    }).detail,
    '@verifier-fe'
  );
  assert.equal(
    summarizeToolCall({
      name: 'swarm',
      argumentsJson: JSON.stringify({ action: 'model', name: 'monitor', model: 'gemini-3.5-flash' }),
    }).detail,
    '@monitor -> gemini-3.5-flash'
  );
  assert.equal(
    summarizeToolCall({ name: 'swarm', argumentsJson: JSON.stringify({ action: 'status' }) })
      .actionKey,
    'swarm_status'
  );

  const postInfo = summarizeToolCall({
    name: 'post_message',
    argumentsJson: JSON.stringify({ text: '@coordinator Completed audit with 3 findings.' }),
  });
  assert.equal(postInfo.actionKey, 'post_message');
  assert.match(postInfo.detail, /@coordinator Completed audit/);

  const readSeqs = summarizeToolCall({
    name: 'read_board',
    argumentsJson: JSON.stringify({ seqs: [9, 14] }),
  });
  assert.equal(readSeqs.actionKey, 'read_board');
  assert.equal(readSeqs.detail, '#9, #14');

  const waitInfo = summarizeToolCall({
    name: 'swarm_wait',
    argumentsJson: JSON.stringify({ since: 42 }),
  });
  assert.equal(waitInfo.actionKey, 'swarm_wait');
  assert.equal(waitInfo.isSwarmWait, true);
  assert.equal(waitInfo.detail, '#42+');

  const parkedTrajectorySteps = [
    {
      type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
      status: 'CORTEX_STEP_STATUS_DONE',
      systemMessage: { message: '[swarm] new board message #9' },
      metadata: { createdAt: '2026-11-18T10:00:00Z' },
    },
    {
      type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
      status: 'CORTEX_STEP_STATUS_DONE',
      systemMessage: {
        message:
          'You have just started. Your assignment (recorded on the board as #9 for @bridge-actions):\n【只读代码审计任务】请检查 api-actions.mjs 与桥接协议的耦合度。',
      },
      metadata: { createdAt: '2026-11-18T10:00:00Z' },
    },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      plannerResponse: {
        response: 'Posted findings and sleeping.',
        toolCalls: [{ name: 'swarm_wait', argumentsJson: '{"since":25}' }],
      },
      metadata: {
        createdAt: '2026-11-18T10:00:05Z',
        completedAt: '2026-11-18T10:00:08Z',
        sourceTrajectoryStepInfo: { stepIndex: 2 },
        modelUsage: {
          model: 'MODEL_PLACEHOLDER_M429',
          inputTokens: '12000',
          cacheReadTokens: '0',
          outputTokens: '600',
        },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        createdAt: '2026-11-18T10:00:08Z',
        toolCall: { name: 'swarm_wait', argumentsJson: '{"since":25}' },
      },
    },
  ];
  assert.equal(isParkedOnSwarmWait(parkedTrajectorySteps), true);
  const liveParked = extractLiveActivity(
    parkedTrajectorySteps,
    true,
    Date.parse('2026-11-18T10:00:08Z')
  );
  assert.equal(liveParked?.phase, 'waiting');
  assert.equal(liveParked?.actionKey, 'swarm_wait');

  // Once woken up with a new SYSTEM_MESSAGE + active step, worker is no longer parked
  const resumedSteps = [
    ...parkedTrajectorySteps,
    {
      type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
      status: 'CORTEX_STEP_STATUS_DONE',
      systemMessage: {
        message: '[board] the latest message is #30 (you have read up to #25).',
      },
      metadata: { createdAt: '2026-11-18T10:02:00Z' },
    },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      plannerResponse: { response: 'Re-checked line 88.' },
      metadata: {
        createdAt: '2026-11-18T10:02:01Z',
        completedAt: '2026-11-18T10:02:04Z',
        sourceTrajectoryStepInfo: { stepIndex: 5 },
        modelUsage: {
          model: 'MODEL_PLACEHOLDER_M429',
          inputTokens: '2000',
          cacheReadTokens: '12000',
          outputTokens: '400',
        },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
      status: 'CORTEX_STEP_STATUS_DONE',
      systemMessage: { message: '<CONTEXT_SUMMARY>Compacted context</CONTEXT_SUMMARY>' },
      metadata: { createdAt: '2026-11-18T10:02:10Z' },
    },
    {
      type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
      status: 'CORTEX_STEP_STATUS_DONE',
      systemMessage: {
        message: '[monitor] tick: check swarm board (iteration 1)',
      },
      metadata: { createdAt: '2026-11-18T10:05:00Z' },
    },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_RUNNING',
      metadata: {
        createdAt: '2026-11-18T10:05:01Z',
        sourceTrajectoryStepInfo: { stepIndex: 8 },
        modelUsage: {
          model: 'MODEL_PLACEHOLDER_M429',
          inputTokens: '1500',
          cacheReadTokens: '13000',
          outputTokens: '200',
        },
      },
    },
  ];
  assert.equal(isParkedOnSwarmWait(resumedSteps), false);

  const workerModelSteps = extractModelSteps(resumedSteps, []);
  assert.equal(workerModelSteps.length, 3);
  assert.equal(workerModelSteps[0].turnIndex, 1);
  assert.match(workerModelSteps[0].turnPromptClean, /^#9 @bridge-actions · 【只读代码审计任务】/);
  assert.equal(workerModelSteps[1].turnIndex, 2);
  assert.equal(workerModelSteps[1].turnPromptClean, '[board] #25 -> #30');
  assert.equal(workerModelSteps[2].turnIndex, 3);
  assert.equal(workerModelSteps[2].turnPromptClean, '[monitor] tick #1');

  // Coordinator trajectory with human USER_INPUT must NOT split turns on SYSTEM_MESSAGE
  const coordinatorSteps = [
    {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      status: 'CORTEX_STEP_STATUS_DONE',
      userInput: { userResponse: 'Run a 20-agent swarm audit' },
      metadata: { createdAt: '2026-11-18T09:59:00Z' },
    },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        createdAt: '2026-11-18T09:59:05Z',
        completedAt: '2026-11-18T09:59:10Z',
        sourceTrajectoryStepInfo: { stepIndex: 1 },
        modelUsage: { model: 'MODEL_PLACEHOLDER_M429', inputTokens: '5000', outputTokens: '300' },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
      status: 'CORTEX_STEP_STATUS_DONE',
      systemMessage: { message: '[42] verifier-fe: @coordinator All checks passed!' },
      metadata: { createdAt: '2026-11-18T10:10:00Z' },
    },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        createdAt: '2026-11-18T10:10:02Z',
        completedAt: '2026-11-18T10:10:08Z',
        sourceTrajectoryStepInfo: { stepIndex: 3 },
        modelUsage: { model: 'MODEL_PLACEHOLDER_M429', inputTokens: '6000', outputTokens: '500' },
      },
    },
  ];
  const coordModelSteps = extractModelSteps(coordinatorSteps, []);
  assert.equal(coordModelSteps.length, 2);
  assert.equal(coordModelSteps[0].turnIndex, 1);
  assert.equal(coordModelSteps[0].isTurnStart, true);
  assert.equal(coordModelSteps[0].turnPromptClean, 'Run a 20-agent swarm audit');
  assert.equal(coordModelSteps[1].turnIndex, 1);
  assert.equal(coordModelSteps[1].isTurnStart, false);
});

test('Backend Swarm integration: members.json discovery, chronological worker ordering, swarm_wait downgrade, killed state, swarmTitle fallback, and hostRoute projection', async () => {
  const promoMs = Date.parse('2026-11-18T12:00:00Z');
  const rootCid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const untitledRootCid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const wEntryCid = '11111111-1111-4111-8111-111111111111';
  const wKilledCid = '22222222-2222-4222-8222-222222222222';
  const wMonitorCid = '33333333-3333-4333-8333-333333333333';

  const makeModelStep = (idx, secOffset, inputTokens, outputTokens) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: new Date(promoMs - 60_000 + secOffset * 1000).toISOString(),
      completedAt: new Date(promoMs - 60_000 + (secOffset + 2) * 1000).toISOString(),
      sourceTrajectoryStepInfo: { stepIndex: idx },
      modelUsage: {
        model: 'MODEL_PLACEHOLDER_M429',
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        inputTokens: String(inputTokens),
        cacheReadTokens: '0',
        outputTokens: String(outputTokens),
      },
    },
  });

  const swarmWaitStep = (secOffset) => ({
    type: 'CORTEX_STEP_TYPE_GENERIC',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: new Date(promoMs - 60_000 + secOffset * 1000).toISOString(),
      toolCall: { name: 'swarm_wait', argumentsJson: '{"since":10}' },
    },
  });

  const trajectories = {
    [rootCid]: {
      trajectory: {
        steps: [
          {
            type: 'CORTEX_STEP_TYPE_USER_INPUT',
            status: 'CORTEX_STEP_STATUS_DONE',
            userInput: { userResponse: 'Audit repository coupling with a swarm' },
            metadata: { createdAt: new Date(promoMs - 60_000).toISOString() },
          },
          makeModelStep(1, 2, 10_000, 1_000),
          swarmWaitStep(5),
        ],
      },
    },
    [wEntryCid]: {
      trajectory: {
        steps: [
          {
            type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
            status: 'CORTEX_STEP_STATUS_DONE',
            systemMessage: {
              message:
                'You have just started. Your assignment (recorded on the board as #1 for @entry-runtime):\nAudit main.mjs entrypoints',
            },
            metadata: { createdAt: new Date(promoMs - 50_000).toISOString() },
          },
          makeModelStep(1, 12, 20_000, 2_000),
          swarmWaitStep(15),
        ],
      },
    },
    [wKilledCid]: {
      trajectory: {
        steps: [
          {
            type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
            status: 'CORTEX_STEP_STATUS_DONE',
            systemMessage: { message: '[2] coordinator: @dead-worker Quick check' },
            metadata: { createdAt: new Date(promoMs - 40_000).toISOString() },
          },
          makeModelStep(1, 22, 5_000, 500),
        ],
      },
    },
    [wMonitorCid]: {
      trajectory: {
        steps: [
          {
            type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
            status: 'CORTEX_STEP_STATUS_DONE',
            systemMessage: {
              message: 'Scheduled notification (s1): [monitor] tick #1: Check board progress.',
            },
            metadata: { createdAt: new Date(promoMs - 30_000).toISOString() },
          },
          makeModelStep(1, 32, 8_000, 400),
          swarmWaitStep(35),
        ],
      },
    },
    [untitledRootCid]: {
      trajectory: {
        steps: [makeModelStep(0, 1, 2_000, 200)],
      },
    },
  };

  // Deliberately serialize members in alphabetical Go-map order AND mark parked workers as RUNNING in summaries
  const swarmMembers = {
    [rootCid]: {
      title: '20x Carbon Architecture Audit',
      members: {
        'dead-worker': {
          conversation_id: wKilledCid,
          role: 'Swarm Worker (dead-worker)',
          killed: true,
        },
        'entry-runtime': {
          conversation_id: wEntryCid,
          role: 'Swarm Worker (entry-runtime)',
          killed: false,
        },
        monitor: {
          conversation_id: wMonitorCid,
          role: 'Swarm Worker (monitor)',
          killed: false,
        },
      },
    },
    [untitledRootCid]: {
      title: 'Fallback Swarm Title Only',
      members: {},
    },
  };

  const summaries = {
    [rootCid]: {
      annotations: { title: 'Greeting and Hello' },
      stepCount: 3,
      createdTime: new Date(promoMs - 60_000).toISOString(),
      lastModifiedTime: new Date(promoMs - 20_000).toISOString(),
      status: 'CASCADE_RUN_STATUS_IDLE',
    },
    [wEntryCid]: {
      stepCount: 3,
      createdTime: new Date(promoMs - 50_000).toISOString(),
      lastModifiedTime: new Date(promoMs - 45_000).toISOString(),
      status: 'CASCADE_RUN_STATUS_RUNNING', // Parked on swarm_wait -> must downgrade!
      trajectoryMetadata: {
        parentConversationId: rootCid,
        subagentSpec: { typeName: 'worker', role: 'Swarm Worker (entry-runtime)' },
        agentScript: { name: 'entry-runtime' },
      },
    },
    [wKilledCid]: {
      stepCount: 2,
      createdTime: new Date(promoMs - 40_000).toISOString(),
      lastModifiedTime: new Date(promoMs - 38_000).toISOString(),
      status: 'CASCADE_RUN_STATUS_IDLE',
      killed: true,
      trajectoryMetadata: {
        parentConversationId: rootCid,
        subagentSpec: { typeName: 'worker', role: 'Swarm Worker (dead-worker)' },
      },
    },
    [wMonitorCid]: {
      stepCount: 3,
      createdTime: new Date(promoMs - 30_000).toISOString(),
      lastModifiedTime: new Date(promoMs - 25_000).toISOString(),
      status: 'CASCADE_RUN_STATUS_RUNNING', // Daemon monitor parked on swarm_wait -> must downgrade!
      trajectoryMetadata: {
        parentConversationId: rootCid,
        subagentSpec: { typeName: 'worker', role: 'Swarm Worker (monitor)' },
      },
    },
    [untitledRootCid]: {
      annotations: { title: '' },
      stepCount: 1,
      createdTime: new Date(promoMs - 120_000).toISOString(),
      lastModifiedTime: new Date(promoMs - 110_000).toISOString(),
      status: 'CASCADE_RUN_STATUS_IDLE',
    },
  };

  const h = backendHarness({
    clock: () => promoMs,
    userStatus: { email: 'swarm@example.com' },
    trajectories,
    summaries,
    swarmMembers,
    diskDirs: {
      '/test-home/.gemini/antigravity/brain': [rootCid, untitledRootCid],
      '/test-home/.gemini/antigravity-ide/brain': [],
    },
  });

  // 1. All workers parked or killed -> zero running sessions, full token & cost preservation
  const idlePayload = await h.buildTelemetryPayloadInternal({
    selectedConversationId: rootCid,
    stepDetails: 'display',
  });
  const actIdle = idlePayload.activeConversation;
  assert.equal(actIdle.cascadeId, rootCid);
  assert.equal(actIdle.title, 'Greeting and Hello', 'Existing root title must never be overwritten');
  assert.equal(actIdle.swarmTitle, '20x Carbon Architecture Audit');
  assert.equal(actIdle.subagentCount, 3);
  assert.equal(actIdle.swarmCount, 3);
  assert.equal(actIdle.isRunning, false);
  assert.equal(actIdle.aggregated.isRunning, false, 'Parked swarm_wait workers must not keep session running');
  assert.equal(idlePayload.runningConversations.length, 0);

  // Total tokens across root (11k) + entry (22k) + killed (5.5k) + monitor (8.4k) = 46,900
  assert.equal(actIdle.aggregated.totalTokens, 46_900);
  assert.ok(actIdle.aggregated.sessionCostUsd > 0);

  // Chronological order by createdTimeMs: entry-runtime (#1), dead-worker (#2), monitor (#3)
  const childAgents = [...actIdle.agents].filter((a) => !a.isMain);
  assert.deepEqual(
    childAgents.map((a) => ({
      id: a.agentId,
      kind: a.agentKind,
      ord: a.agentOrdinal,
      badge: a.badgeText,
      role: a.customRole,
      state: a.swarmState,
      aux: Boolean(a.isSwarmAuxiliary),
      running: a.isRunning,
    })),
    [
      {
        id: wEntryCid,
        kind: 'swarm_worker',
        ord: 1,
        badge: '蜂1',
        role: '@entry-runtime',
        state: 'waiting',
        aux: false,
        running: false,
      },
      {
        id: wKilledCid,
        kind: 'swarm_worker',
        ord: 2,
        badge: '蜂2',
        role: '@dead-worker',
        state: 'killed',
        aux: false,
        running: false,
      },
      {
        id: wMonitorCid,
        kind: 'swarm_worker',
        ord: 3,
        badge: '蜂3',
        role: '@monitor',
        state: 'waiting',
        aux: true,
        running: false,
      },
    ]
  );

  // Untitled root falls back to swarm.title
  const untitledEntry = idlePayload.conversations.find((c) => c.cascadeId === untitledRootCid);
  assert.equal(untitledEntry?.title, 'Fallback Swarm Title Only');

  // 2. Host route pointing to a child worker (`/c/<wEntryCid>`) resolves rootCid and projects wakeup Turn Rail fields
  const actionHttp = await h.executeTelemetryAction({
    conversationId: wEntryCid,
    stepDetails: 'display',
  });
  assert.equal(actionHttp.status, 200);
  const actionRes = JSON.parse(actionHttp.body);
  const routedAct = actionRes.activeConversation;
  assert.equal(routedAct.cascadeId, rootCid);
  const entryAgentProj = routedAct.agents.find((a) => a.agentId === wEntryCid);
  const projectedEntryStep = entryAgentProj?.recentSteps?.[0];
  assert.ok(projectedEntryStep);
  assert.equal(projectedEntryStep.agentKind, 'swarm_worker');
  assert.equal(projectedEntryStep.agentOrdinal, 1);
  assert.equal(projectedEntryStep.agentCustomRole, '@entry-runtime');
  assert.equal(projectedEntryStep.turnIndex, 1);
  assert.match(projectedEntryStep.turnPromptClean, /^#1 @entry-runtime · Audit main\.mjs entrypoints/);
  assert.equal(projectedEntryStep.rootTurnPromptClean, 'Audit repository coupling with a swarm');

  // 3. When one worker actively executes a tool (not swarm_wait), session enters waiting_swarm with runningSwarmCount=1
  trajectories[wEntryCid] = {
    trajectory: {
      steps: [
        ...trajectories[wEntryCid].trajectory.steps,
        {
          type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
          status: 'CORTEX_STEP_STATUS_DONE',
          systemMessage: { message: '[12] coordinator: @entry-runtime Inspect bridge-daemon.mjs' },
          metadata: { createdAt: new Date(promoMs - 5_000).toISOString() },
        },
        {
          type: 'CORTEX_STEP_TYPE_VIEW_FILE',
          status: 'CORTEX_STEP_STATUS_RUNNING',
          viewFile: { absolutePathUri: 'file:///repo/sidecars/panel/bridge-daemon.mjs' },
          metadata: { createdAt: new Date(promoMs - 2_000).toISOString() },
        },
      ],
    },
  };
  summaries[wEntryCid] = {
    ...summaries[wEntryCid],
    stepCount: 5,
    lastModifiedTime: new Date(promoMs - 2_000).toISOString(),
    status: 'CASCADE_RUN_STATUS_RUNNING',
  };

  const activePayload = await h.buildTelemetryPayloadInternal({
    selectedConversationId: rootCid,
    forceRefresh: true,
    stepDetails: 'summary',
  });
  assert.equal(activePayload.activeConversation.aggregated.isRunning, true);
  assert.equal(activePayload.runningConversations.length, 1);
  const runCard = activePayload.runningConversations[0];
  assert.equal(runCard.swarmCount, 3);
  assert.equal(runCard.runningSubagentCount, 1);
  assert.equal(runCard.runningSwarmCount, 1);
  assert.equal(runCard.mainActivity?.actionKey, 'waiting_swarm');
  const subEntry = runCard.subagents.find((s) => s.cascadeId === wEntryCid);
  const subKilled = runCard.subagents.find((s) => s.cascadeId === wKilledCid);
  const subMonitor = runCard.subagents.find((s) => s.cascadeId === wMonitorCid);
  assert.equal(subEntry?.isRunning, true);
  assert.equal(subEntry?.swarmState, 'working');
  assert.equal(subKilled?.swarmState, 'killed');
  assert.equal(subKilled?.liveActivity?.actionKey, 'swarm_killed');
  assert.equal(subMonitor?.isRunning, false);
  assert.equal(subMonitor?.swarmState, 'waiting');
  assert.equal(subMonitor?.liveActivity?.actionKey, 'swarm_waiting');
});

test('SQLite wire reader: forked Swarm Worker excluded from sideQuestionParents and step_type=101 SYSTEM_MESSAGE decoded selectively on child DBs', (t) => {
  const sqliteMod =
    typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null;
  if (!sqliteMod?.DatabaseSync) {
    t.skip('node:sqlite DatabaseSync unavailable');
    return;
  }
  const { DatabaseSync } = sqliteMod;
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-swarm-sqlite-'));
  t.after(() => {
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure on Windows file lock
    }
  });

  const convDir = join(tempRoot, 'conversations');
  mkdirSync(convDir, { recursive: true });

  const rootCid = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const forkedWorkerCid = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const realSideCid = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const baseSec = Math.floor(Date.parse('2026-11-18T08:00:00Z') / 1000);

  const sumDb = new DatabaseSync(join(tempRoot, 'conversation_summaries.db'));
  sumDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      status TEXT,
      source TEXT,
      parent_conversation_id TEXT,
      nesting_depth INTEGER,
      agent_name TEXT,
      not_fully_idle INTEGER,
      killed INTEGER,
      step_count INTEGER,
      last_modified_time TEXT,
      app_data_dir TEXT,
      raw_summary BLOB
    );
    CREATE TABLE conversation_parents (
      conversation_id TEXT,
      parent_id TEXT
    );
  `);

  const insSum = sumDb.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, status, parent_conversation_id, agent_name,
      not_fully_idle, killed, step_count, last_modified_time, app_data_dir, raw_summary
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insSum.run(
    rootCid,
    'Root Swarm Session',
    'CASCADE_RUN_STATUS_IDLE',
    '',
    '',
    0,
    0,
    4,
    new Date(baseSec * 1000).toISOString(),
    'antigravity',
    encodeSummaryBlob({ title: 'Root Swarm Session', stepCount: 4, lastModSec: baseSec, statusInt: 1 })
  );
  insSum.run(
    forkedWorkerCid,
    '',
    'CASCADE_RUN_STATUS_IDLE',
    rootCid,
    'forked-auditor',
    0,
    0,
    3,
    new Date((baseSec + 10) * 1000).toISOString(),
    'antigravity',
    encodeSummaryBlob({
      stepCount: 3,
      lastModSec: baseSec + 10,
      statusInt: 1,
      trajectoryType: 4, // Forked worker trajectory type != 22
      forkParentId: rootCid,
      parentConversationId: rootCid,
      agentName: 'forked-auditor',
      subagentSpec: { typeName: 'worker', role: 'Swarm Worker (forked-auditor)' },
    })
  );
  insSum.run(
    realSideCid,
    'Side Question About Coupling',
    'CASCADE_RUN_STATUS_IDLE',
    rootCid,
    '',
    0,
    0,
    2,
    new Date((baseSec + 20) * 1000).toISOString(),
    'antigravity',
    encodeSummaryBlob({
      title: 'Side Question About Coupling',
      stepCount: 2,
      lastModSec: baseSec + 20,
      statusInt: 1,
      trajectoryType: 22, // Real Side Question
      forkParentId: rootCid,
    })
  );

  const insParent = sumDb.prepare(
    'INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)'
  );
  insParent.run(forkedWorkerCid, rootCid);
  insParent.run(realSideCid, rootCid);
  sumDb.close();

  const snap = readLocalSummarySnapshot([tempRoot], { forceRefresh: true });
  assert.equal(snap.available, true);
  assert.ok(snap.sideQuestionParents[realSideCid], 'Real trajectoryType=22 side question must be retained');
  assert.equal(
    snap.sideQuestionParents[forkedWorkerCid],
    undefined,
    'Forked Swarm Worker in conversation_parents must NOT be misclassified into sideQuestionParents'
  );

  // Build child worker DB vs root DB with identical step_type=101 SYSTEM_MESSAGE payload
  function createTrajectoryDb(filePath, { cascadeId, parentConversationId = '', subagentRole = '' }) {
    const db = new DatabaseSync(filePath);
    db.exec(`
      CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
    `);
    db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, ?, ?)').run(cascadeId, cascadeId, 0, 1);
    if (parentConversationId || subagentRole) {
      const tmParts = [];
      if (parentConversationId) tmParts.push(encodeFieldBytes(5, parentConversationId));
      if (subagentRole) {
        tmParts.push(
          encodeFieldBytes(
            8,
            Buffer.concat([encodeFieldBytes(1, 'worker'), encodeFieldBytes(2, subagentRole)])
          )
        );
      }
      db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run(
        'main',
        Buffer.concat(tmParts)
      );
    }
    const insStep = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)');
    insStep.run(
      0,
      101, // CORTEX_STEP_TYPE_SYSTEM_MESSAGE
      2, // DONE
      encodeStepMeta({ createdSec: baseSec + 1, stepIndex: 0, originCascadeId: cascadeId }),
      encodeSystemMessagePayload('[9] coordinator: @forked-auditor Inspect sqlite-client.mjs')
    );
    insStep.run(
      1,
      15, // CORTEX_STEP_TYPE_PLANNER_RESPONSE
      2,
      encodeStepMeta({
        createdSec: baseSec + 3,
        finishedSec: baseSec + 5,
        stepIndex: 1,
        originCascadeId: cascadeId,
        modelEnumInt: 429,
        inputTokens: 4000,
        outputTokens: 200,
      }),
      Buffer.alloc(0)
    );
    insStep.run(
      2,
      132, // CORTEX_STEP_TYPE_GENERIC (swarm_wait)
      2,
      encodeStepMeta({
        createdSec: baseSec + 5,
        stepIndex: 2,
        originCascadeId: cascadeId,
        toolCallName: 'swarm_wait',
        toolCallArgsJson: '{"since":9}',
      }),
      Buffer.alloc(0)
    );
    db.close();
  }

  const workerDbPath = join(convDir, `${forkedWorkerCid}.db`);
  const rootDbPath = join(convDir, `${rootCid}.db`);
  createTrajectoryDb(workerDbPath, {
    cascadeId: forkedWorkerCid,
    parentConversationId: rootCid,
    subagentRole: 'Swarm Worker (forked-auditor)',
  });
  createTrajectoryDb(rootDbPath, { cascadeId: rootCid });

  const workerRead = readLocalSqliteTrajectory(workerDbPath, {
    cascadeId: forkedWorkerCid,
    isRunning: false,
  });
  assert.ok(workerRead);
  assert.equal(workerRead.steps[0].type, 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE');
  assert.equal(
    workerRead.steps[0].systemMessage?.message,
    '[9] coordinator: @forked-auditor Inspect sqlite-client.mjs'
  );
  assert.equal(isParkedOnSwarmWait(workerRead.steps), true);

  const rootRead = readLocalSqliteTrajectory(rootDbPath, {
    cascadeId: rootCid,
    isRunning: false,
  });
  assert.ok(rootRead);
  assert.equal(rootRead.steps[0].type, 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE');
  assert.equal(
    rootRead.steps[0].systemMessage,
    undefined,
    'Main root conversations must skip decoding step_type=101 payloads for zero extra I/O'
  );
});

test('Frontend Swarm formatters, bilingual i18n, LiveActivityWidget priority sorting + scroll cap, and TopSessionHeader child-route auto-focus', async (t) => {
  const prevLocale = i18nStore.getState().locale;
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevTelState = { ...telemetryStore.getState() };
  const prevUiState = { ...uiStore.getState() };

  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    location: { pathname: '/' },
    addEventListener() {},
    removeEventListener() {},
  };

  const cleanupFns = [];
  t.after(() => {
    for (const fn of cleanupFns.reverse()) {
      try {
        fn();
      } catch {
        // ignore widget teardown errors
      }
    }
    setI18nLanguage(prevLocale);
    telemetryStore.setState(prevTelState);
    uiStore.setState(prevUiState);
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  // 1. Bilingual badges, labels, auxiliary role hints, and conversation meta
  setI18nLanguage('zh-CN');
  assert.equal(
    formatAgentBadgeText({ agentKind: 'swarm_worker', agentOrdinal: 9 }),
    '蜂9'
  );
  assert.equal(
    formatAgentLabel({
      agentKind: 'swarm_worker',
      agentOrdinal: 9,
      customRole: 'Swarm Worker (bridge-actions)',
    }),
    '蜂群 #9 · @bridge-actions'
  );
  assert.equal(
    formatAgentLabel({ agentKind: 'swarm_worker', agentOrdinal: 20, customRole: '@monitor' }),
    '蜂群 #20 · @monitor (巡检)'
  );
  assert.equal(
    formatAgentLabel({ agentKind: 'swarm_worker', agentOrdinal: 21, customRole: '@narrator' }),
    '蜂群 #21 · @narrator (旁白)'
  );
  assert.equal(
    formatConversationMeta({ stepCount: 10, subagentCount: 20, swarmCount: 20, totalStepCount: 250 }),
    '主10 · 20蜂 (共250步)'
  );
  assert.equal(
    formatConversationMeta({ stepCount: 10, subagentCount: 7, swarmCount: 5, totalStepCount: 80 }),
    '主10 · 5蜂 · 2子 (共80步)'
  );
  assert.equal(formatLiveActivityLabel({ actionKey: 'waiting_swarm' }), '等待工蜂');
  assert.equal(formatLiveActivityLabel({ actionKey: 'swarm_waiting' }), '待命中');
  assert.equal(formatLiveActivityLabel({ actionKey: 'swarm_killed' }), '已终止');

  setI18nLanguage('en-US');
  assert.equal(
    formatAgentBadgeText({ agentKind: 'swarm_worker', agentOrdinal: 9 }),
    'W9'
  );
  assert.equal(
    formatAgentLabel({
      agentKind: 'swarm_worker',
      agentOrdinal: 9,
      customRole: 'Swarm Worker (bridge-actions)',
    }),
    'Swarm #9 · @bridge-actions'
  );
  assert.equal(
    formatAgentLabel({ agentKind: 'swarm_worker', agentOrdinal: 20, customRole: '@monitor' }),
    'Swarm #20 · @monitor (Monitor)'
  );
  assert.equal(
    formatConversationMeta({ stepCount: 10, subagentCount: 20, swarmCount: 20, totalStepCount: 250 }),
    'Main 10 · 20 swarm (250 steps)'
  );
  assert.equal(
    formatConversationMeta({ stepCount: 10, subagentCount: 7, swarmCount: 5, totalStepCount: 80 }),
    'Main 10 · 5 swarm · 2 sub (80 steps)'
  );

  setI18nLanguage('zh-CN');

  // 2. Verify CSS bounded scroll rule on `.live-sub-list`
  const builtStyles = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  assert.match(builtStyles, /\.live-sub-list\s*\{[^}]*max-height:\s*196px/);
  assert.match(builtStyles, /\.live-sub-list\s*\{[^}]*overflow-y:\s*auto/);

  // 3. LiveActivityWidget: running -> waiting -> killed priority sorting & child route isHere badge
  const rootId = 'root-swarm-1111';
  const w1 = 'worker-killed-1';
  const w2 = 'worker-waiting-2';
  const w3 = 'worker-running-3';
  const w4 = 'worker-waiting-4';

  const liveWidget = LiveActivityWidget({
    interactive: true,
    defaultExpandRunningSubs: true,
    showSessionExtras: true,
  });
  cleanupFns.push(() => liveWidget.destroy());
  document.body.appendChild(liveWidget.el);

  liveWidget.refs.update({
    hostRouteConversationId: w2,
    items: [
      {
        cascadeId: rootId,
        title: 'Greeting and Hello',
        swarmTitle: '20x Carbon Audit',
        isMainRunning: false,
        isRunning: true,
        subagentCount: 4,
        swarmCount: 4,
        runningSubagentCount: 1,
        runningSwarmCount: 1,
        mainActivity: {
          phase: 'waiting',
          actionKey: 'waiting_swarm',
          detail: '蜂3 (@verifier-be)',
          startedAtMs: Date.now() - 3_000,
          signature: 'wait:swarm:1',
        },
        subagents: [
          {
            cascadeId: w1,
            index: 1,
            agentKind: 'swarm_worker',
            agentOrdinal: 1,
            customRole: '@dead-node',
            swarmState: 'killed',
            isRunning: false,
            stepCount: 2,
            liveActivity: { phase: 'done', actionKey: 'swarm_killed', signature: 'k1' },
          },
          {
            cascadeId: w2,
            index: 2,
            agentKind: 'swarm_worker',
            agentOrdinal: 2,
            customRole: '@bridge-actions',
            swarmState: 'waiting',
            isRunning: false,
            stepCount: 6,
            liveActivity: { phase: 'waiting', actionKey: 'swarm_waiting', signature: 'w2' },
          },
          {
            cascadeId: w3,
            index: 3,
            agentKind: 'swarm_worker',
            agentOrdinal: 3,
            customRole: '@verifier-be',
            swarmState: 'working',
            isRunning: true,
            stepCount: 9,
            liveActivity: {
              phase: 'tool',
              actionKey: 'read_file',
              detail: 'api-actions.mjs',
              startedAtMs: Date.now() - 2_000,
              signature: 'r3',
            },
          },
          {
            cascadeId: w4,
            index: 4,
            agentKind: 'swarm_worker',
            agentOrdinal: 4,
            customRole: '@monitor',
            swarmState: 'waiting',
            isRunning: false,
            stepCount: 8,
            liveActivity: { phase: 'waiting', actionKey: 'swarm_waiting', signature: 'w4' },
          },
        ],
      },
    ],
  });
  liveWidget.refs.pauseTicker();

  const toggleBtn = liveWidget.el.querySelector('.live-sub-toggle');
  assert.equal(toggleBtn?.textContent, '蜂群 1/4');
  assert.ok(
    toggleBtn?.querySelector('.live-sub-toggle-chevron'),
    'Swarm toggle button renders pure vector SVG chevron icon'
  );
  const hereTag = liveWidget.el.querySelector('.wm-session-tag.is-here');
  assert.ok(hereTag && !hereTag.hasAttribute('hidden'), 'Child worker host route must light up is-here tag');

  const renderedRows = liveWidget.el.querySelectorAll('.live-sub-row');
  assert.equal(renderedRows.length, 4);
  assert.deepEqual(
    renderedRows.map((r) => r.querySelector('.agent-badge')?.textContent),
    ['蜂3', '蜂2', '蜂4', '蜂1'],
    'Rows must sort as running -> waiting -> killed while keeping original ordinals'
  );
  assert.equal(renderedRows[1].querySelector('.live-sub-summary')?.textContent, '待命中');
  assert.equal(renderedRows[1].querySelector('.live-sub-elapsed')?.textContent, '6步');
  assert.equal(renderedRows[3].querySelector('.live-sub-summary')?.textContent, '已终止');
  assert.equal(renderedRows[3].querySelector('.live-sub-elapsed')?.textContent, '2步');

  // 4. TopSessionHeader: child route resolution, header title, and one-shot auto-focus
  const mockTelemetry = {
    settings: { language: 'zh-CN' },
    activeConversation: {
      cascadeId: rootId,
      title: 'Greeting and Hello',
      swarmTitle: '20x Carbon Audit',
      stepCount: 10,
      subagentCount: 4,
      swarmCount: 4,
      totalStepsAllAgents: 32,
      hasSubagents: true,
      isRunning: false,
      aggregated: { isRunning: false },
      agents: [
        { agentId: rootId, isMain: true, agentKind: 'main', stepCount: 10 },
        {
          agentId: w2,
          cascadeId: w2,
          isMain: false,
          index: 2,
          agentKind: 'swarm_worker',
          agentOrdinal: 2,
          customRole: '@bridge-actions',
          swarmState: 'waiting',
          stepCount: 6,
        },
      ],
    },
    conversations: [
      {
        cascadeId: rootId,
        title: 'Greeting and Hello',
        swarmTitle: '20x Carbon Audit',
        stepCount: 10,
        subagentCount: 4,
        swarmCount: 4,
        totalStepCount: 32,
        memberCascadeIds: [w1, w2, w3, w4],
      },
    ],
  };

  assert.equal(
    isEquivalentTelemetry(mockTelemetry, {
      ...mockTelemetry,
      activeConversation: {
        ...mockTelemetry.activeConversation,
        agents: [
          mockTelemetry.activeConversation.agents[0],
          { ...mockTelemetry.activeConversation.agents[1], swarmState: 'killed' },
        ],
      },
    }),
    false,
    'isEquivalentTelemetry must detect swarmState transitions'
  );

  const routeInfo = resolveHostRouteMatch(mockTelemetry, w2);
  assert.equal(routeInfo?.isChildRoute, true);
  assert.equal(routeInfo?.rootConv?.cascadeId, rootId);
  assert.equal(routeInfo?.childAgent?.agentId, w2);

  uiStore.setState(
    { monitorVisible: true, selectedAgentScope: 'all', ctxInspectorAgentId: 'auto' },
    { sync: true }
  );
  telemetryStore.setState(
    {
      selectedConversationId: '',
      hostRouteConversationId: w2,
      syncState: 'idle',
      telemetry: mockTelemetry,
    },
    { sync: true }
  );

  const topHeader = TopSessionHeader({});
  cleanupFns.push(() => topHeader.destroy());
  document.body.appendChild(topHeader.el);

  // Initial mount on `/c/<w2>` auto-focuses scope & inspector to `w2` and labels header option cleanly
  await Promise.resolve();
  assert.equal(uiStore.getState().selectedAgentScope, w2);
  assert.equal(uiStore.getState().ctxInspectorAgentId, w2);
  const triggerText = topHeader.el.querySelector('.select-trigger')?.textContent || '';
  assert.match(triggerText, /当前窗口 \(Greeting and Hello · 蜂2\)/);

  // User manually switches scope back to `all` while still on `/c/<w2>` -> next poll must NOT override!
  uiStore.setState({ selectedAgentScope: 'all', ctxInspectorAgentId: 'auto' }, { sync: true });
  telemetryStore.setState({
    telemetry: {
      ...mockTelemetry,
      activeConversation: { ...mockTelemetry.activeConversation, totalStepsAllAgents: 33 },
    },
  });
  await Promise.resolve();
  assert.equal(uiStore.getState().selectedAgentScope, 'all');
  assert.equal(uiStore.getState().ctxInspectorAgentId, 'auto');

  // Navigating host window back to root `/c/<rootId>` resets auto-focus state cleanly
  uiStore.setState({ selectedAgentScope: w2, ctxInspectorAgentId: w2 }, { sync: true });
  telemetryStore.setState({ hostRouteConversationId: rootId });
  await Promise.resolve();
  assert.equal(uiStore.getState().selectedAgentScope, 'all');
  assert.equal(uiStore.getState().ctxInspectorAgentId, 'auto');

  // Issue #35: Manual `'main'` lock before entering child route `/c/<w2>` must be restored on return to `/c/<rootId>`
  uiStore.setState({ selectedAgentScope: 'all', ctxInspectorAgentId: 'main' }, { sync: true });
  telemetryStore.setState({ hostRouteConversationId: w2 });
  await Promise.resolve();
  assert.equal(uiStore.getState().selectedAgentScope, w2);
  assert.equal(uiStore.getState().ctxInspectorAgentId, w2);
  telemetryStore.setState({ hostRouteConversationId: rootId });
  await Promise.resolve();
  assert.equal(uiStore.getState().selectedAgentScope, 'all');
  assert.equal(uiStore.getState().ctxInspectorAgentId, 'main');
});

test('Pending swarm_add and invoke_subagent spawns increment runCounters ordinals cleanly without ReferenceError', () => {
  const emptyCache = createTrajectoryCacheStore({ enableSqlite: false });
  const dummyQuickStats = () => ({
    modelShort: 'Gemini 2.5 Pro',
    modelUpstream: 'gemini-2.5-pro',
    latestTokPerSec: 80,
    contextUsedPct: 12,
    sessionCostUsd: 0.05,
    sessionUnpricedCalls: 0,
  });

  const running = buildRunningConversationViews({
    activeCascadeId: 'root-swarm',
    cacheStore: emptyCache,
    getConversationQuickStats: dummyQuickStats,
    conversations: [
      {
        cascadeId: 'root-swarm',
        title: 'Swarm Coordinator',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        stepCount: 4,
        totalStepCount: 8,
        lastModifiedMs: 1_796_000_005_000,
        liveActivity: {
          phase: 'tool',
          actionKey: 'swarm_add',
          toolName: 'swarm',
          detail: '@worker-2',
          startedAtMs: 1_796_000_004_000,
          signature: 'tool:swarm_add',
        },
        subagents: [
          {
            cascadeId: 'worker-1',
            status: 'CASCADE_RUN_STATUS_IDLE',
            stepCount: 4,
            lastModifiedMs: 1_796_000_003_000,
            isSwarmWorker: true,
            swarmMemberName: 'worker-1',
          },
        ],
      },
      {
        cascadeId: 'root-normal',
        title: 'Main Task',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        stepCount: 3,
        totalStepCount: 5,
        lastModifiedMs: 1_796_000_006_000,
        liveActivity: {
          phase: 'tool',
          actionKey: 'invoke_subagent',
          toolName: 'invoke_subagent',
          detail: 'Database Debugger',
          startedAtMs: 1_796_000_005_500,
          signature: 'tool:invoke_subagent',
        },
        subagents: [
          {
            cascadeId: 'sub-1',
            status: 'CASCADE_RUN_STATUS_IDLE',
            stepCount: 2,
            lastModifiedMs: 1_796_000_002_000,
            subagentSpec: { role: 'Codebase Researcher', typeName: 'research' },
          },
        ],
      },
    ],
  });

  assert.equal(running.length, 2);

  const swarmView = running.find((c) => c.cascadeId === 'root-swarm');
  assert.ok(swarmView);
  assert.equal(swarmView.subagents.length, 2);
  const pendingSwarm = swarmView.subagents[1];
  assert.equal(pendingSwarm.cascadeId, 'root-swarm:pending-swarm-2');
  assert.equal(pendingSwarm.agentKind, 'swarm_worker');
  assert.equal(pendingSwarm.agentOrdinal, 2);
  assert.equal(pendingSwarm.badgeText, '蜂2');
  assert.equal(pendingSwarm.shortLabel, '蜂群 #2');
  assert.equal(pendingSwarm.role, '@worker-2');
  assert.equal(pendingSwarm.isRunning, true);

  const normalView = running.find((c) => c.cascadeId === 'root-normal');
  assert.ok(normalView);
  assert.equal(normalView.subagents.length, 2);
  const pendingSub = normalView.subagents[1];
  assert.equal(pendingSub.cascadeId, 'root-normal:pending-sub-2');
  assert.equal(pendingSub.agentKind, 'subagent');
  assert.equal(pendingSub.agentOrdinal, 2);
  assert.equal(pendingSub.badgeText, '子2');
  assert.equal(pendingSub.shortLabel, '子代理 #2');
  assert.equal(pendingSub.role, 'Database Debugger');
  assert.equal(pendingSub.isRunning, true);
});

test('swarm assembly compares each pair of dynamic model Maps once across subagents', async (t) => {
  const { sameTelemetryModelMap } = await import('../backend/telemetry/prefix.mjs');
  const { buildActiveConversationAssembly, clearConversationAssemblyMemo } = await import('../backend/telemetry/agents.mjs');
  const { createStepModelResolver } = await import('../backend/pricing/model-pricing.mjs');
  t.after(clearConversationAssemblyMemo);
  const previous = new Map([['model', { label: 'Pro', quotaInfo: { remaining: 1 } }]]);
  const next = new Map([['model', { label: 'Pro', quotaInfo: { remaining: 0.5 } }]]);
  t.mock.method(previous, Symbol.iterator, () => assert.fail('unexpected conversion of Map to object'));
  assert.equal(sameTelemetryModelMap(previous, next), true);
  assert.equal(sameTelemetryModelMap(previous, new Map([['model', { label: 'Other' }]])), false);
  assert.equal(sameTelemetryModelMap(previous, { model: { label: 'Pro' } }), false);

  const subagents = Array.from({ length: 12 }, (_, i) => ({ cascadeId: 'worker-' + i, isSwarmWorker: true }));
  const entries = new Map(subagents.map(sub => [sub.cascadeId, { steps: [] }]));
  const modelInputs = { dynamicModelMap: previous };
  const args = {
    endpointId: 'map-test', activeCascadeId: 'root', activeConvSummary: { subagents }, activeEntry: { steps: [] },
    cacheStore: { getHydratedTrajectoryEntryByLower: cid => ({ entry: entries.get(cid) }) },
    knownUpstreamByModelKey: new Map(), resolveStepModel: createStepModelResolver(new Map()), modelInputs,
  };
  buildActiveConversationAssembly(args);
  const comparison = t.mock.method(previous, 'entries');
  modelInputs.dynamicModelMap = next;
  subagents[0].status = 'CASCADE_RUN_STATUS_RUNNING';
  const updated = buildActiveConversationAssembly(args);
  assert.equal(updated.activeConversation.agents[1].isRunning, true);
  assert.equal(comparison.mock.callCount(), 1);
  next.get('model').label = 'Changed';
  modelInputs.dynamicModelMap = previous;
  assert.notStrictEqual(buildActiveConversationAssembly(args), updated);
});

test('Large Swarm selective hydration (real SQLite dehydration), 6001-step dual-view cache stability, Full/Slim metric equivalence, and CLI anomaly count', async (t) => {
  const sqliteMod =
    typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null;
  if (!sqliteMod?.DatabaseSync) {
    t.skip('node:sqlite DatabaseSync unavailable');
    return;
  }
  const { buildActiveConversationAssembly, clearConversationAssemblyMemo } = await import(
    '../backend/telemetry/agents.mjs'
  );
  const { buildCliStatusSnapshot } = await import('../backend/telemetry/service.mjs');
  const { createStepModelResolver } = await import('../backend/pricing/model-pricing.mjs');
  const { MEASUREMENT_VERSION } = await import('../backend/metrics/measurement.mjs');
  const { createTrajectoryCacheStore } = await import('../backend/storage/cache/store.mjs');
  const { getEndpointCacheStore } = await import('../backend/upstream/endpoints.mjs');

  // 0. Local endpoint cache store forwards ensureHotSessionCapacity, getHotSessionLimit & touchHotEntry
  const localStoreAdapter = getEndpointCacheStore(null);
  assert.equal(typeof localStoreAdapter.ensureHotSessionCapacity, 'function');
  assert.equal(typeof localStoreAdapter.getHotSessionLimit, 'function');
  assert.equal(typeof localStoreAdapter.touchHotEntry, 'function');

  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-large-swarm-'));
  t.after(() => {
    clearConversationAssemblyMemo();
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure on Windows
    }
  });

  const dbPath = join(tempRoot, 'swarm_ledger.sqlite');
  const rootCid = 'root-large-swarm';
  const baseMs = 1_796_000_000_000;
  const subCount = 70;

  const makeRichStep = (idx, tsMs, overrides = {}) => ({
    stepIndex: idx,
    createdAtMs: tsMs,
    measurementVersion: MEASUREMENT_VERSION,
    isComplete: true,
    modelKey: 'MODEL_PLACEHOLDER_M26',
    inputTokens: 1000,
    cacheReadTokens: 200,
    outputTokens: 100,
    thinkingTokens: 20,
    responseTokens: 80,
    totalTokPerSec: 50,
    tokPerSec: 50,
    nativeTtftSec: 0.5,
    ttftSec: 0.5,
    nativeStreamSec: 1.6,
    streamTokPerSec: 62.5,
    totalDurationSec: 2,
    turnIndex: idx + 1,
    isTurnStart: true,
    turnPrompt: `Prompt #${idx + 1}`,
    contextBreakdown: {
      totalTokens: 250_000,
      limitTokens: 1_000_000,
      compactionLimitTokens: 1_000_000,
    },
    ...overrides,
  });

  // Seed real SQLite ledger so all entries dehydrate cleanly to cold slim rows on reopen
  const writerStore = createTrajectoryCacheStore({ sqliteFilePath: dbPath, enableSqlite: true });
  writerStore.setCachedTrajectory(rootCid, {
    cascadeId: rootCid,
    lastModifiedMs: baseMs + 200_000,
    steps: [makeRichStep(0, baseMs + 1000)],
  });

  const subagentSummaries = [];
  for (let i = 0; i < subCount; i += 1) {
    const cid = `sub-${String(i).padStart(3, '0')}`;
    const isRunning = i === 0 || i === 1;
    const isEmpty = i === 68; // 0-step idle subagent must NOT consume a Top-24 slot
    const isSideQ = i === 69; // side question deprioritized behind mainline
    const modMs = baseMs + (i + 1) * 1000;
    writerStore.setCachedTrajectory(cid, {
      cascadeId: cid,
      isSubagent: true,
      parentConversationId: rootCid,
      rootConversationId: rootCid,
      ...(isSideQ ? { isSideQuestion: true } : {}),
      lastModifiedMs: modMs,
      steps: isEmpty ? [] : [makeRichStep(0, modMs)],
    });
    subagentSummaries.push({
      cascadeId: cid,
      status: isRunning ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
      isSwarmWorker: !isSideQ,
      ...(isSideQ ? { isSideQuestion: true } : {}),
      swarmMemberName: `worker-${i}`,
      stepCount: isEmpty ? 0 : 1,
      lastModifiedMs: modMs,
    });
  }
  writerStore.flushTrajectoryCacheNow();

  // Reopen fresh store: every session starts cold from SQLite
  const coldStore = createTrajectoryCacheStore({ sqliteFilePath: dbPath, enableSqlite: true });
  const resolveStepModel = createStepModelResolver(new Map());
  const modelInputs = {
    catalogRevision: 1,
    phaseEpoch: 1,
    dynamicModelMap: new Map(),
    endpointSig: 'test-large-swarm-real-sqlite',
  };
  const activeConvSummary = {
    cascadeId: rootCid,
    title: 'Large Swarm Session',
    status: 'CASCADE_RUN_STATUS_RUNNING',
    lastModifiedMs: baseMs + 200_000,
    subagents: subagentSummaries,
  };

  // 1. Slim view (>48 subagents) hydrates only running + top 24 non-empty mainline subagents
  clearConversationAssemblyMemo();
  const rootHotEntry = coldStore.getHydratedTrajectory(rootCid);
  const slimLargeRes = buildActiveConversationAssembly({
    activeCascadeId: rootCid,
    activeConvSummary,
    activeEntry: rootHotEntry,
    resolveStepModel,
    knownUpstreamByModelKey: new Map(),
    modelInputs,
    accountScope: '',
    endpointId: 'remote:ssh-sqlite-test',
    cacheStore: coldStore,
    omitSteps: true,
  });

  assert.equal(coldStore.isConversationCold('sub-000'), false, 'running sub-000 hydrated');
  assert.equal(coldStore.isConversationCold('sub-001'), false, 'running sub-001 hydrated');
  assert.equal(coldStore.isConversationCold('sub-067'), false, 'recent mainline sub-067 hydrated');
  assert.equal(coldStore.isConversationCold('sub-068'), true, '0-step sub-068 stays cold');
  assert.equal(coldStore.isConversationCold('sub-069'), true, 'side question sub-069 deprioritized');
  assert.equal(coldStore.isConversationCold('sub-002'), true, 'old completed sub-002 stays cold');
  assert.equal(slimLargeRes.activeConversation.aggregated.stepCount, subCount); // 1 root + 69 non-empty subs

  // 2. Full view (<=255 subagents) expands LRU and hydrates ALL subagents with full detail_json
  const fullLargeRes = buildActiveConversationAssembly({
    activeCascadeId: rootCid,
    activeConvSummary,
    activeEntry: rootHotEntry,
    resolveStepModel,
    knownUpstreamByModelKey: new Map(),
    modelInputs,
    accountScope: '',
    endpointId: 'remote:ssh-sqlite-test',
    cacheStore: coldStore,
    omitSteps: false,
  });
  assert.equal(coldStore.isConversationCold('sub-002'), false, 'full view hydrates sub-002');
  assert.ok(coldStore.getHotSessionLimit() >= 71, 'full view expands hot LRU capacity');
  assert.equal(fullLargeRes.activeConversation.aggregated.stepCount, slimLargeRes.activeConversation.aggregated.stepCount);
  assert.equal(fullLargeRes.activeConversation.aggregated.totalTokens, slimLargeRes.activeConversation.aggregated.totalTokens);

  // 3. Full vs Slim exact equivalence for lastKnown*, failed 0-ts tail, modelBreakdown, and CLI anomaly count (>64 steps)
  clearConversationAssemblyMemo();
  const eqRootCid = 'eq-root';
  const eqMainSteps = [];
  for (let i = 0; i < 70; i += 1) {
    eqMainSteps.push(
      makeRichStep(i, baseMs + (i + 1) * 1000, {
        totalTokPerSec: 50,
        tokPerSec: 50,
        nativeTtftSec: 0.5,
        ttftSec: 0.5,
        ...(i < 2
          ? { anomaly: { count: 1, primaryKind: 'rate_limit', severity: 'warn', totalDelaySec: 3 } }
          : {}),
      })
    );
  }
  const eqSubFastSteps = [
    makeRichStep(0, baseMs + 100_000, {
      totalTokPerSec: 120,
      tokPerSec: 120,
      nativeTtftSec: 0.2,
      ttftSec: 0.2,
    }),
    // Failed attempt with createdAtMs === 0 at tail must NOT shadow latestFamilyStep
    {
      stepIndex: 1,
      createdAtMs: 0,
      isFailedAttemptStep: true,
      modelKey: 'MODEL_PLACEHOLDER_M26',
    },
  ];
  const eqSubNoSpeedSteps = [
    makeRichStep(0, baseMs + 150_000, {
      isCompactionStep: true,
      totalTokPerSec: null,
      tokPerSec: null,
      nativeTtftSec: null,
      ttftSec: null,
    }),
  ];
  const eqEntries = new Map([
    [eqRootCid, { cascadeId: eqRootCid, lastModifiedMs: baseMs + 70_000, _accountingRev: 1, steps: eqMainSteps }],
    ['eq-sub-fast', { cascadeId: 'eq-sub-fast', lastModifiedMs: baseMs + 100_000, _accountingRev: 2, steps: eqSubFastSteps }],
    ['eq-sub-nospeed', { cascadeId: 'eq-sub-nospeed', lastModifiedMs: baseMs + 150_000, _accountingRev: 3, steps: eqSubNoSpeedSteps }],
  ]);
  const eqStore = {
    getCachedTrajectoryEntryByLower(cid) {
      const e = eqEntries.get(String(cid).toLowerCase());
      return e ? { id: e.cascadeId, entry: e } : null;
    },
    getHydratedTrajectoryEntryByLower(cid) {
      const e = eqEntries.get(String(cid).toLowerCase());
      return e ? { id: e.cascadeId, entry: e } : null;
    },
  };
  const eqSummary = {
    cascadeId: eqRootCid,
    title: 'Equivalence Check',
    status: 'CASCADE_RUN_STATUS_RUNNING',
    lastModifiedMs: baseMs + 150_000,
    subagents: [
      { cascadeId: 'eq-sub-fast', status: 'CASCADE_RUN_STATUS_RUNNING', lastModifiedMs: baseMs + 100_000 },
      { cascadeId: 'eq-sub-nospeed', status: 'CASCADE_RUN_STATUS_RUNNING', lastModifiedMs: baseMs + 150_000 },
    ],
  };

  const eqSlim = buildActiveConversationAssembly({
    activeCascadeId: eqRootCid,
    activeConvSummary: eqSummary,
    activeEntry: eqEntries.get(eqRootCid),
    resolveStepModel,
    knownUpstreamByModelKey: new Map(),
    modelInputs,
    accountScope: '',
    endpointId: 'local',
    cacheStore: eqStore,
    omitSteps: true,
  });
  const eqFull = buildActiveConversationAssembly({
    activeCascadeId: eqRootCid,
    activeConvSummary: eqSummary,
    activeEntry: eqEntries.get(eqRootCid),
    resolveStepModel,
    knownUpstreamByModelKey: new Map(),
    modelInputs,
    accountScope: '',
    endpointId: 'local',
    cacheStore: eqStore,
    omitSteps: false,
  });

  assert.equal(eqSlim.activeConversation.aggregated.lastKnownTokPerSec, eqFull.activeConversation.aggregated.lastKnownTokPerSec);
  assert.equal(eqSlim.activeConversation.aggregated.lastKnownTokPerSec, 120);
  assert.equal(eqSlim.activeConversation.aggregated.lastKnownTtftSec, eqFull.activeConversation.aggregated.lastKnownTtftSec);
  assert.equal(eqSlim.activeConversation.aggregated.lastKnownTtftSec, 0.2);
  assert.equal(eqSlim.latestFamilyStep?.createdAtMs, eqFull.latestFamilyStep?.createdAtMs);
  assert.equal(eqSlim.latestFamilyStep?.createdAtMs, baseMs + 150_000);
  assert.deepEqual(eqSlim.activeConversation.aggregated.modelBreakdown, eqFull.activeConversation.aggregated.modelBreakdown);

  // CLI status snapshot preserves sessionAnomalyCount from early steps even when Slim truncates recentSteps to 64
  assert.equal(eqSlim.activeConversation.recentSteps.length, 64);
  const cliSnap = buildCliStatusSnapshot({ activeConversation: eqSlim.activeConversation });
  assert.equal(cliSnap.activeConversation?.sessionAnomalyCount, 2);

  // 4. 6001+ steps dual-view alternation: Slim reuses Full cache without mutual eviction under 12000-step budget
  clearConversationAssemblyMemo();
  const bigMainSteps = Array.from({ length: 6001 }, (_, i) => makeRichStep(i, baseMs + (i + 1) * 100));
  const bigSubSteps = [makeRichStep(0, baseMs + 900_000)];
  const bigEntries = new Map([
    ['big-root', { cascadeId: 'big-root', lastModifiedMs: baseMs + 900_000, _accountingRev: 1, steps: bigMainSteps }],
    ['big-sub', { cascadeId: 'big-sub', lastModifiedMs: baseMs + 900_000, _accountingRev: 2, steps: bigSubSteps }],
  ]);
  const bigStore = {
    getCachedTrajectoryEntryByLower(cid) {
      const e = bigEntries.get(String(cid).toLowerCase());
      return e ? { id: e.cascadeId, entry: e } : null;
    },
    getHydratedTrajectoryEntryByLower(cid) {
      const e = bigEntries.get(String(cid).toLowerCase());
      return e ? { id: e.cascadeId, entry: e } : null;
    },
  };
  const bigSummary = {
    cascadeId: 'big-root',
    title: '6001-Step Dual View',
    status: 'CASCADE_RUN_STATUS_IDLE',
    lastModifiedMs: baseMs + 900_000,
    subagents: [{ cascadeId: 'big-sub', status: 'CASCADE_RUN_STATUS_IDLE', lastModifiedMs: baseMs + 900_000 }],
  };

  const bigFull1 = buildActiveConversationAssembly({
    activeCascadeId: 'big-root',
    activeConvSummary: bigSummary,
    activeEntry: bigEntries.get('big-root'),
    resolveStepModel,
    knownUpstreamByModelKey: new Map(),
    modelInputs,
    accountScope: '',
    endpointId: 'local',
    cacheStore: bigStore,
    omitSteps: false,
  });
  const bigSlim1 = buildActiveConversationAssembly({
    activeCascadeId: 'big-root',
    activeConvSummary: bigSummary,
    activeEntry: bigEntries.get('big-root'),
    resolveStepModel,
    knownUpstreamByModelKey: new Map(),
    modelInputs,
    accountScope: '',
    endpointId: 'local',
    cacheStore: bigStore,
    omitSteps: true,
  });
  const bigFull2 = buildActiveConversationAssembly({
    activeCascadeId: 'big-root',
    activeConvSummary: bigSummary,
    activeEntry: bigEntries.get('big-root'),
    resolveStepModel,
    knownUpstreamByModelKey: new Map(),
    modelInputs,
    accountScope: '',
    endpointId: 'local',
    cacheStore: bigStore,
    omitSteps: false,
  });
  assert.strictEqual(bigSlim1, bigFull1, 'Slim should reuse exact cached Full assembly when warm');
  assert.strictEqual(bigFull2, bigFull1, 'Alternating Full -> Slim -> Full must NOT evict 6001+ step Full cache');

  // 5. Running 8000-step dual-view swarm: +1 step -> Slim -> Full preserves incremental reuse without mutual eviction
  clearConversationAssemblyMemo();
  const runEntries = new Map();
  const runRootSteps = Array.from({ length: 1000 }, (_, i) => makeRichStep(i, baseMs + i * 100));
  const runRootEntry = { cascadeId: 'run-root', lastModifiedMs: baseMs + 2_000_000, _accountingRev: 1, steps: runRootSteps };
  runEntries.set('run-root', runRootEntry);
  const runSubs = [];
  for (let s = 0; s < 70; s += 1) {
    const cid = `run-sub-${s}`;
    const steps = Array.from({ length: 100 }, (_, i) => makeRichStep(i, baseMs + s * 10_000 + i * 10));
    runEntries.set(cid, { cascadeId: cid, lastModifiedMs: baseMs + s * 10_000, _accountingRev: s + 2, steps });
    runSubs.push({ cascadeId: cid, status: s === 0 ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE', lastModifiedMs: baseMs + s * 10_000 });
  }
  const runStore = {
    getCachedTrajectoryEntryByLower(cid) {
      const e = runEntries.get(String(cid).toLowerCase());
      return e ? { id: e.cascadeId, entry: e } : null;
    },
    getHydratedTrajectoryEntryByLower(cid) {
      const e = runEntries.get(String(cid).toLowerCase());
      return e ? { id: e.cascadeId, entry: e } : null;
    },
  };
  let resolveCalls = 0;
  const countingResolver = (st) => {
    resolveCalls += 1;
    return resolveStepModel(st);
  };
  const runSummary = {
    cascadeId: 'run-root',
    title: 'Running Dual-View Reuse',
    status: 'CASCADE_RUN_STATUS_RUNNING',
    lastModifiedMs: baseMs + 2_000_000,
    subagents: runSubs,
  };
  buildActiveConversationAssembly({
    activeCascadeId: 'run-root', activeConvSummary: runSummary, activeEntry: runRootEntry,
    resolveStepModel: countingResolver, knownUpstreamByModelKey: new Map(), modelInputs, accountScope: '', endpointId: 'local', cacheStore: runStore, omitSteps: false,
  });
  const sub0 = runEntries.get('run-sub-0');
  sub0.steps = [...sub0.steps, makeRichStep(100, baseMs + 3_000_000)];
  sub0._accountingRev += 1;
  resolveCalls = 0;
  buildActiveConversationAssembly({
    activeCascadeId: 'run-root', activeConvSummary: runSummary, activeEntry: runRootEntry,
    resolveStepModel: countingResolver, knownUpstreamByModelKey: new Map(), modelInputs, accountScope: '', endpointId: 'local', cacheStore: runStore, omitSteps: true,
  });
  assert.ok(resolveCalls > 0 && resolveCalls < 150, `Running Slim after Full must reuse agent checkpoints (got ${resolveCalls} resolve calls vs 16000+ cold rebuild)`);
  resolveCalls = 0;
  buildActiveConversationAssembly({
    activeCascadeId: 'run-root', activeConvSummary: runSummary, activeEntry: runRootEntry,
    resolveStepModel: countingResolver, knownUpstreamByModelKey: new Map(), modelInputs, accountScope: '', endpointId: 'local', cacheStore: runStore, omitSteps: false,
  });
  assert.equal(resolveCalls, 0, `Running Full after Slim must reuse Slim agent checkpoints and merge per-agent model maps with zero re-resolution (got ${resolveCalls})`);

  // 6. buildCliStatusSnapshot falls back to recentSteps when sessionAnomalyCount is null
  const nullAnomalySnap = buildCliStatusSnapshot({
    activeConversation: {
      sessionAnomalyCount: null,
      recentSteps: [{ anomaly: { count: 3, primaryKind: 'rate_limit', severity: 'warn', totalDelaySec: 2 } }],
    },
  });
  assert.equal(nullAnomalySnap.activeConversation?.sessionAnomalyCount, 3);

  // 7. >255 subagents real SQLite: zero second-pass rehydration thrash and cold subagents keep 1M context limit
  const db300Path = join(tempRoot, 'swarm_300.sqlite');
  const w300 = createTrajectoryCacheStore({ sqliteFilePath: db300Path, enableSqlite: true });
  w300.setCachedTrajectory('root-300', {
    cascadeId: 'root-300',
    lastModifiedMs: baseMs + 500_000,
    steps: [makeRichStep(0, baseMs + 1000, { reportedContextLimitTokens: 1_000_000, maxContextBudgetTokens: 1_000_000 })],
  });
  const subs300 = [];
  for (let i = 0; i < 300; i += 1) {
    const cid = `s300-${String(i).padStart(3, '0')}`;
    const modMs = baseMs + (i + 1) * 1000;
    w300.setCachedTrajectory(cid, {
      cascadeId: cid,
      isSubagent: true,
      parentConversationId: 'root-300',
      rootConversationId: 'root-300',
      wasRunning: i < 5,
      lastModifiedMs: modMs,
      steps:
        i === 5
          ? [
              makeRichStep(0, modMs - 5000, {
                reportedContextLimitTokens: 1_000_000,
                maxContextBudgetTokens: 1_000_000,
                inputTokens: 20_000,
                cacheReadTokens: 180_000,
                contextBreakdown: { systemPromptTokens: 10_000, messagesTokens: 190_000 },
              }),
              makeRichStep(1, modMs, {
                reportedContextLimitTokens: 1_000_000,
                maxContextBudgetTokens: 1_000_000,
                inputTokens: 230_000,
                cacheReadTokens: 20_000,
                contextBreakdown: { systemPromptTokens: 15_000, messagesTokens: 235_000 },
              }),
            ]
          : [makeRichStep(0, modMs, { reportedContextLimitTokens: 1_000_000, maxContextBudgetTokens: 1_000_000 })],
    });
    subs300.push({
      cascadeId: cid,
      status: i < 5 ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
      isSwarmWorker: true,
      swarmMemberName: `w-${i}`,
      lastModifiedMs: modMs,
    });
  }
  w300.flushTrajectoryCacheNow();
  const r300 = createTrajectoryCacheStore({ sqliteFilePath: db300Path, enableSqlite: true });
  let pass2Hydrations = 0;
  let passNum = 1;
  const counted300Store = {
    getHotSessionLimit: () => r300.getHotSessionLimit(),
    ensureHotSessionCapacity: (n) => r300.ensureHotSessionCapacity(n),
    getCachedTrajectoryEntryByLower: (cid) => r300.getCachedTrajectoryEntryByLower(cid),
    getHydratedTrajectoryEntryByLower: (cid) => {
      const wasCold = r300.isConversationCold(cid);
      const hit = r300.getHydratedTrajectoryEntryByLower(cid);
      if (passNum === 2 && wasCold && hit?.entry && !r300.isConversationCold(cid)) pass2Hydrations += 1;
      return hit;
    },
  };
  const sum300 = { cascadeId: 'root-300', title: '300 Swarm', status: 'CASCADE_RUN_STATUS_RUNNING', lastModifiedMs: baseMs + 500_000, subagents: subs300 };
  const root300Entry = r300.getHydratedTrajectory('root-300');
  clearConversationAssemblyMemo();
  const res300 = buildActiveConversationAssembly({
    activeCascadeId: 'root-300', activeConvSummary: sum300, activeEntry: root300Entry,
    resolveStepModel, knownUpstreamByModelKey: new Map(), modelInputs, accountScope: '', endpointId: 'local', cacheStore: counted300Store, omitSteps: false,
  });
  passNum = 2;
  clearConversationAssemblyMemo();
  buildActiveConversationAssembly({
    activeCascadeId: 'root-300', activeConvSummary: sum300, activeEntry: root300Entry,
    resolveStepModel, knownUpstreamByModelKey: new Map(), modelInputs, accountScope: '', endpointId: 'local', cacheStore: counted300Store, omitSteps: false,
  });
  assert.equal(pass2Hydrations, 0, '300-subagent swarm must have zero pass-2 SQLite rehydration thrash');
  const coldSub300 = res300.activeConversation.agents.find((a) => a.cascadeId === 's300-005');
  assert.equal(r300.isConversationCold('s300-005'), true);
  assert.equal(coldSub300?.context?.limitTokens, 1_000_000, 'cold subagent beyond 256 cap should preserve 1M context limit via _stepFlags.modelLimits');
  assert.equal(coldSub300?.cacheMissSummary, null, 'cold subagent omits unmeasured cacheMissSummary');
  assert.equal(
    coldSub300?.recentSteps?.every((st) => !st?.cacheDiagnosis && !st?.cacheDiagnosisSig),
    true,
    'cold subagent omits per-step cacheDiagnosis so frontend fallback cannot re-aggregate false upstream_miss'
  );
  r300.closeSqliteConnection?.();
  w300.closeSqliteConnection?.();

  // 8. Non-monotonic timestamps, failed tail on cold 1M agent, idle newest side-question hydration, and 64-metric sparkline slice
  const { buildSlimSparklineSteps } = await import('../backend/telemetry/views.mjs');
  clearConversationAssemblyMemo();
  const nonMonoMain = [
    makeRichStep(0, baseMs + 300_000, { totalTokPerSec: 180, tokPerSec: 180, nativeTtftSec: 0.15, ttftSec: 0.15 }),
    makeRichStep(1, baseMs + 100_000, { totalTokPerSec: 40, tokPerSec: 40, nativeTtftSec: 0.8, ttftSec: 0.8 }),
    makeRichStep(2, baseMs + 200_000, { totalTokPerSec: 60, tokPerSec: 60, nativeTtftSec: 0.6, ttftSec: 0.6 }),
  ];
  const nonMonoSub = [makeRichStep(0, baseMs + 50_000, { totalTokPerSec: 30, tokPerSec: 30, nativeTtftSec: 0.9, ttftSec: 0.9 })];
  const nmEntries = new Map([
    ['nm-root', { cascadeId: 'nm-root', lastModifiedMs: baseMs + 300_000, _accountingRev: 1, steps: nonMonoMain }],
    ['nm-sub', { cascadeId: 'nm-sub', lastModifiedMs: baseMs + 50_000, _accountingRev: 2, steps: nonMonoSub }],
  ]);
  const nmStore = {
    getCachedTrajectoryEntryByLower: (cid) => ({ id: cid, entry: nmEntries.get(cid) }),
    getHydratedTrajectoryEntryByLower: (cid) => ({ id: cid, entry: nmEntries.get(cid) }),
  };
  const nmSum = { cascadeId: 'nm-root', title: 'NonMono', status: 'IDLE', lastModifiedMs: baseMs + 300_000, subagents: [{ cascadeId: 'nm-sub', status: 'IDLE', lastModifiedMs: baseMs + 50_000 }] };
  const nmSlim = buildActiveConversationAssembly({
    activeCascadeId: 'nm-root', activeConvSummary: nmSum, activeEntry: nmEntries.get('nm-root'),
    resolveStepModel, knownUpstreamByModelKey: new Map(), modelInputs, accountScope: '', endpointId: 'local', cacheStore: nmStore, omitSteps: true,
  });
  const nmFull = buildActiveConversationAssembly({
    activeCascadeId: 'nm-root', activeConvSummary: nmSum, activeEntry: nmEntries.get('nm-root'),
    resolveStepModel, knownUpstreamByModelKey: new Map(), modelInputs, accountScope: '', endpointId: 'local', cacheStore: nmStore, omitSteps: false,
  });
  assert.equal(nmSlim.latestFamilyStep?.createdAtMs, baseMs + 300_000);
  assert.equal(nmSlim.latestFamilyStep?.createdAtMs, nmFull.latestFamilyStep?.createdAtMs);
  assert.equal(nmSlim.activeConversation.aggregated.lastKnownTokPerSec, 180);
  assert.equal(nmSlim.activeConversation.aggregated.lastKnownTtftSec, 0.15);

  // Cold 1M agent ending on a failed attempt step still preserves 1M context limit
  const dbFailTail = join(tempRoot, 'swarm_fail_tail.sqlite');
  const wft = createTrajectoryCacheStore({ sqliteFilePath: dbFailTail, enableSqlite: true });
  wft.setCachedTrajectory('ft-root', { cascadeId: 'ft-root', lastModifiedMs: baseMs + 500_000, steps: [makeRichStep(0, baseMs + 1000)] });
  const ftSubs = [];
  for (let i = 0; i < 52; i += 1) {
    const cid = `ft-sub-${String(i).padStart(2, '0')}`;
    const modMs = baseMs + (i + 1) * 1000;
    const steps = i === 0
      ? [
          makeRichStep(0, modMs, { reportedContextLimitTokens: 1_000_000, maxContextBudgetTokens: 1_000_000, inputTokens: 20_000, cacheReadTokens: 230_000 }),
          { stepIndex: 1, createdAtMs: modMs + 500, isFailedAttemptStep: true, modelKey: 'MODEL_PLACEHOLDER_M26' },
        ]
      : [makeRichStep(0, modMs)];
    wft.setCachedTrajectory(cid, {
      cascadeId: cid, isSubagent: true, parentConversationId: 'ft-root', rootConversationId: 'ft-root',
      ...(i === 51 ? { isSideQuestion: true } : {}),
      lastModifiedMs: modMs, steps,
    });
    ftSubs.push({
      cascadeId: cid, status: 'CASCADE_RUN_STATUS_IDLE',
      ...(i === 51 ? { isSideQuestion: true } : {}),
      lastModifiedMs: modMs,
    });
  }
  wft.flushTrajectoryCacheNow();
  const rft = createTrajectoryCacheStore({ sqliteFilePath: dbFailTail, enableSqlite: true });
  clearConversationAssemblyMemo();
  const ftRes = buildActiveConversationAssembly({
    activeCascadeId: 'ft-root',
    activeConvSummary: { cascadeId: 'ft-root', title: 'FT', status: 'CASCADE_RUN_STATUS_IDLE', lastModifiedMs: baseMs + 500_000, subagents: ftSubs },
    activeEntry: rft.getHydratedTrajectory('ft-root'),
    resolveStepModel, knownUpstreamByModelKey: new Map(), modelInputs, accountScope: '', endpointId: 'remote:ft', cacheStore: rft, omitSteps: true,
  });
  assert.equal(rft.isConversationCold('ft-sub-00'), true);
  assert.equal(
    ftRes.activeConversation.agents.find((a) => a.cascadeId === 'ft-sub-00')?.context?.limitTokens,
    1_000_000,
    'cold agent ending on failed step still recovers 1M limit for resolved ctxRefStep'
  );
  assert.equal(rft.isConversationCold('ft-sub-51'), false, 'newest idle side question serving as latestMetricAgent is hydrated');
  assert.ok(ftRes.activeConversation.aggregated.latestStreamTokPerSec > 0, 'hydrated newest idle side question preserves stream speed');
  rft.closeSqliteConnection?.();
  wft.closeSqliteConnection?.();

  // Slim sparkline slice collects 64 valid metric samples even when trailing failed placeholder steps exist
  clearConversationAssemblyMemo();
  const spMainSteps = [
    ...Array.from({ length: 64 }, (_, i) => makeRichStep(i, baseMs + (i + 1) * 1000)),
    { stepIndex: 64, createdAtMs: baseMs + 65_000, isFailedAttemptStep: true, modelKey: 'MODEL_PLACEHOLDER_M26' },
  ];
  const spEntries = new Map([
    ['sp-root', { cascadeId: 'sp-root', lastModifiedMs: baseMs + 65_000, _accountingRev: 1, steps: spMainSteps }],
    ['sp-sub', { cascadeId: 'sp-sub', lastModifiedMs: baseMs + 1000, _accountingRev: 2, steps: [] }],
  ]);
  const spStore = {
    getCachedTrajectoryEntryByLower: (cid) => ({ id: cid, entry: spEntries.get(cid) }),
    getHydratedTrajectoryEntryByLower: (cid) => ({ id: cid, entry: spEntries.get(cid) }),
  };
  const spSlim = buildActiveConversationAssembly({
    activeCascadeId: 'sp-root',
    activeConvSummary: { cascadeId: 'sp-root', title: 'SP', status: 'IDLE', lastModifiedMs: baseMs + 65_000, subagents: [{ cascadeId: 'sp-sub', status: 'IDLE', lastModifiedMs: baseMs + 1000 }] },
    activeEntry: spEntries.get('sp-root'),
    resolveStepModel, knownUpstreamByModelKey: new Map(), modelInputs, accountScope: '', endpointId: 'local', cacheStore: spStore, omitSteps: true,
  });
  assert.equal(buildSlimSparklineSteps(spSlim.activeConversation).length, 64, 'Slim sparkline retains 64 metric samples despite trailing failed placeholder step');

  // Multi-agent sparkline ordering stays identical between Slim and Full even when an agent ends with a 0-ts failed placeholder step
  clearConversationAssemblyMemo();
  const spOrderEntries = new Map([
    [
      'spo-root',
      {
        cascadeId: 'spo-root',
        lastModifiedMs: baseMs + 300_000,
        _accountingRev: 1,
        steps: [
          makeRichStep(0, baseMs + 300_000, { totalTokPerSec: 180, tokPerSec: 180 }),
          { stepIndex: 1, createdAtMs: 0, isFailedAttemptStep: true, modelKey: 'MODEL_PLACEHOLDER_M26' },
        ],
      },
    ],
    [
      'spo-sub',
      {
        cascadeId: 'spo-sub',
        lastModifiedMs: baseMs + 200_000,
        _accountingRev: 2,
        steps: [makeRichStep(0, baseMs + 200_000, { totalTokPerSec: 90, tokPerSec: 90 })],
      },
    ],
  ]);
  const spOrderStore = {
    getCachedTrajectoryEntryByLower: (cid) => ({ id: cid, entry: spOrderEntries.get(cid) }),
    getHydratedTrajectoryEntryByLower: (cid) => ({ id: cid, entry: spOrderEntries.get(cid) }),
  };
  const spOrderSum = {
    cascadeId: 'spo-root',
    title: 'SPOrder',
    status: 'IDLE',
    lastModifiedMs: baseMs + 300_000,
    subagents: [{ cascadeId: 'spo-sub', status: 'IDLE', lastModifiedMs: baseMs + 200_000 }],
  };
  const spOrderSlim = buildActiveConversationAssembly({
    activeCascadeId: 'spo-root', activeConvSummary: spOrderSum, activeEntry: spOrderEntries.get('spo-root'),
    resolveStepModel, knownUpstreamByModelKey: new Map(), modelInputs, accountScope: '', endpointId: 'local', cacheStore: spOrderStore, omitSteps: true,
  });
  const spOrderFull = buildActiveConversationAssembly({
    activeCascadeId: 'spo-root', activeConvSummary: spOrderSum, activeEntry: spOrderEntries.get('spo-root'),
    resolveStepModel, knownUpstreamByModelKey: new Map(), modelInputs, accountScope: '', endpointId: 'local', cacheStore: spOrderStore, omitSteps: false,
  });
  assert.deepEqual(
    buildSlimSparklineSteps(spOrderSlim.activeConversation).map((s) => s.tokPerSec),
    [180, 90]
  );
  assert.deepEqual(
    buildSlimSparklineSteps(spOrderFull.activeConversation).map((s) => s.tokPerSec),
    [180, 90]
  );

  // 9. Issue #1: 260-subagent swarm + 1 other hot session keeps activeEntry hot mid-call and has zero poll-2 cascade
  const { selectSwarmSubagentHydrationSet } = await import('../backend/telemetry/prefix.mjs');
  const smallCapSet = selectSwarmSubagentHydrationSet(
    Array.from({ length: 12 }, (_, i) => ({
      cascadeId: `small-sub-${i}`,
      status: 'CASCADE_RUN_STATUS_IDLE',
      stepCount: 1,
      lastModifiedMs: baseMs + i * 1000,
    })),
    { getHotSessionLimit: () => 10 },
    { omitSteps: false }
  );
  assert.ok(
    smallCapSet && smallCapSet.size > 0 && smallCapSet.size <= 7,
    `small custom hotSessionLimit=10 should reserve proportional headroom without collapsing to 0 (got ${smallCapSet?.size})`
  );

  const db260Path = join(tempRoot, 'swarm_260_headroom.sqlite');
  const w260 = createTrajectoryCacheStore({ sqliteFilePath: db260Path, enableSqlite: true });
  w260.setCachedTrajectory('other-hot-pinned', {
    cascadeId: 'other-hot-pinned',
    wasRunning: true,
    lastModifiedMs: baseMs + 600_000,
    steps: [makeRichStep(0, baseMs + 2000)],
  });
  w260.setCachedTrajectory('other-hot-idle', {
    cascadeId: 'other-hot-idle',
    wasRunning: false,
    lastModifiedMs: baseMs + 601_000,
    steps: [makeRichStep(0, baseMs + 2500)],
  });
  w260.setCachedTrajectory('root-260', {
    cascadeId: 'root-260',
    wasRunning: false,
    lastModifiedMs: baseMs + 500_000,
    steps: [makeRichStep(0, baseMs + 1000)],
  });
  const subs260 = [];
  for (let i = 0; i < 260; i += 1) {
    const cid = `s260-${String(i).padStart(3, '0')}`;
    const modMs = baseMs + (i + 1) * 1000;
    w260.setCachedTrajectory(cid, {
      cascadeId: cid,
      isSubagent: true,
      parentConversationId: 'root-260',
      rootConversationId: 'root-260',
      lastModifiedMs: modMs,
      steps: [makeRichStep(0, modMs)],
    });
    subs260.push({
      cascadeId: cid,
      status: 'CASCADE_RUN_STATUS_IDLE',
      isSwarmWorker: true,
      swarmMemberName: `w260-${i}`,
      lastModifiedMs: modMs,
    });
  }
  w260.flushTrajectoryCacheNow();

  const r260 = createTrajectoryCacheStore({ sqliteFilePath: db260Path, enableSqlite: true });
  // Hydrate root first, then other hot sessions so root starts OLDEST in hotLru before assembly
  const root260Entry = r260.getHydratedTrajectory('root-260');
  const origRoot260Steps = root260Entry.steps;
  r260.getHydratedTrajectory('other-hot-pinned');
  r260.getHydratedTrajectory('other-hot-idle');
  let p2Hydrations260 = 0;
  let p2Phase = 1;
  const counted260Store = {
    getHotSessionLimit: () => r260.getHotSessionLimit(),
    ensureHotSessionCapacity: (n) => r260.ensureHotSessionCapacity(n),
    touchHotEntry: (cid) => r260.touchHotEntry(cid),
    getCachedTrajectoryEntryByLower: (cid) => r260.getCachedTrajectoryEntryByLower(cid),
    getHydratedTrajectoryEntryByLower: (cid) => {
      const wasCold = r260.isConversationCold(cid);
      const hit = r260.getHydratedTrajectoryEntryByLower(cid);
      if (p2Phase === 2 && wasCold && hit?.entry && !r260.isConversationCold(cid)) {
        p2Hydrations260 += 1;
      }
      return hit;
    },
  };
  const sum260 = {
    cascadeId: 'root-260',
    title: '260 Swarm Headroom',
    status: 'CASCADE_RUN_STATUS_IDLE',
    lastModifiedMs: baseMs + 500_000,
    subagents: subs260,
  };
  clearConversationAssemblyMemo();
  buildActiveConversationAssembly({
    activeCascadeId: 'root-260',
    activeConvSummary: sum260,
    activeEntry: root260Entry,
    resolveStepModel,
    knownUpstreamByModelKey: new Map(),
    modelInputs,
    accountScope: '',
    endpointId: 'local',
    cacheStore: counted260Store,
    omitSteps: false,
  });
  assert.equal(r260.isConversationCold('root-260'), false, 'root-260 must NOT dehydrate mid-call');
  assert.equal(root260Entry._coldSteps, false, 'activeEntry._coldSteps must remain false mid-call');
  assert.strictEqual(root260Entry.steps, origRoot260Steps, 'activeEntry.steps must not be dehydrated in place');
  assert.equal(r260.isConversationCold('other-hot-idle'), false, '16-slot LRU headroom keeps unrelated hot session warm');
  assert.ok(r260.getHotSessionCount() <= 242, `expected headroom below 256 cap (got ${r260.getHotSessionCount()})`);

  // Touch another hot session between polls, then run poll 2: zero Belady cascade rehydrations!
  r260.touchHotEntry('other-hot-idle');
  p2Phase = 2;
  clearConversationAssemblyMemo();
  buildActiveConversationAssembly({
    activeCascadeId: 'root-260',
    activeConvSummary: sum260,
    activeEntry: root260Entry,
    resolveStepModel,
    knownUpstreamByModelKey: new Map(),
    modelInputs,
    accountScope: '',
    endpointId: 'local',
    cacheStore: counted260Store,
    omitSteps: false,
  });
  assert.equal(p2Hydrations260, 0, '260-subagent swarm + other hot sessions must have 0 poll-2 SQLite rehydrations');
  assert.equal(r260.isConversationCold('root-260'), false, 'root-260 remains hot after poll 2');
  r260.closeSqliteConnection?.();
  w260.closeSqliteConnection?.();

  // 10. Issue #2: Stale fullCacheKey is evicted under 12,000-step budget when slimAssembly writes a newer entry
  clearConversationAssemblyMemo();
  const evRootSteps = Array.from({ length: 7000 }, (_, i) => makeRichStep(i, baseMs + i * 10));
  const evSubV1 = [makeRichStep(0, baseMs + 800_000)];
  const evSubV2 = [...evSubV1, makeRichStep(1, baseMs + 801_000)];
  const evRootEntry = { cascadeId: 'ev-root', lastModifiedMs: baseMs + 801_000, _accountingRev: 1, steps: evRootSteps };
  const evSubEntry = { cascadeId: 'ev-sub', lastModifiedMs: baseMs + 800_000, _accountingRev: 1, steps: evSubV1 };
  const evStore = {
    getCachedTrajectoryEntryByLower: (cid) =>
      cid === 'ev-sub' ? { id: 'ev-sub', entry: evSubEntry } : { id: 'ev-root', entry: evRootEntry },
    getHydratedTrajectoryEntryByLower: (cid) =>
      cid === 'ev-sub' ? { id: 'ev-sub', entry: evSubEntry } : { id: 'ev-root', entry: evRootEntry },
  };
  const evSummary = {
    cascadeId: 'ev-root',
    title: 'Evict Stale Full',
    status: 'CASCADE_RUN_STATUS_RUNNING',
    lastModifiedMs: baseMs + 801_000,
    subagents: [{ cascadeId: 'ev-sub', status: 'CASCADE_RUN_STATUS_RUNNING', lastModifiedMs: baseMs + 800_000 }],
  };
  const evFull1 = buildActiveConversationAssembly({
    activeCascadeId: 'ev-root', activeConvSummary: evSummary, activeEntry: evRootEntry,
    resolveStepModel, knownUpstreamByModelKey: new Map(), modelInputs, accountScope: '', endpointId: 'local', cacheStore: evStore, omitSteps: false,
  });
  // Mutate subagent so fullCheck misses and Slim writes a newer 7002-step entry (total 14003 > 12000)
  evSubEntry.steps = evSubV2;
  evSubEntry._accountingRev = 2;
  buildActiveConversationAssembly({
    activeCascadeId: 'ev-root', activeConvSummary: evSummary, activeEntry: evRootEntry,
    resolveStepModel, knownUpstreamByModelKey: new Map(), modelInputs, accountScope: '', endpointId: 'local', cacheStore: evStore, omitSteps: true,
  });
  // Restore exact full1 inputs: stale fullCacheKey must have been evicted so Full cannot hit evFull1
  evSubEntry.steps = evSubV1;
  evSubEntry._accountingRev = 1;
  const evFullAfter = buildActiveConversationAssembly({
    activeCascadeId: 'ev-root', activeConvSummary: evSummary, activeEntry: evRootEntry,
    resolveStepModel, knownUpstreamByModelKey: new Map(), modelInputs, accountScope: '', endpointId: 'local', cacheStore: evStore, omitSteps: false,
  });
  assert.notStrictEqual(
    evFullAfter,
    evFull1,
    'stale fullCacheKey must be evicted past 12,000-step budget when slimAssembly writes a newer entry'
  );

  // 11. Issue #3: Cold subagents with contextDetailsTelemetry < 1 do not loop needsBackgroundSync on scope=conversation
  const {
    tryBuildFastConversationPayload,
    rememberCompletedTelemetrySnapshot,
    deleteCompletedTelemetrySnapshot,
  } = await import('../backend/telemetry/fast-scopes.mjs');
  const { loadSettings } = await import('../backend/settings/store.mjs');
  const { resolveConsumptionComputeFlags } = await import('../shared/settings-normalization.mjs');
  const { getPricingPhaseEpoch, pricingCatalogRevision } = await import('../backend/pricing/catalog.mjs');

  const dbFastPath = join(tempRoot, 'swarm_fast_cold.sqlite');
  const wFast = createTrajectoryCacheStore({ sqliteFilePath: dbFastPath, enableSqlite: true });
  const fastRootCid = 'fast-cold-root';
  const healthyFlags = {
    turnRailTelemetry: true,
    anomalyTelemetry: 2,
    contextGroupsTelemetry: 3,
    contextDetailsTelemetry: 1,
  };
  wFast.setCachedTrajectory(fastRootCid, {
    cascadeId: fastRootCid,
    ...healthyFlags,
    lastModifiedMs: baseMs + 500_000,
    steps: [makeRichStep(0, baseMs + 500_000)],
  });
  const fastSubs = [];
  for (let i = 0; i < 52; i += 1) {
    const cid = `fc-sub-${String(i).padStart(2, '0')}`;
    const modMs = baseMs + (i + 1) * 1000;
    const isNoLiveStatic = i === 0;
    const isLiveNoStatic = i === 1;
    const isLiveWithStatic = i === 2;
    const stepOverrides = isNoLiveStatic || isLiveWithStatic
      ? {
          contextBreakdown: {
            totalTokens: 250_000,
            systemPromptTokens: 12_000,
            messagesTokens: 238_000,
            toolResultsTokens: 0,
          },
        }
      : {
          contextBreakdown: {
            totalTokens: 250_000,
            messagesTokens: 250_000,
            toolResultsTokens: 0,
          },
        };
    wFast.setCachedTrajectory(cid, {
      cascadeId: cid,
      isSubagent: true,
      parentConversationId: fastRootCid,
      rootConversationId: fastRootCid,
      turnRailTelemetry: true,
      anomalyTelemetry: 2,
      contextGroupsTelemetry: 3,
      ...(isNoLiveStatic || isLiveNoStatic || isLiveWithStatic ? {} : { contextDetailsTelemetry: 1 }),
      lastModifiedMs: modMs,
      steps: [makeRichStep(0, modMs, stepOverrides)],
    });
    fastSubs.push({
      cascadeId: cid,
      status: 'CASCADE_RUN_STATUS_IDLE',
      isSwarmWorker: true,
      swarmMemberName: `fc-${i}`,
      inSummaries: !isNoLiveStatic,
      dbPath: '',
      diskMtimeMs: 0,
      fallbackDiskSig: '',
      lastModifiedMs: modMs,
    });
  }
  wFast.flushTrajectoryCacheNow();
  const rFast = createTrajectoryCacheStore({ sqliteFilePath: dbFastPath, enableSqlite: true });
  const fastEpId = 'remote:test-fast-cold-sub';
  const fastEndpoint = {
    id: fastEpId,
    isRemote: true,
    isLocalVsCode: false,
    instanceId: 77,
    baseUrl: 'http://127.0.0.1:19999',
    csrfToken: 'tok-fast',
    store: rFast,
  };
  const curSettings = loadSettings();
  const fastModelInputs = {
    endpointSig: '77|http://127.0.0.1:19999|tok-fast',
    catalogRevision: pricingCatalogRevision,
    phaseEpoch: getPricingPhaseEpoch(),
    dynamicModelMap: new Map(),
    promptCacheTtlSig: JSON.stringify([
      curSettings.promptCacheFamilyTtlSec || null,
      curSettings.promptCacheModelTtlSec || null,
    ]),
    consumptionFlags: resolveConsumptionComputeFlags(curSettings),
  };
  const registerFastSnap = (subsList) => {
    rememberCompletedTelemetrySnapshot(fastEpId, {
      endpointId: fastEpId,
      isRemote: true,
      endpointSig: fastModelInputs.endpointSig,
      weeklyLimitMode: curSettings.weeklyLimitMode,
      weeklyTokenBudget: curSettings.weeklyTokenBudget,
      weeklyCostBudget: curSettings.weeklyCostBudget,
      catalogRevision: fastModelInputs.catalogRevision,
      phaseEpoch: fastModelInputs.phaseEpoch,
      promptCacheTtlSig: fastModelInputs.promptCacheTtlSig,
      consumptionFlagsSig: fastModelInputs.consumptionFlags.sig,
      basePayload: {
        endpoint: { id: fastEpId, isRemote: true },
        uiBundleVersion: 'test',
        account: { status: 'signedIn', email: 'test@example.com' },
        quotas: { weeklyCapacityEstimate: null, externalChannels: [] },
      },
      deferredCascadeIds: null,
      sessions: {
        conversations: [
          {
            cascadeId: fastRootCid,
            title: 'Fast Cold Swarm',
            status: 'CASCADE_RUN_STATUS_IDLE',
            inSummaries: true,
            dbPath: '',
            diskMtimeMs: 0,
            fallbackDiskSig: '',
            lastModifiedMs: baseMs + 500_000,
            subagents: subsList,
          },
        ],
      },
      knownUpstreamByModelKey: new Map(),
      quotaContext: {
        quotaPoolsMap: new Map(),
        isCustomWeeklyMode: false,
        weekBucket: { calls: 0, totalTokens: 0, costUsd: 0, unpricedCalls: 0 },
        quotaWeekBucket: { calls: 0, totalTokens: 0, costUsd: 0, unpricedCalls: 0 },
        poolsWeeklySummary: null,
      },
      safetyMonitorSnapshot: null,
      aggContext: {
        cycleAnchors: { fiveHourResetMs: 0, weeklyResetMs: 0 },
        isCustomWeeklyMode: false,
        currentAccountName: '',
        activeCascadeId: fastRootCid,
        activeFamilyCascadeIds: new Set([fastRootCid, ...subsList.map((s) => s.cascadeId)]),
        resolveStepModel,
        quotaPoolsMap: new Map(),
        modelInputs: fastModelInputs,
        endpoint: fastEndpoint,
      },
    });
  };
  t.after(() => {
    deleteCompletedTelemetrySnapshot(fastEpId);
    rFast.closeSqliteConnection?.();
    wFast.closeSqliteConnection?.();
  });

  // Case A+B: cold sub-00 (no live backing, staticSum > 0) + cold sub-01 (live backing, staticSum === 0) => needsBackgroundSync === false
  registerFastSnap(fastSubs.filter((s) => s.cascadeId !== 'fc-sub-02'));
  const fastNoLoop = tryBuildFastConversationPayload(fastRootCid, { endpoint: fastEndpoint, omitSteps: true });
  assert.ok(fastNoLoop, 'fast conversation payload should resolve from snapshot');
  assert.equal(rFast.isConversationCold('fc-sub-00'), true, 'fc-sub-00 must stay cold on slim fast path');
  assert.equal(rFast.isConversationCold('fc-sub-01'), true, 'fc-sub-01 must stay cold on slim fast path');
  assert.equal(
    fastNoLoop.needsBackgroundSync,
    false,
    'cold subagents without live backing or with staticSum === 0 must not loop needsBackgroundSync'
  );

  // Case C: cold sub-02 (live backing + staticSum > 0 without details) => needsBackgroundSync === true once
  registerFastSnap(fastSubs);
  const fastNeedsUpgrade = tryBuildFastConversationPayload(fastRootCid, { endpoint: fastEndpoint, omitSteps: true });
  assert.ok(fastNeedsUpgrade);
  assert.equal(rFast.isConversationCold('fc-sub-02'), true, 'fc-sub-02 stays cold');
  assert.equal(
    fastNeedsUpgrade.needsBackgroundSync,
    true,
    'cold subagent WITH live backing and staticSum > 0 without details still requests upgrade'
  );

  // Case D: legacy cold _stepFlags lacking hasStaticContextBreakdownWithoutDetails does not loop needsBackgroundSync
  const legacyColdEntry = rFast.getCachedTrajectory('fc-sub-02');
  const prevFlags = legacyColdEntry._stepFlags;
  Object.defineProperty(legacyColdEntry, '_stepFlags', {
    value: { ...prevFlags, hasStaticContextBreakdownWithoutDetails: undefined },
    enumerable: false,
    configurable: true,
    writable: true,
  });
  const fastLegacyCold = tryBuildFastConversationPayload(fastRootCid, { endpoint: fastEndpoint, omitSteps: true });
  assert.ok(fastLegacyCold);
  assert.equal(
    fastLegacyCold.needsBackgroundSync,
    false,
    'legacy cold _stepFlags without hasStaticContextBreakdownWithoutDetails must not perpetually force needsBackgroundSync'
  );
});
