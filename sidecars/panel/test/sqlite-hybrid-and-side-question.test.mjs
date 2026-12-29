import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, mkdirSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeSqliteWalSig, isSqliteDbReadyForRead, withReadOnlySqliteDb } from '../backend/storage/sqlite/client.mjs';
import { readLocalImageDimensionsFromUri } from '../backend/storage/sqlite/native-step.mjs';
import { readLocalSqliteTrajectory } from '../backend/storage/sqlite/native-trajectory.mjs';
import {
  isRpcPromotedSideQuestion,
  isSideQuestionSqlProbeSuppressed,
  readLocalSqliteSideQuestionRunningState,
} from '../backend/storage/sqlite/native-live.mjs';
import {
  clearLocalLiveTailState,
  probeLocalRunningLiveTailSteps,
} from '../backend/scanner/live-tail-probe.mjs';
import { finalizeScannerConversations } from '../backend/scanner/conversation-family.mjs';
import { readTranscriptJsonlLines, resolveTranscriptPathInLogsDir } from '../backend/sources/transcript-fallback.mjs';
import { resolveCliLocalSessionMetrics } from '../cli-statusline.mjs';
import { extractModelSteps } from '../backend/metrics/model-steps.mjs';
import { backendHarness } from './backend-harness.mjs';
import { i18nStore } from '../src/i18n/index.js';
import { formatAgentBadgeText, formatAgentLabel } from '../src/domain/agentPresentation.js';
import { resolveScopedConversation } from '../src/domain/telemetrySelectors.js';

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
  thinkingTokens = 0,
  responseTokens = 0,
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
    muParts.push(encodeFieldVarint(6, 24)); // API_PROVIDER_GOOGLE_GEMINI
    if (thinkingTokens) muParts.push(encodeFieldVarint(9, thinkingTokens));
    if (responseTokens) muParts.push(encodeFieldVarint(10, responseTokens));
    parts.push(encodeFieldBytes(9, Buffer.concat(muParts)));
  }
  const siParts = [encodeFieldVarint(2, stepIndex)];
  if (originCascadeId) {
    siParts.push(encodeFieldBytes(4, originCascadeId));
  }
  parts.push(encodeFieldBytes(20, Buffer.concat(siParts)));
  return Buffer.concat(parts);
}

function encodeUserInputPayload(text) {
  return encodeFieldBytes(19, encodeFieldBytes(2, text));
}

function encodePlannerResponsePayload(text) {
  return encodeFieldBytes(20, encodeFieldBytes(1, text));
}

function encodeGenMeta({
  stepIndex,
  cascadeId,
  responseModel,
  modelDisplayName,
  estimatedTokensUsed = 0,
  maxContextTokens = 256000,
  userMsgTokens = 0,
}) {
  const groups = [];
  if (userMsgTokens > 0) {
    const child = Buffer.concat([
      encodeFieldBytes(1, '0: USER_INPUT'),
      encodeFieldVarint(3, userMsgTokens),
    ]);
    const topGroup = Buffer.concat([
      encodeFieldBytes(1, 'Chat Messages'),
      encodeFieldVarint(2, 7), // TOKEN_TYPE_CHAT_MESSAGES
      encodeFieldVarint(4, userMsgTokens),
      encodeFieldBytes(5, child),
    ]);
    groups.push(encodeFieldBytes(1, topGroup));
  }
  const cwParts = [];
  if (estimatedTokensUsed > 0) cwParts.push(encodeFieldVarint(1, estimatedTokensUsed));
  if (groups.length > 0) cwParts.push(encodeFieldBytes(3, Buffer.concat(groups)));
  if (maxContextTokens > 0) cwParts.push(encodeFieldVarint(4, maxContextTokens));

  const mapCascade = Buffer.concat([
    encodeFieldBytes(1, 'cascade_id'),
    encodeFieldBytes(2, cascadeId),
  ]);
  const chatParts = [
    encodeFieldBytes(9, encodeFieldBytes(10, Buffer.concat(cwParts))),
    encodeFieldBytes(11, encodeTimestamp(1, 0)), // 1s TTFT
    encodeFieldBytes(19, responseModel),
    encodeFieldBytes(20, mapCascade),
    encodeFieldBytes(21, modelDisplayName),
  ];
  return Buffer.concat([
    encodeFieldVarint(2, stepIndex),
    encodeFieldBytes(1, Buffer.concat(chatParts)),
  ]);
}

