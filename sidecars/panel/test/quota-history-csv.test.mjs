import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMockDom } from './mock-dom.mjs';
import { writeLocalExportFile } from '../backend/api/local-files.mjs';
import {
  AccountQuotaTrendCard,
  buildQuotaHistoryCsv,
} from '../src/components/widgets/AccountQuotaTrendCard.js';

test('buildQuotaHistoryCsv exports stored points only (no live tail or chart interpolation), handles reversed custom bounds, 0% vs null, formula escaping, and omits emails', () => {
  const nowMs = 1_798_300_000_000;
  const email = 'alice@secret-corp.example';
  const quotaHistory = {
    [email]: {
      pools: {
        Gemini: {
          label: 'Gemini',
          points: [
            [nowMs - 48 * 3600_000, 100, 90], // outside 24h window
            [nowMs - 3600_000, 0, null], // real 0% and null weekly
            [nowMs - 1800_000, 82.4, 67.1],
          ],
        },
        '=EVIL()': {
          label: '=EVIL()',
          points: [[nowMs - 1200_000, 50, 0]],
        },
      },
    },
  };

  // Reversed custom bounds still normalize [min, max]
  const res = buildQuotaHistoryCsv({
    quotaHistory,
    email,
    selectedPool: 'all',
    selectedRange: 'custom',
    customStartMs: nowMs,
    customEndMs: nowMs - 24 * 3600_000,
    nowMs,
    includeBom: false,
  });

  assert.equal(res.rowCount, 3);
  assert.equal(res.csv.includes(email), false, 'email must never appear in CSV body');
  assert.equal(res.filename.includes('alice'), false, 'email must never appear in filename');
  assert.equal(res.filename.endsWith('.csv'), true, `expected .csv filename, got ${res.filename}`);
  assert.equal(res.filename.includes('.xlsx'), false, `filename must not append default .xlsx: ${res.filename}`);

  const outDir = mkdtempSync(join(tmpdir(), 'um-quota-csv-e2e-'));
  try {
    const written = writeLocalExportFile(
      { filename: res.filename, content: res.csv, mimeType: 'text/csv;charset=utf-8' },
      { overrideDir: outDir }
    );
    assert.equal(written.ok, true, `writeLocalExportFile failed: ${written.error || ''}`);
    assert.equal(written.fileName.endsWith('.csv'), true);
    assert.equal(readFileSync(written.filePath, 'utf8'), res.csv);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
  const lines = res.csv.trim().split('\r\n');
  assert.equal(lines[0], 'timestamp_ms,timestamp_utc,pool_key,remaining_5h_pct,remaining_weekly_pct');
  // Row 1: real 0% preserved and null weekly left empty
  assert.equal(lines[1], `${nowMs - 3600_000},${new Date(nowMs - 3600_000).toISOString()},Gemini,0,`);
  // Row 2: decimal values preserved
  assert.equal(lines[2], `${nowMs - 1800_000},${new Date(nowMs - 1800_000).toISOString()},Gemini,82.4,67.1`);
  // Row 3: CSV formula injection neutralized with leading apostrophe + real 0 weekly preserved
  assert.equal(lines[3].includes("'=EVIL(),50,0"), true);

  // Single pool filter
  const geminiOnly = buildQuotaHistoryCsv({
    quotaHistory,
    email,
    selectedPool: 'Gemini',
    selectedRange: '24h',
    nowMs,
    includeBom: false,
  });
  assert.equal(geminiOnly.rowCount, 2);
  assert.equal(geminiOnly.csv.includes('EVIL'), false);

  // Empty history produces header only & rowCount 0
  const empty = buildQuotaHistoryCsv({
    quotaHistory: {},
    email,
    selectedRange: '7d',
    nowMs,
    includeBom: false,
  });
  assert.equal(empty.rowCount, 0);
  assert.equal(empty.csv.trim().split('\r\n').length, 1);
});

test('AccountQuotaTrendCard export CSV button disables on live-only/empty stored history, locks to active account when risk gate closed, and exports stored samples only', async () => {
  const { document } = createMockDom();
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  globalThis.document = document;
  globalThis.window = {
    location: { origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/' },
    addEventListener() {},
    removeEventListener() {},
  };

  try {
    const exported = [];
    const card = AccountQuotaTrendCard({
      exportFile: async (filename, content, mimeType) => {
        exported.push({ filename, content, mimeType });
        return { ok: true, mode: 'local', fileName: filename };
      },
    });

    const nowMs = Date.now();
    // 1. Live pools only with ZERO stored history points -> export button stays disabled
    card.refs.update({
      activeEmail: 'active@example.com',
      accounts: ['active@example.com', 'backup@example.com'],
      riskAccepted: false,
      activePools: [{ poolKey: 'Gemini', remainingPct: 88, weeklyRemainingPct: 91 }],
      quotaHistory: {},
    });
    assert.equal(card.refs.exportCsvBtn.hasAttribute('disabled'), true);

    // 2. Stored points present on active + backup; with riskAccepted=false only active account is used
    card.refs.update({
      activeEmail: 'active@example.com',
      accounts: ['active@example.com', 'backup@example.com'],
      riskAccepted: false,
      activePools: [{ poolKey: 'Gemini', remainingPct: 50, weeklyRemainingPct: 50 }],
      quotaHistory: {
        'active@example.com': {
          pools: {
            Gemini: { label: 'Gemini', points: [[nowMs - 600_000, 91.5, 84]] },
          },
        },
        'backup@example.com': {
          pools: {
            Gemini: { label: 'Gemini', points: [[nowMs - 300_000, 12, 34]] },
          },
        },
      },
    });
    assert.equal(card.refs.exportCsvBtn.hasAttribute('disabled'), false);
    card.refs.exportCsvBtn.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(exported.length, 1);
    assert.equal(exported[0].filename.endsWith('.csv'), true, `expected .csv filename, got ${exported[0].filename}`);
    assert.equal(exported[0].mimeType, 'text/csv;charset=utf-8');
    assert.equal(exported[0].content.includes('active@example.com'), false);
    assert.equal(exported[0].content.includes('backup@example.com'), false);
    // Contains stored 91.5/84 point ONLY — NOT synthetic live 50/50 tail and NOT backup 12/34!
    assert.equal(exported[0].content.includes('91.5,84'), true);
    assert.equal(exported[0].content.includes(',50,50'), false);
    assert.equal(exported[0].content.includes('12,34'), false);

    card.destroy();
  } finally {
    globalThis.document = origDocument;
    globalThis.window = origWindow;
  }
});
