import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMultiAccountCoverageForecast } from '../backend/telemetry/coverage-forecast.mjs';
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
  assert.ok(forecast.days[0].demandTokens > 0 && forecast.days[0].demandTokens <= 10_000_000);
  assert.equal(forecast.days[1].status, 'risk');
  assert.ok(forecast.days[1].shortfallTokens > 0);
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

    // Click a reset day cell (with Gemini logo badge) and verify it activates cleanly without throwing
    const resetIdx = forecast.days.findIndex((d) => Array.isArray(d.resets) && d.resets.length > 0);
    assert.ok(resetIdx >= 0);
    cells[resetIdx].dispatchEvent({ type: 'click', target: cells[resetIdx] });
    assert.equal(cells[resetIdx].classList.contains('is-selected'), true);
    assert.equal(cells[0].classList.contains('is-selected'), false);
    const resetDetailEl = card.el.querySelector('.cons-fc-detail');
    assert.ok(resetDetailEl.textContent.includes(forecast.days[resetIdx].date));
    assert.ok(resetDetailEl.querySelector('.cons-fc-detail-resets svg.cons-fc-gemini-logo'));

    // Click an active intraday slot, then re-update and verify intraday selection persists
    activeSlot.dispatchEvent({ type: 'click', target: activeSlot });
    card.refs.update({ forecast });
    const refreshedSlot = card.el.querySelector(`button.cons-fc-intraday-cell[data-slot-id="${activeSlot.getAttribute('data-slot-id')}"]`);
    assert.equal(refreshedSlot.classList.contains('is-selected'), true);
    assert.equal(card.el.querySelector('.cons-fc-grid').querySelectorAll('.cons-fc-cell.is-selected').length, 0);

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

test('buildMultiAccountCoverageForecast keeps today remaining demand aligned with intraday slots late at night so tomorrow is not falsely flagged as risk', () => {
  // 22:38 local time on 2026-12-05 (1.37h left today)
  const nowMs = new Date(2026, 11, 5, 22, 38, 0).getTime();
  const recentDailyTokens = makeRecentUsage(nowMs, 128_000_000);
  const hourlyTokens = new Array(24).fill(0);
  hourlyTokens[19] = 2_000_000;
  hourlyTokens[20] = 2_500_000;
  hourlyTokens[21] = 2_500_000;
  hourlyTokens[22] = 1_500_000;
  recentDailyTokens[13].tokens = hourlyTokens.reduce((s, v) => s + v, 0);
  recentDailyTokens[13].hourlyTokens = hourlyTokens;

  const accountSnapshots = [
    {
      email: 'yuifuentez@gmail.com',
      tierName: 'Google AI Pro',
      planName: 'Pro',
      pools: [
        {
          poolKey: 'Gemini',
          poolLabel: 'Gemini',
          hasWeekly: true,
          has5h: true,
          remainingFraction: 0.975,
          resetTime: new Date(nowMs + 4 * 3600_000).toISOString(),
          weeklyRemainingFraction: 0.276, // ~83.8M
          weeklyResetTime: new Date(2026, 11, 9, 12, 43, 0).toISOString(),
          rateEstimate: { eqFull5hTokens: 49_265_954, eqFullWeeklyTokens: 303_556_578 },
        },
      ],
    },
    {
      email: 'amasun007@gmail.com',
      tierName: 'Google AI Pro',
      planName: 'Pro',
      pools: [
        {
          poolKey: 'Gemini',
          poolLabel: 'Gemini',
          hasWeekly: true,
          has5h: true,
          remainingFraction: 0,
          weeklyRemainingFraction: 0,
          weeklyResetTime: new Date(2026, 11, 8, 14, 14, 0).toISOString(),
          rateEstimate: { eqFull5hTokens: 73_522_211, eqFullWeeklyTokens: 332_292_673 },
        },
      ],
    },
    {
      email: 'steadhamshurtliff@gmail.com',
      tierName: 'Google AI Pro',
      planName: 'Pro',
      pools: [
        {
          poolKey: 'Gemini',
          poolLabel: 'Gemini',
          hasWeekly: true,
          has5h: true,
          remainingFraction: 0.007,
          resetTime: new Date(nowMs - 3600_000).toISOString(),
          weeklyRemainingFraction: 0.368, // ~85.6M
          weeklyResetTime: new Date(2026, 11, 10, 11, 58, 0).toISOString(),
          rateEstimate: { eqFull5hTokens: 49_004_232, eqFullWeeklyTokens: 232_566_929 },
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

  const intradayRemainingDemand = forecast.intraday.slots
    .filter((s) => !s.isPast)
    .reduce((sum, s) => sum + s.demandTokens, 0);

  assert.equal(forecast.days[0].demandTokens, intradayRemainingDemand);
  assert.ok(forecast.days[0].demandTokens < 20_000_000);
  // Combined remaining ~169M easily covers tonight (~5M) + tomorrow (~128M)
  assert.equal(forecast.days[1].shortfallTokens, 0);
  assert.notEqual(forecast.days[1].status, 'risk');
});

test('buildMultiAccountCoverageForecast adapts remaining-hour demand to recent hours usage pace today', () => {
  const nowMs = new Date(2026, 11, 5, 22, 0, 0).getTime(); // 2 hours remaining today

  const makeScenario = (recentHourlyTokens) => {
    const recentDailyTokens = makeRecentUsage(nowMs, 120_000_000);
    const hourlyTokens = new Array(24).fill(0);
    for (let h = 16; h <= 21; h += 1) {
      hourlyTokens[h] = recentHourlyTokens;
    }
    recentDailyTokens[13].tokens = hourlyTokens.reduce((s, v) => s + v, 0);
    recentDailyTokens[13].hourlyTokens = hourlyTokens;
    return buildMultiAccountCoverageForecast({
      nowMs,
      recentDailyTokens,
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
              remainingFraction: 1,
              weeklyRemainingFraction: 1,
              weeklyResetTime: new Date(nowMs + 5 * DAY_MS).toISOString(),
              rateEstimate: { eqFull5hTokens: 60_000_000, eqFullWeeklyTokens: 300_000_000 },
            },
          ],
        },
      ],
    });
  };

  const lightForecast = makeScenario(1_000_000);
  const heavyForecast = makeScenario(15_000_000);

  const lightLastSlot = lightForecast.intraday.slots[4];
  const heavyLastSlot = heavyForecast.intraday.slots[4];
  assert.ok(heavyLastSlot.demandTokens > lightLastSlot.demandTokens);
  assert.equal(lightForecast.days[0].demandTokens, lightLastSlot.demandTokens);
  assert.equal(heavyForecast.days[0].demandTokens, heavyLastSlot.demandTokens);
});

