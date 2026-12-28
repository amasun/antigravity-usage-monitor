import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getNodeSqliteDatabaseSync } from '../backend/storage/sqlite/client.mjs';
import { backupTrajectoryLedgerSnapshot, tslStreamSessionAccountingSummaries } from '../backend/storage/ledger/read.mjs';
import { createTrajectorySqliteLedger } from '../backend/storage/ledger/store.mjs';
import { runStandaloneCli } from '../standalone.mjs';

const DatabaseSync = getNodeSqliteDatabaseSync();
const sqlite = { skip: !DatabaseSync && 'node:sqlite unavailable' };
const fileName = 'trajectory_store.sqlite';

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), "ledger's data-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const sourcePath = join(dataDir, fileName);
  const ledger = createTrajectorySqliteLedger({ sqliteFilePath: sourcePath, brainDirs: [] });
  ledger.openAndHydrateInitial();
  return { dataDir, sourcePath, ledger, outputDir: join(dataDir, "it's-backup 1") };
}

function readCounts(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const meta = db.prepare('SELECT value FROM ledger_meta WHERE key = ?');
    return {
      conversations: db.prepare('SELECT COUNT(*) AS n FROM conversations').get().n,
      steps: db.prepare('SELECT COUNT(*) AS n FROM steps').get().n,
      epoch: Number(meta.get('ledger_epoch').value),
      writeSeq: Number(meta.get('last_write_seq').value),
    };
  } finally {
    db.close();
  }
}

function accounting(dbPath) {
  return tslStreamSessionAccountingSummaries(dbPath, {
    normalizeSessionUuid: id => id,
    resolveStepModel: () => ({ pricing: 0.01 }),
    computeStepCost: (step, price) => step.outputTokens * price,
  });
}

test('snapshot includes checkpointed and committed WAL rows while a writer has uncommitted frames', sqlite, (t) => {
  const { dataDir, sourcePath, outputDir, ledger } = fixture(t);
  const writer = new DatabaseSync(sourcePath);
  const walPath = sourcePath + '-wal';
  try {
    writer.exec('PRAGMA wal_autocheckpoint = 0');
    const step = { stepIndex: 0, inputTokens: 10, cacheReadTokens: 5, outputTokens: 2 };
    ledger.flushDeltaBatch({ upserts: [{ cascadeId: 'disk', entry: { steps: [step] } }] });
    writer.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    assert.equal(statSync(walPath).size, 0);
    ledger.flushDeltaBatch({
      bumpEpoch: true,
      upserts: [
        { cascadeId: 'wal', entry: { steps: [step, { ...step, stepIndex: 1, outputTokens: 7 }] } },
        { cascadeId: 'peer', entry: { steps: [step] } },
      ],
    });
    const committedSize = statSync(walPath).size;
    assert.ok(committedSize > 0);
    const counts = readCounts(sourcePath);
    assert.deepEqual(counts, { conversations: 3, steps: 4, epoch: 2, writeSeq: 3 });
    const totals = accounting(sourcePath);
    assert.equal(totals.get('wal').totalTokens, 39);
    assert.equal(totals.get('wal').costUsd, 0.09);

    writer.exec(`
      PRAGMA cache_size = 2;
      BEGIN IMMEDIATE;
      DELETE FROM conversations WHERE cascade_id = 'disk';
      DELETE FROM steps WHERE cascade_id = 'wal';
      UPDATE ledger_meta SET value = '99' WHERE key = 'last_write_seq';
      UPDATE steps SET detail_json = zeroblob(131072);
    `);
    const mainBefore = readFileSync(sourcePath);
    const walBefore = readFileSync(walPath);
    assert.ok(walBefore.length > committedSize, 'dirty pages spilled into the WAL');
    const receipt = backupTrajectoryLedgerSnapshot({ dataDir, outputDir });
    assert.deepEqual(readFileSync(sourcePath), mainBefore);
    assert.deepEqual(readFileSync(walPath), walBefore);
    assert.equal(writer.prepare('SELECT COUNT(*) AS n FROM steps').get().n, 2);
    writer.exec('ROLLBACK');
    assert.deepEqual(readCounts(sourcePath), counts);

    const outputPath = join(outputDir, fileName);
    assert.deepEqual(readdirSync(outputDir), [fileName]);
    assert.deepEqual(receipt, { sourcePath, outputDir, outputPath, ...counts, bytes: statSync(outputPath).size });
    assert.ok(receipt.bytes > 0);
    assert.deepEqual(readCounts(outputPath), counts);
    assert.deepEqual(accounting(outputPath), totals);
  } finally {
    writer.close();
  }
});

test('empty ledger backup honors an explicit source and creates a private directory', sqlite, (t) => {
  const { sourcePath, dataDir } = fixture(t);
  const outputDir = join(dataDir, 'backups', 'empty');
  const outputPath = join(outputDir, fileName);
  const receipt = backupTrajectoryLedgerSnapshot({ sourceDbPath: sourcePath, outputDir });
  const counts = { conversations: 0, steps: 0, epoch: 1, writeSeq: 0 };
  assert.deepEqual(receipt, { sourcePath, outputDir, outputPath, ...counts, bytes: statSync(outputPath).size });
  assert.deepEqual(readCounts(outputPath), counts);
  if (process.platform !== 'win32') assert.equal(statSync(outputDir).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(dataDir).sort(), ['backups', fileName]);
});