function encodeSummaryBlob({
  title = '',
  stepCount = 0,
  lastModSec = 0,
  statusInt = 1,
  trajectoryType = 0,
  forkParentId = '',
  sideQuestionIds = [],
  sideQuestionTitles = {},
  parentConversationId = '',
  subagentSpec = null,
}) {
  const parts = [];
  if (stepCount > 0) parts.push(encodeFieldVarint(2, stepCount));
  if (lastModSec > 0) parts.push(encodeFieldBytes(3, encodeTimestamp(lastModSec)));
  if (statusInt > 0) parts.push(encodeFieldVarint(5, statusInt));

  const annParts = [];
  if (title) annParts.push(encodeFieldBytes(1, title));
  for (const sqId of sideQuestionIds) {
    annParts.push(encodeFieldBytes(17, sqId));
  }
  for (const [k, v] of Object.entries(sideQuestionTitles)) {
    annParts.push(
      encodeFieldBytes(18, Buffer.concat([encodeFieldBytes(1, k), encodeFieldBytes(2, v)]))
    );
  }
  if (annParts.length > 0) parts.push(encodeFieldBytes(15, Buffer.concat(annParts)));

  if (parentConversationId || subagentSpec) {
    const tmParts = [];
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
  if (forkParentId) parts.push(encodeFieldBytes(24, forkParentId));
  return Buffer.concat(parts);
}

test('local summary snapshots re-read only the changed product database and preserve cross-product precedence', async (t) => {
  if (!process.getBuiltinModule?.('node:sqlite')?.DatabaseSync) {
    t.skip('node:sqlite DatabaseSync unavailable');
    return;
  }
  const root = mkdtempSync(join(tmpdir(), 'agy-summary-product-memo-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const readerUrl = new URL('../backend/storage/sqlite/native-summary.mjs', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import { mkdirSync, rmSync, utimesSync } from 'node:fs';
    import { basename, dirname, join } from 'node:path';
    import { DatabaseSync } from 'node:sqlite';
    const root = ${JSON.stringify(root)};
    const desktop = join(root, 'antigravity', 'conversation_summaries.db');
    const cli = join(root, 'antigravity-cli', 'conversation_summaries.db');
    for (const path of [desktop, cli]) {
      mkdirSync(dirname(path), { recursive: true });
      const db = new DatabaseSync(path);
      db.exec(\`
        PRAGMA journal_mode = WAL;
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY, title TEXT, status TEXT, parent_conversation_id TEXT,
          agent_name TEXT, not_fully_idle INTEGER, killed INTEGER, step_count INTEGER,
          last_modified_time TEXT, app_data_dir TEXT
        );
        CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT);
      \`);
      const insert = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?, ?)');
      insert.run('shared', path === desktop ? 'Desktop title' : 'Mirror title', 'IDLE', '', '',
        path === desktop ? '2026-01-01' : '2026-01-02', 'antigravity');
      if (path === desktop) db.exec("INSERT INTO conversation_parents VALUES ('question', 'shared')");
      if (path === cli) insert.run('cli', 'CLI title', 'IDLE', '', '', '2026-01-02', 'antigravity-cli');
      db.close();
    }
    const opens = [];
    let failDesktopRelations = false;
    globalThis.DatabaseSync = class extends DatabaseSync {
      constructor(path, options) {
        super(path, options);
        this.product = basename(dirname(path));
        opens.push(this.product);
      }
      prepare(sql) {
        if (failDesktopRelations && this.product === 'antigravity' && sql.includes('FROM conversation_parents')) {
          throw new Error('database is locked');
        }
        return super.prepare(sql);
      }
    };
    const { readLocalSummarySnapshot } = await import(${JSON.stringify(readerUrl)});
    const initial = readLocalSummarySnapshot();
    assert.equal(initial.byId.get('shared').title, 'Desktop title');
    assert.equal(initial.sideQuestionParents.question.parentConversationId, 'shared');
    assert.deepEqual(opens.splice(0), ['antigravity', 'antigravity-cli']);

    const db = new DatabaseSync(cli);
    db.exec("UPDATE conversation_summaries SET title = 'Edited CLI title' WHERE conversation_id = 'cli';");
    db.exec("INSERT INTO conversation_parents VALUES ('question', 'cli')");
    db.close();
    const newTime = new Date(Date.now() + 1000);
    utimesSync(cli, newTime, newTime);
    const edited = readLocalSummarySnapshot();
    assert.equal(edited.byId.get('shared').title, 'Desktop title');
    assert.equal(edited.byId.get('cli').title, 'Edited CLI title');
    assert.equal(edited.sideQuestionParents.question.parentConversationId, 'cli');
    assert.deepEqual(opens.splice(0), ['antigravity-cli']);
    assert.deepEqual(readLocalSummarySnapshot(undefined, { forceRefresh: true }), edited);
    assert.deepEqual(opens.splice(0), ['antigravity', 'antigravity-cli']);

    failDesktopRelations = true;
    readLocalSummarySnapshot(undefined, { forceRefresh: true });
    assert.deepEqual(opens.splice(0), ['antigravity', 'antigravity-cli']);
    failDesktopRelations = false;
    rmSync(cli);
    const removed = readLocalSummarySnapshot();
    assert.equal(removed.byId.has('cli'), false);
    assert.equal(removed.sideQuestionParents.question.parentConversationId, 'shared');
    assert.deepEqual(opens, ['antigravity'], 'a transient parent query error is retried on the next rebuild');
  `;
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
    env: {
      ...process.env,
      ANTIGRAVITY_GEMINI_DIR: root,
      ANTIGRAVITY_APP_DATA_DIR: '',
      USAGE_MONITOR_APP_DATA_DIR: '',
      USAGE_MONITOR_DATA_DIR: root,
      ANTIGRAVITY_LS_ADDRESS: 'test.invalid',
    },
  });
});

test('Hybrid SQLite+WAL mode skips trajectory RPCs for local DBs, falls back to RPC when DB is absent, deduplicates cloned Side Question steps, protects mainline context, and renders zh/en badges', async (t) => {
  const sqliteMod =
    typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null;
  if (!sqliteMod?.DatabaseSync) {
    t.skip('node:sqlite DatabaseSync unavailable');
    return;
  }
  const { DatabaseSync } = sqliteMod;
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-hybrid-sqlite-'));

  const mainCid = '11111111-1111-4111-8111-111111111111';
  const subCid = '22222222-2222-4222-8222-222222222222';
  const sideCid = '33333333-3333-4333-8333-333333333333';
  const emptySideCid = '44444444-4444-4444-8444-444444444444';
  const rpcOnlyCid = '55555555-5555-4555-8555-555555555555';

  // Use promo-period timestamp: 2026-11-18T00:00:00Z = 1794960000
  const baseSec = Math.floor(Date.parse('2026-11-18T00:00:00Z') / 1000);
  const rpcCalls = [];

  const mockLsServer = http.createServer((req, res) => {
    let rawBody = '';
    req.on('data', (chunk) => {
      rawBody += chunk;
    });
    req.on('end', () => {
      const method = req.url.split('/').pop();
      if (method === 'JetboxSubscribeToSummaries') {
        res.statusCode = 501;
        res.end(JSON.stringify({ code: 'unimplemented', message: 'cloud summaries disabled in local test' }));
        return;
      }
      const body = rawBody ? JSON.parse(rawBody) : {};
      rpcCalls.push({ method, cascadeId: body.cascadeId || '' });

      res.setHeader('Content-Type', 'application/json');
      if (method === 'GetUserStatus') {
        res.end(JSON.stringify({ userStatus: { email: 'dev@example.com' } }));
        return;
      }
      if (method === 'RetrieveUserQuotaSummary') {
        res.end(JSON.stringify({ response: { groups: [] } }));
        return;
      }
      if (method === 'GetAvailableModels') {
        res.end(JSON.stringify({ response: { models: {} } }));
        return;
      }
      if (method === 'GetCascadeTrajectory' && body.cascadeId === rpcOnlyCid) {
        res.end(
          JSON.stringify({
            numTotalSteps: 2,
            trajectory: {
              steps: [
                {
                  // Cloned step from mainCid over RPC — must ALSO be stripped by filterClonedTrajectorySteps!
                  type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
                  status: 'CORTEX_STEP_STATUS_DONE',
                  metadata: {
                    createdAt: new Date((baseSec + 50) * 1000).toISOString(),
                    finishedGeneratingAt: new Date((baseSec + 54) * 1000).toISOString(),
                    sourceTrajectoryStepInfo: { stepIndex: 0, cascadeId: mainCid },
                    modelUsage: {
                      model: 'MODEL_PLACEHOLDER_M429',
                      apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
                      inputTokens: '5000000',
                      cacheReadTokens: '0',
                      outputTokens: '0',
                    },
                  },
                },
                {
                  type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
                  status: 'CORTEX_STEP_STATUS_DONE',
                  metadata: {
                    createdAt: new Date((baseSec + 100) * 1000).toISOString(),
                    finishedGeneratingAt: new Date((baseSec + 102) * 1000).toISOString(),
                    sourceTrajectoryStepInfo: { stepIndex: 1, cascadeId: rpcOnlyCid },
                    modelUsage: {
                      model: 'MODEL_PLACEHOLDER_M320', // gemini-3.8-flash-low: $0.30/M input
                      apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
                      inputTokens: '1000000',
                      cacheReadTokens: '0',
                      outputTokens: '0',
                    },
                  },
                },
              ],
            },
          })
        );
        return;
      }
      res.statusCode = 500;
      res.end(JSON.stringify({ error: `unexpected RPC ${method}` }));
    });
  });

  await new Promise((resolve) => mockLsServer.listen(0, '127.0.0.1', resolve));
  const lsPort = mockLsServer.address().port;

  try {
    const agyDir = join(tempRoot, 'antigravity');
    const convDir = join(agyDir, 'conversations');
    mkdirSync(convDir, { recursive: true });

    // 1. Build conversation_summaries.db in WAL mode
    const sumDbPath = join(agyDir, 'conversation_summaries.db');
    const sumDb = new DatabaseSync(sumDbPath);
    sumDb.exec(`
      PRAGMA journal_mode = WAL;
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
        conversation_id, title, status, parent_conversation_id, step_count, last_modified_time, app_data_dir, raw_summary
      ) VALUES (?, ?, ?, ?, ?, ?, 'antigravity', ?)
    `);

    insSum.run(
      mainCid,
      'Main Architecture Task',
      'CASCADE_RUN_STATUS_IDLE',
      '',
      2,
      '2026-11-18T00:01:35Z',
      encodeSummaryBlob({
        title: 'Main Architecture Task',
        stepCount: 2,
        lastModSec: baseSec + 95,
        sideQuestionIds: [sideCid, emptySideCid],
        sideQuestionTitles: { [sideCid]: '为什么用 WAL 模式？' },
      })
    );
    insSum.run(
      subCid,
      'SQLite Researcher',
      'CASCADE_RUN_STATUS_IDLE',
      mainCid,
      2,
      '2026-11-18T00:01:10Z',
      encodeSummaryBlob({
        title: 'SQLite Researcher',
        stepCount: 2,
        lastModSec: baseSec + 70,
        parentConversationId: mainCid,
        subagentSpec: { typeName: 'research', role: 'SQLite Researcher' },
      })
    );
    insSum.run(
      sideCid,
      '',
      'CASCADE_RUN_STATUS_IDLE',
      '',
      4,
      '2026-11-18T00:02:00Z',
      encodeSummaryBlob({
        stepCount: 4,
        lastModSec: baseSec + 120,
        trajectoryType: 22,
        forkParentId: mainCid,
      })
    );
    insSum.run(
      emptySideCid,
      '',
      'CASCADE_RUN_STATUS_IDLE',
      '',
      2,
      '2026-11-18T00:01:30Z',
      encodeSummaryBlob({
        stepCount: 2,
        lastModSec: baseSec + 90,
        trajectoryType: 22,
        forkParentId: mainCid,
      })
    );
    // rpcOnlyCid is present in summaries, but has NO local .db file -> must fall back to GetCascadeTrajectory RPC!
    insSum.run(
      rpcOnlyCid,
      'Remote WSL Session',
      'CASCADE_RUN_STATUS_IDLE',
      '',
      1,
      '2026-11-18T00:00:30Z',
      encodeSummaryBlob({
        title: 'Remote WSL Session',
        stepCount: 1,
        lastModSec: baseSec + 30,
      })
    );
    sumDb.prepare('INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)').run(sideCid, mainCid);
    sumDb.close();

    const initConvDb = (cid, trajectoryType = 1) => {
      const db = new DatabaseSync(join(convDir, `${cid}.db`));
      db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      `);
      db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, ?, 1)').run(cid, cid, trajectoryType);
      return db;
    };

    // 2. Main conversation DB: 1 USER_INPUT ("设计混合 SQLite 读取") + 1 Carbon High response ($12.10, context 120k/256k)
    const mainDb = initConvDb(mainCid, 1);
    mainDb
      .prepare('INSERT INTO steps VALUES (0, 14, 3, ?, ?)')
      .run(
        encodeStepMeta({ createdSec: baseSec + 1, stepIndex: 0, originCascadeId: mainCid }),
        encodeUserInputPayload('设计混合 SQLite 读取')
      );
    mainDb
      .prepare('INSERT INTO steps VALUES (1, 15, 3, ?, ?)')
      .run(
        encodeStepMeta({
          createdSec: baseSec + 50,
          finishedSec: baseSec + 54,
          stepIndex: 1,
          originCascadeId: mainCid,
          modelEnumInt: 1429, // MODEL_PLACEHOLDER_M429 -> Carbon High ($2 + $0.1 + $10 = $12.10)
          inputTokens: 1_000_000,
          cacheReadTokens: 1_000_000,
          outputTokens: 1_000_000,
          thinkingTokens: 400_000,
          responseTokens: 600_000,
        }),
        encodePlannerResponsePayload('这是混合架构方案。')
      );
    mainDb
      .prepare('INSERT INTO gen_metadata VALUES (0, ?)')
      .run(
        encodeGenMeta({
          stepIndex: 1,
          cascadeId: mainCid,
          responseModel: 'gemini-4-carbon-high',
          modelDisplayName: 'Gemini 4 Carbon (High)',
          estimatedTokensUsed: 120_000,
          maxContextTokens: 256_000,
          userMsgTokens: 120_000,
        })
      );
    mainDb.close();

    // 3. Regular subagent DB: 1 Flash 3.8 Low step ($0.30)
    const subDb = initConvDb(subCid, 1);
    subDb
      .prepare('INSERT INTO steps VALUES (0, 14, 3, ?, ?)')
      .run(
        encodeStepMeta({ createdSec: baseSec + 10, stepIndex: 0, originCascadeId: subCid }),
        encodeUserInputPayload('调研 SQLite WAL')
      );
    subDb
      .prepare('INSERT INTO steps VALUES (1, 15, 3, ?, ?)')
      .run(
        encodeStepMeta({
          createdSec: baseSec + 11,
          finishedSec: baseSec + 13,
          stepIndex: 1,
          originCascadeId: subCid,
          modelEnumInt: 1320, // MODEL_PLACEHOLDER_M320 -> $0.30/1M input
          inputTokens: 1_000_000,
        }),
        encodePlannerResponsePayload('WAL 调研完毕')
      );
    subDb.close();

    // 4. Side Question DB (trajectory_type = 22):
    // Contains 2 CLONED parent steps from mainCid ($12.10) + 1 own USER_INPUT + 1 own Flash 3.8 High step ($0.75)
    // Context watermark in Side Question is tiny (15k) and later than mainCid — must NOT overwrite mainCid's context!
    const sideDb = initConvDb(sideCid, 22);
    sideDb
      .prepare('INSERT INTO steps VALUES (0, 14, 3, ?, ?)')
      .run(
        encodeStepMeta({ createdSec: baseSec + 1, stepIndex: 0, originCascadeId: mainCid }),
        encodeUserInputPayload('设计混合 SQLite 读取')
      );
    sideDb
      .prepare('INSERT INTO steps VALUES (1, 15, 3, ?, ?)')
      .run(
        encodeStepMeta({
          createdSec: baseSec + 50,
          finishedSec: baseSec + 54,
          stepIndex: 1,
          originCascadeId: mainCid, // CLONED FROM PARENT! Must be filtered out!
          modelEnumInt: 1429,
          inputTokens: 1_000_000,
          cacheReadTokens: 1_000_000,
          outputTokens: 1_000_000,
        }),
        encodePlannerResponsePayload('克隆的父回复')
      );
    sideDb
      .prepare('INSERT INTO steps VALUES (2, 14, 3, ?, ?)')
      .run(
        encodeStepMeta({ createdSec: baseSec + 80, stepIndex: 2, originCascadeId: sideCid }),
        encodeUserInputPayload('顺便问下为什么用 WAL？')
      );
    sideDb
      .prepare('INSERT INTO steps VALUES (3, 15, 3, ?, ?)')
      .run(
        encodeStepMeta({
          createdSec: baseSec + 81,
          finishedSec: baseSec + 83,
          stepIndex: 3,
          originCascadeId: sideCid,
          modelEnumInt: 1318, // MODEL_PLACEHOLDER_M318 -> $0.75/1M input
          inputTokens: 1_000_000,
        }),
        encodePlannerResponsePayload('因为只读不阻塞 checkpoint。')
      );
    sideDb
      .prepare('INSERT INTO gen_metadata VALUES (0, ?)')
      .run(
        encodeGenMeta({
          stepIndex: 1,
          cascadeId: mainCid, // Cloned gen_metadata from parent!
          responseModel: 'gemini-4-carbon-high',
          modelDisplayName: 'Gemini 4 Carbon (High)',
          estimatedTokensUsed: 120_000,
          maxContextTokens: 256_000,
          userMsgTokens: 120_000,
        })
      );
    sideDb
      .prepare('INSERT INTO gen_metadata VALUES (1, ?)')
      .run(
        encodeGenMeta({
          stepIndex: 3,
          cascadeId: sideCid,
          responseModel: 'gemini-3.8-flash-high',
          modelDisplayName: 'Gemini 3.8 Flash (High)',
          estimatedTokensUsed: 15_000,
          maxContextTokens: 256_000,
          userMsgTokens: 15_000,
        })
      );
    sideDb.close();

    // 5. Empty Side Question DB: only cloned parent steps, 0 own steps -> must be hidden!
    const emptySideDb = initConvDb(emptySideCid, 22);
    emptySideDb
      .prepare('INSERT INTO steps VALUES (0, 15, 3, ?, ?)')
      .run(
        encodeStepMeta({
          createdSec: baseSec + 2,
          finishedSec: baseSec + 6,
          stepIndex: 1,
          originCascadeId: mainCid,
          modelEnumInt: 1429,
          inputTokens: 1_000_000,
        }),
        null
      );
    emptySideDb.close();

    const execFileAsync = promisify(execFile);
    const builderUrl = new URL('../backend/telemetry/service.mjs', import.meta.url).href;
    const { stdout: rawJson } = await execFileAsync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { buildTelemetryPayload } = await import(${JSON.stringify(builderUrl)});
         const p = await buildTelemetryPayload(${JSON.stringify(mainCid)}, false, { range: 'all' });
         process.stdout.write(JSON.stringify(p));`,
      ],
      {
        env: {
          ...process.env,
          ANTIGRAVITY_GEMINI_DIR: tempRoot,
          ANTIGRAVITY_APP_DATA_DIR: '',
          USAGE_MONITOR_APP_DATA_DIR: '',
          ANTIGRAVITY_EXECUTABLE_DATA_DIR: '',
          USAGE_MONITOR_DATA_DIR: join(tempRoot, 'sidecar-data'),
          ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`,
          ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
        },
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      }
    );

    const payload = JSON.parse(rawJson);

    // A. Verify RPC calls: ZERO GetAllCascadeTrajectories, ZERO GetCascadeTrajectory for local SQLite DBs,
    //    and exactly ONE GetCascadeTrajectory fallback for rpcOnlyCid!
    assert.equal(
      rpcCalls.some((c) => c.method === 'GetAllCascadeTrajectories'),
      false,
      'local conversation_summaries.db must eliminate GetAllCascadeTrajectories RPC'
    );
    const trajRpcTargets = rpcCalls
      .filter((c) => c.method === 'GetCascadeTrajectory')
      .map((c) => c.cascadeId);
    assert.deepEqual(
      trajRpcTargets,
      [rpcOnlyCid],
      'only conversation missing local .db falls back to GetCascadeTrajectory RPC'
    );

    // B. Top-level conversations list contains ONLY mainCid and rpcOnlyCid (no orphan/empty side questions or subagents)
    assert.deepEqual(
      payload.conversations.map((c) => c.cascadeId).sort(),
      [mainCid, rpcOnlyCid].sort()
    );

    // C. Verify Turn Rail prompt decoded directly from SQLite USER_INPUT step_payload
    const mainUnit = payload.activeConversation.agents.find((a) => a.isMain);
    assert.ok(mainUnit);
    assert.equal(payload.activeConversation.recentSteps[0].turnPrompt, '设计混合 SQLite 读取');

    // D. Verify agents under mainCid: [main, subagent #1, side question #1] (emptySideCid hidden!)
    const agents = payload.activeConversation.agents;
    assert.equal(agents.length, 3);
    assert.equal(agents[1].badgeText, '子1');
    assert.equal(Boolean(agents[1].isSideQuestion), false);
    assert.equal(agents[2].badgeText, '旁1');
    assert.equal(agents[2].isSideQuestion, true);
    assert.equal(agents[2].sideIndex, 1);
    assert.equal(agents[2].role, '为什么用 WAL 模式？');
    assert.equal(agents[2].stepCount, 1, 'cloned parent steps must be stripped from Side Question');
    assert.equal(agents[2].sessionCostUsd, 0.75, 'Side Question bills ONLY its own step ($0.75), never parent ($12.10)');

    // E. Verify total session & account costs have ZERO double-counting:
    // Session (main $12.10 + sub $0.30 + sideQ $0.75) = $13.15
    // Account (session $13.15 + rpcOnlyCid $0.30) = $13.45
    assert.equal(payload.activeConversation.aggregated.sessionCostUsd, 13.15);
    assert.equal(payload.consumption.account.costUsd, 13.45);
    assert.equal(payload.activeConversation.aggregated.role, '主代理 + 1 子代理 + 1 旁问');

    // F. Verify mainline context watermark protection (backend aggregated + frontend auto-follow)
    // Main agent has 3_000_000 tokens (1M in + 1M cache + 1M out), Side Question has 15_000/1_000_000
    assert.equal(payload.activeConversation.aggregated.activeAgentId, 'main');
    assert.equal(payload.activeConversation.aggregated.context.totalTokens, mainUnit.context.totalTokens);

    const scopedAuto = resolveScopedConversation(payload, 'all', 'auto', true);
    assert.equal(scopedAuto.ctxAgent.agentId, 'main', 'auto context inspector locks onto mainline agent');
    const scopedExplicitSide = resolveScopedConversation(payload, 'all', sideCid, false);
    assert.equal(scopedExplicitSide.ctxAgent.agentId, sideCid, 'explicitly selecting Side Question pill still inspects it');

    // G. Verify zh-CN & en-US badge and label formatting
    const prevLocale = i18nStore.getState().locale;
    try {
      i18nStore.setState({ locale: 'zh-CN', hostLocale: 'zh-CN' });
      assert.equal(formatAgentBadgeText(agents[2]), '旁1');
      assert.equal(formatAgentLabel(agents[2]), '旁路提问 #1 · 为什么用 WAL 模式？');

      i18nStore.setState({ locale: 'en-US', hostLocale: 'en-US' });
      assert.equal(formatAgentBadgeText(agents[1]), 'S1');
      assert.equal(formatAgentBadgeText(agents[2]), 'Q1');
      assert.equal(formatAgentLabel(agents[2]), 'Side Question #1 · 为什么用 WAL 模式？');
    } finally {
      i18nStore.setState({ locale: prevLocale });
    }
  } finally {
    await new Promise((resolve) => mockLsServer.close(resolve));
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('persistTrajectoryCacheIfNeeded throttles RUNNING disk writes to 30s and flushes immediately on IDLE or cache rebuild', () => {
  let now = 1_000_000;
  const scheduled = new Map();
  const h = backendHarness({
    cache: { live: { title: 'Cached session', steps: [] } },
    clock: () => now,
    timerApi: {
      setTimeout(_callback, delay) {
        const id = Symbol();
        scheduled.set(id, delay);
        return id;
      },
      clearTimeout(id) {
        scheduled.delete(id);
      },
    },
  });

  // 1st save (lastSavedAtMs === 0) flushes immediately even while running
  h.persistTrajectoryCacheIfNeeded({ hasRunningSessions: true, allowThrottleInTest: true });
  assert.equal(h.state.saves.length, 1);
  assert.equal(h.hasPendingTrajectoryCacheSave(), false);

  // Subsequent saves within 30s window while RUNNING are throttled in memory
  now += 2_000;
  h.persistTrajectoryCacheIfNeeded({ hasRunningSessions: true, allowThrottleInTest: true });
  now += 2_000;
  h.persistTrajectoryCacheIfNeeded({ hasRunningSessions: true, allowThrottleInTest: true });
  assert.equal(h.state.saves.length, 1, '2s polling during RUNNING must not rewrite disk every tick');
  assert.equal(h.hasPendingTrajectoryCacheSave(), true);
  assert.deepEqual([...scheduled.values()], [28_000]);

  // Transitioning to IDLE flushes immediately and clears pending timer
  now += 2_000;
  h.persistTrajectoryCacheIfNeeded({ hasRunningSessions: false, allowThrottleInTest: true });
  assert.equal(h.state.saves.length, 2, 'transition to IDLE flushes immediately');
  assert.equal(h.hasPendingTrajectoryCacheSave(), false);
  assert.equal(scheduled.size, 0);

  // Re-arming throttle then calling executeRebuildCacheAction cancels timer cleanly
  now += 2_000;
  h.persistTrajectoryCacheIfNeeded({ hasRunningSessions: true, allowThrottleInTest: true });
  assert.equal(scheduled.size, 1);
  h.state.cacheWriteError = new Error('Disk unavailable');
  assert.equal(h.executeRebuildCacheAction().status, 500);
  assert.equal(h.getCachedTrajectory('live').title, 'Cached session');
  assert.equal(h.hasPendingTrajectoryCacheSave(), true);
  assert.equal(scheduled.size, 1);

  h.state.cacheWriteError = null;
  const rebuildRes = h.executeRebuildCacheAction();
  assert.equal(rebuildRes.ok, true);
  assert.equal(scheduled.size, 0);
  assert.equal(h.hasPendingTrajectoryCacheSave(), false);
  assert.equal(h.listCachedTrajectoryEntries().length, 0);
  assert.deepEqual(h.state.saves.at(-1).data, {});
});

test('Wave 3 selective generator decode preserves map order, partial fields and 64-bit varints', async () => {
  const { decodeProtoGeneratorMeta } = await import('../backend/storage/sqlite/native-metadata.mjs');
  const {
    encodeProtoVarint, encodeProtoBytesField: bytes, encodeProtoStringField: str, encodeProtoVarintField: num,
    readProtoVarint, skipProtoField, decodeUtf8Slice,
  } = await import('../backend/storage/proto-wire.mjs');
  for (const n of [0n, 127n, 128n, 4294967295n, (1n << 49n) - 1n, 1n << 49n, (1n << 64n) - 1n]) {
    const buf = encodeProtoVarint(n);
    for (let end = 0; end <= buf.length; end++) {
      const read = { off: 0 };
      const skip = { off: 0 };
      assert.equal(readProtoVarint(buf, read, end), BigInt.asUintN(7 * end, n));
      skipProtoField(buf, skip, 0, end);
      assert.equal(read.off, end);
      assert.equal(skip.off, end);
    }
  }
  const malformed = Buffer.from([...Array(15).fill(255), 1, 42]);
  const cursor = { off: 0 };
  assert.equal(readProtoVarint(malformed, cursor), (1n << 64n) - 1n);
  assert.equal(cursor.off, 16);
  for (const buf of [Buffer.from([239, 187, 191, 65]), Buffer.from([0xf0, 0x9f]), Buffer.from('測試')]) {
    assert.equal(decodeUtf8Slice(buf, 0, buf.length), new TextDecoder().decode(buf));
  }
  const map = (k, v) => bytes(20, Buffer.concat([str(2, 'old'), str(2, v), str(1, k)]));
  const chat = Buffer.concat([
    map('noise', '中文'.repeat(4000)), map('model_enum', 'MODEL_X'), map('last_step_index', '24'),
    bytes(2, str(3, 'prompt')), bytes(8, str(1, 'tool')), bytes(16, str(1, 'section')),
  ]);
  const blob = Buffer.concat([bytes(1, chat), num(2, 24)]);
  const keys = new Set(['model_enum', 'last_step_index']);
  const all = decodeProtoGeneratorMeta(blob);
  const filtered = decodeProtoGeneratorMeta(blob, true, keys);
  assert.equal(all.extraMeta.noise.length, 8000);
  delete all.extraMeta.noise;
  assert.deepEqual(filtered, all);
  assert.equal(filtered.lastStepIndex, 24);
  const light = decodeProtoGeneratorMeta(blob, false, keys);
  assert.equal(light.skippedBreakdown, true);
  assert.equal(light.chatModel.messagePrompts, undefined);
  assert.equal(decodeProtoGeneratorMeta(bytes(1, map('model_enum', 'MODEL_X')), false, keys).skippedBreakdown, undefined);
});

test('SQLite trajectory reader scans backwards past trailing plannerConfig-only gen_metadata rows to preserve pre-compaction tokenBreakdown', (t) => {
  const sqliteMod =
    typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null;
  if (!sqliteMod?.DatabaseSync) {
    t.skip('node:sqlite DatabaseSync unavailable');
    return;
  }
  const { DatabaseSync } = sqliteMod;
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-sqlite-compact-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));

  const cid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const dbPath = join(tempRoot, `${cid}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 1, 1)').run(cid, cid);
  db.prepare('INSERT INTO steps VALUES (0, 15, 3, ?, NULL)').run(
    encodeStepMeta({
      createdSec: 1794960010,
      finishedSec: 1794960014,
      stepIndex: 0,
      originCascadeId: cid,
      modelEnumInt: 1429,
      inputTokens: 10000,
      cacheReadTokens: 110000,
      outputTokens: 500,
    })
  );
  // Step 1: CHECKPOINT compaction step (step_type = 23)
  db.prepare('INSERT INTO steps VALUES (1, 23, 3, ?, NULL)').run(
    encodeStepMeta({
      createdSec: 1794960020,
      finishedSec: 1794960024,
      stepIndex: 1,
      originCascadeId: cid,
      modelEnumInt: 1429,
      inputTokens: 10000,
      cacheReadTokens: 110000,
      outputTokens: 2400,
      thinkingTokens: 400,
      responseTokens: 2000,
    })
  );

  // gen_metadata[0] has the full tokenBreakdown, followed by 3 plannerConfig-only records [1..3]
  db.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(
    encodeGenMeta({
      stepIndex: 0,
      cascadeId: cid,
      responseModel: 'gemini-4-carbon-high',
      modelDisplayName: 'Gemini 4 Carbon (High)',
      estimatedTokensUsed: 120_000,
      maxContextTokens: 384_000,
      userMsgTokens: 120_000,
    })
  );
  const plannerOnlyBlob = encodeFieldBytes(3, encodeFieldBytes(28, 'gemini-4-carbon-high'));
  db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(plannerOnlyBlob);
  db.prepare('INSERT INTO gen_metadata VALUES (2, ?)').run(plannerOnlyBlob);
  db.prepare('INSERT INTO gen_metadata VALUES (3, ?)').run(plannerOnlyBlob);
  db.close();

  const res = readLocalSqliteTrajectory(dbPath, { cascadeId: cid });
  assert.ok(res);
  assert.equal(res.steps.length, 2);
  assert.equal(res.steps[1].type, 'CORTEX_STEP_TYPE_CHECKPOINT');
  const gm0 = res.generatorMetadata.find((g) => g.stepIndices.includes(0));
  assert.ok(
    gm0?.chatModel?.chatStartMetadata?.contextWindowMetadata?.tokenBreakdown?.groups?.length > 0,
    'must decode tokenBreakdown on gen_metadata[0] even with 3 trailing plannerConfig-only records'
  );
});

test('computeSqliteWalSig ignores zero-byte .db-wal mtime churn while detecting non-empty WAL writes', (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-sqlite-empty-wal-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));

  const dbPath = join(tempRoot, 'aaaaaaaa-bbbb-4ccc-8ddd-111111111111.db');
  const walPath = `${dbPath}-wal`;
  writeFileSync(dbPath, Buffer.from('sqlite-main-placeholder'));
  const baseSec = 1_795_000_000;
  utimesSync(dbPath, baseSec, baseSec);

  const sigNoWal = computeSqliteWalSig(dbPath);
  assert.equal(sigNoWal.exists, true);
  assert.ok(sigNoWal.sig.endsWith('|0:0'), `expected |0:0 suffix, got ${sigNoWal.sig}`);

  // Creating and touching a 0-byte .db-wal (e.g. SQLite WAL open/close or host LRU eviction)
  // must NOT change sig or mtimeMs.
  writeFileSync(walPath, Buffer.alloc(0));
  utimesSync(walPath, baseSec + 120, baseSec + 120);
  const sigEmptyWal1 = computeSqliteWalSig(dbPath);
  assert.deepEqual(sigEmptyWal1, sigNoWal);

  utimesSync(walPath, baseSec + 360, baseSec + 360);
  const sigEmptyWal2 = computeSqliteWalSig(dbPath);
  assert.deepEqual(sigEmptyWal2, sigNoWal);

  // Real uncheckpointed WAL write (size > 0) MUST change sig and advance mtimeMs.
  writeFileSync(walPath, Buffer.alloc(4096, 1));
  utimesSync(walPath, baseSec + 500, baseSec + 500);
  const sigNonEmptyWal = computeSqliteWalSig(dbPath);
  assert.notEqual(sigNonEmptyWal.sig, sigNoWal.sig);
  assert.ok(sigNonEmptyWal.mtimeMs > sigNoWal.mtimeMs);
  assert.ok(sigNonEmptyWal.sig.endsWith(':4096'));

  // Truncating the WAL back to 0 bytes converges back to the canonical |0:0 signature.
  truncateSync(walPath, 0);
  utimesSync(walPath, baseSec + 900, baseSec + 900);
  const sigTruncatedWal = computeSqliteWalSig(dbPath);
  assert.deepEqual(sigTruncatedWal, sigNoWal);
});

test('legacy pre-PR#38 empty-WAL sqlite cache signatures migrate in-place without re-reading SQLite', async (t) => {
  const { normalizeEmptyWalSqliteSig } = await import('../backend/scanner/scan-conversations.mjs');

  assert.equal(
    normalizeEmptyWalSqliteSig('v10-model-identity:sqlite:12:2026-11-22T10:00:00Z:1795400000:50000|1795412345:0'),
    'v10-model-identity:sqlite:12:2026-11-22T10:00:00Z:1795400000:50000|0:0'
  );
  assert.equal(
    normalizeEmptyWalSqliteSig('v10-model-identity:sqlite:12:2026-11-22T10:00:00Z:1795400000:50000|1795412345:4096'),
    'v10-model-identity:sqlite:12:2026-11-22T10:00:00Z:1795400000:50000|1795412345:4096',
    'non-empty WAL signature must NOT be collapsed'
  );

  // End-to-end verification in isolated subprocess: pre-seed trajectory_usage_cache.json with legacy |<walMtime>:0
  // signature for a real .db + 0-byte .db-wal, verify enumerateAndSyncConversations does NOT re-read SQLite
  // (keeping sentinel step marker intact) and normalizes cached signature to |0:0.
  let sqliteMod = null;
  try {
    sqliteMod = await import('node:sqlite');
  } catch {
    sqliteMod = null;
  }
  if (!sqliteMod?.DatabaseSync) {
    t.skip('node:sqlite DatabaseSync unavailable');
    return;
  }
  const { DatabaseSync } = sqliteMod;
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-sqlite-smooth-upgrade-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));

  const geminiDir = join(tempRoot, '.gemini');
  const convDir = join(geminiDir, 'antigravity', 'conversations');
  const dataDir = join(geminiDir, 'antigravity', 'sidecar_data', 'usage-monitor', 'panel', 'data');
  mkdirSync(convDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const cid = '99999999-9999-4999-8999-999999999999';
  const dbPath = join(convDir, `${cid}.db`);
  const walPath = `${dbPath}-wal`;
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 1, 1)').run(cid, cid);
  db.close();

  const baseSec = 1_795_000_000;
  writeFileSync(walPath, Buffer.alloc(0));
  utimesSync(dbPath, baseSec, baseSec);
  utimesSync(walPath, baseSec + 120, baseSec + 120);

  const curSig = computeSqliteWalSig(dbPath);
  assert.ok(curSig.sig.endsWith('|0:0'));
  const legacyDiskSig = curSig.sig.replace(/\|0:0$/, `|${(baseSec + 120) * 1000}:0`);
  const legacyFullSig = `v10-model-identity:sqlite:1::${legacyDiskSig}`;

  // Write a sentinel cached step so if SQLite were re-read (empty steps table), the sentinel would vanish!
  const cacheFile = join(dataDir, 'trajectory_usage_cache.json');
  writeFileSync(
    cacheFile,
    JSON.stringify({
      [cid]: {
        title: 'Pre-PR38 Cached Session',
        signature: legacyFullSig,
        lastModifiedMs: baseSec * 1000,
        diskMtimeMs: baseSec * 1000,
        wasRunning: false,
        offlineSqliteTelemetry: true,
        contextLimitTelemetry: true,
        contextGroupsTelemetry: 2,
        turnRailTelemetry: true,
        anomalyTelemetry: true,
        subagentRefs: [],
        steps: [
          {
            stepIndex: 0,
            turnIndex: 1,
            model: 'MODEL_PLACEHOLDER_M429',
            responseModel: 'gemini-4-carbon-high',
            inputTokens: 1234,
            cacheReadTokens: 0,
            outputTokens: 567,
            thinkingTokens: 0,
            responseTokens: 567,
            createdAtMs: baseSec * 1000,
            completedAtMs: (baseSec + 2) * 1000,
            durationSec: 2,
            ttftSec: 0.5,
            streamSec: 1.5,
            contextBreakdown: { toolResultsTokens: 0 },
          },
        ],
      },
    }),
    'utf8'
  );

  const execFileAsync = promisify(execFile);
  const scannerUrl = new URL('../backend/scanner/scan-conversations.mjs', import.meta.url).href;
  const configUrl = new URL('../backend/', import.meta.url).href;
  const script = `
    import { existsSync } from 'node:fs';
    import { enumerateAndSyncConversations } from ${JSON.stringify(scannerUrl)};
    import { CACHE_FILE, TRAJECTORY_DB_FILE } from ${JSON.stringify(new URL('./core/environment.mjs', configUrl).href)};
    import { flushTrajectoryCacheNow, getCachedTrajectory } from ${JSON.stringify(new URL('../backend/storage/cache/local-store.mjs', import.meta.url).href)};
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    await enumerateAndSyncConversations({ summariesObj: {}, requestedConvId: '' });
    const entry = getCachedTrajectory(${JSON.stringify(cid)});
    flushTrajectoryCacheNow();
    const db = new DatabaseSync(TRAJECTORY_DB_FILE, { readOnly: true });
    const row = db.prepare('SELECT meta_json FROM conversations WHERE lower_id = ?').get(${JSON.stringify(cid.toLowerCase())});
    db.close();
    const onDiskMeta = row?.meta_json ? JSON.parse(row.meta_json) : {};
    console.log(JSON.stringify({
      memSig: entry?.signature || '',
      diskSig: onDiskMeta?.signature || '',
      migratedBakExists: existsSync(CACHE_FILE + '.bak'),
      stepCount: entry?.steps?.length || 0,
      firstInput: entry?.steps?.[0]?.inputTokens || 0,
    }));
  `;
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
    env: {
      ...process.env,
      ANTIGRAVITY_GEMINI_DIR: geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: '',
      USAGE_MONITOR_APP_DATA_DIR: '',
      ANTIGRAVITY_EXECUTABLE_DATA_DIR: dataDir,
      ANTIGRAVITY_LS_ADDRESS: 'test.invalid',
    },
  });
  const out = JSON.parse(stdout.trim().split('\n').pop());
  assert.equal(out.migratedBakExists, true, 'legacy JSON cache automatically migrated and archived to .bak');
  assert.equal(out.stepCount, 1, 'cached sentinel step preserved (SQLite was NOT re-read)');
  assert.equal(out.firstInput, 1234, 'cached usage preserved intact');
  assert.ok(out.memSig.endsWith('|0:0'), `in-memory signature normalized to |0:0: ${out.memSig}`);
  assert.ok(out.diskSig.endsWith('|0:0'), `persisted signature normalized to |0:0: ${out.diskSig}`);
});

