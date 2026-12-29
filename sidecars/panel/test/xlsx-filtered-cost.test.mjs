import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import {
  buildXlsxWorkbookBytes,
  compressZipStoreArchive,
  uint8ArrayToBase64,
} from '../src/core/xlsxBuilder.js';
import { writeLocalExportFile } from '../backend/api/local-files.mjs';
import { buildStepsXlsx } from '../src/reports/stepsReport.js';
import { buildConsumptionXlsx } from '../src/reports/consumptionReport.js';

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

test('buildStepsXlsx appends dynamic SUBTOTAL filtered cost row after static total, updates dimension, preserves AutoFilter, and keeps user prompt text inlineStr', () => {
  const steps = [
    {
      stepIndex: 1,
      createdAtMs: 1_798_000_000_000,
      modelLabel: 'Neon',
      inputTokens: 1000,
      cacheReadTokens: 9000,
      outputTokens: 200,
      costUsd: 0.125,
      turnPrompt: '=HYPERLINK("http://evil.invalid","click")',
    },
    {
      stepIndex: 2,
      createdAtMs: 1_798_000_010_000,
      modelLabel: 'Unknown',
      inputTokens: 500,
      cacheReadTokens: 0,
      outputTokens: 100,
      costUsd: null,
      turnPrompt: '+SUM(A1:A9)',
    },
    {
      stepIndex: 3,
      createdAtMs: 1_798_000_020_000,
      modelLabel: 'Free',
      inputTokens: 200,
      cacheReadTokens: 0,
      outputTokens: 50,
      costUsd: 0,
      turnPrompt: 'normal prompt',
    },
  ];

  // English workbook
  const enEntries = parseZipStoreEntries(buildStepsXlsx(steps, { locale: 'en-US' }));
  const sheet1En = enEntries.get('xl/worksheets/sheet1.xml');
  // Data rows 2..4, static total row 5, dynamic filtered subtotal row 6
  assert.match(sheet1En, /<dimension ref="A1:R6"\/>/);
  assert.match(sheet1En, /<autoFilter ref="A1:R4"\/>/);
  assert.match(sheet1En, /<c r="A6" s="\d+"><f>SUBTOTAL\(102,A2:A4\)<\/f><v>3<\/v><\/c>/);
  assert.match(sheet1En, /<c r="D6" t="inlineStr" s="\d+"><is><t xml:space="preserve">Filtered Subtotal<\/t><\/is><\/c>/);
  assert.match(sheet1En, /<c r="E6" s="\d+"><f>SUBTOTAL\(102,P2:P4\)<\/f><v>2<\/v><\/c>/);
  assert.match(
    sheet1En,
    /<c r="P6" s="\d+"><f>IF\(SUBTOTAL\(102,P2:P4\)&gt;0,SUBTOTAL\(109,P2:P4\),""\)<\/f><v>0\.125<\/v><\/c>/
  );
  // User formula-like prompts MUST stay inlineStr, never <f>
  assert.match(sheet1En, /t="inlineStr"[^>]*><is><t[^>]*>=HYPERLINK/);
  assert.match(sheet1En, /t="inlineStr"[^>]*><is><t[^>]*>\+SUM\(A1:A9\)/);
  // Second sheet (Model Summary) MUST NOT get a filtered subtotal row
  const sheet2En = enEntries.get('xl/worksheets/sheet2.xml');
  assert.equal(sheet2En.includes('SUBTOTAL('), false);

  // Chinese workbook uses localized label
  const zhEntries = parseZipStoreEntries(buildStepsXlsx(steps, { locale: 'zh-CN' }));
  const sheet1Zh = zhEntries.get('xl/worksheets/sheet1.xml');
  assert.ok(sheet1Zh.includes('筛选小计'));
});

