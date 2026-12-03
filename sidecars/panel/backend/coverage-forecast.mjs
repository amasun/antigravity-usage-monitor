/**
 * @fileoverview Multi-account token coverage & gap-risk forecast engine (`coverage-forecast.mjs`).
 * Combines each account's remaining quota, subscription cycle length, staggered reset schedule,
 * and recent daily token consumption habits to simulate day-by-day coverage over a 14-day horizon.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

function formatLocalDateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function getLocalDayStartMs(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function parseIsoMs(raw) {
  if (!raw) return null;
  const ms = Date.parse(String(raw));
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function resolveTierWeight(tierName = '', planName = '') {
  const combined = `${tierName} ${planName}`.toLowerCase();
  if (/ultra.*20|20x|g1-ultra-tier/.test(combined)) return 4;
  if (/ultra.*5|5x|ultra|g1-ultra-lite/.test(combined)) return 2;
  if (/free|starter/.test(combined)) return 0.25;
  return 1;
}

function resolveCycleDays(pool, tierName, planName, nowMs) {
  if (!pool.hasWeekly && pool.has5h) {
    return 1;
  }
  const combined = `${planName || ''} ${tierName || ''}`;
  const resetMs = parseIsoMs(pool.weeklyResetTime || pool.resetTime);
  if (resetMs) {
    const diff = resetMs - nowMs;
    if (diff > 10 * DAY_MS || /\b(month|monthly|30d)\b/i.test(combined)) {
      return 30;
    }
    if (diff > 7.5 * DAY_MS) {
      return 14;
    }
    return 7;
  }
  return /\b(month|monthly|30d)\b/i.test(combined) ? 30 : 7;
}

function resolvePoolRawFullTokens(pool) {
  const est = pool?.rateEstimate && typeof pool.rateEstimate === 'object' ? pool.rateEstimate : null;
  if (Number.isFinite(est?.eqFullWeeklyTokens) && est.eqFullWeeklyTokens > 0) {
    return Math.round(Number(est.eqFullWeeklyTokens));
  }
  const weeklyUsedPct = Number(pool?.weeklyUsedPct);
  const weeklyTokens = Number(pool?.cycleWeekly?.tokens);
  if (Number.isFinite(weeklyUsedPct) && weeklyUsedPct >= 5 && Number.isFinite(weeklyTokens) && weeklyTokens > 0) {
    return Math.round(weeklyTokens / (weeklyUsedPct / 100));
  }
  if (!pool?.hasWeekly && pool?.has5h) {
    if (Number.isFinite(est?.eqFull5hTokens) && est.eqFull5hTokens > 0) {
      return Math.round(Number(est.eqFull5hTokens) * 3);
    }
    const used5hPct = Number(pool?.usedPct);
    const tok5h = Number(pool?.cycle5h?.tokens);
    if (Number.isFinite(used5hPct) && used5hPct >= 5 && Number.isFinite(tok5h) && tok5h > 0) {
      return Math.round((tok5h / (used5hPct / 100)) * 3);
    }
  }
  return 0;
}

function resolvePoolRemainingFraction(pool) {
  if (Number.isFinite(Number(pool?.weeklyRemainingFraction))) {
    return clamp(Number(pool.weeklyRemainingFraction), 0, 1);
  }
  if (pool?.weeklyRemainingPct != null && Number.isFinite(Number(pool.weeklyRemainingPct))) {
    return clamp(Number(pool.weeklyRemainingPct) / 100, 0, 1);
  }
  if (Number.isFinite(Number(pool?.remainingFraction))) {
    return clamp(Number(pool.remainingFraction), 0, 1);
  }
  if (pool?.remainingPct != null && Number.isFinite(Number(pool.remainingPct))) {
    return clamp(Number(pool.remainingPct) / 100, 0, 1);
  }
  return 1;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function estimateUsageHabit(recentDailyTokens = [], nowMs = Date.now()) {
  const todayKey = formatLocalDateKey(nowMs);
  const todayStartMs = getLocalDayStartMs(nowMs);
  const elapsedFrac = clamp((nowMs - todayStartMs) / DAY_MS, 0.25, 1);

  const normalized = (Array.isArray(recentDailyTokens) ? recentDailyTokens : [])
    .filter((d) => d && typeof d === 'object' && d.date)
    .map((d) => ({
      date: String(d.date),
      dayStartMs: Number(d.dayStartMs || 0),
      dayOfWeek: Number.isInteger(d.dayOfWeek)
        ? d.dayOfWeek
        : new Date(Number(d.dayStartMs || Date.parse(d.date))).getDay(),
      tokens: Math.max(0, Number(d.tokens || 0)),
    }))
    .sort((a, b) => a.dayStartMs - b.dayStartMs);

  const todayEntry = normalized.find((d) => d.date === todayKey) || null;
  const todayUsedTokens = Math.round(todayEntry?.tokens || 0);

  const pastAll = normalized.filter((d) => d.date !== todayKey);
  const past7 = pastAll.slice(-7);
  const activePast7 = past7.filter((d) => d.tokens > 0);
  const activePast = activePast7.length >= 2 ? activePast7 : pastAll.filter((d) => d.tokens > 0);

  let avgDailyTokens = 0;
  if (activePast.length > 0) {
    const pastMean = activePast.reduce((s, d) => s + d.tokens, 0) / activePast.length;
    if (todayUsedTokens > pastMean * 0.5) {
      avgDailyTokens =
        (activePast.reduce((s, d) => s + d.tokens, 0) + todayUsedTokens) /
        (activePast.length + 1);
    } else {
      avgDailyTokens = pastMean;
    }
  } else if (todayUsedTokens > 0) {
    avgDailyTokens = todayUsedTokens / elapsedFrac;
  }

  avgDailyTokens = Math.round(avgDailyTokens);
  let weekdayBurnTokens = avgDailyTokens;
  let weekendBurnTokens = avgDailyTokens;

  if (avgDailyTokens > 0) {
    const activeWeekdays = activePast.filter((d) => d.dayOfWeek >= 1 && d.dayOfWeek <= 5);
    const activeWeekends = activePast.filter((d) => d.dayOfWeek === 0 || d.dayOfWeek === 6);
    if (activeWeekdays.length >= 2 && activeWeekends.length >= 1) {
      const wdMean = activeWeekdays.reduce((s, d) => s + d.tokens, 0) / activeWeekdays.length;
      const weMean = activeWeekends.reduce((s, d) => s + d.tokens, 0) / activeWeekends.length;
      weekdayBurnTokens = Math.round(clamp(wdMean, avgDailyTokens * 0.4, avgDailyTokens * 1.8));
      weekendBurnTokens = Math.round(clamp(weMean, avgDailyTokens * 0.4, avgDailyTokens * 1.8));
    }
  }

  return {
    avgDailyTokens,
    weekdayBurnTokens,
    weekendBurnTokens,
    todayUsedTokens,
    activeDaysSampled: activePast.length + (todayUsedTokens > 0 ? 1 : 0),
  };
}

/**
 * 结合多账号剩余配额、订阅刷新周期与近期日均消耗习惯，预测未来 N 天（默认 14 天）每日覆盖情况与断档风险。
 *
 * @param {{
 *   accountSnapshots?: Array<Record<string, any>>,
 *   recentDailyTokens?: Array<{ date: string, dayStartMs: number, dayOfWeek: number, tokens: number }>,
 *   nowMs?: number,
 *   horizonDays?: number,
 * }} [params]
 */
