import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockDom } from './mock-dom.mjs';
import { backendHarness } from './backend-harness.mjs';

test('quotas.accountSnapshots records per-account quota snapshots across account switches', async () => {
  const nowMs = Date.now();
  const reset5hIso = new Date(nowMs + 3 * 3600_000).toISOString();
  const resetWkIso = new Date(nowMs + 5 * 24 * 3600_000).toISOString();
  const makeQuota = (rem5h, remWk) => ({
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-5h', window: '5h', remainingFraction: rem5h, resetTime: reset5hIso },
          { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: remWk, resetTime: resetWkIso },
        ],
      },
    ],
  });

  const h = backendHarness({
    userStatus: { email: 'alice@example.com', userTier: { name: 'Google AI Ultra' } },
    quotaSummary: makeQuota(0.8, 0.9),
  });

  const pAlice = JSON.parse((await h.executeTelemetryAction({ range: 'today' })).body);
  assert.equal(pAlice.quotas.accountSnapshots.length, 1);
  assert.equal(pAlice.quotas.accountSnapshots[0].email, 'alice@example.com');
  assert.equal(pAlice.quotas.accountSnapshots[0].pools[0].remainingPct, 80);

  h.state.userStatus = { email: 'bob@example.com', userTier: { name: 'Google AI Pro' } };
  h.state.quotaSummary = makeQuota(0.45, 0.7);
  const pBob = JSON.parse((await h.executeTelemetryAction({ range: 'today' })).body);
  assert.equal(pBob.quotas.accountSnapshots.length, 2);
  assert.equal(pBob.quotas.accountSnapshots[0].email, 'bob@example.com');
  assert.equal(pBob.quotas.accountSnapshots[0].pools[0].remainingPct, 45);
  assert.equal(pBob.quotas.accountSnapshots[1].email, 'alice@example.com');
  assert.equal(pBob.quotas.accountSnapshots[1].pools[0].remainingPct, 80);
  assert.equal(pBob.quotas.accountSnapshots[1].tierName, 'Google AI Ultra');
});

test('QuotaPoolsWidget renders 2-column grid of other account snapshots with 5h/weekly limits and excludes Claude pools', async () => {
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  const { document, window } = createMockDom();
  globalThis.document = document;
  globalThis.window = window;

  try {
    const { setI18nLanguage } = await import('../src/i18n/index.js');
    const { QuotaPoolsWidget } = await import('../src/components/widgets/QuotaPoolsWidget.js');
    setI18nLanguage('zh-CN');

    const nowMs = Date.now();
    const reset5h = new Date(nowMs + 2 * 3600_000).toISOString();
    const resetWk = new Date(nowMs + 4 * 24 * 3600_000).toISOString();

    const widget = QuotaPoolsWidget({ compactHover: false, preview: false });
    widget.refs.update({
      data: {
        settings: { experimentalQuotaReservation: false, quotaDisplayMode: 'remaining' },
        account: { status: 'signedIn', email: 'alice@example.com', tierName: 'Google AI Ultra' },
        quotas: {
          pools: [
            { poolKey: 'Gemini', poolLabel: 'Gemini', usedPct: 10, remainingPct: 90, weeklyUsedPct: 20, weeklyRemainingPct: 80, resetTime: reset5h, weeklyResetTime: resetWk },
          ],
          accountSnapshots: [
            {
              email: 'alice@example.com',
              fetchedAtMs: nowMs,
              pools: [{ poolKey: 'Gemini', poolLabel: 'Gemini', usedPct: 10, remainingPct: 90 }],
            },
            {
              email: 'bob@example.com',
              fetchedAtMs: nowMs - 120_000,
              pools: [
                { poolKey: 'Gemini', poolLabel: 'Gemini', usedPct: 25, remainingPct: 75, weeklyUsedPct: 40, weeklyRemainingPct: 60, resetTime: reset5h, weeklyResetTime: resetWk },
                { poolKey: 'Claude & GPT', poolLabel: 'Claude & GPT', family: 'Claude & GPT', usedPct: 50, remainingPct: 50 },
              ],
            },
            {
              email: 'carol@example.com',
              fetchedAtMs: nowMs - 300_000,
              pools: [
                { poolKey: 'Gemini', poolLabel: 'Gemini', usedPct: 5, remainingPct: 95, weeklyUsedPct: 10, weeklyRemainingPct: 90, resetTime: reset5h, weeklyResetTime: resetWk },
              ],
            },
          ],
        },
      },
      minuteTick: 1,
    });

    assert.equal(widget.refs.otherAccountsSectionEl.hasAttribute('hidden'), false);
    const cards = widget.refs.otherAccountsGridEl.querySelectorAll('.quota-other-account-card');
    assert.equal(cards.length, 2);
    assert.match(cards[0].textContent, /bob@example\.com/);
    assert.match(cards[0].textContent, /75\.0%/);
    assert.match(cards[0].textContent, /60\.0%/);
    assert.doesNotMatch(cards[0].textContent, /Claude/);
    assert.match(cards[1].textContent, /carol@example\.com/);
    assert.match(cards[1].textContent, /95\.0%/);

    widget.destroy();
  } finally {
    globalThis.document = origDocument;
    globalThis.window = origWindow;
  }
});
