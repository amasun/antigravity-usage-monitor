import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dispatchBridgeApiRequest } from '../backend/api/router.mjs';
import { createHostI18nPackManager } from '../backend/host-i18n/pack-manager.mjs';
import { handleHostI18nPostAction } from '../backend/host-i18n/service.mjs';

const locale = 'zh-CN';
const action = 'audit_installed';
const header = { schemaVersion: 1, locale, version: '1.2.0' };
const pattern = { source: '^Open (.+)$', replace: '打开 $1' };

function setupAudit(t, { pack, metadataVersion } = {}) {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'ag-host-pack-audit-'));
  const fetchImpl = t.mock.fn(async () => { throw new Error('Unexpected host-i18n fetch'); });
  const onChanged = t.mock.fn();
  const manager = createHostI18nPackManager({ dataDir, fetchImpl });
  const { rootDir, packsDir, installedMetaFile } = manager.paths;
  const writes = [];
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(dataDir, { recursive: true, force: true });
    assert.equal(fetchImpl.mock.callCount(), 0);
    assert.equal(onChanged.mock.callCount(), 0);
    assert.deepEqual(writes, []);
  });

  if (pack !== undefined) {
    fs.mkdirSync(packsDir, { recursive: true });
    fs.writeFileSync(manager.paths.stateFile, JSON.stringify({ locale, depth: 'deep' }));
    fs.writeFileSync(join(packsDir, 'zh-CN.json'), typeof pack === 'string' ? pack : JSON.stringify(pack));
  }
  if (metadataVersion) {
    fs.mkdirSync(rootDir, { recursive: true });
    fs.writeFileSync(installedMetaFile, JSON.stringify({ [locale]: { version: metadataVersion, source: dataDir } }));
  }
  for (const method of ['mkdirSync', 'writeFileSync', 'renameSync', 'unlinkSync', 'rmSync']) {
    t.mock.method(fs, method, () => { writes.push(method); });
  }
  t.mock.method(globalThis, 'fetch', fetchImpl);
  syncBuiltinESMExports();
  return { manager, onChanged };
}

test('POST /api/host-i18n audits all rule layers offline without changing activation or files', async (t) => {
  const pack = {
    ...header,
    base: {
      exact: { Save: '保存', ' Save ': '保存', Close: '关闭', Empty: '  ', Bad: 42 },
      patterns: [pattern, { ...pattern, flags: 'g' }],
    },
    modes: {
      light: { exact: { Copy: '复制', Missing: null }, patterns: [pattern, { ...pattern, source: 'open' }] },
      deep: {
        exact: { Paste: '粘贴' },
        patterns: [pattern, { ...pattern, source: '^Save$' }, null, { ...pattern, source: '^[$' }],
      },
    },
  };
  const { manager, onChanged } = setupAudit(t, { pack, metadataVersion: header.version });
  const before = manager.loadState();
  const response = await dispatchBridgeApiRequest('/api/host-i18n', 'POST', { action, locale }, {
    hostI18nManager: manager,
    onHostI18nChanged: onChanged,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), {
    ok: true,
    installed: true,
    status: 'valid',
    locale,
    version: header.version,
    metadataVersion: header.version,
    metadataVersionMatch: true,
    accepted: { baseExact: 2, lightPatterns: 1, deepPatterns: 2 },
    dropped: { exact: 4, patterns: 4 },
  });
  assert.deepEqual(manager.loadState(), before);
});

for (const metadataVersion of ['', '1.0.0']) {
  test('missing file reports ' + (metadataVersion ? 'stale metadata' : 'no metadata'), async (t) => {
    const options = setupAudit(t, { metadataVersion });
    const response = await handleHostI18nPostAction({ action, locale }, options);
    assert.deepEqual(response, {
      status: 200,
      payload: { ok: true, installed: false, status: 'missing_file', locale, metadataVersion, metadataVersionMatch: false },
    });
  });

  test('usable mode-only pack reports ' + (metadataVersion ? 'version drift' : 'missing metadata'), (t) => {
    const pack = { ...header, modes: { deep: { exact: { Save: '保存' } } } };
    const { manager } = setupAudit(t, { pack, metadataVersion });
    const result = manager.auditInstalledPack(locale);
    assert.equal(result.status, 'valid');
    assert.equal(result.version, header.version);
    assert.equal(result.metadataVersion, metadataVersion);
    assert.equal(result.metadataVersionMatch, false);
    assert.deepEqual(result.dropped, { exact: 0, patterns: 0 });
  });
}

for (const [description, pack, status] of [
  ['malformed JSON', '{"secret":', 'invalid_json'],
  ['array', [], 'invalid_json'],
  ['null', null, 'invalid_json'],
  ['wrong schema', { ...header, schemaVersion: 2, base: { patterns: [pattern] } }, 'invalid_pack'],
  ['wrong locale', { ...header, locale: 'ja-JP', base: { patterns: [pattern] } }, 'invalid_pack'],
  ['empty pack', header, 'invalid_pack'],
  ['no usable rules', {
    ...header,
    base: { exact: { Save: '' }, patterns: [{ ...pattern, source: '^(a+)+$' }] },
  }, 'invalid_pack'],
]) {
  test('audit reports ' + status + ' for ' + description + ' without exposing file contents', async (t) => {
    const options = setupAudit(t, { pack });
    const response = await handleHostI18nPostAction({ action, locale }, options);
    assert.deepEqual(response, {
      status: 200,
      payload: { ok: true, installed: true, status, locale, metadataVersion: '', metadataVersionMatch: false },
    });
  });
}

test('audit rejects invalid and noncanonical locales before any disk access', async (t) => {
  const options = setupAudit(t);
  const reads = ['existsSync', 'statSync', 'readFileSync', 'readdirSync'].map((name) => t.mock.method(fs, name));
  syncBuiltinESMExports();
  for (const input of [
    undefined, null, 123, [locale], {}, '', '  ', 'off', 'original', ' zh-CN ', 'zh_cn', 'zh-cn',
    '../zh-CN', 'zh/CN', 'zh\\CN', 'zh.CN', 'zh-CN.json', '..',
  ]) {
    const response = await handleHostI18nPostAction({ action, locale: input }, options);
    assert.deepEqual(response, { status: 400, payload: { ok: false, error: 'invalid_locale' } });
  }
  for (const read of reads) assert.equal(read.mock.callCount(), 0, read.name);
});

test('audit read errors do not expose paths or trigger a status snapshot', async (t) => {
  const options = setupAudit(t);
  const snapshot = t.mock.method(options.manager, 'getStatusSnapshot', () => ({}));
  t.mock.method(fs, 'readFileSync', (path) => { throw new Error('Cannot read ' + path); });
  syncBuiltinESMExports();
  assert.deepEqual(options.manager.auditInstalledPack(locale), { ok: false, error: 'audit_failed' });
  const response = await handleHostI18nPostAction({ action, locale }, options);
  assert.deepEqual(response, { status: 500, payload: { ok: false, error: 'audit_failed' } });
  assert.equal(snapshot.mock.callCount(), 0);
});