export function buildMultiAccountCoverageForecast({
  accountSnapshots = [],
  recentDailyTokens = [],
  nowMs = Date.now(),
  horizonDays = 14,
} = {}) {
  const safeHorizon = clamp(Math.round(Number(horizonDays || 14)), 7, 30);
  const habit = estimateUsageHabit(recentDailyTokens, nowMs);

  const rawSnapshots = Array.isArray(accountSnapshots) ? accountSnapshots : [];
  const rawPoolEntries = [];
  const unitCapacitySamples = [];

  for (const snap of rawSnapshots) {
    const email = String(snap?.email || '').trim();
    if (!email) continue;
    const tierName = String(snap?.tierName || '');
    const planName = String(snap?.planName || '');
    const tierWeight = resolveTierWeight(tierName, planName);
    const pools = Array.isArray(snap?.pools) ? snap.pools : [];

    for (const pool of pools) {
      if (!pool || pool.isAvailable === false) continue;
      if (!pool.hasWeekly && !pool.has5h && pool.weeklyRemainingPct == null && pool.remainingPct == null) {
        continue;
      }
      const rawFull = resolvePoolRawFullTokens(pool);
      const cycleDays = resolveCycleDays(pool, tierName, planName, nowMs);
      if (rawFull > 0) {
        unitCapacitySamples.push(rawFull / tierWeight);
      }
      rawPoolEntries.push({
        email,
        tierName,
        planName,
        tierWeight,
        pool,
        rawFull,
        cycleDays,
      });
    }
  }

  const medianUnitCap = median(unitCapacitySamples);
  const simPools = [];
  const accountSummaryMap = new Map();

  for (const item of rawPoolEntries) {
    const fullCycleTokens =
      item.rawFull > 0
        ? item.rawFull
        : medianUnitCap > 0
          ? Math.round(medianUnitCap * item.tierWeight)
          : 0;
    if (fullCycleTokens <= 0) continue;

    const cycleMs = item.cycleDays * DAY_MS;
    const rawResetMs = parseIsoMs(
      item.pool.hasWeekly ? item.pool.weeklyResetTime || item.pool.resetTime : item.pool.resetTime
    );
    let remFrac = resolvePoolRemainingFraction(item.pool);
    let nextResetMs = rawResetMs;
    if (nextResetMs !== null && nextResetMs <= nowMs) {
      const steps = Math.floor((nowMs - nextResetMs) / cycleMs) + 1;
      nextResetMs += steps * cycleMs;
      remFrac = 1;
    }

    const remainingTokens = Math.round(fullCycleTokens * remFrac);
    const poolLabel = String(item.pool.poolLabel || item.pool.family || item.pool.poolKey || 'Pool');

    simPools.push({
      email: item.email,
      planName: item.planName || item.tierName || '',
      tierName: item.tierName,
      poolLabel,
      cycleDays: item.cycleDays,
      cycleMs,
      fullCycleTokens,
      remainingTokens,
      nextResetMs,
    });

    const accKey = item.email.toLowerCase();
    let acc = accountSummaryMap.get(accKey);
    if (!acc) {
      acc = {
        email: item.email,
        planName: item.planName || item.tierName || '',
        tierName: item.tierName,
        cycleDays: item.cycleDays,
        remainingTokens: 0,
        fullCycleTokens: 0,
        nextResetMs: null,
      };
      accountSummaryMap.set(accKey, acc);
    }
    acc.remainingTokens += remainingTokens;
    acc.fullCycleTokens += fullCycleTokens;
    acc.cycleDays = Math.max(acc.cycleDays, item.cycleDays);
    if (nextResetMs !== null && (acc.nextResetMs === null || nextResetMs < acc.nextResetMs)) {
      acc.nextResetMs = nextResetMs;
    }
  }

  const accounts = Array.from(accountSummaryMap.values()).map((acc) => ({
    ...acc,
    remainingPct:
      acc.fullCycleTokens > 0
        ? Math.min(100, +((acc.remainingTokens / acc.fullCycleTokens) * 100).toFixed(1))
        : 0,
  }));

  const totalRemainingTokens = accounts.reduce((s, a) => s + a.remainingTokens, 0);
  const totalFullCycleTokens = accounts.reduce((s, a) => s + a.fullCycleTokens, 0);

  if (simPools.length === 0) {
    return {
      status: 'insufficient_accounts',
      horizonDays: safeHorizon,
      ...habit,
      accountCount: 0,
      totalRemainingTokens: 0,
      totalFullCycleTokens: 0,
      continuousSafeDays: 0,
      riskDayCount: 0,
      firstRiskDate: null,
      accounts: [],
      days: [],
    };
  }

  if (habit.avgDailyTokens <= 0) {
    return {
      status: 'insufficient_usage_data',
      horizonDays: safeHorizon,
      ...habit,
      accountCount: accounts.length,
      totalRemainingTokens,
      totalFullCycleTokens,
      continuousSafeDays: 0,
      riskDayCount: 0,
      firstRiskDate: null,
      accounts,
      days: [],
    };
  }

  const todayStartMs = getLocalDayStartMs(nowMs);
  const days = [];
  let continuousSafeDays = 0;
  let seenRisk = false;
  let riskDayCount = 0;
  let firstRiskDate = null;

  for (let d = 0; d < safeHorizon; d += 1) {
    const dayStartMs = todayStartMs + d * DAY_MS;
    const dayEndMs = dayStartMs + DAY_MS;
    const date = formatLocalDateKey(dayStartMs);
    const dayOfWeek = new Date(dayStartMs).getDay();
    const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;

    const resets = [];
    for (const p of simPools) {
      if (p.nextResetMs !== null && p.nextResetMs < dayEndMs) {
        while (p.nextResetMs < dayEndMs) {
          p.nextResetMs += p.cycleMs;
        }
        p.remainingTokens = p.fullCycleTokens;
        resets.push({
          email: p.email,
          planName: p.planName,
          cycleDays: p.cycleDays,
          poolLabel: p.poolLabel,
        });
      }
    }

    const baseDayDemand = isWeekend ? habit.weekendBurnTokens : habit.weekdayBurnTokens;
    const demandTokens =
      d === 0 ? Math.max(0, Math.round(baseDayDemand - habit.todayUsedTokens)) : baseDayDemand;

    let remainingDemand = demandTokens;
    let coveredTokens = 0;
    const contribByEmail = new Map();

    if (remainingDemand > 0) {
      const available = simPools
        .filter((p) => p.remainingTokens > 0)
        .sort((a, b) => {
          if (a.nextResetMs !== null && b.nextResetMs !== null) {
            return a.nextResetMs - b.nextResetMs;
          }
          if (a.nextResetMs !== null) return -1;
          if (b.nextResetMs !== null) return 1;
          return a.cycleMs - b.cycleMs;
        });

      for (const p of available) {
        if (remainingDemand <= 0) break;
        const draw = Math.min(p.remainingTokens, remainingDemand);
        if (draw <= 0) continue;
        p.remainingTokens -= draw;
        remainingDemand -= draw;
        coveredTokens += draw;
        if (p.nextResetMs === null) {
          p.nextResetMs = dayStartMs + p.cycleMs;
        }
        contribByEmail.set(p.email, (contribByEmail.get(p.email) || 0) + draw);
      }
    }

    const shortfallTokens = Math.max(0, demandTokens - coveredTokens);
    const coverageRatio =
      demandTokens > 0 ? Math.min(1, +(coveredTokens / demandTokens).toFixed(3)) : 1;
    const endOfDayRemainingTokens = simPools.reduce((s, p) => s + p.remainingTokens, 0);

    let status = 'safe';
    if (demandTokens > 0 && coverageRatio < 0.99) {
      status = 'risk';
    } else if (endOfDayRemainingTokens < habit.avgDailyTokens * 0.5) {
      status = 'tight';
    }

    if (status === 'risk') {
      riskDayCount += 1;
      if (!firstRiskDate) firstRiskDate = date;
      seenRisk = true;
    } else if (!seenRisk) {
      continuousSafeDays += 1;
    }

    const contributors = Array.from(contribByEmail.entries())
      .map(([email, tokens]) => ({ email, tokens }))
      .sort((a, b) => b.tokens - a.tokens);

    days.push({
      date,
      dayStartMs,
      dayOfWeek,
      isToday: d === 0,
      demandTokens,
      coveredTokens,
      shortfallTokens,
      coverageRatio,
      status,
      endOfDayRemainingTokens,
      contributors,
      resets,
    });
  }

  return {
    status: 'ready',
    horizonDays: safeHorizon,
    ...habit,
    accountCount: accounts.length,
    totalRemainingTokens,
    totalFullCycleTokens,
    continuousSafeDays,
    riskDayCount,
    firstRiskDate,
    accounts,
    days,
  };
}
