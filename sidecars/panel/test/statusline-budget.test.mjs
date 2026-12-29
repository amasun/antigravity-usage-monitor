import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { CLI_SGR_PALETTE, cliDisplayWidth } from '../backend/cli/terminal.mjs';

const root = mkdtempSync(join(tmpdir(), 'ag-um-statusline-budget-'));
const savedEnv = {
  USAGE_MONITOR_DATA_DIR: process.env.USAGE_MONITOR_DATA_DIR,
  ANTIGRAVITY_GEMINI_DIR: process.env.ANTIGRAVITY_GEMINI_DIR,
  NO_COLOR: process.env.NO_COLOR,
};
process.env.USAGE_MONITOR_DATA_DIR = root;
process.env.ANTIGRAVITY_GEMINI_DIR = root;
delete process.env.NO_COLOR;
after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

const {
  buildMergedCliCapsuleContext,
  buildPersistableStatusLineFlags,
  evaluateCliSessionBudget,
  parseCliStatusLineArgs,
  runCliStatusLineMain,
} = await import('../backend/cli/statusline.mjs');
const { resolveCliLocalSessionMetrics } = await import('../backend/cli/local-session.mjs');

function captureStatusLine(t) {
  let input;
  let output;
  const stdout = { write(text) { output += text; } };
  t.mock.getter(process, 'stdin', () => input);
  t.mock.getter(process, 'stdout', () => stdout);
  return async (args, stdinData = {}) => {
    input = Readable.from([JSON.stringify(stdinData)]);
    output = '';
    await runCliStatusLineMain(args);
    return output.replace(/\n$/, '');
  };
}

test('session budget parses both flag forms and persists normalized positive limits', async (t) => {
  for (const [args, usd] of [
    [['--session-budget-usd', '20'], 20],
    [['--session-budget-usd=20'], 20],
    [['--session-budget-usd', '02.500'], 2.5],
    [['--session-budget-usd=0.50'], 0.5],
  ]) {
    const parsed = parseCliStatusLineArgs(['--preset', 'compact', ...args, '--no-color']);
    assert.equal(parsed.sessionBudgetUsd, usd);
    const flags = buildPersistableStatusLineFlags(parsed);
    assert.equal(flags, `--preset compact --session-budget-usd ${usd} --no-color`);
    assert.deepEqual(parseCliStatusLineArgs(flags.split(' ')), parsed);
  }
  const run = captureStatusLine(t);
  assert.match(await run(['--help']), /--session-budget-usd .*positive USD/);
});

test('missing and invalid budgets are ignored without consuming other flags', () => {
  for (const value of [0, -5, 'abc', '2.5usd', '', NaN, Infinity, -Infinity, undefined, null]) {
    const parsed = parseCliStatusLineArgs([`--session-budget-usd=${value}`, '--no-color']);
    assert.equal(parsed.sessionBudgetUsd, null);
    assert.equal(buildPersistableStatusLineFlags(parsed), '--no-color');
    assert.equal(buildPersistableStatusLineFlags({ sessionBudgetUsd: value }), '');
    assert.equal(evaluateCliSessionBudget(value, 1), null);
  }
  for (const args of [[], ['--session-budget-usd'], ['--session-budget-usd', '-5']]) {
    assert.equal(parseCliStatusLineArgs(args).sessionBudgetUsd, null);
  }
  const missing = parseCliStatusLineArgs(['--session-budget-usd', '--json']);
  assert.equal(missing.sessionBudgetUsd, null);
  assert.equal(missing.json, true);
});

test('session budget uses the inclusive threshold, clamps remaining spend and reports overage', () => {
  const coverage = { pricedStepCount: 2, unpricedStepCount: 0 };
  assert.deepEqual(evaluateCliSessionBudget(0.25, 0.1, coverage), {
    limitUsd: 0.25, spentUsd: 0.1, remainingUsd: 0.15, usedPct: 40,
    exceeded: false, pricingCoverage: 'complete',
  });
  assert.deepEqual(evaluateCliSessionBudget(12.5, 12.5, coverage), {
    limitUsd: 12.5, spentUsd: 12.5, remainingUsd: 0, overageUsd: 0, usedPct: 100,
    exceeded: true, pricingCoverage: 'complete',
  });
  assert.deepEqual(evaluateCliSessionBudget(20, 21.4, { ...coverage, unpricedStepCount: 1 }), {
    limitUsd: 20, spentUsd: 21.4, remainingUsd: 0, overageUsd: 1.4, usedPct: 107,
    exceeded: true, pricingCoverage: 'partial',
  });
  assert.equal(evaluateCliSessionBudget(20, 19.9999).exceeded, false);
  assert.equal(evaluateCliSessionBudget(0.0000001, 0).remainingUsd, 0.0000001);
});

