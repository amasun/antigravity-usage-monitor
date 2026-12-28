import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs, { appendFileSync, mkdtempSync, rmSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createLocalConversationFileSnapshot } from '../backend/sources/conversation-file-snapshot.mjs';
import { computeSqliteWalSig } from '../backend/storage/sqlite/client.mjs';
import { getConfiguredExtraScanRoots, setConfiguredExtraScanRoots } from '../backend/core/environment.mjs';
import {
  clearLocalDirListingMemos, findTranscriptPath, probeLocalFallbackTitle, readSwarmManifestForCascade,
  scanLocalConversationFiles, withBrainScanIndex,
} from '../backend/scanner/local-sources.mjs';
import {
  buildSqliteIncrementalCursor, setSqliteIncrementalCursor, sqliteIncrementalCursorMap,
} from '../backend/scanner/incremental-activity.mjs';
import { TRANSCRIPT_FULL_MAX_BYTES } from '../backend/sources/transcript-fallback.mjs';

function mockSnapshot() {
  const dir = join(tmpdir(), 'conversation-file-snapshot-mock');
  const db = join(dir, 'session.db');
  const wal = `${db}-wal`;
  const files = new Map([
    [dir, { dev: 1, ino: 1, birthtimeMs: 1 }],
    [db, { size: 4096, mtimeMs: 10 }],
    [wal, { size: 0, mtimeMs: 20 }],
  ]);
  const statPaths = [];
  const watchers = [];
  let now = 1_000;
  const snapshot = createLocalConversationFileSnapshot({
    statSyncFn(path) {
      statPaths.push(path);
      return files.get(path);
    },
    watchFn(path, options, onChange) {
      assert.equal(path, dir);
      assert.equal(options.persistent, false);
      const watcher = new EventEmitter();
      watcher.on('change', onChange);
      watcher.close = () => { watcher.closed = true; };
      watchers.push(watcher);
      return watcher;
    },
    nowMs: () => now,
  });
  const dirs = new Set([dir]);
  snapshot.updateDirectories(dirs);
  statPaths.length = 0;
  return {
    dir, dirs, db, wal, files, snapshot, statPaths, watchers,
    advance: (ms) => { now += ms; },
    walInfo: (statSyncFn = snapshot.read) => computeSqliteWalSig(db, { statSyncFn }),
  };
}

test('file snapshot shares warm reads and invalidates only the DB or WAL named by the watcher', () => {
  const f = mockSnapshot();
  const initial = f.walInfo();
  assert.deepEqual(f.walInfo(), initial);
  assert.deepEqual(f.statPaths.splice(0), [f.db, f.wal]);

  f.files.set(f.wal, { size: 1024, mtimeMs: 30 });
  f.watchers[0].emit('change', 'change', 'session.db-wal');
  const written = f.walInfo();
  assert.notEqual(written.sig, initial.sig);
  assert.equal(written.mtimeMs, 30);
  assert.deepEqual(f.statPaths.splice(0), [f.wal]);

  f.files.delete(f.wal);
  f.watchers[0].emit('change', 'rename', 'session.db-wal');
  assert.deepEqual(f.walInfo(), initial);
  f.files.set(f.wal, { size: 2048, mtimeMs: 40 });
  assert.equal(f.walInfo().mtimeMs, 40);
  assert.deepEqual(f.statPaths, [f.wal, f.wal]);
});

test('fresh reads bypass cached stats and an unnamed or missed event cannot permanently hide updates', () => {
  const f = mockSnapshot();
  const initial = f.walInfo();
  f.files.set(f.db, { size: 8192, mtimeMs: 30 });
  assert.deepEqual(f.walInfo(), initial);
  assert.equal(f.walInfo(f.snapshot.readFresh).mtimeMs, 30);
  assert.equal(f.walInfo().mtimeMs, 30);

  f.files.set(f.db, { size: 8192, mtimeMs: 40 });
  f.watchers[0].emit('change', 'rename', null);
  assert.equal(f.walInfo().mtimeMs, 40);

  f.files.set(f.db, { size: 12_288, mtimeMs: 50 });
  f.advance(29_999);
  assert.equal(f.walInfo().mtimeMs, 40);
  f.advance(1);
  assert.equal(f.walInfo().mtimeMs, 50);
});

