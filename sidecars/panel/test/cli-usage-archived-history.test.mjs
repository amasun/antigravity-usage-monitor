import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_REDACTED_SESSION_TITLE } from '../backend/storage/ledger/codec.mjs';
import { createTrajectorySqliteLedger } from '../backend/storage/ledger/store.mjs';
import { hasBuiltinNodeSqlite } from '../backend/storage/sqlite/client.mjs';

const CLI_USAGE_SCRIPT = fileURLToPath(new URL('../cli-usage.mjs', import.meta.url));

test(
  'cli-usage history preserves ledger archives and redaction when merging external statistics',
  { skip: !hasBuiltinNodeSqlite() },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ag-um-cli-archived-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const geminiBase = join(root, '.gemini');
    const dataDir = join(root, 'data');
    const cliRoot = join(geminiBase, 'antigravity-cli');
    const brainDir = join(geminiBase, 'antigravity-ide', 'brain');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(brainDir, { recursive: true });

    const longerCacheCid = 'a1000000-0000-4000-8000-000000000001';
    const shorterCacheCid = 'a2000000-0000-4000-8000-000000000002';
    const cacheOnlyCid = 'a3000000-0000-4000-8000-000000000003';
    const liveCid = 'a4000000-0000-4000-8000-000000000004';
    const nowMs = Date.now();
    const model = 'MODEL_GOOGLE_GEMINI_2_5_PRO';
    const cacheStep = {
      ts: new Date(nowMs - 20_000).toISOString(),
      model,
      inp: 2_000,
      out: 200,
    };
    const titleMap = {};
    const perConvo = {};
    for (const [cid, title, entries] of [
      [longerCacheCid, 'Original archived title', [cacheStep, cacheStep]],
      [shorterCacheCid, 'Stale title for untitled ledger entry', [cacheStep]],
      [cacheOnlyCid, 'Cache-only session', [cacheStep]],
      [liveCid, 'Old local session title', [cacheStep]],
    ]) {
      const key = `cli:${cid}`;
      titleMap[key] = title;
      perConvo[key] = { entries };
    }
    writeFileSync(join(brainDir, '.deep_stats_cache.json'), JSON.stringify({ titleMap, perConvo }));

    const env = {
      ...process.env,
      ANTIGRAVITY_GEMINI_DIR: geminiBase,
      USAGE_MONITOR_DATA_DIR: dataDir,
    };
    const readHistory = (...flags) =>
      JSON.parse(
        execFileSync(process.execPath, [CLI_USAGE_SCRIPT, 'history', '--json', ...flags], {
          env,
          encoding: 'utf8',
        })
      );
    const withoutLedger = readHistory();
    assert.equal(withoutLedger.diagnostics.ledgerFilesRead, 0);
    const cacheOnly = withoutLedger.history.find((row) => row.cascadeId === cacheOnlyCid);
    assert.equal(cacheOnly?.title, 'Cache-only session');
    assert.equal(cacheOnly.archived, false);

    const ledger = createTrajectorySqliteLedger({
      sqliteFilePath: join(dataDir, 'trajectory_store.sqlite'),
    });
    ledger.openAndHydrateInitial();
    const ledgerStep = { createdAtMs: nowMs - 30_000, modelKey: model, inputTokens: 1_000 };
    ledger.flushDeltaBatch({
      upserts: [
        [longerCacheCid, titleMap[`cli:${longerCacheCid}`], [ledgerStep]],
        [shorterCacheCid, '', [ledgerStep, ledgerStep]],
        [liveCid, titleMap[`cli:${liveCid}`], [ledgerStep]],
      ].map(([cascadeId, title, steps]) => ({
        cascadeId,
        entry: { title, appSource: 'cli', steps },
      })),
    });
    const redaction = ledger.redactConversations([longerCacheCid, shorterCacheCid, liveCid]);
    assert.equal(redaction.redactedConversations, 3);

    const convDir = join(cliRoot, 'conversations');
    const logsDir = join(cliRoot, 'brain', liveCid, '.system_generated', 'logs');
    const annotationDir = join(cliRoot, 'annotations');
    for (const dir of [convDir, logsDir, annotationDir]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(convDir, `${liveCid}.pb`), 'stub');
    writeFileSync(join(annotationDir, `${liveCid}.pbtxt`), 'title: "Live local session"\n');
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(nowMs - 5_000).toISOString(),
        finished_generating_at: new Date(nowMs - 2_000).toISOString(),
        model,
        input_tokens: 3_000,
        output_tokens: 300,
      }) + '\n'
    );

    const visible = readHistory();
    assert.equal(visible.diagnostics.liveScannedCount, 1);
    assert.deepEqual(visible.history.map((row) => row.cascadeId).sort(), [cacheOnlyCid, liveCid]);
    const live = visible.history.find((row) => row.cascadeId === liveCid);
    assert.equal(live.archived, false);
    assert.equal(live.title, 'Live local session');
    assert.equal(live.totalTokens, 3_300);

    const included = readHistory('--include-deleted');
    assert.equal(included.history.length, 4);
    const longer = included.history.find((row) => row.cascadeId === longerCacheCid);
    const shorter = included.history.find((row) => row.cascadeId === shorterCacheCid);
    assert.equal(longer?.archived, true);
    assert.equal(longer.title, DEFAULT_REDACTED_SESSION_TITLE);
    assert.equal(longer.stepCount, 2);
    assert.equal(longer.totalTokens, 4_400);
    assert.equal(shorter?.archived, true);
    assert.equal(shorter.title, '');
    assert.equal(shorter.stepCount, 2);
    assert.equal(shorter.totalTokens, 2_000);
    assert.equal(visible.windows.all.calls, 6);
    assert.deepEqual(visible.windows.all, included.windows.all);
  }
);