test('readLocalImageDimensionsFromUri and readLocalSqliteTrajectory decode PNG/JPEG/WebP headers and step_type 132 GenerateImage protobuf (140.2.6)', (t) => {
  const sqliteMod =
    typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null;
  if (!sqliteMod?.DatabaseSync) {
    t.skip('node:sqlite DatabaseSync unavailable');
    return;
  }
  const { DatabaseSync } = sqliteMod;
  const tempDir = mkdtempSync(join(tmpdir(), 'agy-imggen-sqlite-'));
  t.after(() => {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore Windows WAL cleanup lock
    }
  });

  // 1. Minimal valid PNG header (1200x896)
  const pngPath = join(tempDir, 'cat_1k.png');
  const pngBuf = Buffer.alloc(32);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngBuf, 0);
  pngBuf.writeUInt32BE(13, 8);
  pngBuf.write('IHDR', 12, 'ascii');
  pngBuf.writeUInt32BE(1200, 16);
  pngBuf.writeUInt32BE(896, 20);
  writeFileSync(pngPath, pngBuf);

  // 2. Minimal valid JPEG SOF2 header (2048x1536) after APP0 segment
  const jpgPath = join(tempDir, 'scene_2k.jpg');
  const jpgBuf = Buffer.from([
    0xff, 0xd8, // SOI
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, // APP0 (len 4)
    0xff, 0xc2, 0x00, 0x0b, 0x08, 0x06, 0x00, 0x08, 0x00, 0x01, 0x01, 0x11, 0x00, // SOF2: height=1536 (0x0600), width=2048 (0x0800)
    0xff, 0xd9,
  ]);
  writeFileSync(jpgPath, jpgBuf);

  // 3. Minimal valid WebP VP8X header (4096x3072 -> minus-one LE24: 4095=0x000fff, 3071=0x000bff)
  const webpPath = join(tempDir, 'poster_4k.webp');
  const webpBuf = Buffer.alloc(30);
  webpBuf.write('RIFF', 0, 'ascii');
  webpBuf.writeUInt32LE(22, 4);
  webpBuf.write('WEBP', 8, 'ascii');
  webpBuf.write('VP8X', 12, 'ascii');
  webpBuf.writeUInt32LE(10, 16);
  webpBuf[24] = 0xff;
  webpBuf[25] = 0x0f;
  webpBuf[26] = 0x00;
  webpBuf[27] = 0xff;
  webpBuf[28] = 0x0b;
  webpBuf[29] = 0x00;
  writeFileSync(webpPath, webpBuf);

  const toFileUri = (p) => `file:///${p.replace(/\\/g, '/').replace(/^\/+/, '')}`;
  assert.deepEqual(readLocalImageDimensionsFromUri(toFileUri(pngPath)), { width: 1200, height: 896 });
  assert.deepEqual(readLocalImageDimensionsFromUri(toFileUri(jpgPath)), { width: 2048, height: 1536 });
  assert.deepEqual(readLocalImageDimensionsFromUri(toFileUri(webpPath)), { width: 4096, height: 3072 });

  // 4. SQLite trajectory with step_type=132 (GENERIC tool step, toolCall.name='generate_image', payload 140.2.6)
  const cid = 'd369e740-1f52-4f06-90a3-2f88bc623e2e';
  const dbPath = join(tempDir, `${cid}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 1, 1)').run(cid, cid);

  const baseSec = Math.floor(Date.parse('2026-11-24T01:50:21Z') / 1000);
  const toolCallBytes = Buffer.concat([
    encodeFieldBytes(1, 'call_img_1'),
    encodeFieldBytes(2, 'generate_image'),
    encodeFieldBytes(3, JSON.stringify({ Prompt: '2K mountain sunrise', AspectRatio: '4:3' })),
  ]);
  const metaBytes = Buffer.concat([
    encodeFieldBytes(1, encodeTimestamp(baseSec, 217_000_000)), // createdAt
    encodeFieldBytes(4, toolCallBytes), // toolCall
    encodeFieldBytes(7, encodeTimestamp(baseSec, 337_000_000)), // finishedGeneratingAt (0.12s!)
    encodeFieldBytes(8, encodeTimestamp(baseSec + 63, 127_000_000)), // completedAt (~62.785s!)
    encodeFieldBytes(20, Buffer.concat([encodeFieldVarint(2, 2), encodeFieldBytes(4, cid)])),
    encodeFieldBytes(32, encodeTimestamp(baseSec, 342_000_000)), // startedAt
  ]);

  const genImgProto = Buffer.concat([
    encodeFieldBytes(1, '2K mountain sunrise'),
    encodeFieldBytes(3, '4:3'),
    encodeFieldBytes(4, toFileUri(jpgPath)),
    encodeFieldVarint(5, jpgBuf.length),
    encodeFieldBytes(6, 'gemini-3.1-flash-image'),
    encodeFieldBytes(8, 'scene_2k'),
  ]);
  const anyProto = Buffer.concat([
    encodeFieldBytes(1, 'type.googleapis.com/exa.cortex.core.tools.GenerateImage'),
    encodeFieldBytes(2, genImgProto),
  ]);
  const stepPayload140 = encodeFieldBytes(140, encodeFieldBytes(2, encodeFieldBytes(6, anyProto)));

  db.prepare('INSERT INTO steps VALUES (2, 132, 3, ?, ?)').run(metaBytes, stepPayload140);
  db.close();

  const decoded = readLocalSqliteTrajectory(dbPath, { cascadeId: cid });
  assert.ok(decoded);
  assert.equal(decoded.steps.length, 1);
  assert.equal(decoded.steps[0].type, 'CORTEX_STEP_TYPE_GENERATE_IMAGE');
  assert.equal(decoded.steps[0].generateImage.modelName, 'gemini-3.1-flash-image');
  assert.equal(decoded.steps[0].generateImage.width, 2048);
  assert.equal(decoded.steps[0].generateImage.height, 1536);

  // Extract model steps -> 2048x1536 hits 2K tier -> 1680 output tokens and 62.785s duration!
  const modelSteps = extractModelSteps(decoded.steps, decoded.generatorMetadata);
  assert.equal(modelSteps.length, 1);
  assert.equal(modelSteps[0].isImageGenStep, true);
  assert.equal(modelSteps[0].modelKey, 'gemini-3.1-flash-image');
  assert.equal(modelSteps[0].outputTokens, 1680);
  assert.equal(modelSteps[0].ttftSec, null);
  assert.ok(Math.abs(modelSteps[0].totalDurationSec - 62.785) < 0.01);
});

test('SQLite header readiness guard skips 0-byte, pre-DDL, 32-byte WAL-header-only, and active rollback-journal DBs without acquiring locks', (t) => {
  const sqliteMod =
    typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null;
  if (!sqliteMod?.DatabaseSync) {
    t.skip('node:sqlite DatabaseSync unavailable');
    return;
  }
  const { DatabaseSync } = sqliteMod;
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-sqlite-init-guard-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));

  // 1. Fresh 0-byte DB (just opened by host, before WAL switch or DDL)
  const zeroDbPath = join(tempRoot, 'zero.db');
  const writerZero = new DatabaseSync(zeroDbPath);
  try {
    let readerCalled = false;
    assert.equal(isSqliteDbReadyForRead(zeroDbPath), false);
    assert.equal(computeSqliteWalSig(zeroDbPath).exists, true);
    const res = withReadOnlySqliteDb(zeroDbPath, () => {
      readerCalled = true;
      return 'unexpected';
    });
    assert.equal(res, null);
    assert.equal(readerCalled, false);

    // Host immediately runs page_size + WAL + schema init without hitting SQLITE_BUSY
    writerZero.exec(`
      PRAGMA page_size = 32768;
      PRAGMA journal_mode = WAL;
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER);
      INSERT INTO steps VALUES (0, 14);
    `);

    // Open uncheckpointed WAL DB (pages=1 in main file, committed frames in .db-wal) IS ready
    assert.equal(isSqliteDbReadyForRead(zeroDbPath), true);
    const rowCnt = withReadOnlySqliteDb(zeroDbPath, (db) =>
      db.prepare('SELECT count(*) AS c FROM steps').get()
    );
    assert.equal(rowCnt?.c, 1);
  } finally {
    writerZero.close();
  }

  // After close (WAL checkpointed & removed, pages >= 2 & schemaCookie > 0 in main file), still ready
  assert.equal(isSqliteDbReadyForRead(zeroDbPath), true);

  // 2. 1-page WAL header before any DDL is committed (walSize=0 or 32B WAL header only)
  const preDdlWalPath = join(tempRoot, 'pre-ddl-wal.db');
  const writerPreDdl = new DatabaseSync(preDdlWalPath);
  try {
    writerPreDdl.exec('PRAGMA page_size = 32768; PRAGMA journal_mode = WAL;');
    assert.equal(isSqliteDbReadyForRead(preDdlWalPath), false);
    assert.equal(isSqliteDbReadyForRead(preDdlWalPath, { walStat: { size: 32 } }), false);
    assert.equal(withReadOnlySqliteDb(preDdlWalPath, () => 1), null);
  } finally {
    writerPreDdl.close();
  }

  // 3. Active rollback-journal DDL transaction (non-empty <db>-journal before WAL switch)
  const rollbackDbPath = join(tempRoot, 'rollback-init.db');
  const writerRollback = new DatabaseSync(rollbackDbPath);
  try {
    writerRollback.exec('CREATE TABLE t_seed (x INT);');
    writerRollback.exec('BEGIN IMMEDIATE; CREATE TABLE steps (idx INT); INSERT INTO steps VALUES (1);');
    assert.equal(isSqliteDbReadyForRead(rollbackDbPath), false);
    assert.equal(withReadOnlySqliteDb(rollbackDbPath, () => 1), null);

    // Writer commits and switches to WAL cleanly without lock contention
    writerRollback.exec('COMMIT; PRAGMA journal_mode = WAL;');
    assert.equal(isSqliteDbReadyForRead(rollbackDbPath), true);
    const rbCnt = withReadOnlySqliteDb(rollbackDbPath, (db) =>
      db.prepare('SELECT count(*) AS c FROM steps').get()
    );
    assert.equal(rbCnt?.c, 1);
  } finally {
    writerRollback.close();
  }

  // 4. Oversized transcript_full.jsonl is safely rejected by size guard
  const logsDir = join(tempRoot, 'oversize-logs');
  mkdirSync(logsDir, { recursive: true });
  const fullPath = join(logsDir, 'transcript_full.jsonl');
  writeFileSync(fullPath, '{"step_index":0,"input_tokens":10,"output_tokens":5}\n', 'utf8');
  assert.equal(resolveTranscriptPathInLogsDir(logsDir, { maxFullBytes: 1024 }), fullPath);
  assert.equal(resolveTranscriptPathInLogsDir(logsDir, { maxFullBytes: 16 }), '');
  assert.deepEqual(readTranscriptJsonlLines(fullPath, { maxBytes: 16 }), []);
});

test('Empty-shell .db + encrypted .pb fallback recovers CLI conversation steps, subagents, and live updates from transcript.jsonl even when present in conversation_summaries.db', async (t) => {
  const sqliteMod =
    typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null;
  if (!sqliteMod?.DatabaseSync) {
    t.skip('node:sqlite DatabaseSync unavailable');
    return;
  }
  const { DatabaseSync } = sqliteMod;
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-pb-fallback-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));

  const p3Cid = '73384c09-50e3-4434-9b39-f8336aee5909';
  const childCid = '1d0dfb7b-2a04-47b6-bcaf-1eb76aa34e34';
  const orphanPbCid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const normalOlderCid = 'bbbbbbbb-1111-4222-8333-cccccccccccc';

  const rpcCalls = [];
  const mockLsServer = http.createServer((req, res) => {
    let rawBody = '';
    req.on('data', (chunk) => {
      rawBody += chunk;
    });
    req.on('end', () => {
      const method = req.url.split('/').pop();
      if (method === 'JetboxSubscribeToSummaries') {
        res.statusCode = 501;
        res.end(JSON.stringify({ code: 'unimplemented', message: 'cloud summaries disabled in CLI test' }));
        return;
      }
      const body = rawBody ? JSON.parse(rawBody) : {};
      rpcCalls.push({ method, cascadeId: body.cascadeId || '' });

      res.setHeader('Content-Type', 'application/json');
      if (method === 'GetUserStatus') {
        res.end(JSON.stringify({ userStatus: { email: 'dev@example.com' } }));
        return;
      }
      if (method === 'RetrieveUserQuotaSummary') {
        res.end(JSON.stringify({ response: { groups: [] } }));
        return;
      }
      if (method === 'GetAvailableModels') {
        res.end(JSON.stringify({ response: { models: {} } }));
        return;
      }
      if (method === 'GetCascadeTrajectory') {
        res.statusCode = 404;
        res.end(JSON.stringify({ code: 'not_found', message: 'conversation not found in desktop LS' }));
        return;
      }
      res.statusCode = 500;
      res.end(JSON.stringify({ error: `unexpected RPC ${method}` }));
    });
  });

  await new Promise((resolve) => mockLsServer.listen(0, '127.0.0.1', resolve));
  const lsPort = mockLsServer.address().port;
  t.after(() => mockLsServer.close());

  const geminiDir = join(tempRoot, '.gemini');
  const cliDir = join(geminiDir, 'antigravity-cli');
  const cliConvDir = join(cliDir, 'conversations');
  const dataDir = join(geminiDir, 'antigravity', 'sidecar_data', 'usage-monitor', 'panel', 'data');
  mkdirSync(cliConvDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  // 1. Create CLI conversation_summaries.db with P3 (step_count=35, empty title), child subagent, and an unreadable .pb-only session
  const sumDb = new DatabaseSync(join(cliDir, 'conversation_summaries.db'));
  sumDb.exec(`
    PRAGMA journal_mode = WAL;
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
  `);
  const insSum = sumDb.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, preview, status, source, parent_conversation_id,
      nesting_depth, agent_name, not_fully_idle, killed, step_count, last_modified_time, app_data_dir
    ) VALUES (?, ?, '', 'CASCADE_RUN_STATUS_IDLE', 'CORTEX_TRAJECTORY_SOURCE_CLI', ?, ?, '', 0, 0, ?, ?, 'antigravity-cli')
  `);
  insSum.run(p3Cid, '', '', 0, 35, '2026-11-24 15:09:34.2531675+00:00');
  insSum.run(childCid, '', p3Cid, 1, 4, '2026-11-24 15:05:00.0000000+00:00');
  insSum.run(orphanPbCid, 'Legacy Encrypted Only', '', 0, 20, '2026-11-24 14:00:00.0000000+00:00');
  sumDb.close();

  // 2. Create empty-shell .db (steps=0, gen_metadata=0) + encrypted .pb for P3 and orphanPbCid
  for (const emptyCid of [p3Cid, orphanPbCid]) {
    const emptyDbPath = join(cliConvDir, `${emptyCid}.db`);
    const emptyDb = new DatabaseSync(emptyDbPath);
    emptyDb.exec(`
      PRAGMA page_size = 32768;
      PRAGMA journal_mode = WAL;
      CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
      PRAGMA user_version = 1;
    `);
    emptyDb.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 0, 0)').run(emptyCid, emptyCid);
    emptyDb.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', X'')").run();
    emptyDb.close();
  }

  const p3PbPath = join(cliConvDir, `${p3Cid}.pb`);
  const orphanPbPath = join(cliConvDir, `${orphanPbCid}.pb`);
  writeFileSync(p3PbPath, Buffer.alloc(4096, 0xa5));
  writeFileSync(orphanPbPath, Buffer.alloc(2048, 0x5a));

  // Older normal SQLite session to ensure cli-statusline prefers newer .pb session mtime
  const olderDbPath = join(cliConvDir, `${normalOlderCid}.db`);
  const olderDb = new DatabaseSync(olderDbPath);
  olderDb.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  olderDb
    .prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (0, 15, 3, ?)')
    .run(
      encodeStepMeta({
        createdSec: 1795520000,
        finishedSec: 1795520002,
        stepIndex: 0,
        originCascadeId: normalOlderCid,
        modelEnumInt: 1429,
        inputTokens: 500,
        outputTokens: 50,
      })
    );
  olderDb.close();
  utimesSync(olderDbPath, 1795520002, 1795520002);
  utimesSync(join(cliConvDir, `${orphanPbCid}.db`), 1795528800, 1795528800);
  utimesSync(orphanPbPath, 1795528800, 1795528800);
  utimesSync(join(cliConvDir, `${p3Cid}.db`), 1795532499, 1795532499);
  utimesSync(p3PbPath, 1795532974, 1795532974);

  // 3. Write P3 and child subagent transcript.jsonl files
  const p3LogDir = join(cliDir, 'brain', p3Cid, '.system_generated', 'logs');
  const childLogDir = join(cliDir, 'brain', childCid, '.system_generated', 'logs');
  mkdirSync(p3LogDir, { recursive: true });
  mkdirSync(childLogDir, { recursive: true });

  const p3TranscriptPath = join(p3LogDir, 'transcript.jsonl');
  const p3Lines = [
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-11-24T15:01:39Z',
      content: '<USER_REQUEST>\nPolyglot P3 八道题离线求解\n</USER_REQUEST>',
    }),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-24T15:01:39Z',
      model: 'gemini-4-neon-xhigh',
      input_tokens: 16431,
      cache_read_tokens: 0,
      output_tokens: 2476,
      tool_calls: [
        {
          id: 'call_sub_1',
          name: 'invoke_subagent',
          args: { Role: '"Polyglot Verifier"', TypeName: '"research"' },
        },
      ],
    }),
    JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      tool_call_id: 'call_sub_1',
      created_at: '2026-11-24T15:02:00Z',
      content: `Created the following subagent:\n{\n  "conversationId": "${childCid}"\n}`,
    }),
    JSON.stringify({
      step_index: 34,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-24T15:02:05Z',
      model: 'gemini-4-neon-xhigh',
      input_tokens: 10611,
      cache_read_tokens: 16432,
      output_tokens: 54193,
      content: '已完成全部 8 道题。',
    }),
  ];
  writeFileSync(p3TranscriptPath, p3Lines.join('\n'), 'utf8');

  writeFileSync(
    join(childLogDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-11-24T15:02:01Z',
        content: 'Verify edge cases for poker and sgf-parsing.',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-24T15:02:03Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 4000,
        cache_read_tokens: 0,
        output_tokens: 500,
        content: 'Verified.',
      }),
    ].join('\n'),
    'utf8'
  );

  // Verify cli-statusline picks P3 (via .pb mtime) and recovers metrics from transcript.jsonl
  const prevDataDirEnv = process.env.USAGE_MONITOR_DATA_DIR;
  process.env.USAGE_MONITOR_DATA_DIR = dataDir;
  try {
    const cliMetrics = resolveCliLocalSessionMetrics({
      cliRoot: cliDir,
      stdinData: null,
      nowMs: Date.parse('2026-11-24T15:10:00Z'),
    });
    assert.equal(cliMetrics.found, true);
    assert.equal(cliMetrics.cascadeId, p3Cid);
    assert.equal(cliMetrics.stepCount, 2);
    assert.equal(cliMetrics.sessionTokens, 16431 + 2476 + 10611 + 16432 + 54193);
    assert.ok(cliMetrics.sessionCost > 0.9, `expected priced Neon cost, got ${cliMetrics.sessionCost}`);
    assert.match(cliMetrics.latestModelHint, /Neon/i);
  } finally {
    if (prevDataDirEnv === undefined) delete process.env.USAGE_MONITOR_DATA_DIR;
    else process.env.USAGE_MONITOR_DATA_DIR = prevDataDirEnv;
  }

  // Verify panel telemetry-builder recovers P3 + subagent, preserves contextGroupsTelemetry=3, avoids steady-state RPC spam, and picks up live transcript growth
  const execFileAsync = promisify(execFile);
  const builderUrl = new URL('../backend/telemetry/service.mjs', import.meta.url).href;
  const configUrl = new URL('../backend/', import.meta.url).href;
  const script = `
    import { appendFileSync, utimesSync } from 'node:fs';
    import { buildTelemetryPayload } from ${JSON.stringify(builderUrl)};
    import { getCachedTrajectory } from ${JSON.stringify(new URL('../backend/storage/cache/local-store.mjs', import.meta.url).href)};

    const p1 = await buildTelemetryPayload(${JSON.stringify(p3Cid)}, false, { range: 'all' });
    const cachedP3 = getCachedTrajectory(${JSON.stringify(p3Cid)});
    const p2 = await buildTelemetryPayload(${JSON.stringify(p3Cid)}, false, { range: 'all' });

    // Append a new step to P3 transcript.jsonl + touch .pb while empty .db remains untouched
    appendFileSync(
      ${JSON.stringify(p3TranscriptPath)},
      '\\n' + JSON.stringify({
        step_index: 35,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-24T15:09:40Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 2000,
        cache_read_tokens: 20000,
        output_tokens: 1000,
        content: '补充自检通过。',
      }),
      'utf8'
    );
    utimesSync(${JSON.stringify(p3PbPath)}, 1795532985, 1795532985);
    const p3 = await buildTelemetryPayload(${JSON.stringify(p3Cid)}, false, { range: 'all' });

    const convEntry1 = p1.conversations.find((c) => c.cascadeId === ${JSON.stringify(p3Cid)});
    const orphanEntry = p1.conversations.find((c) => c.cascadeId === ${JSON.stringify(orphanPbCid)});
    console.log(JSON.stringify({
      title: p1.activeConversation?.title,
      cachedCtxGrpVer: cachedP3?.contextGroupsTelemetry || 0,
      mainSteps1: p1.activeConversation?.agents?.[0]?.stepCount,
      subCount1: p1.activeConversation?.subagentCount,
      subRole1: p1.activeConversation?.agents?.[1]?.role,
      subSteps1: p1.activeConversation?.agents?.[1]?.stepCount,
      listStepCount1: convEntry1?.stepCount,
      listTotalStepCount1: convEntry1?.totalStepCount,
      mainIn1: p1.activeConversation?.agents?.[0]?.inputTokens,
      mainCache1: p1.activeConversation?.agents?.[0]?.cacheReadTokens,
      mainOut1: p1.activeConversation?.agents?.[0]?.outputTokens,
      orphanStepCount: orphanEntry?.stepCount,
      mainSteps2: p2.activeConversation?.agents?.[0]?.stepCount,
      mainSteps3: p3.activeConversation?.agents?.[0]?.stepCount,
    }));
  `;

  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    ['--input-type=module', '-e', script],
    {
      env: {
        ...process.env,
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: '',
        USAGE_MONITOR_APP_DATA_DIR: '',
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: dataDir,
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`,
        ANTIGRAVITY_LS_PLAIN_HTTP: '1',
        ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
      },
    }
  );

  assert.equal(stderr.trim(), '', `expected no noisy stderr on expected CLI 404 fallback, got: ${stderr}`);
  const res = JSON.parse(stdout.trim().split('\n').pop());
  assert.equal(res.title, 'Polyglot P3 八道题离线求解');
  assert.equal(res.cachedCtxGrpVer, 3, 'offline recovered entry keeps contextGroupsTelemetry=3');
  assert.equal(res.mainSteps1, 2);
  assert.equal(res.subCount1, 1);
  assert.equal(res.subRole1, 'Polyglot Verifier');
  assert.equal(res.subSteps1, 1);
  assert.equal(res.listStepCount1, 2, 'root stepCount matches 2 recovered main model steps (not raw 35)');
  assert.equal(res.listTotalStepCount1, 3, 'root totalStepCount matches 2 main + 1 subagent recovered model steps');
  assert.equal(res.mainIn1, 16431 + 10611);
  assert.equal(res.mainCache1, 16432);
  assert.equal(res.mainOut1, 2476 + 54193);
  assert.equal(res.orphanStepCount, 0, 'unreadable .pb without transcript normalizes stepCount to 0 instead of raw 20');
  assert.equal(res.mainSteps2, 2);
  assert.equal(res.mainSteps3, 3, 'growing transcript.jsonl + .pb advances signature even when empty .db is frozen');

  const p3RpcCallsAfter2Polls = rpcCalls.filter(
    (c) => c.method === 'GetCascadeTrajectory' && c.cascadeId === p3Cid
  );
  assert.equal(
    p3RpcCallsAfter2Polls.length,
    2,
    'poll 1 and post-growth poll 3 attempted RPC once each; steady poll 2 hit cooldown without hammering LS'
  );
});

test('readLocalSqliteTrajectoryIncremental matches full extraction bit-for-bit on append and falls back cleanly on undo/truncation', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const { readLocalSqliteTrajectoryIncremental } = await import('../backend/storage/sqlite/native-trajectory.mjs');
  const { extractModelSteps } = await import('../backend/metrics/model-steps.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'ag-um-sqlite-inc-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const cid = 'a1b2c3d4-1111-4222-8333-444455556666';
  const dbPath = join(dir, `${cid}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
  `);
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 0, 0)').run(cid, cid);
  db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', X'')").run();

  const insStep = db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)');
  // Insert 10 model steps across 2 turns (idx 0 = USER_INPUT, idx 1..5 = PLANNER, idx 6 = USER_INPUT, idx 7..11 = PLANNER)
  insStep.run(0, 14, 3, encodeStepMeta({ createdSec: 1795600000, stepIndex: 0, originCascadeId: cid }));
  for (let i = 1; i <= 5; i += 1) {
    insStep.run(
      i,
      15,
      3,
      encodeStepMeta({
        createdSec: 1795600000 + i * 5,
        finishedSec: 1795600000 + i * 5 + 2,
        stepIndex: i,
        originCascadeId: cid,
        modelEnumInt: 1429,
        inputTokens: 1000 + i * 100,
        outputTokens: 80 + i * 10,
      })
    );
  }
  insStep.run(6, 14, 3, encodeStepMeta({ createdSec: 1795600100, stepIndex: 6, originCascadeId: cid }));
  for (let i = 7; i <= 11; i += 1) {
    insStep.run(
      i,
      15,
      3,
      encodeStepMeta({
        createdSec: 1795600100 + (i - 6) * 5,
        finishedSec: 1795600100 + (i - 6) * 5 + 2,
        stepIndex: i,
        originCascadeId: cid,
        modelEnumInt: 1429,
        inputTokens: 2000 + i * 100,
        outputTokens: 120 + i * 10,
      })
    );
  }

  const initialFull = readLocalSqliteTrajectory(dbPath, { cascadeId: cid, isRunning: true });
  const initialSteps = extractModelSteps(initialFull.steps, initialFull.generatorMetadata);
  assert.equal(initialSteps.length, 10);

  // Build cursor at model step index 7 (raw idx = 9, leaving raw idx 10..11 in tail)
  const cutPos = 7;
  const cutStep = initialSteps[cutPos];
  const stableRawIdx = cutStep.stepIndex; // 9
  const stableRawRowCount = initialFull.steps.filter((s) => s.idx <= stableRawIdx).length;
  const cursor = {
    stableRawIdx,
    stableRawRowCount,
    stableMaxGenIdx: -1,
    isChildTrajectory: false,
    isSideQuestion: false,
    trajectoryType: 0,
    forkParentConversationId: '',
    firstOwnUserPrompt: '',
    rootConversationId: '',
    parentConversationId: '',
    trajectoryMetadata: initialFull.trajectory.metadata,
  };

  // Append a new user turn + 2 new model steps
  insStep.run(12, 14, 3, encodeStepMeta({ createdSec: 1795600200, stepIndex: 12, originCascadeId: cid }));
  insStep.run(
    13,
    15,
    3,
    encodeStepMeta({
      createdSec: 1795600205,
      finishedSec: 1795600208,
      stepIndex: 13,
      originCascadeId: cid,
      modelEnumInt: 1429,
      inputTokens: 4200,
      outputTokens: 260,
    })
  );
  insStep.run(
    14,
    15,
    3,
    encodeStepMeta({
      createdSec: 1795600215,
      finishedSec: 1795600218,
      stepIndex: 14,
      originCascadeId: cid,
      modelEnumInt: 1429,
      inputTokens: 4600,
      outputTokens: 310,
    })
  );

  const incRes = readLocalSqliteTrajectoryIncremental(dbPath, cursor, { cascadeId: cid, isRunning: true });
  assert.ok(incRes && incRes.incremental, 'incremental read succeeds on append-only growth');
  assert.equal(incRes.steps.length, 5, 'incremental read only loads tail rows idx 10..14');

  const incTailModel = extractModelSteps(incRes.steps, incRes.generatorMetadata, {
    turnCounter: cutStep.turnIndex,
    activeTurnIndex: cutStep.turnIndex,
    hasHumanUserTurn: true,
    lastCompactionStepIdx: -1,
    lastKnownGmStepIdx: stableRawIdx,
  });
  const combinedSteps = initialSteps.slice(0, cutPos + 1).concat(incTailModel);

  const postFull = readLocalSqliteTrajectory(dbPath, { cascadeId: cid, isRunning: true });
  const postFullSteps = extractModelSteps(postFull.steps, postFull.generatorMetadata);
  assert.deepEqual(combinedSteps, postFullSteps, 'incremental extraction matches full scan bit-for-bit');

  const earlyCursor = { ...cursor, stableRawIdx: 2, stableRawRowCount: 3 };
  const earlyTail = readLocalSqliteTrajectoryIncremental(dbPath, earlyCursor, { cascadeId: cid, isRunning: true });
  assert.deepEqual(earlyTail?.steps, postFull.steps.filter((step) => step.idx > 2));

  db.prepare('DELETE FROM steps WHERE idx = 3').run();
  assert.equal(
    readLocalSqliteTrajectoryIncremental(dbPath, cursor, { cascadeId: cid, isRunning: false }),
    null,
    'incremental read detects a missing prefix row even when the boundary and tail remain'
  );

  // Simulate undo/truncation deleting prefix rows -> incremental reader MUST return null for full fallback
  db.prepare('DELETE FROM steps WHERE idx >= 8').run();
  db.close();
  const afterUndo = readLocalSqliteTrajectoryIncremental(dbPath, cursor, { cascadeId: cid, isRunning: false });
  assert.equal(afterUndo, null, 'incremental read returns null on prefix truncation so caller falls back to full scan');
});

test('buildSqliteIncrementalCursor and mergeRetainedRevertedSteps support frozen historical reverted steps without duplicating or re-scanning full DB', async () => {
  const { buildSqliteIncrementalCursor } = await import('../backend/scanner/incremental-activity.mjs');
  const { findLastExplicitDonorStep, mergeRetainedRevertedSteps } = await import('../backend/scanner/trajectory-steps.mjs');

  const rawSteps = Array.from({ length: 72 }, (_, idx) => ({
    idx,
    type: idx % 8 === 0 ? 'CORTEX_STEP_TYPE_USER_INPUT' : 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: { sourceTrajectoryStepInfo: { stepIndex: idx } },
  }));

  const makeLiveStep = (i, stepIndex, ts) => ({
    stepIndex,
    createdAtMs: ts,
    isComplete: true,
    isCompactionStep: false,
    isFailedAttemptStep: false,
    turnIndex: Math.floor(i / 2) + 1,
    modelKey: 'MODEL_PLACEHOLDER_M429',
    modelSource: 'direct',
    inputTokens: 1000 + i * 10,
    cacheReadTokens: 2000,
    outputTokens: 120,
  });

  // 10 live model steps at raw indices 10..64, plus 2 old reverted steps that share earlier stepIndex slots (10, 16)
  const liveSteps = Array.from({ length: 10 }, (_, i) =>
    makeLiveStep(i, 10 + i * 6, 1796000000000 + i * 5000)
  );
  const oldReverted = [
    {
      ...makeLiveStep(0, 10, 1795999900000),
      inputTokens: 999,
      isReverted: true,
    },
    {
      ...makeLiveStep(1, 16, 1795999950000),
      inputTokens: 888,
      isReverted: true,
    },
  ];
  const prevCache = {
    contextLimitTelemetry: true,
    speedClearedTelemetry: true,
    turnRailTelemetry: true,
    contextGroupsTelemetry: 3,
    anomalyTelemetry: 2,
    imageGenTelemetry: 1,
    steps: [...oldReverted, ...liveSteps],
  };

  const mergedInitial = mergeRetainedRevertedSteps(liveSteps, prevCache);
  assert.equal(mergedInitial.length, 12);
  assert.equal(mergedInitial.filter((s) => s.isReverted).length, 2);

  const cursor = buildSqliteIncrementalCursor({
    trajRes: { maxGenIdx: 12, trajectory: { metadata: {} } },
    rawSteps,
    generatorMeta: [],
    extractedSteps: liveSteps,
    mergedSteps: mergedInitial,
    subagentRefs: [],
    rpcSwarmMeta: null,
  });
  assert.ok(cursor, 'cursor builds cleanly when reverted steps sit strictly before the cut point');
  assert.equal(cursor.stableRawIdx, liveSteps[7].stepIndex);
  assert.equal(cursor.stableModelStepsCount, 10, 'prefix count includes both 2 historical reverted steps and 8 live prefix steps');

  // Next incremental append: prev.steps.slice(0, stableModelStepsCount) ALREADY carries the 2 old reverted steps
  const appendedLiveStep = makeLiveStep(10, 70, 1796000000000 + 10 * 5000);
  const incCombined = mergedInitial
    .slice(0, cursor.stableModelStepsCount)
    .concat(liveSteps.slice(8), [appendedLiveStep]);
  const incMerged = mergeRetainedRevertedSteps(incCombined, { ...prevCache, steps: mergedInitial });
  assert.equal(incMerged.length, 13, 'incremental merge keeps exact step count without duplicating reverted steps');
  assert.equal(incMerged.filter((s) => s.isReverted).length, 2, 'historical reverted step count stays exactly 2');

  const nextCursor = buildSqliteIncrementalCursor({
    trajRes: { incremental: true, maxGenIdx: 14, trajectory: { metadata: {} } },
    rawSteps: [
      ...rawSteps.filter((r) => r.idx > cursor.stableRawIdx),
      { idx: 70, type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', metadata: { sourceTrajectoryStepInfo: { stepIndex: 70 } } },
    ],
    generatorMeta: [],
    extractedSteps: incCombined,
    mergedSteps: incMerged,
    subagentRefs: [],
    rpcSwarmMeta: null,
    prevCursor: cursor,
  });
  assert.ok(nextCursor, 'incremental cursor advances cleanly across subsequent polls with frozen reverted prefix');
  assert.equal(nextCursor.stableRawIdx, liveSteps[8].stepIndex);
  assert.equal(nextCursor.stableModelStepsCount, 11);

  // Fresh undo near the tail (reverted step at/after cut point) MUST bail out cleanly to null
  const tailReverted = {
    ...makeLiveStep(9, 64, 1796000000000 + 11 * 5000),
    isReverted: true,
  };
  const unsafeCursor = buildSqliteIncrementalCursor({
    trajRes: { maxGenIdx: 12, trajectory: { metadata: {} } },
    rawSteps,
    generatorMeta: [],
    extractedSteps: liveSteps,
    mergedSteps: [...liveSteps, tailReverted],
    subagentRefs: [],
    rpcSwarmMeta: null,
  });
  assert.equal(unsafeCursor, null, 'reverted step in/after tail disables incremental cursor until 3+ live steps follow it');

  // Donor lookup must skip reverted steps
  const donor = findLastExplicitDonorStep(
    [
      makeLiveStep(0, 10, 1000),
      { ...makeLiveStep(1, 16, 2000), modelKey: 'MODEL_REVERTED', isReverted: true },
    ],
    2
  );
  assert.equal(donor?.modelKey, 'MODEL_PLACEHOLDER_M429');
});

test('reverted steps preserve accountName/billingChannel, context breakdown compaction anchor, multiplicity, and tail alignment', async () => {
  const { buildSqliteIncrementalCursor } = await import('../backend/scanner/incremental-activity.mjs');
  const {
    attachStepAccountOwners,
    mergeRetainedRevertedSteps,
    preserveCachedContextTelemetry,
  } = await import('../backend/scanner/trajectory-steps.mjs');

  const nowMs = Date.now();
  const baseLive = Array.from({ length: 10 }, (_, i) => ({
    stepIndex: 10 + i * 6,
    createdAtMs: nowMs - (10 - i) * 5000,
    isComplete: true,
    isCompactionStep: false,
    isFailedAttemptStep: false,
    turnIndex: Math.floor(i / 2) + 1,
    modelKey: 'MODEL_PLACEHOLDER_M429',
    modelSource: 'direct',
    inputTokens: 1000 + i * 10,
    cacheReadTokens: 2000,
    outputTokens: 120,
  }));

  // 1. attachStepAccountOwners must never strip accountName or mis-stamp billingChannel on historical isReverted steps
  const revertedOtherAcct = {
    ...baseLive[0],
    createdAtMs: nowMs - 60_000,
    inputTokens: 777,
    accountName: 'old-owner@example.com',
    isReverted: true,
  };
  const revertedZeroTsSharedIdx = {
    ...baseLive[1],
    createdAtMs: 0,
    inputTokens: 666,
    accountName: 'other-owner@example.com',
    isReverted: true,
  };
  const prevWithReverts = {
    accountName: 'entry@example.com',
    steps: [revertedOtherAcct, revertedZeroTsSharedIdx, ...baseLive.slice(0, 9)],
  };
  const incStepsInput = [revertedOtherAcct, revertedZeroTsSharedIdx, ...baseLive];
  const owned = attachStepAccountOwners(
    incStepsInput,
    prevWithReverts,
    'active@example.com',
    'entry@example.com',
    'gemini_api'
  );
  assert.equal(owned[0], revertedOtherAcct, 'reverted step with own accountName must pass through untouched');
  assert.equal(owned[0].accountName, 'old-owner@example.com');
  assert.equal(owned[0].billingChannel, undefined);
  assert.equal(owned[1], revertedZeroTsSharedIdx, 'zero-timestamp reverted step sharing live stepIndex must not be mis-stamped');
  assert.equal(owned[1].accountName, 'other-owner@example.com');
  assert.equal(owned[1].billingChannel, undefined);
  assert.equal(owned[owned.length - 1].accountName, 'active@example.com', 'new live tail step still receives active owner');
  assert.equal(owned[owned.length - 1].billingChannel, 'gemini_api', 'new live tail step still receives active billingChannel');

  // 2. preserveCachedContextTelemetry must ignore reverted compaction steps when computing lastCompIdx
  const cachedBd = {
    totalTokens: 5000,
    userInputTokens: 3000,
    toolResultsTokens: 0,
    systemPromptTokens: 2000,
  };
  const preRevertLiveStep = { ...baseLive[0], inputTokens: 2000, cacheReadTokens: 3000 };
  const revertedCompactionStep = {
    ...baseLive[2],
    isCompactionStep: true,
    isReverted: true,
  };
  const laterLiveStep = { ...baseLive[4], inputTokens: 2500, cacheReadTokens: 3500 };
  const preserved = preserveCachedContextTelemetry(
    [preRevertLiveStep, revertedCompactionStep, laterLiveStep],
    {
      steps: [
        { ...preRevertLiveStep, contextBreakdown: cachedBd },
        revertedCompactionStep,
        laterLiveStep,
      ],
    }
  );
  assert.deepEqual(
    preserved.steps[0].contextBreakdown,
    cachedBd,
    'reverted compaction step must not move lastCompIdx past earlier live steps'
  );

  // 3. mergeRetainedRevertedSteps preserves count-based multiplicity & distinguishes metadata-distinct zero-timestamp reverts
  const zeroTsRevA1 = {
    stepIndex: 10,
    createdAtMs: 0,
    inputTokens: 500,
    cacheReadTokens: 0,
    outputTokens: 100,
    modelKey: 'MODEL_A',
    accountName: 'a@example.com',
    isCompactionStep: false,
    isImageGenStep: false,
    isReverted: true,
  };
  const zeroTsRevA2 = { ...zeroTsRevA1 };
  const zeroTsRevComp = { ...zeroTsRevA1, isCompactionStep: true };
  const zeroTsRevImg = { ...zeroTsRevA1, isImageGenStep: true };
  const zeroTsRevModelB = { ...zeroTsRevA1, modelKey: 'MODEL_B' };
  const zeroTsRevAcctB = { ...zeroTsRevA1, accountName: 'b@example.com' };

  const prevMulti = {
    contextLimitTelemetry: true,
    speedClearedTelemetry: true,
    turnRailTelemetry: true,
    contextGroupsTelemetry: 3,
    anomalyTelemetry: 2,
    imageGenTelemetry: 1,
    steps: [
      zeroTsRevA1,
      zeroTsRevA2,
      zeroTsRevComp,
      zeroTsRevImg,
      zeroTsRevModelB,
      zeroTsRevAcctB,
      baseLive[0],
    ],
  };

  // Live carries only 1 exact reference (zeroTsRevA2) — must retain the second identical copy AND all 4 distinct siblings
  const mergedWithOneRef = mergeRetainedRevertedSteps([zeroTsRevA2, baseLive[0]], prevMulti);
  assert.equal(mergedWithOneRef.filter((s) => s.isReverted).length, 6);

  // Live carries 1 cloned copy of zeroTsRevA1 — must still retain the second identical copy (total 6 reverted)
  const mergedWithOneClone = mergeRetainedRevertedSteps([{ ...zeroTsRevA1 }, baseLive[0]], prevMulti);
  assert.equal(mergedWithOneClone.filter((s) => s.isReverted).length, 6);

  // Live carries all 6 reverted steps (cloned) — must NOT duplicate any of them (stays 6)
  const mergedWithAllClones = mergeRetainedRevertedSteps(
    prevMulti.steps.map((s) => ({ ...s })),
    prevMulti
  );
  assert.equal(mergedWithAllClones.filter((s) => s.isReverted).length, 6);

  // 4. buildSqliteIncrementalCursor verifies element-by-element tail identity alignment (not just length equality)
  const rawSteps = Array.from({ length: 72 }, (_, idx) => ({
    idx,
    type: idx % 8 === 0 ? 'CORTEX_STEP_TYPE_USER_INPUT' : 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: { sourceTrajectoryStepInfo: { stepIndex: idx } },
  }));
  const alignedMerged = [revertedOtherAcct, ...baseLive];
  const validCursor = buildSqliteIncrementalCursor({
    trajRes: { maxGenIdx: 12, trajectory: { metadata: {} } },
    rawSteps,
    generatorMeta: [],
    extractedSteps: baseLive,
    mergedSteps: alignedMerged,
    subagentRefs: [],
    rpcSwarmMeta: null,
  });
  assert.ok(validCursor, 'aligned tail builds incremental cursor cleanly');

  // Same tail length, but last step has mismatched stepIndex -> must return null
  const badStepIdxMerged = alignedMerged.map((s, i) =>
    i === alignedMerged.length - 1 ? { ...s, stepIndex: s.stepIndex + 1 } : s
  );
  assert.equal(
    buildSqliteIncrementalCursor({
      trajRes: { maxGenIdx: 12, trajectory: { metadata: {} } },
      rawSteps,
      generatorMeta: [],
      extractedSteps: baseLive,
      mergedSteps: badStepIdxMerged,
      subagentRefs: [],
      rpcSwarmMeta: null,
    }),
    null,
    'mismatched tail stepIndex must reject incremental cursor'
  );

  // Same tail length, but last step has mismatched createdAtMs -> must return null
  const badTsMerged = alignedMerged.map((s, i) =>
    i === alignedMerged.length - 1 ? { ...s, createdAtMs: s.createdAtMs + 500 } : s
  );
  assert.equal(
    buildSqliteIncrementalCursor({
      trajRes: { maxGenIdx: 12, trajectory: { metadata: {} } },
      rawSteps,
      generatorMeta: [],
      extractedSteps: baseLive,
      mergedSteps: badTsMerged,
      subagentRefs: [],
      rpcSwarmMeta: null,
    }),
    null,
    'mismatched tail createdAtMs must reject incremental cursor'
  );
});

function createForkTestSummaryDb(agDir, rows) {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const sumDb = new DatabaseSync(join(agDir, 'conversation_summaries.db'));
  sumDb.exec(`
    PRAGMA journal_mode = WAL;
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
      conversation_id TEXT PRIMARY KEY,
      parent_id TEXT
    );
  `);
  const insSum = sumDb.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, status, parent_conversation_id, step_count, last_modified_time, app_data_dir, raw_summary
    ) VALUES (?, ?, ?, ?, ?, ?, 'antigravity', ?)
  `);
  for (const r of rows) {
    insSum.run(
      r.cid,
      r.title,
      r.status || 'CASCADE_RUN_STATUS_IDLE',
      r.parentConversationId || '',
      r.stepCount,
      r.lastModifiedTime,
      r.rawSummary
    );
  }
  sumDb.close();
}