test('filtered cost row leaves cost blank when all visible steps are unpriced, keeps genuine $0.00, and skips empty/consumption/non-filtered sheets', () => {
  // 1. All unpriced steps -> cached value is empty string (t="str" <v></v>), never 0
  const unpricedEntries = parseZipStoreEntries(
    buildStepsXlsx(
      [
        { stepIndex: 1, inputTokens: 100, outputTokens: 20, costUsd: null },
        { stepIndex: 2, inputTokens: 200, outputTokens: 30, costUsd: undefined },
      ],
      { locale: 'en-US' }
    )
  );
  const unpricedSheet1 = unpricedEntries.get('xl/worksheets/sheet1.xml');
  assert.match(unpricedSheet1, /<c r="E5" s="\d+"><f>SUBTOTAL\(102,P2:P3\)<\/f><v>0<\/v><\/c>/);
  assert.match(
    unpricedSheet1,
    /<c r="P5" t="str" s="\d+"><f>IF\(SUBTOTAL\(102,P2:P3\)&gt;0,SUBTOTAL\(109,P2:P3\),""\)<\/f><v><\/v><\/c>/
  );

  // 2. Genuine $0.00 priced steps -> cached numeric 0
  const zeroEntries = parseZipStoreEntries(
    buildStepsXlsx([{ stepIndex: 1, inputTokens: 100, outputTokens: 20, costUsd: 0 }], {
      locale: 'en-US',
    })
  );
  const zeroSheet1 = zeroEntries.get('xl/worksheets/sheet1.xml');
  assert.match(zeroSheet1, /<c r="P4" s="\d+"><f>IF\(SUBTOTAL\(102,P2:P2\)&gt;0,SUBTOTAL\(109,P2:P2\),""\)<\/f><v>0<\/v><\/c>/);

  // 3. Empty steps sheet -> no filtered subtotal row
  const emptyEntries = parseZipStoreEntries(buildStepsXlsx([], { locale: 'en-US' }));
  assert.equal(emptyEntries.get('xl/worksheets/sheet1.xml').includes('SUBTOTAL('), false);

  // 4. Consumption workbook -> no filtered subtotal row on any sheet
  const consEntries = parseZipStoreEntries(
    buildConsumptionXlsx(
      { selectedRange: { key: '7d' }, account: { calls: 5, costUsd: 1.2 } },
      [{ label: 'Neon', calls: 5, costUsd: 1.2 }],
      { locale: 'en-US' }
    )
  );
  for (const [name, xml] of consEntries.entries()) {
    if (name.startsWith('xl/worksheets/')) {
      assert.equal(xml.includes('SUBTOTAL('), false, `${name} must not have SUBTOTAL`);
    }
  }

  // 5. Explicit autoFilter: false sheet -> no filtered subtotal row
  const noFilterEntries = parseZipStoreEntries(
    buildXlsxWorkbookBytes([
      {
        name: 'Custom',
        autoFilter: false,
        columns: [
          { header: 'Step', type: 'int' },
          { header: 'Cost', type: 'usd4' },
        ],
        rows: [[1, 0.5], { tone: 'summary', values: ['', 0.5] }],
      },
    ])
  );
  assert.equal(noFilterEntries.get('xl/worksheets/sheet1.xml').includes('SUBTOTAL('), false);
});

test('compressZipStoreArchive compresses 12,000-step >8 MiB workbook to valid Deflate PKZIP under 2 MiB and saves via writeLocalExportFile', async () => {
  const steps = Array.from({ length: 12000 }, (_, i) => ({
    stepIndex: i + 1,
    createdAtMs: 1798000000000 + i * 5000,
    responseModel: 'gemini-4-neon',
    inputTokens: 150000 + i * 20,
    cacheReadTokens: 140000 + i * 18,
    outputTokens: 600 + (i % 400),
    thinkingTokens: 300 + (i % 200),
    responseTokens: 300 + (i % 200),
    costUsd: 0.085,
    tokPerSec: 65.4,
    ttftSec: 12.1,
    isComplete: true,
  }));
  const rawZip = buildStepsXlsx(steps, { title: 'Long Session', cascadeId: 'test-12k', locale: 'en-US' });
  assert.ok(rawZip.length > 8 * 1024 * 1024, `expected raw >8 MiB, got ${rawZip.length}`);

  const compressedZip = await compressZipStoreArchive(rawZip);
  assert.ok(
    compressedZip.length < 2 * 1024 * 1024,
    `expected compressed <2 MiB, got ${compressedZip.length}`
  );

  const origEntries = parseZipStoreEntries(rawZip);
  const view = new DataView(compressedZip.buffer, compressedZip.byteOffset, compressedZip.byteLength);
  const decoder = new TextDecoder();
  const decodedEntries = new Map();
  let pos = 0;
  let deflateCount = 0;
  while (pos + 30 <= compressedZip.length && view.getUint32(pos, true) === 0x04034b50) {
    const method = view.getUint16(pos + 8, true);
    const compSize = view.getUint32(pos + 18, true);
    const uncompSize = view.getUint32(pos + 22, true);
    const nameLen = view.getUint16(pos + 26, true);
    const extraLen = view.getUint16(pos + 28, true);
    const name = decoder.decode(compressedZip.subarray(pos + 30, pos + 30 + nameLen));
    const dataStart = pos + 30 + nameLen + extraLen;
    const payload = compressedZip.subarray(dataStart, dataStart + compSize);
    const plain = method === 8 ? inflateRawSync(payload) : payload;
    if (method === 8) deflateCount += 1;
    assert.equal(plain.length, uncompSize, `uncompressed size mismatch on ${name}`);
    decodedEntries.set(name, decoder.decode(plain));
    pos = dataStart + compSize;
  }
  assert.ok(deflateCount >= 2, 'expected XML entries to use ZIP Method 8 (DEFLATE)');
  assert.equal(decodedEntries.size, origEntries.size);
  for (const [name, xml] of origEntries.entries()) {
    assert.equal(decodedEntries.get(name), xml, `XML content mismatch after deflate roundtrip: ${name}`);
  }

  const outDir = mkdtempSync(join(tmpdir(), 'um-xlsx-deflate-e2e-'));
  try {
    const written = writeLocalExportFile(
      {
        filename: 'long-session-steps.xlsx',
        content: uint8ArrayToBase64(compressedZip),
        encoding: 'base64',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      },
      { overrideDir: outDir }
    );
    assert.equal(written.ok, true, `writeLocalExportFile failed: ${written.error || ''}`);
    assert.equal(Buffer.compare(readFileSync(written.filePath), compressedZip), 0);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});
