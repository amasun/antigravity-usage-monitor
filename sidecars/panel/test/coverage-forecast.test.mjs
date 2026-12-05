import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMultiAccountCoverageForecast } from '../backend/coverage-forecast.mjs';
import { createMockDom } from './mock-dom.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;

function makeRecentUsage(nowMs, dailyTokens = 10_000_000) {
  const todayStart = new Date(nowMs);
  todayStart.setHours(0, 0, 0, 0);
  const base = todayStart.getTime() - 13 * DAY_MS;
  return Array.from({ length: 14 }, (_, idx) => {
    const dayStartMs = base + idx * DAY_MS;
    const d = new Date(dayStartMs);
    const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    return {
      date,
      dayStartMs,
      dayOfWeek: d.getDay(),
      tokens: idx === 13 ? 0 : dailyTokens,
    };
  });
}

test('buildMultiAccountCoverageForecast covers 14 days cleanly when staggered accounts replenish before exhaustion', () => {
  const nowMs = new Date(2026, 11, 3, 15, 0, 0).getTime();
  const recentDailyTokens = makeRecentUsage(nowMs, 10_000_000);

  const accountSnapshots = [
    {
      email: 'alice@example.com',
      tierName: 'Google AI Pro',
      planName: 'Pro',
      pools: [
        {
          poolKey: 'Gemini',
          poolLabel: 'Gemini',
          hasWeekly: true,
          weeklyRemainingFraction: 0.5, // 35M left
          weeklyResetTime: new Date(nowMs + 3 * DAY_MS).toISOString(),
          rateEstimate: { eqFullWeeklyTokens: 70_000_000 },
        },
      ],
    },
    {
      email: 'bob@example.com',
      tierName: 'Google AI Pro',
      planName: 'Pro',
      pools: [
        {
          poolKey: 'Gemini',
          poolLabel: 'Gemini',
          hasWeekly: true,
          weeklyRemainingFraction: 0.5, // 35M left
          weeklyResetTime: new Date(nowMs + 6 * DAY_MS).toISOString(),
          rateEstimate: { eqFullWeeklyTokens: 70_000_000 },
        },
      ],
    },
  ];

  const forecast = buildMultiAccountCoverageForecast({
    accountSnapshots,
    recentDailyTokens,
    nowMs,
    horizonDays: 14,
  });

  assert.equal(forecast.status, 'ready');
  assert.equal(forecast.days.length, 14);
  assert.equal(forecast.riskDayCount, 0);
  assert.equal(forecast.continuousSafeDays, 14);
  assert.equal(forecast.firstRiskDate, null);
  assert.ok(forecast.days.some((d) => d.resets.length > 0));
});

test('buildMultiAccountCoverageForecast flags risk days when combined accounts exhaust before next reset and recovers after reset', () => {
  const nowMs = new Date(2026, 11, 3, 10, 0, 0).getTime();
  const recentDailyTokens = makeRecentUsage(nowMs, 10_000_000);

  // Two accounts with only 12M combined left, next reset in 4 days -> day 0 covered (10M), day 1 risk (only 2M left, 8M shortfall), day 2-3 risk, day 4 reset recovers!
  const accountSnapshots = [
    {
      email: 'alice@example.com',
      tierName: 'Google AI Pro',
      planName: 'Pro',
      pools: [
        {
          poolKey: 'Gemini',
          poolLabel: 'Gemini',
          hasWeekly: true,
          weeklyRemainingFraction: 0.1, // 8M
          weeklyResetTime: new Date(nowMs + 4 * DAY_MS).toISOString(),
          rateEstimate: { eqFullWeeklyTokens: 80_000_000 },
        },
      ],
    },
    {
      email: 'bob@example.com',
      tierName: 'Google AI Pro',
      planName: 'Pro',
      pools: [
        {
          poolKey: 'Gemini',
          poolLabel: 'Gemini',
          hasWeekly: true,
          weeklyRemainingFraction: 0.05, // 4M
          weeklyResetTime: new Date(nowMs + 5 * DAY_MS).toISOString(),
          rateEstimate: { eqFullWeeklyTokens: 80_000_000 },
        },
      ],
    },
  ];

  const forecast = buildMultiAccountCoverageForecast({
    accountSnapshots,
    recentDailyTokens,
    nowMs,
    horizonDays: 14,
  });

  assert.equal(forecast.status, 'ready');
  assert.equal(forecast.continuousSafeDays, 1);
  assert.ok(forecast.riskDayCount >= 2);
  assert.equal(forecast.days[0].status, 'tight');
  assert.equal(forecast.days[1].status, 'risk');
  assert.equal(forecast.days[1].shortfallTokens, 8_000_000);
  assert.equal(forecast.firstRiskDate, forecast.days[1].date);
  assert.equal(forecast.days[4].status, 'safe');
  assert.ok(forecast.days[4].resets.some((r) => r.email === 'alice@example.com'));
});