test('buildMultiAccountCoverageForecast marks unheated rolling-cycle accounts as standby and locks reset +7d from first simulated use', () => {
  const nowMs = new Date(2026, 11, 28, 0, 36, 0).getTime();
  const recentDailyTokens = makeRecentUsage(nowMs, 100_000_000);

  const forecast = buildMultiAccountCoverageForecast({
    nowMs,
    horizonDays: 14,
    recentDailyTokens,
    accountSnapshots: [
      {
        email: 'active@example.com',
        tierName: 'Google AI Pro',
        planName: 'Pro',
        fetchedAtMs: nowMs,
        pools: [
          {
            poolKey: 'Gemini',
            poolLabel: 'Gemini',
            hasWeekly: true,
            weeklyRemainingFraction: 0.2, // 40M left
            weeklyResetTime: new Date(nowMs + 3 * DAY_MS).toISOString(),
            rateEstimate: { eqFullWeeklyTokens: 200_000_000 },
          },
        ],
      },
      {
        email: 'standby@example.com',
        tierName: 'Google AI Pro',
        planName: 'Pro',
        fetchedAtMs: nowMs - 2 * 60_000,
        pools: [
          {
            poolKey: 'Gemini',
            poolLabel: 'Gemini',
            hasWeekly: true,
            weeklyRemainingFraction: 1, // 100% full, unheated -> reset_at == observedAt + 7d
            weeklyResetTime: new Date(nowMs - 2 * 60_000 + 7 * DAY_MS).toISOString(),
            rateEstimate: { eqFullWeeklyTokens: 200_000_000 },
          },
        ],
      },
    ],
  });

  const standbyAcc = forecast.accounts.find((a) => a.email === 'standby@example.com');
  assert.equal(standbyAcc.isStandby, true);
  assert.equal(standbyAcc.nextResetMs, null);
  assert.equal(forecast.days[0].resets.length, 0);
  // Active account (40M) is exhausted on day 0, so standby activates on day 0 -> resets 7 days later (day 7)
  assert.ok(forecast.days[7].resets.some((r) => r.email === 'standby@example.com'));
  assert.equal(forecast.days[0].contributors.some((c) => c.email === 'standby@example.com'), true);
});