function writeSimpleForkConvDb(convDir, cid, trajectoryType, promptText, createdSec, originCid = cid, inputTokens = 1000) {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(join(convDir, `${cid}.db`));
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, ?, 1)').run(cid, cid, trajectoryType);
  db.prepare('INSERT INTO steps VALUES (0, 14, 3, ?, ?)').run(
    encodeStepMeta({ createdSec, stepIndex: 0, originCascadeId: originCid }),
    encodeUserInputPayload(promptText)
  );
  db.prepare('INSERT INTO steps VALUES (1, 15, 3, ?, ?)').run(
    encodeStepMeta({
      createdSec: createdSec + 2,
      finishedSec: createdSec + 4,
      stepIndex: 1,
      originCascadeId: cid,
      modelEnumInt: 1429,
      inputTokens,
      outputTokens: 200,
    }),
    encodePlannerResponsePayload('Done.')
  );
  db.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(
    encodeGenMeta({
      stepIndex: 1,
      cascadeId: cid,
      responseModel: 'gemini-4-carbon-high',
      modelDisplayName: 'Gemini 4 Carbon (High)',
      estimatedTokensUsed: inputTokens + 200,
      maxContextTokens: 256_000,
      userMsgTokens: inputTokens + 200,
    })
  );
  db.close();
}