test('backup refuses existing directories and files, blank paths and source overlap without data loss', sqlite, (t) => {
  const { dataDir, sourcePath, outputDir } = fixture(t);
  const original = readFileSync(sourcePath);
  const backup = dir => backupTrajectoryLedgerSnapshot({ dataDir, outputDir: dir });
  mkdirSync(outputDir);
  assert.throws(() => backup(outputDir), { code: 'EEXIST' });
  const existing = join(outputDir, fileName);
  writeFileSync(existing, 'keep');
  assert.throws(() => backup(outputDir), { code: 'EEXIST' });
  assert.throws(() => backup(existing), { code: 'EEXIST' });
  assert.equal(readFileSync(existing, 'utf8'), 'keep');
  for (const dir of ['', '   ', sourcePath, join(sourcePath, 'nested'),
    sourcePath + '-wal', sourcePath + '-shm', sourcePath + '-journal']) {
    assert.throws(() => backup(dir), { code: 'EINVAL' });
  }
  assert.deepEqual(readFileSync(sourcePath), original);
});

test('missing ledger, failed VACUUM and failed verification leave no backup directory', sqlite, (t) => {
  const { dataDir, sourcePath, outputDir } = fixture(t);
  const sourceDbPath = join(dataDir, 'invalid.sqlite');
  const backup = () => backupTrajectoryLedgerSnapshot({ sourceDbPath, outputDir });
  assert.throws(backup, { code: 'ENOENT' });
  assert.equal(existsSync(sourceDbPath), false);
  assert.equal(existsSync(outputDir), false);

  writeFileSync(sourceDbPath, 'not a database');
  assert.throws(backup, /not a database/i);
  assert.equal(existsSync(outputDir), false);
  assert.equal(readFileSync(sourceDbPath, 'utf8'), 'not a database');
  const db = new DatabaseSync(sourcePath);
  try {
    db.exec("DELETE FROM ledger_meta WHERE key = 'last_write_seq'");
    assert.throws(() => backupTrajectoryLedgerSnapshot({ dataDir, outputDir }), /version metadata/);
    assert.equal(existsSync(outputDir), false);
    db.exec("INSERT INTO ledger_meta VALUES ('last_write_seq', '0')");
    db.exec('DROP TABLE steps');
  } finally {
    db.close();
  }
  assert.throws(() => backupTrajectoryLedgerSnapshot({ dataDir, outputDir }), /no such table: steps/i);
  assert.equal(existsSync(outputDir), false);
});

async function runBackup(t, args) {
  const previous = process.exitCode;
  const stdout = t.mock.method(console, 'log', () => {});
  const stderr = t.mock.method(console, 'error', () => {});
  try {
    process.exitCode = 0;
    await runStandaloneCli(['backup-ledger', ...args]);
    return {
      exitCode: process.exitCode,
      stdout: stdout.mock.calls.map(call => call.arguments[0]).join('\n'),
      stderr: stderr.mock.calls.map(call => call.arguments[0]).join('\n'),
    };
  } finally {
    process.exitCode = previous;
    stdout.mock.restore();
    stderr.mock.restore();
  }
}

test('backup-ledger CLI prints a single JSON receipt for both flag forms without changing server settings', sqlite, async (t) => {
  const { dataDir, outputDir, ledger } = fixture(t);
  ledger.flushDeltaBatch({ upserts: [{ cascadeId: 'cli', entry: { steps: [{ inputTokens: 100 }] } }] });
  const previous = process.env.USAGE_MONITOR_DATA_DIR;
  for (const [dir, args] of [
    [outputDir, ['--data-dir', dataDir, '--out', outputDir]],
    [outputDir + '=2', [`--out=${outputDir}=2`, `--data-dir=${dataDir}`]],
  ]) {
    const result = await runBackup(t, args);
    assert.equal(result.exitCode, 0);
    assert.equal(result.stderr, '');
    const outputPath = join(dir, fileName);
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: true, outputDir: dir, outputPath, conversations: 1, steps: 1,
      epoch: 1, writeSeq: 1, bytes: statSync(outputPath).size,
    });
    assert.equal(process.env.USAGE_MONITOR_DATA_DIR, previous);
  }
});

test('backup-ledger CLI reports structured errors on stderr and exits with code 1', sqlite, async (t) => {
  const { dataDir, outputDir } = fixture(t);
  for (const args of [
    ['--data-dir', dataDir],
    ['--data-dir', dataDir, '--out', dataDir],
    ['--data-dir', join(dataDir, 'missing'), '--out', outputDir],
    ['--out', '--data-dir', dataDir],
  ]) {
    const result = await runBackup(t, args);
    assert.equal(result.exitCode, 1);
    assert.equal(result.stdout, '');
    const failure = JSON.parse(result.stderr);
    assert.equal(failure.ok, false);
    assert.ok(failure.code);
    assert.ok(failure.error);
  }
  assert.equal(existsSync(outputDir), false);
});

test('backup-ledger help works without an input or output directory', async (t) => {
  for (const flag of ['--help', '-h']) {
    const result = await runBackup(t, [flag]);
    assert.equal(result.exitCode, 0);
    assert.equal(result.stderr, '');
    assert.match(result.stdout, /backup-ledger --out <dir>.*--data-dir/);
  }
});