test('buildMultiAccountCoverageForecast handles mixed 30-day monthly and 7-day weekly cycles plus stale past-reset snapshots', () => {
  const nowMs = new Date(2026, 11, 3, 12, 0, 0).getTime();
  const recentDailyTokens = makeRecentUsage(nowMs, 5_000_000);

  const accountSnapshots = [
    {
      email: 'monthly@example.com',
      tierName: 'Google AI Ultra Monthly',
      planName: 'Ultra Monthly',
      pools: [
        {
          poolKey: 'Gemini',
          poolLabel: 'Gemini',
          hasWeekly: true,
          weeklyRemainingFraction: 0.5,
          weeklyResetTime: new Date(nowMs + 20 * DAY_MS).toISOString(),
          rateEstimate: { eqFullWeeklyTokens: 200_000_000 },
        },
      ],
    },
    {
      email: 'stale@example.com',
      tierName: 'Google AI Pro',
      planName: 'Pro',
      pools: [
        {
          poolKey: 'Gemini',
          poolLabel: 'Gemini',
          hasWeekly: true,
          weeklyRemainingFraction: 0, // was 0 before reset, but resetTime already passed!
          weeklyResetTime: new Date(nowMs - 1 * DAY_MS).toISOString(),
          rateEstimate: { eqFullWeeklyTokens: 50_000_000 },
        },
      ],
    },
  ];

  const forecast = buildMultiAccountCoverageForecast({
    accountSnapshots,
    recentDailyTokens,
    nowMs,
    horizonDays: 14,
  });

  assert.equal(forecast.status, 'ready');
  const monthlyAcc = forecast.accounts.find((a) => a.email === 'monthly@example.com');
  const staleAcc = forecast.accounts.find((a) => a.email === 'stale@example.com');
  assert.equal(monthlyAcc.cycleDays, 30);
  assert.equal(staleAcc.cycleDays, 7);
  // Stale account passed its resetTime -> refreshed to 100%
  assert.equal(staleAcc.remainingPct, 100);
  assert.equal(forecast.riskDayCount, 0);
});

test('CoverageForecastCalendar renders 14 day cells, highlights risk days, and updates detail strip on click', async () => {
  const prevDoc = globalThis.document;
  const { document: doc } = createMockDom();
  globalThis.document = doc;
  try {
    const { CoverageForecastCalendar } = await import(
      '../src/components/widgets/CoverageForecastCalendar.js'
    );
    const nowMs = new Date(2026, 11, 3, 10, 0, 0).getTime();
    const forecast = buildMultiAccountCoverageForecast({
      nowMs,
      horizonDays: 14,
      recentDailyTokens: makeRecentUsage(nowMs, 10_000_000),
      accountSnapshots: [
        {
          email: 'alice@example.com',
          tierName: 'Google AI Pro',
          planName: 'Pro',
          pools: [
            {
              poolKey: 'Gemini',
              poolLabel: 'Gemini',
              hasWeekly: true,
              weeklyRemainingFraction: 0.1,
              weeklyResetTime: new Date(nowMs + 4 * DAY_MS).toISOString(),
              rateEstimate: { eqFullWeeklyTokens: 80_000_000 },
            },
          ],
        },
      ],
    });

    const card = CoverageForecastCalendar();
    card.refs.update({ forecast });

    const cells = card.el.querySelector('.cons-fc-grid').querySelectorAll('.cons-fc-cell');
    assert.equal(cells.length, 14);
    assert.equal(card.el.querySelectorAll('.cons-fc-intraday-cell').length, 5);
    assert.equal(card.el.querySelectorAll('.cons-fc-bar-track').length, 19);
    assert.equal(card.el.querySelectorAll('.cons-fc-bar-fill').length, 19);
    assert.ok(card.el.querySelectorAll('.cons-fc-cell.is-risk').length >= 1);
    assert.ok(cells[4].querySelector('.cons-fc-cell-status').textContent.includes('%'));

    const resetDays = forecast.days.filter((d) => Array.isArray(d.resets) && d.resets.length > 0);
    assert.ok(resetDays.length >= 1);
    for (let idx = 0; idx < forecast.days.length; idx += 1) {
      const day = forecast.days[idx];
      const cell = cells[idx];
      const tag = cell.querySelector('.cons-fc-reset-tag');
      if (Array.isArray(day.resets) && day.resets.length > 0) {
        assert.ok(tag, `expected reset tag on ${day.date}`);
        assert.equal(tag.classList.contains('is-gemini'), true);
        const logo = tag.querySelector('svg.cons-fc-gemini-logo[data-icon="gemini-logo"]');
        assert.ok(logo, `expected gemini logo SVG on ${day.date}`);
        assert.ok(logo.querySelector('path'));
      } else {
        assert.equal(tag, null, `did not expect reset tag on ${day.date}`);
      }
    }

    // Click an active 5h intraday slot and verify detail switches to its label
    const activeSlot = card.el.querySelector('button.cons-fc-intraday-cell');
    assert.ok(activeSlot);
    activeSlot.dispatchEvent({ type: 'click', target: activeSlot });
    assert.ok(card.el.querySelector('.cons-fc-detail').textContent.includes(activeSlot.getAttribute('data-slot-id').slice(1)));

    // Click day 0 and verify detail switches to day 0 date
    cells[0].dispatchEvent({ type: 'click', target: cells[0] });
    assert.ok(card.el.querySelector('.cons-fc-detail').textContent.includes(forecast.days[0].date));
    card.destroy();
  } finally {
    globalThis.document = prevDoc;
  }
});