test('unknown costs stay distinct from known zero spend and fresh sessions ignore stale costs', async (t) => {
  const unknown = {
    limitUsd: 20, spentUsd: null, remainingUsd: null, usedPct: null,
    exceeded: false, pricingCoverage: 'unknown',
  };
  for (const cost of [null, undefined, NaN, Infinity, -1]) {
    assert.deepEqual(evaluateCliSessionBudget(20, cost), unknown);
  }
  assert.deepEqual(evaluateCliSessionBudget(20, 0), {
    ...unknown, spentUsd: 0, remainingUsd: 20, usedPct: 0,
  });
  const run = captureStatusLine(t);
  const fresh = { context_window: { used_percentage: 0 }, cost: { total_usd: 0 } };
  const snapshot = { updatedAtMs: Date.now(), activeConversation: { sessionCostUsd: 9 } };
  const fallback = buildMergedCliCapsuleContext({ snapshot });
  assert.equal(evaluateCliSessionBudget(20, fallback.sessionCost).spentUsd, 9);
  const localMetrics = resolveCliLocalSessionMetrics({ cliRoot: join(root, 'antigravity-cli'), stdinData: fresh });
  const current = buildMergedCliCapsuleContext({ stdinData: fresh, localMetrics, snapshot });
  assert.deepEqual(evaluateCliSessionBudget(20, current.sessionCost, localMetrics), unknown);
  const args = ['--session-budget-usd=20', '--no-color'];
  assert.deepEqual(JSON.parse(await run([...args, '--json'], fresh)).sessionBudget, unknown);
  assert.match(await run(args, fresh), /--\/\$20$/);
});

test('JSON adds only the configured sessionBudget and retains the original cost payload', async (t) => {
  const run = captureStatusLine(t);
  const data = { cost: { total_usd: 14.25 } };
  const original = JSON.parse(await run(['--json'], data));
  const invalid = JSON.parse(await run(['--json', '--session-budget-usd=abc'], data));
  assert.equal('sessionBudget' in original, false);
  assert.equal('sessionBudget' in invalid, false);
  const { sessionBudget, ...rest } = JSON.parse(await run(['--json', '--session-budget-usd', '20'], data));
  assert.deepEqual(sessionBudget, {
    limitUsd: 20, spentUsd: 14.25, remainingUsd: 5.75, usedPct: 71.25,
    exceeded: false, pricingCoverage: 'unknown',
  });
  assert.deepEqual({ ...rest, timestamp: original.timestamp }, original);
});

test('budget indicator uses warning and danger colors and honors both color opt-outs', async (t) => {
  const run = captureStatusLine(t);
  const data = { cost: { total_usd: 14.25 } };
  const args = ['--session-budget-usd=20', '--preset', 'balanced'];
  const colored = await run(args, data);
  assert.ok(colored.endsWith(`${CLI_SGR_PALETTE.warn}$14.25/$20${CLI_SGR_PALETTE.reset}`));
  const above = await run(args, { cost: { total_usd: 21.4 } });
  assert.ok(above.endsWith(`${CLI_SGR_PALETTE.danger}! $21.40/$20${CLI_SGR_PALETTE.reset}`));
  const plain = await run([...args, '--no-color'], data);
  assert.doesNotMatch(plain, /\x1b/);
  assert.match(plain, /\$14\.25\/\$20$/);
  assert.equal(plain.split('$14.25').length, 2);
  assert.equal(await run([...args, '--slots', 'session_cost', '--no-color'], data), '$14.25/$20');
  assert.doesNotMatch(await run(['--no-color'], data), /\/\$20/);
  process.env.NO_COLOR = '1';
  t.after(() => { delete process.env.NO_COLOR; });
  assert.equal(await run(args, data), plain);
});