test('watcher loss, directory replacement and removal discard stale file stats', () => {
  const f = mockSnapshot();
  assert.equal(f.walInfo().mtimeMs, 10);
  f.watchers[0].emit('error', new Error('watch lost'));
  assert.equal(f.watchers[0].closed, true);
  f.files.set(f.db, { size: 8192, mtimeMs: 30 });
  assert.equal(f.walInfo().mtimeMs, 30);
  f.snapshot.updateDirectories(f.dirs);
  assert.equal(f.watchers.length, 1);
  f.advance(30_000);
  f.snapshot.updateDirectories(f.dirs);
  assert.equal(f.watchers.length, 2);
  assert.equal(f.walInfo().mtimeMs, 30);

  f.files.set(f.dir, { dev: 1, ino: 2, birthtimeMs: 2 });
  f.files.set(f.db, { size: 12_288, mtimeMs: 40 });
  f.snapshot.updateDirectories(f.dirs);
  assert.equal(f.watchers[1].closed, true);
  assert.equal(f.walInfo().mtimeMs, 40);

  f.snapshot.updateDirectories(new Set());
  assert.equal(f.watchers[2].closed, true);
  f.files.delete(f.db);
  assert.equal(f.walInfo().exists, false);
  f.snapshot.updateDirectories(f.dirs);
  f.snapshot.clear();
  assert.equal(f.watchers[3].closed, true);
});

test(
  'native watcher reports a WAL creation, append and deletion without touching the main DB',
  { skip: process.platform === 'darwin' ? 'darwin bypasses FSEvents watcher caching in production' : false },
  async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-file-snapshot-'));
  const db = join(dir, 'session.db');
  const wal = `${db}-wal`;
  writeFileSync(db, 'main database');
  const names = [];
  const snapshot = createLocalConversationFileSnapshot({
    watchFn: (path, options, onChange) => watch(path, options, (event, name) => {
      onChange(event, name);
      names.push(name);
    }),
  });
  t.after(() => {
    snapshot.clear();
    rmSync(dir, { recursive: true, force: true });
  });
  snapshot.updateDirectories(new Set([dir]));
  const read = () => computeSqliteWalSig(db, { statSyncFn: snapshot.read });
  async function waitForWalChange() {
    for (let i = 0; i < 200 && !names.includes('session.db-wal'); i++) await delay(10);
    assert.ok(names.includes('session.db-wal'), 'native WAL event arrived');
    names.length = 0;
  }

  const initial = read();
  writeFileSync(wal, 'WAL entry');
  await waitForWalChange();
  const created = read();
  assert.notEqual(created.sig, initial.sig);
  appendFileSync(wal, 'another entry');
  await waitForWalChange();
  assert.notEqual(read().sig, created.sig);
  unlinkSync(wal);
  await waitForWalChange();
  assert.deepEqual(read(), initial);
});

test('darwin defaults to direct statSync without FSEvents watcher caching', () => {
  const dir = join(tmpdir(), 'conversation-file-snapshot-darwin');
  const db = join(dir, 'session.db');
  const files = new Map([
    [dir, { dev: 1, ino: 1, birthtimeMs: 1 }],
    [db, { size: 4096, mtimeMs: 10 }],
  ]);
  const snapshot = createLocalConversationFileSnapshot({
    platform: 'darwin',
    statSyncFn: (path) => files.get(path),
  });
  assert.equal(snapshot.updateDirectories(new Set([dir])), false);
  assert.equal(snapshot.read(db).mtimeMs, 10);
  files.set(db, { size: 8192, mtimeMs: 25 });
  assert.equal(snapshot.read(db).mtimeMs, 25);
});