test('Desktop keeps the requested chat separate until its summary reaches SQLite (#202)', async (t) => {
  if (!process.getBuiltinModule?.('node:sqlite')?.DatabaseSync) return t.skip('node:sqlite unavailable');
  const root = mkdtempSync(join(tmpdir(), 'agy-pending-chat-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const oldId = 'aaaaaaaa-1111-4111-8111-111111111111';
  const newId = 'bbbbbbbb-2222-4222-8222-222222222222';
  const app = join(root, 'antigravity');
  const dir = join(app, 'conversations');
  mkdirSync(dir, { recursive: true });
  createForkTestSummaryDb(app, [{
    cid: oldId, title: 'Previous chat', stepCount: 2,
    lastModifiedTime: '2026-12-01T00:00:04Z', rawSummary: null,
  }]);
  writeSimpleForkConvDb(dir, oldId, 4, 'Previous prompt', Date.parse('2026-12-01T00:00:00Z') / 1000);

  const builder = new URL('../backend/telemetry/service.mjs', import.meta.url).href;
  const localSources = new URL('../backend/scanner/local-sources.mjs', import.meta.url).href;
  const missingId = 'dddddddd-4444-4444-8444-444444444444';
  const cloudId = 'eeeeeeee-5555-4555-8555-555555555555';
  const script = `
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const [oldId, newId, missingId, cloudId, summaryDbPath] = process.argv.slice(1);
    const { buildTelemetryPayload } = await import(${JSON.stringify(builder)});
    const { mergeLocalAndHubSummaries } = await import(${JSON.stringify(localSources)});
    const trajectorySummaries = {
      'cccccccc-3333-4333-8333-333333333333': { summary: 'Unrelated Hub chat' },
      [cloudId]: { summary: 'Cloud chat', cloud: true, stepCount: 0 },
    };
    let summaryCalls = 0;
    globalThis.fetch = async (url, options) => {
      const method = url.split('/').pop();
      if (method === 'GetUserStatus') return Response.json({ userStatus: { email: 'dev@example.test' } });
      if (method === 'GetAllCascadeTrajectories') {
        summaryCalls++;
        return Response.json({ trajectorySummaries });
      }
      if (method === 'GetCascadeTrajectory' && trajectorySummaries[newId] && JSON.parse(options.body).cascadeId === newId) {
        return Response.json({ trajectory: { steps: [{
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE',
          metadata: { createdAt: '2026-12-02T00:00:00Z', completedAt: '2026-12-02T00:00:01Z',
            modelUsage: { model: 'gemini-4-carbon-high', inputTokens: '500', outputTokens: '42' } },
        }] } });
      }
      return Response.json({});
    };
    async function read(id, force = false) {
      const { activeConversation: ac, runningConversations, conversations } = await buildTelemetryPayload(id, force);
      return { id: ac.cascadeId, title: ac.title, output: ac.outputTokens, steps: ac.recentSteps.length,
        running: runningConversations.map(c => c.cascadeId), count: conversations.length, summaryCalls };
    }
    const previous = await read(oldId);
    const pending = await read(newId);
    trajectorySummaries[newId] = { summary: 'New chat', status: 'CASCADE_RUN_STATUS_RUNNING',
      stepCount: 1, lastModifiedTime: new Date().toISOString() };
    const live = await read(newId.toUpperCase());
    const automatic = await read('');
    const resumed = await read(newId);

    // 新会话落盘到本地 SQLite 摘要库后，后续轮询不再请求 Hub 全量摘要
    const db = new DatabaseSync(summaryDbPath);
    db.prepare(\`
      INSERT INTO conversation_summaries (
        conversation_id, title, status, parent_conversation_id, step_count, last_modified_time, app_data_dir, raw_summary
      ) VALUES (?, ?, ?, '', ?, ?, 'antigravity', NULL)
    \`).run(newId, 'New chat', 'CASCADE_RUN_STATUS_IDLE', 1, '2026-12-02T00:00:02Z');
    db.close();
    const afterSqliteFlush = await read(newId);

    // 持续缺失的 UUID（如未入本地摘要库的云端/已删会话）在两次探测后进入退避冷却，避免 2s 轮询反复打全量 Hub RPC
    const miss1 = await read(missingId);
    const miss2 = await read(missingId);
    const miss3Cooled = await read(missingId);
    const miss4Forced = await read(missingId, true);

    // Hub 返回带 cloud: true 的云端摘要时：不混入本地摘要且立即进入冷却，同时保持当前窗口 UUID 不回退旧会话
    const cloud1 = await read(cloudId);
    const cloud2Cooled = await read(cloudId);
    const baseObj = { [oldId]: { summary: 'Previous chat' } };
    const mergeCloudSameRef = mergeLocalAndHubSummaries(baseObj, trajectorySummaries, cloudId.toUpperCase()) === baseObj;
    const mergeNullSafe = mergeLocalAndHubSummaries(baseObj, null, newId.toUpperCase()) === baseObj;
    const mergeUpperHit = Boolean(mergeLocalAndHubSummaries(baseObj, trajectorySummaries, newId.toUpperCase())[newId]);

    process.stdout.write(JSON.stringify({
      previous, pending, live, automatic, resumed, afterSqliteFlush,
      miss1, miss2, miss3Cooled, miss4Forced, cloud1, cloud2Cooled,
      mergeCloudSameRef, mergeNullSafe, mergeUpperHit,
    }));
  `;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--input-type=module', '-e', script, oldId, newId, missingId, cloudId, join(app, 'conversation_summaries.db')],
    {
      env: {
        ...process.env, ANTIGRAVITY_GEMINI_DIR: root, USAGE_MONITOR_APP_DATA_DIR: app,
        USAGE_MONITOR_DATA_DIR: join(root, 'data'), ANTIGRAVITY_LS_ADDRESS: 'test.invalid',
      },
    }
  );
  const {
    previous, pending, live, automatic, resumed, afterSqliteFlush,
    miss1, miss2, miss3Cooled, miss4Forced, cloud1, cloud2Cooled,
    mergeCloudSameRef, mergeNullSafe, mergeUpperHit,
  } = JSON.parse(stdout);
  assert.equal(previous.output, 200);
  assert.equal(previous.summaryCalls, 0);
  assert.equal(pending.id, newId);
  assert.equal(pending.steps, 0);
  assert.equal(pending.output, 0);
  assert.equal(pending.count, 1);
  assert.equal(live.id, newId);
  assert.equal(live.title, 'New chat');
  assert.equal(live.output, 42);
  assert.equal(live.count, 2);
  assert.deepEqual(live.running, [newId]);
  assert.equal(automatic.id, oldId);
  assert.equal(automatic.summaryCalls, live.summaryCalls);
  assert.equal(resumed.id, newId);
  assert.equal(resumed.output, 42);
  assert.equal(afterSqliteFlush.id, newId);
  assert.equal(afterSqliteFlush.summaryCalls, resumed.summaryCalls);
  assert.equal(miss1.id, missingId);
  assert.equal(miss1.steps, 0);
  assert.equal(miss2.summaryCalls, miss1.summaryCalls + 1);
  assert.equal(miss3Cooled.id, missingId);
  assert.equal(miss3Cooled.steps, 0);
  assert.equal(miss3Cooled.summaryCalls, miss2.summaryCalls);
  assert.equal(miss4Forced.summaryCalls, miss3Cooled.summaryCalls + 1);
  assert.equal(cloud1.id, cloudId);
  assert.equal(cloud1.steps, 0);
  assert.equal(cloud1.count, 2);
  assert.equal(cloud2Cooled.id, cloudId);
  assert.equal(cloud2Cooled.steps, 0);
  assert.equal(cloud2Cooled.summaryCalls, cloud1.summaryCalls);
  assert.equal(mergeCloudSameRef, true);
  assert.equal(mergeNullSafe, true);
  assert.equal(mergeUpperHit, true);
});

test('standalone /fork conversations remain top-level roots instead of subagents of their fork parent', async (t) => {
  const sqliteMod =
    typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null;
  if (!sqliteMod?.DatabaseSync) {
    t.skip('node:sqlite DatabaseSync unavailable');
    return;
  }
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-fork-root-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }));

  const mainCid = 'aaaaaaaa-1111-4111-8111-111111111111';
  const forkCid = 'bbbbbbbb-2222-4222-8222-222222222222';
  const sideCid = 'cccccccc-3333-4333-8333-333333333333';
  const baseSec = Math.floor(Date.parse('2026-12-07T09:00:00Z') / 1000);

  const agDir = join(tempRoot, 'antigravity');
  const convDir = join(agDir, 'conversations');
  mkdirSync(convDir, { recursive: true });

  createForkTestSummaryDb(agDir, [
    {
      cid: mainCid,
      title: 'Original Session',
      stepCount: 2,
      lastModifiedTime: '2026-12-07T09:10:00Z',
      rawSummary: encodeSummaryBlob({
        title: 'Original Session',
        stepCount: 2,
        lastModSec: baseSec + 600,
        trajectoryType: 4,
      }),
    },
    {
      cid: forkCid,
      title: 'Forked Session',
      stepCount: 4,
      lastModifiedTime: '2026-12-07T09:20:00Z',
      rawSummary: encodeSummaryBlob({
        title: 'Forked Session',
        stepCount: 4,
        lastModSec: baseSec + 1200,
        trajectoryType: 4,
        forkParentId: mainCid,
      }),
    },
    {
      cid: sideCid,
      title: '',
      stepCount: 2,
      lastModifiedTime: '2026-12-07T09:15:00Z',
      rawSummary: encodeSummaryBlob({
        stepCount: 2,
        lastModSec: baseSec + 900,
        trajectoryType: 22,
        forkParentId: mainCid,
      }),
    },
  ]);

  writeSimpleForkConvDb(convDir, mainCid, 4, 'Original prompt', baseSec + 10);
  writeSimpleForkConvDb(convDir, forkCid, 4, 'Forked prompt', baseSec + 1100);
  writeSimpleForkConvDb(convDir, sideCid, 22, 'Side question prompt', baseSec + 800);

  // Seed a legacy trajectory_usage_cache.json entry simulating a pre-fix scan that misclassified forkCid as a subagent
  const sidecarDataDir = join(tempRoot, 'sidecar-data');
  mkdirSync(sidecarDataDir, { recursive: true });
  writeFileSync(
    join(sidecarDataDir, 'trajectory_usage_cache.json'),
    JSON.stringify({
      [forkCid]: {
        signature: 'stale-sig',
        title: 'Forked Session',
        parentConversationId: mainCid,
        parentCascadeId: mainCid,
        rootConversationId: mainCid,
        isSubagent: true,
        steps: [],
      },
    })
  );

  const mockLsServer = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const method = req.url.split('/').pop();
      res.setHeader('Content-Type', 'application/json');
      if (method === 'GetUserStatus') {
        res.end(JSON.stringify({ userStatus: { email: 'dev@example.com' } }));
        return;
      }
      res.end(JSON.stringify({}));
    });
  });
  await new Promise((resolve) => mockLsServer.listen(0, '127.0.0.1', resolve));
  t.after(() => mockLsServer.close());
  const { port: lsPort } = mockLsServer.address();

  const builderUrl = new URL('../backend/telemetry/service.mjs', import.meta.url).href;
  const { stdout: rawJson } = await promisify(execFile)(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { buildTelemetryPayload } = await import(${JSON.stringify(builderUrl)});
       const parentView = await buildTelemetryPayload(${JSON.stringify(mainCid)}, false, { range: 'all' });
       const latest = await buildTelemetryPayload(null, false, { range: 'all' });
       process.stdout.write(JSON.stringify({ latest, parentView }));`,
    ],
    {
      env: {
        ...process.env,
        ANTIGRAVITY_GEMINI_DIR: tempRoot,
        ANTIGRAVITY_APP_DATA_DIR: '',
        USAGE_MONITOR_APP_DATA_DIR: '',
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: '',
        USAGE_MONITOR_DATA_DIR: sidecarDataDir,
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`,
        ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
      },
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    }
  );

  const { latest: payload, parentView } = JSON.parse(rawJson);
  const topIds = payload.conversations.map((c) => c.cascadeId).sort();
  assert.deepEqual(
    topIds,
    [mainCid, forkCid].sort(),
    '/fork conversation must appear as a top-level root conversation while side question stays nested'
  );
  const parentAgents = parentView.activeConversation?.agents || [];
  assert.equal(
    parentAgents.some((a) => a.cascadeId === forkCid),
    false,
    '/fork conversation must not be nested under its fork parent'
  );
  assert.equal(
    parentAgents.some((a) => a.cascadeId === sideCid && a.isSideQuestion),
    true,
    'side question with forkParentConversationId must remain nested under its parent'
  );
  assert.equal(
    payload.activeConversation?.cascadeId,
    forkCid,
    'auto-latest selection must pick the more recently active /fork conversation'
  );
  const topConvIds = (payload.consumption?.topConversations || []).map((c) => c.cascadeId).sort();
  assert.deepEqual(
    topConvIds,
    [mainCid, forkCid].sort(),
    'topConversations must attribute /fork usage to forkCid independently rather than folding it under mainCid'
  );
});