test('budget reserves visible columns including the separator and falls back safely on narrow terminals', async (t) => {
  const run = captureStatusLine(t);
  const args = ['--session-budget-usd=12.5', '--lang', 'zh-CN', '--preset', 'full'];
  const data = {
    model: { display_name: '测试模型 (High)' },
    cost: { total_usd: 12.5 },
    context_window: { used_percentage: 37 },
  };
  const indicator = '! $12.50/$12.5';
  for (const flags of [args, [...args, '--no-color']]) {
    for (const width of [1, 4, 8, 12, 15, 18, 20, 24, 32, 48, 72, 120]) {
      const line = await run(flags, { ...data, terminal_width: width });
      assert.ok(cliDisplayWidth(line) < width, `width ${width}: ${line}`);
      const plain = line.replace(/\x1b\[[0-9;]*m/g, '');
      if (width > indicator.length) assert.ok(plain.endsWith(indicator), plain);
      if (width === 15) assert.equal(plain, indicator);
      if (width === 120) assert.match(plain, /测试模型.* \| ! /);
    }
  }
});

test('transcript and memo count priced and unpriced steps, skip failures and tolerate legacy entries', async (t) => {
  const run = captureStatusLine(t);
  const cliRoot = join(root, 'antigravity-cli');
  const cid = '12345678-1234-4123-8123-123456789abc';
  const stdinData = { conversation_id: cid, cost: { total_usd: 99 } };
  const logs = join(cliRoot, 'brain', cid, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  mkdirSync(join(cliRoot, 'conversations'), { recursive: true });
  writeFileSync(join(cliRoot, 'conversations', `${cid}.pb`), '');
  const unpricedStep = { model: 'no-price-model', input_tokens: 1_000 };
  const steps = [
    { type: 'ERROR_MESSAGE', content: '503 Service Unavailable' },
    { type: 'USER_INPUT', content: 'retry' },
    { model: 'gemini-2.5-pro', input_tokens: 1_000_000 },
    unpricedStep,
  ];
  const transcript = join(logs, 'transcript.jsonl');
  const args = ['--session-budget-usd=20', '--no-color'];
  writeFileSync(transcript, JSON.stringify(unpricedStep));
  const unpriced = JSON.parse(await run([...args, '--json'], { conversation_id: cid }));
  assert.equal(unpriced.sessionBudget.spentUsd, null);
  assert.equal(unpriced.sessionBudget.pricingCoverage, 'unknown');

  writeFileSync(transcript, steps.map((step) => JSON.stringify(step)).join('\n'));
  const metrics = resolveCliLocalSessionMetrics({ cliRoot, stdinData });
  assert.equal(metrics.sessionAnomalyCount, 1);
  assert.equal(metrics.stepCount, 2);
  assert.equal(metrics.pricedStepCount, 1);
  assert.equal(metrics.unpricedStepCount, 1);
  assert.ok(metrics.sessionCost > 0);
  const memoFile = join(root, 'cli-statusline-traj-memo.json');
  const entry = JSON.parse(readFileSync(memoFile, 'utf8')).entries[cid];
  assert.equal(entry.metrics.pricedStepCount, 1);
  assert.equal(entry.metrics.unpricedStepCount, 1);
  const cached = JSON.parse(await run([...args, '--json'], stdinData));
  assert.equal(cached.sessionBudget.spentUsd, metrics.sessionCost);
  assert.equal(cached.sessionBudget.pricingCoverage, 'partial');
  assert.match(await run(args, stdinData), /\$[\d.]+\+\/\$20$/);

  delete entry.metrics.pricedStepCount;
  delete entry.metrics.unpricedStepCount;
  entry.metrics.sessionCost = 7;
  writeFileSync(memoFile, JSON.stringify(entry));
  const legacy = JSON.parse(await run([...args, '--json'], stdinData));
  assert.equal(legacy.sessionBudget.spentUsd, 7);
  assert.equal(legacy.sessionBudget.pricingCoverage, 'unknown');
});