test('brain snapshots probe only matching roots, preserving newest, ties, size guard and fallback', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-brain-index-'));
  const previous = getConfiguredExtraScanRoots();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    setConfiguredExtraScanRoots(previous);
    clearLocalDirListingMemos();
    rmSync(dir, { recursive: true, force: true });
  });
  const roots = ['first', 'other', 'last', 'empty'].map((name) => join(dir, name));
  const brains = roots.map((root) => join(root, 'brain'));
  for (const brain of brains) fs.mkdirSync(brain, { recursive: true });
  setConfiguredExtraScanRoots(roots);
  const cid = 'aaaa0000-1111-4111-8111-000000000001';
  function addLog(i, id, name, time) {
    const logs = join(brains[i], id, '.system_generated', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    const file = join(logs, name);
    writeFileSync(file, JSON.stringify({ type: 'USER_INPUT', content: 'Recovered title' }));
    fs.utimesSync(file, time, time);
    return file;
  }
  const first = addLog(0, cid, 'transcript.jsonl', 100);
  const last = addLog(2, cid, 'transcript_full.jsonl', 200);
  const swarm = join(brains[2], cid, '.system_generated', 'swarm');
  fs.mkdirSync(swarm);
  writeFileSync(join(swarm, 'members.json'), '{"title":"From last"}');
  const scan = scanLocalConversationFiles();
  const index = scan.brainDirsByCascadeId;
  assert.deepEqual(index.get(cid), [brains[0], brains[2]]);
  const probes = [];
  const exists = fs.existsSync;
  t.mock.method(fs, 'existsSync', (path) => {
    if (String(path).includes('.system_generated')) probes.push(path);
    return exists(path);
  });
  syncBuiltinESMExports();
  assert.equal(findTranscriptPath(cid.toUpperCase(), index), last);
  assert.deepEqual(probes.splice(0), [first, join(brains[2], cid, '.system_generated', 'logs', 'transcript.jsonl'), last]);
  fs.utimesSync(last, 100, 100);
  assert.equal(findTranscriptPath(cid, index), first);
  assert.equal(readSwarmManifestForCascade(cid, scan.brainCascadeIdsByDir, index).title, 'From last');
  await withBrainScanIndex(index, async () => {
    await Promise.resolve();
    assert.equal(probeLocalFallbackTitle(cid), 'Recovered title');
  });
  assert.ok(probes.every((path) => path.startsWith(brains[0]) || path.startsWith(brains[2])));
  fs.truncateSync(last, TRANSCRIPT_FULL_MAX_BYTES + 1);
  assert.equal(findTranscriptPath(cid, index), first);
  const newCid = 'bbbb0000-1111-4111-8111-000000000002';
  assert.equal(findTranscriptPath(newCid, index), '');
  const added = addLog(1, newCid, 'transcript.jsonl', 300);
  assert.equal(findTranscriptPath(newCid, index), added);

  const newer = addLog(2, cid, 'transcript.jsonl', 400);
  const list = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (path, ...args) => {
    if (path === brains[2]) throw new Error('listing unavailable');
    return list(path, ...args);
  });
  syncBuiltinESMExports();
  clearLocalDirListingMemos();
  const incomplete = scanLocalConversationFiles();
  assert.equal(incomplete.complete, false);
  assert.equal(findTranscriptPath(cid, incomplete.brainDirsByCascadeId), newer);
});

test('SQLite cursors survive repeated 48-session appends, hot LRU growth and background pressure', (t) => {
  sqliteIncrementalCursorMap.clear();
  t.after(() => sqliteIncrementalCursorMap.clear());
  const entries = new Map();
  let limit = 64;
  const store = {
    getHotSessionLimit: () => limit,
    getCachedTrajectoryEntryByLower: (id) => ({ entry: entries.get(id) }),
  };
  const raw = Array.from({ length: 80 }, (_, idx) => ({ idx }));
  function append(id, background = false) {
    const prev = entries.get(id)?.steps;
    const prevCursor = sqliteIncrementalCursorMap.get(id);
    if (prev) assert.equal(prevCursor?.stepsRef.deref(), prev);
    const steps = Array.from({ length: prev ? prev.length + 1 : 10 }, (_, i) => ({
      stepIndex: i * 6, createdAtMs: i * 100, isComplete: true,
    }));
    const cursor = buildSqliteIncrementalCursor({
      trajRes: { incremental: Boolean(prev), maxGenIdx: steps.length },
      rawSteps: raw.slice(prevCursor ? prevCursor.stableRawIdx + 1 : 0, steps.length * 6 + 4),
      mergedSteps: steps, extractedSteps: steps, generatorMeta: [], prevCursor,
    });
    assert.ok(cursor);
    if (prevCursor) assert.ok(cursor.stableRawIdx > prevCursor.stableRawIdx);
    entries.set(id, { steps, wasRunning: !background });
    setSqliteIncrementalCursor(id, cursor, store, background);
  }
  for (let poll = 0; poll < 3; poll++) {
    for (let i = 0; i < 48; i++) append(String(i));
  }
  assert.equal(sqliteIncrementalCursorMap.size, 48);
  limit = 80;
  for (let i = 48; i < 80; i++) append(String(i));
  append('background', true);
  assert.equal(sqliteIncrementalCursorMap.size, 80);
  assert.equal(sqliteIncrementalCursorMap.has('background'), false);
  entries.get('55')._coldSteps = true;
  append('cold-replacement', true);
  assert.equal(sqliteIncrementalCursorMap.has('55'), false);
  append('active');
  assert.equal(sqliteIncrementalCursorMap.has('cold-replacement'), false);
  sqliteIncrementalCursorMap.get('60').stepsRef = { deref: () => undefined };
  append('dead-replacement', true);
  assert.equal(sqliteIncrementalCursorMap.has('60'), false);
  assert.equal(sqliteIncrementalCursorMap.get('0').stepsRef.deref(), entries.get('0').steps);
  limit = 300;
  for (let i = 80; i < 260; i++) append(String(i));
  assert.equal(sqliteIncrementalCursorMap.size, 256);
});
