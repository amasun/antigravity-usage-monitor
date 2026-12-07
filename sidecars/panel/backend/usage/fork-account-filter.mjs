/** @fileoverview Fork-isolated consumption account filter & monthly breakdown helpers. */

import {
  accumulateStepIntoModelMap,
  computeStepUsage,
  finalizeModelBreakdownMap,
  normalizeUsageOwnerAccount,
} from './calculation.mjs';

export const UNATTRIBUTED_ACCOUNT_FILTER = '__unattributed__';

export function normalizeConsumptionAccountFilter(raw) {
  if (typeof raw !== 'string') return 'all';
  const trimmed = raw.trim();
  if (!trimmed) return 'all';
  const lower = trimmed.toLowerCase();
  if (lower === 'all') return 'all';
  if (lower === 'current') return 'current';
  if (lower === UNATTRIBUTED_ACCOUNT_FILTER) return UNATTRIBUTED_ACCOUNT_FILTER;
  return lower || 'all';
}

export function matchesConsumptionAccountFilter(
  stepOwner,
  normalizedAccountFilter,
  normalizedQuotaAccount
) {
  if (!normalizedAccountFilter || normalizedAccountFilter === 'all') return true;
  if (normalizedAccountFilter === UNATTRIBUTED_ACCOUNT_FILTER) return stepOwner === '';
  if (normalizedAccountFilter === 'current') {
    return Boolean(normalizedQuotaAccount) && stepOwner === normalizedQuotaAccount;
  }
  return stepOwner === normalizedAccountFilter;
}

export function collectAvailableAccounts(entries = [], currentAccountName = '') {
  const displayByLower = new Map();
  let hasUnattributedAccounts = false;

  const currentRaw = typeof currentAccountName === 'string' ? currentAccountName.trim() : '';
  const currentLower = normalizeUsageOwnerAccount(currentRaw);
  if (currentLower) {
    displayByLower.set(currentLower, currentRaw);
  }

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const entryRaw = typeof entry.accountName === 'string' ? entry.accountName.trim() : '';
    const entryLower = normalizeUsageOwnerAccount(entryRaw);
    if (entryLower && !displayByLower.has(entryLower)) {
      displayByLower.set(entryLower, entryRaw);
    }
    const steps = Array.isArray(entry.steps) ? entry.steps : [];
    for (let i = 0; i < steps.length; i++) {
      const st = steps[i];
      if (!st || typeof st !== 'object' || st.isFailedAttemptStep) continue;
      const stRaw = typeof st.accountName === 'string' ? st.accountName.trim() : '';
      const stLower = normalizeUsageOwnerAccount(stRaw);
      const effectiveLower = stLower || entryLower;
      if (!effectiveLower) {
        hasUnattributedAccounts = true;
      } else if (!displayByLower.has(effectiveLower)) {
        displayByLower.set(effectiveLower, stRaw || entryRaw);
      }
    }
  }

  const availableAccounts = Array.from(displayByLower.entries())
    .sort(([aLower], [bLower]) => {
      if (currentLower) {
        if (aLower === currentLower && bLower !== currentLower) return -1;
        if (bLower === currentLower && aLower !== currentLower) return 1;
      }
      return aLower.localeCompare(bLower);
    })
    .map(([, display]) => display);

  return { availableAccounts, hasUnattributedAccounts };
}

export function computeMonthlySeriesForAccountFilter({
  entries = [],
  currentYear,
  accountFilter = 'all',
  normalizedQuotaAccount = '',
  resolveStepModel,
}) {
  const monthBoundsMs = Array.from({ length: 13 }, (_, idx) =>
    new Date(currentYear, idx, 1).getTime()
  );
  const yearStartMs = monthBoundsMs[0];
  const nextYearStartMs = monthBoundsMs[12];
  const monthlySeries = Array.from({ length: 12 }, (_, idx) => ({
    month: idx + 1,
    label: `${idx + 1}月`,
    calls: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    responseTokens: 0,
    thinkingTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    unpricedCalls: 0,
    perModelStats: new Map(),
  }));

  for (const entry of entries) {
    const steps = entry?.steps || [];
    if (steps.length === 0) continue;
    const entryOwner = normalizeUsageOwnerAccount(entry.accountName);
    for (let sIdx = 0; sIdx < steps.length; sIdx++) {
      const st = steps[sIdx];
      if (!st || typeof st !== 'object' || st.isFailedAttemptStep) continue;
      const tMs = Number(st.createdAtMs) > 0 ? Number(st.createdAtMs) : 0;
      if (tMs < yearStartMs || tMs >= nextYearStartMs) continue;
      const stepOwner = normalizeUsageOwnerAccount(st.accountName) || entryOwner;
      if (!matchesConsumptionAccountFilter(stepOwner, accountFilter, normalizedQuotaAccount)) {
        continue;
      }
      const mInfo = resolveStepModel(st);
      const {
        inTok,
        cacheTok,
        respTok,
        thinkTok,
        stepTotalTokens,
        stepCost,
        resolvedCost,
        unpriced,
      } = computeStepUsage(st, mInfo.pricing);

      let monthIdx = 11;
      for (let m = 0; m < 12; m++) {
        if (tMs < monthBoundsMs[m + 1]) {
          monthIdx = m;
          break;
        }
      }
      const mBucket = monthlySeries[monthIdx];
      if (mBucket) {
        mBucket.calls += 1;
        mBucket.inputTokens += inTok;
        mBucket.cacheReadTokens += cacheTok;
        mBucket.responseTokens += respTok;
        mBucket.thinkingTokens += thinkTok;
        mBucket.totalTokens += stepTotalTokens;
        mBucket.costUsd += resolvedCost;
        mBucket.unpricedCalls = (mBucket.unpricedCalls || 0) + unpriced;
        accumulateStepIntoModelMap(mBucket.perModelStats, st, mInfo, stepCost);
      }
    }
  }

  return monthlySeries.map(({ perModelStats: monthModelMap, ...mBucket }) => ({
    ...mBucket,
    costUsd: +mBucket.costUsd.toFixed(4),
    models: finalizeModelBreakdownMap(monthModelMap),
  }));
}
