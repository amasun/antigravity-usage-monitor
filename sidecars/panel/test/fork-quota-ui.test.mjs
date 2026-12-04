import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockDom } from './mock-dom.mjs';

test('QuotaPoolsWidget supports quotaDisplayMode="remaining" for both percentage text and progress bar fill', async () => {
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  const { document, window } = createMockDom();
  globalThis.document = document;
  globalThis.window = window;

  try {
    const { setI18nLanguage } = await import('../src/i18n/index.js');
    const { QuotaPoolsWidget } = await import('../src/components/widgets/QuotaPoolsWidget.js');
    setI18nLanguage('zh-CN');

    const widget = QuotaPoolsWidget();
    const baseData = {
      settings: {
        experimentalQuotaReservation: false,
        quotaDisplayMode: 'remaining',
      },
      account: { tierName: 'Google AI Pro' },
      quotas: {
        pools: [
          {
            poolKey: 'Gemini',
            poolLabel: 'Gemini',
            family: 'Gemini',
            usedPct: 4.1,
            remainingPct: 95.9,
            reservedPct: 1.0,
            reservedLeaseCount: 1,
            resetTime: new Date(Date.now() + 3 * 3600 * 1000).toISOString(),
            weeklyUsedPct: 86.0,
            weeklyRemainingPct: 14.0,
            weeklyReservedPct: 0.5,
            weeklyReservedLeaseCount: 1,
            weeklyResetTime: new Date(Date.now() + 5 * 24 * 3600 * 1000).toISOString(),
          },
        ],
        weekly: { isOfficial: true },
      },
    };

    widget.refs.update({ data: baseData, minuteTick: 1 });
    const metas = widget.el.querySelectorAll('.quota-win-meta');
    assert.equal(metas.length, 2);
    assert.match(metas[0].textContent, /· 剩余 95\.9%$/);
    assert.match(metas[1].textContent, /· 剩余 14\.0%$/);

    const fills = widget.el.querySelectorAll('.progress-fill');
    assert.equal(fills[0].style.getPropertyValue('--fill-w'), '95.9%');
    assert.equal(fills[0].classList.contains('tone-warn'), false);
    assert.equal(fills[0].classList.contains('tone-danger'), false);
    assert.equal(fills[1].style.getPropertyValue('--fill-w'), '14%');
    assert.equal(fills[1].classList.contains('tone-danger'), true);

    setI18nLanguage('en-US');
    widget.refs.update({
      data: {
        ...baseData,
        settings: { experimentalQuotaReservation: true, quotaDisplayMode: 'remaining' },
      },
      minuteTick: 3,
    });
    const metasEn = widget.el.querySelectorAll('.quota-win-meta');
    assert.match(metasEn[0].textContent, /· 95\.9% left$/);

    setI18nLanguage('zh-CN');
    widget.refs.update({
      data: {
        ...baseData,
        settings: { experimentalQuotaReservation: false, quotaDisplayMode: 'used' },
      },
      minuteTick: 4,
    });
    const metasUsed = widget.el.querySelectorAll('.quota-win-meta');
    assert.match(metasUsed[0].textContent, /· 已用 4\.1%$/);
    assert.equal(fills[0].style.getPropertyValue('--fill-w'), '4.1%');

    widget.destroy();
  } finally {
    globalThis.document = origDocument;
    globalThis.window = origWindow;
  }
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