test('readCockpitToolsQuotaObservations & mergeCockpitToolsObservationsIntoSnapshots sync fresher SQLite observations', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const {
    readCockpitToolsQuotaObservations,
    mergeCockpitToolsObservationsIntoSnapshots,
    clearAccountQuotaSnapshotsMemo,
  } = await import('../backend/telemetry/fork-account-snapshots.mjs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-sync-test-'));
  try {
    const accDb = new DatabaseSync(path.join(tmpDir, 'antigravity_accounts.sqlite'));
    accDb.exec(`
      CREATE TABLE summaries (
        source INTEGER NOT NULL, position INTEGER NOT NULL,
        account_id TEXT NOT NULL, email TEXT NOT NULL, name TEXT,
        created_at INTEGER NOT NULL, last_used INTEGER NOT NULL,
        plan_type TEXT
      );
    `);
    accDb
      .prepare('INSERT INTO summaries VALUES (0, 0, ?, ?, ?, ?, ?, ?)')
      .run('aid-1', 'stale@example.com', 'Stale', 1000, 2000, 'Pro');
    accDb
      .prepare('INSERT INTO summaries VALUES (0, 1, ?, ?, ?, ?, ?, ?)')
      .run('aid-2', 'new@example.com', 'New', 1000, 2000, 'Ultra');
    accDb.close();

    const obsMs = Date.UTC(2026, 11, 28, 0, 35, 0);
    const rstWkMs = Date.UTC(2026, 11, 31, 18, 25, 0);
    const rst5hMs = Date.UTC(2026, 11, 28, 5, 35, 0);

    const histDb = new DatabaseSync(path.join(tmpDir, 'platform-quota-history-v1.sqlite'));
    histDb.exec(`
      CREATE TABLE quota_observations (
        platform TEXT NOT NULL, account_id TEXT NOT NULL, account_created_at INTEGER NOT NULL,
        metric TEXT NOT NULL, label TEXT NOT NULL, observed_at INTEGER NOT NULL,
        remaining INTEGER NOT NULL, reset_at INTEGER
      );
    `);
    const ins = histDb.prepare('INSERT INTO quota_observations VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    ins.run('antigravity', 'aid-1', 1000, 'gemini-5h', '5h', obsMs, 80, rst5hMs);
    ins.run('antigravity', 'aid-1', 1000, 'gemini-weekly', 'wk', obsMs, 65, rstWkMs);
    ins.run('antigravity', 'aid-2', 1000, 'gemini-weekly', 'wk', obsMs, 100, obsMs + 7 * DAY_MS);
    histDb.close();

    clearAccountQuotaSnapshotsMemo();
    const obsMap = readCockpitToolsQuotaObservations(tmpDir);
    assert.equal(obsMap.size, 2);

    const merged = mergeCockpitToolsObservationsIntoSnapshots(
      [
        {
          email: 'stale@example.com',
          fetchedAtMs: obsMs - 3600_000,
          pools: [
            {
              poolKey: 'Gemini',
              poolLabel: 'Gemini',
              hasWeekly: true,
              weeklyRemainingPct: 10,
              weeklyRemainingFraction: 0.1,
              weeklyResetTime: new Date(obsMs - 1000).toISOString(),
              rateEstimate: { eqFullWeeklyTokens: 123_000_000 },
            },
          ],
        },
      ],
      obsMap
    );

    assert.equal(merged.length, 2);
    const updatedStale = merged.find((s) => s.email === 'stale@example.com');
    assert.equal(updatedStale.fetchedAtMs, obsMs);
    assert.equal(updatedStale.pools[0].weeklyRemainingPct, 65);
    assert.equal(updatedStale.pools[0].weeklyResetTime, new Date(rstWkMs).toISOString());
    assert.equal(updatedStale.pools[0].rateEstimate.eqFullWeeklyTokens, 123_000_000);

    const addedNew = merged.find((s) => s.email === 'new@example.com');
    assert.equal(addedNew.planName, 'Ultra');
    assert.equal(addedNew.pools[0].weeklyRemainingPct, 100);
  } finally {
    clearAccountQuotaSnapshotsMemo();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