test('signature-matched poisoned SQLite ledger entry for standalone /fork self-heals in place and stays root after archiving', async (t) => {
  const sqliteMod =
    typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null;
  if (!sqliteMod?.DatabaseSync) {
    t.skip('node:sqlite DatabaseSync unavailable');
    return;
  }
  const { DatabaseSync } = sqliteMod;
  const { CACHE_SCHEMA_VERSION } = await import('../backend/storage/cache/local-store.mjs');
  const { createTrajectorySqliteLedger } = await import('../backend/storage/ledger/store.mjs');
  const { readLocalSummarySnapshot } = await import('../backend/storage/sqlite/native-summary.mjs');

  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-fork-self-heal-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }));

  const mainCid = '11111111-1111-4111-8111-111111111111';
  const forkCid = '22222222-2222-4222-8222-222222222222';
  const baseSec = Math.floor(Date.parse('2026-12-07T09:00:00Z') / 1000);

  const agDir = join(tempRoot, 'antigravity');
  const convDir = join(agDir, 'conversations');
  mkdirSync(convDir, { recursive: true });

  createForkTestSummaryDb(agDir, [
    {
      cid: mainCid,
      title: 'Original Session',
      stepCount: 2,
      lastModifiedTime: '2026-12-07T09:10:00Z',
      rawSummary: encodeSummaryBlob({
        title: 'Original Session',
        stepCount: 2,
        lastModSec: baseSec + 600,
        trajectoryType: 4,
      }),
    },
    {
      cid: forkCid,
      title: 'Idle Forked Session',
      stepCount: 4,
      lastModifiedTime: '2026-12-07T09:20:00Z',
      rawSummary: encodeSummaryBlob({
        title: 'Idle Forked Session',
        stepCount: 4,
        lastModSec: baseSec + 1200,
        trajectoryType: 4,
        forkParentId: mainCid,
      }),
    },
  ]);

  writeSimpleForkConvDb(convDir, mainCid, 4, 'Original prompt', baseSec + 10, mainCid, 1000);
  // Disk DB has distinct prompt & token count (1000) vs seeded ledger (5000) so we prove toFetch skipped re-reading it
  writeSimpleForkConvDb(convDir, forkCid, 4, 'Disk prompt should not be re-read', baseSec + 1100, forkCid, 1000);

  const summarySnap = readLocalSummarySnapshot([agDir], { forceRefresh: true });
  const forkSummary = summarySnap.byId.get(forkCid);
  assert.ok(forkSummary, 'summary snapshot must read forkCid');
  const forkWalSig = computeSqliteWalSig(join(convDir, `${forkCid}.db`)).sig;
  assert.ok(forkWalSig, 'forkCid sqlite wal sig must be computed');
  const matchingForkSig = `${CACHE_SCHEMA_VERSION}:sqlite:${forkSummary.stepCount}:${forkSummary.lastModifiedTime}:${forkWalSig}`;

  const sidecarDataDir = join(tempRoot, 'sidecar-data');
  mkdirSync(sidecarDataDir, { recursive: true });
  const ledgerPath = join(sidecarDataDir, 'trajectory_store.sqlite');

  const seededStepMs = Date.parse('2026-12-07T09:19:00.000Z');
  const seededLedger = createTrajectorySqliteLedger({ sqliteFilePath: ledgerPath });
  seededLedger.openAndHydrateInitial();
  seededLedger.flushDeltaBatch({
    upserts: [
      {
        cascadeId: forkCid,
        entry: {
          signature: matchingForkSig,
          accountName: 'dev@example.com',
          title: 'Idle Forked Session',
          lastModifiedMs: forkSummary.lastModifiedMs,
          rawStepCount: forkSummary.stepCount,
          wasRunning: false,
          contextLimitTelemetry: true,
          speedClearedTelemetry: true,
          turnRailTelemetry: true,
          wakeupTurnTelemetry: true,
          contextGroupsTelemetry: 3,
          anomalyTelemetry: 2,
          imageGenTelemetry: 1,
          contextDetailsTelemetry: 1,
          subagentRefs: [],
          // Poisoned pre-fix subagent/parent metadata with a matching live signature
          isSubagent: true,
          parentConversationId: mainCid,
          parentCascadeId: mainCid,
          rootConversationId: mainCid,
          steps: [
            {
              stepIndex: 1,
              turnIndex: 1,
              turnPrompt: 'Persisted ledger fork detail',
              createdAtMs: seededStepMs,
              isCompactionStep: false,
              isComplete: true,
              speedSampleEligible: true,
              hasVisibleText: true,
              hasToolCalls: false,
              modelKey: 'gemini-4-carbon-high',
              responseModel: 'gemini-4-carbon-high',
              apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
              modelDisplayName: 'Gemini 4 Carbon (High)',
              modelSource: 'response_model',
              inputTokens: 5000,
              cacheReadTokens: 0,
              outputTokens: 600,
              thinkingTokens: 0,
              responseTokens: 600,
              reportedContextLimitTokens: 256_000,
              contextBreakdown: {
                totalTokens: 5000,
                userInputTokens: 5000,
                toolResultsTokens: 0,
              },
            },
          ],
        },
      },
    ],
  });

  const mockLsServer = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const method = req.url.split('/').pop();
      res.setHeader('Content-Type', 'application/json');
      if (method === 'GetUserStatus') {
        res.end(JSON.stringify({ userStatus: { email: 'dev@example.com' } }));
        return;
      }
      res.end(JSON.stringify({}));
    });
  });
  await new Promise((resolve) => mockLsServer.listen(0, '127.0.0.1', resolve));
  t.after(() => mockLsServer.close());
  const { port: lsPort } = mockLsServer.address();

  const builderUrl = new URL('../backend/telemetry/service.mjs', import.meta.url).href;
  const runTelemetryPoll = async (reqCid = null) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { buildTelemetryPayload } = await import(${JSON.stringify(builderUrl)});
         const res = await buildTelemetryPayload(${JSON.stringify(reqCid)}, false, { range: 'all' });
         process.stdout.write(JSON.stringify(res));`,
      ],
      {
        env: {
          ...process.env,
          ANTIGRAVITY_GEMINI_DIR: tempRoot,
          ANTIGRAVITY_APP_DATA_DIR: '',
          USAGE_MONITOR_APP_DATA_DIR: '',
          ANTIGRAVITY_EXECUTABLE_DATA_DIR: '',
          USAGE_MONITOR_DATA_DIR: sidecarDataDir,
          ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`,
          ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
        },
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      }
    );
    return JSON.parse(stdout);
  };

  // Poll 1: signature matches live disk file so toFetch skips forkCid, yet cache self-heals immediately
  const poll1 = await runTelemetryPoll(null);
  assert.deepEqual(
    poll1.conversations.map((c) => c.cascadeId).sort(),
    [mainCid, forkCid].sort(),
    'signature-matched poisoned /fork entry must immediately appear as a top-level root conversation'
  );
  assert.equal(poll1.activeConversation?.cascadeId, forkCid);
  assert.equal(
    poll1.activeConversation?.inputTokens,
    5000,
    'self-healing must preserve persisted steps/usage in place without needlessly re-scanning SQLite trajectory'
  );
  assert.equal(
    poll1.activeConversation?.recentSteps?.[0]?.turnPrompt,
    'Persisted ledger fork detail',
    'self-healing cold metadata flush must preserve persisted step detail_json intact'
  );
  const topConv1ById = new Map((poll1.consumption?.topConversations || []).map((c) => [c.cascadeId, c]));
  assert.equal(topConv1ById.has(mainCid), true, 'mainCid must remain in topConversations');
  assert.equal(topConv1ById.has(forkCid), true, 'forkCid must appear independently in topConversations (not folded under mainCid)');
  assert.equal(topConv1ById.get(forkCid)?.inputTokens, 5000);

  // Directly inspect trajectory_store.sqlite on disk to verify healed metadata and intact detail_json
  const inspectLedger = () => {
    const db = new DatabaseSync(ledgerPath, { readOnly: true });
    try {
      const convRow = db
        .prepare('SELECT is_archived, meta_json FROM conversations WHERE lower_id = ?')
        .get(forkCid);
      const stepRow = db
        .prepare('SELECT detail_json FROM steps WHERE cascade_id = ? AND pos = 0')
        .get(forkCid);
      return {
        isArchived: Number(convRow?.is_archived || 0),
        meta: convRow?.meta_json ? JSON.parse(convRow.meta_json) : null,
        detail: stepRow?.detail_json ? JSON.parse(stepRow.detail_json) : null,
      };
    } finally {
      db.close();
    }
  };

  const persistedAfterPoll1 = inspectLedger();
  assert.ok(persistedAfterPoll1.meta, 'forkCid row must exist in trajectory_store.sqlite');
  assert.equal(Boolean(persistedAfterPoll1.meta.isSubagent), false, 'persisted isSubagent must be cleared');
  assert.equal(persistedAfterPoll1.meta.parentConversationId, undefined, 'persisted parentConversationId must be cleared');
  assert.equal(persistedAfterPoll1.meta.parentCascadeId, undefined, 'persisted parentCascadeId must be cleared');
  assert.equal(persistedAfterPoll1.meta.rootConversationId, undefined, 'persisted rootConversationId must be cleared');
  assert.equal(persistedAfterPoll1.meta._stepFlags?.hasMissingStepFields, false, 'cold metadata flush must preserve _stepFlags');
  assert.equal(persistedAfterPoll1.detail?.turnPrompt, 'Persisted ledger fork detail', 'cold metadata flush must not clobber step detail_json');

  // Remove conversation_summaries.db and forkCid.db so localSum is completely gone and forkCid becomes archived
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(join(agDir, `conversation_summaries.db${suffix}`), { force: true });
    rmSync(join(convDir, `${forkCid}.db${suffix}`), { force: true });
  }

  // Poll 2 in a fresh process: forkCid must archive cleanly and NEVER regress back into a subagent of mainCid
  const poll2 = await runTelemetryPoll(mainCid);
  assert.equal(
    (poll2.activeConversation?.agents || []).some((a) => a.cascadeId === forkCid),
    false,
    'archived /fork conversation must not regress into a subagent of mainCid after summaries are deleted'
  );
  const topConv2ById = new Map((poll2.consumption?.topConversations || []).map((c) => [c.cascadeId, c]));
  assert.equal(
    topConv2ById.has(forkCid),
    true,
    'archived /fork conversation must stay an independent root in topConversations'
  );
  assert.equal(topConv2ById.get(forkCid)?.inputTokens, 5000);

  const persistedAfterPoll2 = inspectLedger();
  assert.equal(persistedAfterPoll2.isArchived, 1, 'deleted /fork conversation should be archived in ledger');
  assert.equal(Boolean(persistedAfterPoll2.meta?.isSubagent), false);
  assert.equal(persistedAfterPoll2.meta?.parentConversationId, undefined);
  assert.equal(persistedAfterPoll2.meta?.rootConversationId, undefined);
});