test('buildMultiAccountCoverageForecast simulates today 5h intraday blocks with past marking and 5h risk detection', () => {
  const nowMs = new Date(2026, 11, 3, 11, 0, 0).getTime();
  const recentDailyTokens = makeRecentUsage(nowMs, 30_000_000); // ~10M per 5h block

  const forecast = buildMultiAccountCoverageForecast({
    nowMs,
    recentDailyTokens,
    accountSnapshots: [
      {
        email: 'a@example.com',
        tierName: 'Google AI Pro',
        planName: 'Pro',
        pools: [
          {
            poolKey: 'Gemini',
            poolLabel: 'Gemini',
            hasWeekly: true,
            has5h: true,
            remainingFraction: 0.1, // only 2M left in 5h
            resetTime: new Date(nowMs + 6 * 3600_000).toISOString(), // resets at 17:00 (in 15-20 slot)
            weeklyRemainingFraction: 0.8,
            weeklyResetTime: new Date(nowMs + 5 * DAY_MS).toISOString(),
            rateEstimate: { eqFull5hTokens: 20_000_000, eqFullWeeklyTokens: 100_000_000 },
          },
        ],
      },
    ],
  });

  assert.equal(forecast.intraday.slots.length, 5);
  assert.equal(forecast.intraday.slots[0].status, 'past'); // 00-05
  assert.equal(forecast.intraday.slots[1].status, 'past'); // 05-10
  assert.equal(forecast.intraday.slots[2].isCurrent, true); // 10-15
  assert.equal(forecast.intraday.slots[2].status, 'risk'); // only 2M vs ~8M needed
  assert.equal(forecast.intraday.slots[3].status, 'safe'); // resets at 17:00 inside 15-20
  assert.ok(forecast.intraday.slots[3].resets.some((r) => r.kind === '5h'));
});

test('buildMultiAccountCoverageForecast excludes Claude & GPT pool when non-Claude pool exists so reset and capacity stay accurate', () => {
  const nowMs = new Date(2026, 11, 3, 16, 0, 0).getTime();
  const geminiResetIso = new Date(nowMs + 6 * DAY_MS).toISOString();
  const claudeResetIso = new Date(nowMs + 2 * DAY_MS).toISOString();

  const forecast = buildMultiAccountCoverageForecast({
    nowMs,
    recentDailyTokens: makeRecentUsage(nowMs, 20_000_000),
    accountSnapshots: [
      {
        email: 'user@example.com',
        tierName: 'Google AI Pro',
        planName: 'Pro',
        pools: [
          {
            poolKey: 'Gemini',
            poolLabel: 'Gemini',
            hasWeekly: true,
            has5h: true,
            remainingFraction: 0.3,
            weeklyRemainingFraction: 0.8,
            weeklyResetTime: geminiResetIso,
            rateEstimate: { eqFullWeeklyTokens: 300_000_000, eqFull5hTokens: 80_000_000 },
          },
          {
            poolKey: 'Claude & GPT',
            poolLabel: 'Claude & GPT',
            hasWeekly: true,
            has5h: true,
            remainingFraction: 1,
            weeklyRemainingFraction: 0.5,
            weeklyResetTime: claudeResetIso,
          },
        ],
      },
    ],
  });

  assert.equal(forecast.accounts.length, 1);
  assert.equal(forecast.accounts[0].fullCycleTokens, 300_000_000);
  assert.equal(forecast.accounts[0].nextResetMs, Date.parse(geminiResetIso));
  assert.equal(forecast.days[2].resets.length, 0);
});