test('Local side question without conversation_summaries row detects SQLite running state, ignores cloned running parent steps, and drops cleanly on completion', async (t) => {
  const sqliteMod =
    typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null;
  if (!sqliteMod?.DatabaseSync) {
    t.skip('node:sqlite DatabaseSync unavailable');
    return;
  }
  const { DatabaseSync } = sqliteMod;
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-sq-live-running-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }));

  const agDir = join(tempRoot, 'antigravity');
  const convDir = join(agDir, 'conversations');
  const sidecarDataDir = join(tempRoot, 'sidecar-data');
  mkdirSync(convDir, { recursive: true });
  mkdirSync(sidecarDataDir, { recursive: true });

  const mainCid = '10101010-1111-4111-8111-111111111111';
  const sqCid = '20202020-2222-4222-8222-222222222222';
  const nowSec = Math.floor(Date.now() / 1000);
  const nowIso = new Date(nowSec * 1000).toISOString();

  // 1. Create conversation_summaries.db with ONLY mainCid (IDLE) + sideQuestion annotation + conversation_parents link
  const sumDb = new DatabaseSync(join(agDir, 'conversation_summaries.db'));
  sumDb.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      status TEXT,
      parent_conversation_id TEXT,
      agent_name TEXT,
      not_fully_idle INTEGER,
      killed INTEGER,
      step_count INTEGER,
      last_modified_time TEXT,
      workspace_uris TEXT,
      raw_summary BLOB,
      app_data_dir TEXT
    );
    CREATE TABLE conversation_parents (
      conversation_id TEXT PRIMARY KEY,
      parent_id TEXT
    );
  `);
  const mainSummaryBlob = encodeSummaryBlob({
    title: 'Main Idle Session',
    stepCount: 2,
    lastModSec: nowSec - 60,
    statusInt: 1,
    sideQuestionIds: [sqCid],
    sideQuestionTitles: { [sqCid]: 'Number 1 Meaning' },
  });
  sumDb
    .prepare(
      `INSERT INTO conversation_summaries VALUES (?, ?, 'CASCADE_RUN_STATUS_IDLE', '', '', 0, 0, 2, ?, '["file:///repo"]', ?, 'antigravity')`
    )
    .run(mainCid, 'Main Idle Session', nowIso, mainSummaryBlob);
  sumDb.prepare(`INSERT INTO conversation_parents VALUES (?, ?)`).run(sqCid, mainCid);
  sumDb.close();

  const createTrajectoryDb = (filePath, { cid, trajectoryType, steps, gens = [] }) => {
    const db = new DatabaseSync(filePath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB, task_details BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    `);
    db.prepare(`INSERT INTO trajectory_meta VALUES (?, ?, ?, 1)`).run(cid, cid, trajectoryType);
    const insStep = db.prepare(`INSERT INTO steps VALUES (?, ?, ?, ?, ?, NULL)`);
    for (const s of steps) {
      insStep.run(s.idx, s.stepType, s.status, s.meta, s.payload || null);
    }
    const insGen = db.prepare(`INSERT INTO gen_metadata VALUES (?, ?)`);
    for (const g of gens) {
      insGen.run(g.idx, g.data);
    }
    db.close();
  };

  createTrajectoryDb(join(convDir, `${mainCid}.db`), {
    cid: mainCid,
    trajectoryType: 4,
    steps: [
      {
        idx: 0,
        stepType: 14,
        status: 3,
        meta: encodeStepMeta({ createdSec: nowSec - 90, stepIndex: 0, originCascadeId: mainCid }),
        payload: encodeUserInputPayload('Main prompt'),
      },
      {
        idx: 1,
        stepType: 15,
        status: 3,
        meta: encodeStepMeta({
          createdSec: nowSec - 88,
          finishedSec: nowSec - 85,
          stepIndex: 1,
          originCascadeId: mainCid,
          modelEnumInt: 535,
          inputTokens: 1200,
          outputTokens: 200,
        }),
        payload: encodePlannerResponsePayload('Main answer'),
      },
    ],
    gens: [
      {
        idx: 0,
        data: encodeGenMeta({
          stepIndex: 1,
          cascadeId: mainCid,
          responseModel: 'gemini-4-neon',
          modelDisplayName: 'Gemini Neon',
        }),
      },
    ],
  });

  const sqDbPath = join(convDir, `${sqCid}.db`);
  // Phase A: Cloned parent step in status=RUNNING (2) with NO own steps -> must be 'idle'
  createTrajectoryDb(sqDbPath, {
    cid: sqCid,
    trajectoryType: 22,
    steps: [
      {
        idx: 0,
        stepType: 15,
        status: 2,
        meta: encodeStepMeta({ createdSec: nowSec - 10, stepIndex: 0, originCascadeId: mainCid }),
        payload: encodePlannerResponsePayload('Cloned running parent step'),
      },
    ],
  });
  assert.equal(
    readLocalSqliteSideQuestionRunningState(sqDbPath, { cascadeId: sqCid }).state,
    'idle',
    'cloned parent step in RUNNING status must never mark side question running'
  );

  // Phase B: Own USER_INPUT (DONE) written -> pending_user_input -> full telemetry poll surfaces runningConversations
  const sqDb1 = new DatabaseSync(sqDbPath);
  sqDb1
    .prepare(`INSERT INTO steps VALUES (1, 14, 3, ?, ?, NULL)`)
    .run(
      encodeStepMeta({ createdSec: nowSec - 1, stepIndex: 1, originCascadeId: sqCid }),
      encodeUserInputPayload('1')
    );
  sqDb1.close();
  assert.equal(
    readLocalSqliteSideQuestionRunningState(sqDbPath, { cascadeId: sqCid }).state,
    'pending_user_input'
  );

  const builderUrl = new URL('../backend/telemetry/service.mjs', import.meta.url).href;
  const runTelemetryPoll = async () => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { buildTelemetryPayload } = await import(${JSON.stringify(builderUrl)});
         const res = await buildTelemetryPayload(${JSON.stringify(mainCid)}, false, { range: 'all' });
         process.stdout.write(JSON.stringify(res));`,
      ],
      {
        env: {
          ...process.env,
          ANTIGRAVITY_GEMINI_DIR: tempRoot,
          ANTIGRAVITY_APP_DATA_DIR: '',
          USAGE_MONITOR_APP_DATA_DIR: '',
          ANTIGRAVITY_EXECUTABLE_DATA_DIR: '',
          USAGE_MONITOR_DATA_DIR: sidecarDataDir,
          ANTIGRAVITY_LS_ADDRESS: 'test.invalid',
        },
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      }
    );
    return JSON.parse(stdout);
  };

  const pollPending = await runTelemetryPoll();
  assert.equal(pollPending.runningConversations.length, 1);
  assert.equal(pollPending.runningConversations[0].cascadeId, mainCid);
  assert.equal(pollPending.runningConversations[0].isMainRunning, false);
  assert.equal(pollPending.runningConversations[0].runningSubagentCount, 1);
  assert.equal(pollPending.runningConversations[0].runningSideQuestionCount, 1);
  assert.equal(
    pollPending.runningConversations[0].mainActivity?.actionKey,
    'running_side_question'
  );
  assert.equal(pollPending.runningConversations[0].subagents?.[0]?.isRunning, true);
  assert.equal(pollPending.runningConversations[0].subagents?.[0]?.isSideQuestion, true);

  // Phase C: Own PLANNER_RESPONSE in GENERATING (8) -> active
  const sqDb2 = new DatabaseSync(sqDbPath);
  sqDb2
    .prepare(`INSERT INTO steps VALUES (2, 15, 8, ?, ?, NULL)`)
    .run(
      encodeStepMeta({ createdSec: nowSec, stepIndex: 2, originCascadeId: sqCid }),
      encodePlannerResponsePayload('')
    );
  sqDb2.close();
  assert.equal(readLocalSqliteSideQuestionRunningState(sqDbPath, { cascadeId: sqCid }).state, 'active');

  const pollGenerating = await runTelemetryPoll();
  assert.equal(pollGenerating.runningConversations.length, 1);
  assert.equal(pollGenerating.runningConversations[0].runningSideQuestionCount, 1);
  assert.equal(
    pollGenerating.runningConversations[0].subagents?.[0]?.liveActivity?.actionKey,
    'waiting_response'
  );

  // Phase D: Own PLANNER_RESPONSE finishes (DONE=3) -> idle, runningConversations empties, billable step recorded
  const sqDb3 = new DatabaseSync(sqDbPath);
  sqDb3
    .prepare(`UPDATE steps SET status = 3, metadata = ?, step_payload = ? WHERE idx = 2`)
    .run(
      encodeStepMeta({
        createdSec: nowSec,
        finishedSec: nowSec + 2,
        stepIndex: 2,
        originCascadeId: sqCid,
        modelEnumInt: 535,
        inputTokens: 900,
        outputTokens: 120,
      }),
      encodePlannerResponsePayload('Done answer')
    );
  sqDb3
    .prepare(`INSERT INTO gen_metadata VALUES (0, ?)`)
    .run(
      encodeGenMeta({
        stepIndex: 2,
        cascadeId: sqCid,
        responseModel: 'gemini-4-neon',
        modelDisplayName: 'Gemini Neon',
      })
    );
  sqDb3.close();
  assert.equal(readLocalSqliteSideQuestionRunningState(sqDbPath, { cascadeId: sqCid }).state, 'idle');

  const pollDone = await runTelemetryPoll();
  assert.equal(pollDone.runningConversations.length, 0);
  const sideAgent = (pollDone.activeConversation?.agents || []).find((a) => a.isSideQuestion);
  assert.ok(sideAgent, 'completed side question must remain attached to parent family');
  assert.equal(sideAgent.stepCount, 1);
  assert.equal(sideAgent.inputTokens, 900);
});

test('probeLocalRunningLiveTailSteps handles rapid bursts, small-session growth, undo shrink, cloud skips, and bounded unsupported endpoint eviction without false poisoning', async () => {
  clearLocalLiveTailState();
  const baseMs = Date.parse('2026-12-26T10:00:00.000Z');
  const ep = { baseUrl: 'http://127.0.0.1:43101', addr: '127.0.0.1:43101' };

  // 1. Small running session (baseStepCount=12, stepOffset=8) advancing rapidly by 12 steps WITHOUT explicit indices
  //    must NOT be dropped or cooled down as an offset violation
  const smallConv = {
    cascadeId: 'small-growth-1',
    status: 'CASCADE_RUN_STATUS_RUNNING',
    rawStepCount: 12,
    inSummaries: true,
    appSource: 'desktop',
  };
  let smallCalls = 0;
  const smallBurst = Array.from({ length: 12 }, (_, i) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: i === 11 ? 'CORTEX_STEP_STATUS_GENERATING' : 'CORTEX_STEP_STATUS_DONE',
    metadata: { createdAt: '2026-12-26T10:00:00.000Z' },
  }));
  const smallRes1 = await probeLocalRunningLiveTailSteps({
    rawConversations: [smallConv],
    lsEndpoint: ep,
    nowMs: baseMs,
    callLsRpcFn: async () => {
      smallCalls += 1;
      return { steps: smallBurst };
    },
  });
  assert.equal(smallRes1.get('small-growth-1')?.length, 12, 'small session growth without explicit stepIndex must be accepted');
  assert.equal(smallRes1.get('small-growth-1')?.[0]?.stepIndex, 8);
  assert.equal(smallRes1.get('small-growth-1')?.[11]?.stepIndex, 19);
  const smallRes2 = await probeLocalRunningLiveTailSteps({
    rawConversations: [smallConv],
    lsEndpoint: ep,
    nowMs: baseMs + 1000,
    callLsRpcFn: async () => {
      smallCalls += 1;
      return { steps: smallBurst };
    },
  });
  assert.equal(smallCalls, 2, 'small session must not enter 30s cooldown');
  assert.equal(smallRes2.get('small-growth-1')?.length, 12);

  // 2. Rapid parallel tool burst (>64 steps) WITHOUT explicit indices skips & short-cools ONLY that conversation,
  //    never permanently disabling the endpoint for sibling conversations
  const burstConv = {
    cascadeId: 'burst-conv-1',
    status: 'CASCADE_RUN_STATUS_RUNNING',
    rawStepCount: 40,
    inSummaries: true,
    appSource: 'desktop',
  };
  const siblingConv = {
    cascadeId: 'healthy-sibling-1',
    status: 'CASCADE_RUN_STATUS_RUNNING',
    rawStepCount: 40,
    inSummaries: true,
    appSource: 'desktop',
  };
  const oversizedUnindexed = Array.from({ length: 70 }, () => ({
    type: 'CORTEX_STEP_TYPE_GENERIC',
    status: 'CORTEX_STEP_STATUS_DONE',
  }));
  const burstRes = await probeLocalRunningLiveTailSteps({
    rawConversations: [burstConv],
    lsEndpoint: ep,
    nowMs: baseMs,
    callLsRpcFn: async () => ({ steps: oversizedUnindexed }),
  });
  assert.equal(burstRes.size, 0, 'oversized unindexed burst skips without emitting guessed indices');
  let siblingCalls = 0;
  let burstRetryCalls = 0;
  await probeLocalRunningLiveTailSteps({
    rawConversations: [burstConv, siblingConv],
    lsEndpoint: ep,
    nowMs: baseMs + 2_000,
    callLsRpcFn: async (_m, body) => {
      if (body.cascadeId === 'healthy-sibling-1') siblingCalls += 1;
      if (body.cascadeId === 'burst-conv-1') burstRetryCalls += 1;
      return { steps: [] };
    },
  });
  assert.equal(siblingCalls, 1, 'oversized burst must NOT poison endpoint for sibling sessions');
  assert.equal(burstRetryCalls, 0, 'burst session stays on short cooldown at +2s');
  await probeLocalRunningLiveTailSteps({
    rawConversations: [burstConv],
    lsEndpoint: ep,
    nowMs: baseMs + 7_000,
    callLsRpcFn: async () => {
      burstRetryCalls += 1;
      return { steps: [] };
    },
  });
  assert.equal(burstRetryCalls, 1, 'burst session recovers after short cooldown (<30s)');

  // 3. Per-conversation Undo/Revert step shrink (explicit idx < stepOffset - 1 with length < baseStepCount)
  //    must NOT poison the endpoint
  const revertConv = {
    cascadeId: 'revert-conv-1',
    status: 'CASCADE_RUN_STATUS_RUNNING',
    rawStepCount: 50,
    inSummaries: true,
    appSource: 'desktop',
  };
  const revertedSteps = Array.from({ length: 10 }, (_, idx) => ({
    type: 'CORTEX_STEP_TYPE_GENERIC',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: { sourceTrajectoryStepInfo: { cascadeId: 'revert-conv-1', stepIndex: idx } },
  }));
  const revertRes = await probeLocalRunningLiveTailSteps({
    rawConversations: [revertConv],
    lsEndpoint: ep,
    nowMs: baseMs + 10_000,
    callLsRpcFn: async () => ({ steps: revertedSteps }),
  });
  assert.equal(revertRes.size, 0);
  await probeLocalRunningLiveTailSteps({
    rawConversations: [siblingConv],
    lsEndpoint: ep,
    nowMs: baseMs + 11_000,
    callLsRpcFn: async () => {
      siblingCalls += 1;
      return { steps: [] };
    },
  });
  assert.equal(siblingCalls, 2, 'undo/revert shrink must NOT poison endpoint');

  // 4. Cloud conversations (conv.isCloud or conv.appSource === 'cloud') are always skipped
  const probedCloudCheck = [];
  await probeLocalRunningLiveTailSteps({
    rawConversations: [
      { cascadeId: 'cloud-flag-1', status: 'CASCADE_RUN_STATUS_RUNNING', isCloud: true, rawStepCount: 10, inSummaries: true },
      { cascadeId: 'cloud-source-1', status: 'CASCADE_RUN_STATUS_RUNNING', appSource: 'cloud', rawStepCount: 10, inSummaries: true },
      { cascadeId: 'local-desktop-1', status: 'CASCADE_RUN_STATUS_RUNNING', appSource: 'desktop', rawStepCount: 10, inSummaries: true },
    ],
    lsEndpoint: ep,
    nowMs: baseMs + 12_000,
    callLsRpcFn: async (_m, body) => {
      probedCloudCheck.push(body.cascadeId);
      return { steps: [] };
    },
  });
  assert.deepEqual(probedCloudCheck, ['local-desktop-1'], 'running cloud conversations must be skipped');

  // 5. Unsupported endpoint circuit-breaker Set is bounded to 32 entries with FIFO eviction
  clearLocalLiveTailState();
  const makeIgnoredSteps = () =>
    Array.from({ length: 20 }, (_, idx) => ({
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { sourceTrajectoryStepInfo: { cascadeId: 'ep-test-conv', stepIndex: idx } },
    }));
  const epConv = [{ cascadeId: 'ep-test-conv', status: 'CASCADE_RUN_STATUS_RUNNING', rawStepCount: 20, inSummaries: true }];
  for (let i = 0; i < 33; i += 1) {
    await probeLocalRunningLiveTailSteps({
      rawConversations: epConv,
      lsEndpoint: { baseUrl: `http://127.0.0.1:${45000 + i}`, addr: `127.0.0.1:${45000 + i}` },
      nowMs: baseMs + i,
      callLsRpcFn: async () => ({ steps: makeIgnoredSteps() }),
    });
  }
  let evictedEndpointProbed = 0;
  let recentEndpointProbed = 0;
  await probeLocalRunningLiveTailSteps({
    rawConversations: epConv,
    lsEndpoint: { baseUrl: 'http://127.0.0.1:45000', addr: '127.0.0.1:45000' },
    nowMs: baseMs + 100,
    callLsRpcFn: async () => {
      evictedEndpointProbed += 1;
      return { steps: [] };
    },
  });
  await probeLocalRunningLiveTailSteps({
    rawConversations: epConv,
    lsEndpoint: { baseUrl: 'http://127.0.0.1:45032', addr: '127.0.0.1:45032' },
    nowMs: baseMs + 101,
    callLsRpcFn: async () => {
      recentEndpointProbed += 1;
      return { steps: [] };
    },
  });
  assert.equal(evictedEndpointProbed, 1, 'oldest unsupported endpoint #0 must be FIFO-evicted once set exceeds 32');
  assert.equal(recentEndpointProbed, 0, 'most recent unsupported endpoint #32 remains blocked');
  clearLocalLiveTailState();
});

test('local VS Code lsEndpoint is forwarded to rpcInvoker 4th arg and enumerateAndSyncConversations probes the VS Code LS server', async (t) => {
  clearLocalLiveTailState();
  const vsEndpoint = {
    id: 'remote:vscode-local-http-49123',
    isRemote: true,
    isLocalVsCode: true,
    origin: 'http://127.0.0.1:49123',
    baseUrl: 'http://127.0.0.1:49123',
    csrfToken: 'vsc-csrf',
  };
  let forwardedEndpoint = undefined;
  await probeLocalRunningLiveTailSteps({
    rawConversations: [
      { cascadeId: 'vsc-live-1', status: 'CASCADE_RUN_STATUS_RUNNING', rawStepCount: 8, inSummaries: true },
    ],
    lsEndpoint: vsEndpoint,
    callLsRpcFn: async (_method, _body, _timeoutMs, epArg) => {
      forwardedEndpoint = epArg;
      return { steps: [] };
    },
  });
  assert.strictEqual(forwardedEndpoint, vsEndpoint, 'probeLocalRunningLiveTailSteps must pass lsEndpoint as 4th arg to rpcInvoker');

  // End-to-end check: enumerateAndSyncConversations with local VS Code endpoint probes VS Code LS HTTP server even when Desktop LS is test.invalid
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-vscode-live-tail-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }));
  const vscCid = '99999999-1111-4111-8111-111111111111';
  const rpcHits = [];
  const vscServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const method = req.url.split('/').pop();
      const body = raw ? JSON.parse(raw) : {};
      rpcHits.push({ method, body, csrf: req.headers['x-codeium-csrf-token'] });
      res.setHeader('Content-Type', 'application/json');
      if (method === 'GetCascadeTrajectorySteps') {
        res.end(
          JSON.stringify({
            steps: [
              {
                type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
                status: 'CORTEX_STEP_STATUS_GENERATING',
                metadata: {
                  createdAt: new Date().toISOString(),
                  sourceTrajectoryStepInfo: { cascadeId: vscCid, stepIndex: 1 },
                },
                plannerResponse: { thinking: 'Streaming from VS Code local LS' },
              },
            ],
          })
        );
        return;
      }
      if (method === 'GetCascadeTrajectory') {
        res.end(
          JSON.stringify({
            numTotalSteps: 1,
            trajectory: {
              steps: [
                {
                  type: 'CORTEX_STEP_TYPE_USER_INPUT',
                  status: 'CORTEX_STEP_STATUS_DONE',
                  metadata: {
                    createdAt: new Date().toISOString(),
                    sourceTrajectoryStepInfo: { cascadeId: vscCid, stepIndex: 0 },
                  },
                },
              ],
            },
          })
        );
        return;
      }
      res.end(JSON.stringify({}));
    });
  });
  await new Promise((resolve) => vscServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => vscServer.close(resolve)));
  const vscPort = vscServer.address().port;

  const scannerUrl = new URL('../backend/scanner/scan-conversations.mjs', import.meta.url).href;
  const endpointsUrl = new URL('../backend/upstream/endpoints.mjs', import.meta.url).href;
  const script = `
    import { enumerateAndSyncConversations } from ${JSON.stringify(scannerUrl)};
    import { registerRemoteEndpoint } from ${JSON.stringify(endpointsUrl)};
    const ep = registerRemoteEndpoint({
      id: 'remote:vscode-local-http-${vscPort}',
      origin: 'http://127.0.0.1:${vscPort}',
      baseUrl: 'http://127.0.0.1:${vscPort}',
      csrfToken: 'vsc-token-e2e',
      label: 'VS Code',
      isLocalVsCode: true,
      tier1Verified: true,
      tier1Only: true,
    });
    const out = await enumerateAndSyncConversations({
      summariesObj: {
        ${JSON.stringify(vscCid)}: {
          summary: 'VS Code Live Task',
          status: 'CASCADE_RUN_STATUS_RUNNING',
          stepCount: 1,
          lastModifiedTime: new Date().toISOString(),
        },
      },
      summariesAvailable: true,
      requestedConvId: ${JSON.stringify(vscCid)},
      endpoint: ep,
    });
    process.stdout.write(JSON.stringify(out.conversations[0]?.liveActivity || null));
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
    env: {
      ...process.env,
      ANTIGRAVITY_GEMINI_DIR: tempRoot,
      ANTIGRAVITY_APP_DATA_DIR: '',
      USAGE_MONITOR_APP_DATA_DIR: '',
      ANTIGRAVITY_EXECUTABLE_DATA_DIR: '',
      USAGE_MONITOR_DATA_DIR: join(tempRoot, 'sidecar-data'),
      ANTIGRAVITY_LS_ADDRESS: 'test.invalid',
      ANTIGRAVITY_CSRF_TOKEN: 'desktop-unused',
    },
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });
  const liveActivity = JSON.parse(stdout);
  assert.equal(liveActivity?.actionKey, 'thinking');
  assert.equal(liveActivity?.detail, 'Streaming from VS Code local LS');
  const tailHit = rpcHits.find((h) => h.method === 'GetCascadeTrajectorySteps');
  assert.ok(tailHit, 'local VS Code endpoint must call GetCascadeTrajectorySteps on its own LS server');
  assert.equal(tailHit.body.cascadeId, vscCid);
  assert.equal(tailHit.csrf, 'vsc-token-e2e');
});

test('side-question grace alignment prevents 16s slow-TTFT flicker, demotes canceled SQLite-inferred sessions before 90s, and marks cacheDirty on wasRunning clear', async () => {
  clearLocalLiveTailState();
  const baseMs = Date.parse('2026-12-26T12:00:00.000Z');
  const lsEndpoint = { baseUrl: 'http://127.0.0.1:43200', addr: '127.0.0.1:43200' };
  const mainId = 'aaaa1111-1111-4111-8111-111111111111';
  const sqId = 'bbbb2222-2222-4222-8222-222222222222';
  const mainConv = {
    cascadeId: mainId,
    title: 'Main',
    status: 'IDLE',
    rawStepCount: 10,
    stepCount: 5,
    lastModifiedMs: baseMs - 60_000,
    inSummaries: true,
  };

  const makeArgs = ({ sqConv, entries, cacheWriteState, persistCalls, localSummaryByLower = new Map(), steps }) => ({
    rawConversations: [mainConv, sqConv],
    getEntry: (id) => entries.get(id) || null,
    setEntry: (id, val) => entries.set(id, val),
    isRemote: false,
    buildConvSig: () => 'sig-sq-align',
    activeLiveActivityMemo: new Map(),
    canonicalIdByLower: new Map([[mainId, mainId], [sqId, sqId]]),
    diskScan: { brainCascadeIdsByDir: new Map() },
    sliceYielder: { maybeYield: () => null },
    snapshotDeferredCascadeIds: () => [],
    cacheWriteState,
    persistCacheIfNeeded: (opts) => persistCalls.push(opts),
    byId: new Map([[mainId, mainConv], [sqId, sqConv]]),
    deferredCidSet: new Set(),
    endpoint: null,
    getHydratedEntry: () => null,
    getPollSwarmManifest: () => null,
    localSummaryByLower,
    reqLower: mainId,
    requestedConvId: mainId,
    hiddenArchivedIds: new Set(),
    nowMs: baseMs,
    lsEndpoint,
    callLsRpcFn: async () => ({ steps }),
  });

  // 1. Slow-TTFT reasoning model at 25s (>15s old, <=45s grace): RPC-promoted side question does NOT flicker IDLE
  const sqSlowTtft = {
    cascadeId: sqId,
    title: 'Slow Reasoning Side Q',
    status: 'IDLE',
    isSubagent: true,
    isSideQuestion: true,
    parentConversationId: mainId,
    rootConversationId: mainId,
    rawStepCount: 5,
    stepCount: 1,
    lastModifiedMs: baseMs - 25_000,
    inSummaries: false,
  };
  const entries1 = new Map([[sqId, { rawStepCount: 5, steps: [], isSideQuestion: true }]]);
  await finalizeScannerConversations(
    makeArgs({
      sqConv: sqSlowTtft,
      entries: entries1,
      cacheWriteState: { cacheDirty: false },
      persistCalls: [],
      steps: [
        {
          type: 'CORTEX_STEP_TYPE_USER_INPUT',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: {
            createdAt: new Date(baseMs - 25_000).toISOString(),
            sourceTrajectoryStepInfo: { cascadeId: sqId, stepIndex: 5 },
          },
        },
      ],
    })
  );
  assert.equal(sqSlowTtft.status, 'CASCADE_RUN_STATUS_RUNNING', '25s slow-TTFT side question must not flicker IDLE at 16s');
  assert.equal(isRpcPromotedSideQuestion(sqId, baseMs), true, 'rpcPromotedSideQuestionMap stays consistent while pending');

  // 2. Canceled SQLite-inferred side question aged past live-tail grace (50s, well before 90s) with no generating step
  //    demotes cleanly, suppresses stale SQLite signature, clears wasRunning, and persists cacheDirty
  const sqCanceledAged = {
    ...sqSlowTtft,
    dbPath: '/fake/sq-canceled.db',
    diskFileSig: '1700010:200|1700010:64',
    status: 'CASCADE_RUN_STATUS_RUNNING',
    sideQuestionInferredRunning: true,
    sideQuestionInferredStepIdx: 5,
    liveActivity: { phase: 'thinking', actionKey: 'thinking', signature: 'stale-1' },
  };
  const entries2 = new Map([[sqId, { rawStepCount: 6, steps: [], isSideQuestion: true, wasRunning: true }]]);
  const cacheWriteState2 = { cacheDirty: false };
  const persistCalls2 = [];
  await finalizeScannerConversations(
    makeArgs({
      sqConv: sqCanceledAged,
      entries: entries2,
      cacheWriteState: cacheWriteState2,
      persistCalls: persistCalls2,
      steps: [
        {
          type: 'CORTEX_STEP_TYPE_USER_INPUT',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: {
            createdAt: new Date(baseMs - 50_000).toISOString(),
            sourceTrajectoryStepInfo: { cascadeId: sqId, stepIndex: 5 },
          },
        },
      ],
    })
  );
  assert.equal(sqCanceledAged.status, 'IDLE', 'canceled side question without generating step demotes at 50s instead of sticking 90s');
  assert.equal(sqCanceledAged.liveActivity, null);
  assert.equal(isRpcPromotedSideQuestion(sqId, baseMs), false, 'expired pending clears rpcPromotedSideQuestionMap');
  assert.equal(isSideQuestionSqlProbeSuppressed(sqId, '/fake/sq-canceled.db', '1700010:200|1700010:64', 5), true);
  assert.equal(entries2.get(sqId)?.wasRunning, false);
  assert.equal(persistCalls2.length, 1, 'terminal demotion clearing wasRunning must trigger cache persistence');
  assert.equal(persistCalls2[0]?.hasRunningSessions, false);
  assert.equal(cacheWriteState2.cacheDirty, false, 'cacheDirty resets cleanly after flush');

  // 3. Canceled SQLite-inferred side question with authoritative IDLE summary demotes immediately even at 5s
  clearLocalLiveTailState();
  const sqSummaryIdle = {
    ...sqSlowTtft,
    dbPath: '/fake/sq-summary-idle.db',
    diskFileSig: '1700020:200|1700020:64',
    status: 'CASCADE_RUN_STATUS_RUNNING',
    sideQuestionInferredRunning: true,
    sideQuestionInferredStepIdx: 5,
    liveActivity: { phase: 'thinking', actionKey: 'thinking', signature: 'stale-2' },
  };
  const entries3 = new Map([[sqId, { rawStepCount: 6, steps: [], isSideQuestion: true, wasRunning: true }]]);
  const persistCalls3 = [];
  await finalizeScannerConversations(
    makeArgs({
      sqConv: sqSummaryIdle,
      entries: entries3,
      cacheWriteState: { cacheDirty: false },
      persistCalls: persistCalls3,
      localSummaryByLower: new Map([
        [sqId, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: false, stepCount: 6 }],
      ]),
      steps: [
        {
          type: 'CORTEX_STEP_TYPE_USER_INPUT',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: {
            createdAt: new Date(baseMs - 5_000).toISOString(),
            sourceTrajectoryStepInfo: { cascadeId: sqId, stepIndex: 5 },
          },
        },
      ],
    })
  );
  assert.equal(sqSummaryIdle.status, 'IDLE', 'authoritative IDLE summary with no active generating step demotes immediately');
  assert.equal(entries3.get(sqId)?.wasRunning, false);
  assert.equal(persistCalls3.length, 1);
  clearLocalLiveTailState();
});
