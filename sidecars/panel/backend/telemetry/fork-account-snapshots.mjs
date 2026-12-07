/**
 * @fileoverview Fork-isolated multi-account quota snapshot cache & coverage forecast builder.
 */

import {
  ACCOUNT_QUOTAS_CACHE_FILE,
  lsRuntimeEndpoint,
} from '../core/environment.mjs';
import { loadJson, saveJson } from '../storage/cache/json-files.mjs';
import { LOCAL_ENDPOINT_ID } from '../../shared/window-bridge-protocol.mjs';
import { buildMultiAccountCoverageForecast } from './coverage-forecast.mjs';

const accountQuotaSnapshotsByEndpoint = new Map();
let accountQuotaSnapshotsLoadedLocal = false;

const MAX_ACCOUNT_QUOTA_SNAPSHOTS = 20;

function loadLocalAccountQuotaSnapshots() {
  let map = accountQuotaSnapshotsByEndpoint.get(LOCAL_ENDPOINT_ID);
  if (!map) {
    map = new Map();
    accountQuotaSnapshotsByEndpoint.set(LOCAL_ENDPOINT_ID, map);
  }
  if (accountQuotaSnapshotsLoadedLocal || lsRuntimeEndpoint.addr === 'test.invalid') {
    return map;
  }
  accountQuotaSnapshotsLoadedLocal = true;
  const persisted = loadJson(ACCOUNT_QUOTAS_CACHE_FILE, null);
  const accountsObj = persisted && typeof persisted === 'object' ? persisted.accounts : null;
  if (accountsObj && typeof accountsObj === 'object' && !Array.isArray(accountsObj)) {
    for (const [rawKey, snap] of Object.entries(accountsObj)) {
      const email = String(snap?.email || rawKey || '').trim();
      const lower = email.toLowerCase();
      if (!lower || !Array.isArray(snap?.pools) || snap.pools.length === 0) continue;
      map.set(lower, {
        email,
        tierName: snap.tierName || '',
        planName: snap.planName || '',
        fetchedAtMs: Number(snap.fetchedAtMs || 0),
        pools: snap.pools,
        weekly: snap.weekly || null,
      });
    }
  }
  return map;
}

function buildQuotaSnapshotSig(snap) {
  if (!snap) return '';
  return JSON.stringify([
    snap.tierName || '',
    snap.planName || '',
    snap.fetchedAtMs || 0,
    (snap.pools || []).map((p) => [
      p.poolKey || '',
      p.usedPct ?? null,
      p.remainingPct ?? null,
      p.resetTime || '',
      p.weeklyUsedPct ?? null,
      p.weeklyRemainingPct ?? null,
      p.weeklyResetTime || '',
    ]),
  ]);
}

export function recordCachedAccountQuotaSnapshot({ endpointId, isRemote, account, pools, weekly, fetchedAtMs }) {
  if (!account || account.status !== 'signedIn') return;
  const email = String(account.email || account.name || '').trim();
  const lower = email.toLowerCase();
  if (!lower || !Array.isArray(pools) || pools.length === 0) return;

  const epKey = String(endpointId || LOCAL_ENDPOINT_ID);
  let map =
    !isRemote && epKey === LOCAL_ENDPOINT_ID
      ? loadLocalAccountQuotaSnapshots()
      : accountQuotaSnapshotsByEndpoint.get(epKey);
  if (!map) {
    map = new Map();
    accountQuotaSnapshotsByEndpoint.set(epKey, map);
  }

  const sanitizedPools = pools.map((p) => ({
    ...p,
    reservedPct: 0,
    reservedLeaseCount: 0,
    weeklyReservedPct: 0,
    weeklyReservedLeaseCount: 0,
  }));
  const nextSnap = {
    email,
    tierName: String(account.tierName || ''),
    planName: String(account.planName || ''),
    fetchedAtMs: Number(fetchedAtMs || Date.now()),
    pools: sanitizedPools,
    weekly: weekly || null,
  };

  const prevSnap = map.get(lower);
  const changed = buildQuotaSnapshotSig(prevSnap) !== buildQuotaSnapshotSig(nextSnap);
  map.set(lower, nextSnap);

  if (map.size > MAX_ACCOUNT_QUOTA_SNAPSHOTS) {
    let oldestKey = null;
    let oldestMs = Infinity;
    for (const [k, v] of map.entries()) {
      const ts = Number(v?.fetchedAtMs || 0);
      if (ts < oldestMs) {
        oldestMs = ts;
        oldestKey = k;
      }
    }
    if (oldestKey !== null) map.delete(oldestKey);
  }

  if (changed && !isRemote && epKey === LOCAL_ENDPOINT_ID && lsRuntimeEndpoint.addr !== 'test.invalid') {
    saveJson(ACCOUNT_QUOTAS_CACHE_FILE, {
      version: 1,
      accounts: Object.fromEntries(map),
    });
  }
}

export function listAccountQuotaSnapshots(endpointId, isRemote, activeEmailLower = '') {
  const epKey = String(endpointId || LOCAL_ENDPOINT_ID);
  const map =
    !isRemote && epKey === LOCAL_ENDPOINT_ID
      ? loadLocalAccountQuotaSnapshots()
      : accountQuotaSnapshotsByEndpoint.get(epKey);
  if (!map || map.size === 0) return [];
  const activeLower = String(activeEmailLower || '').trim().toLowerCase();
  return Array.from(map.values()).sort((a, b) => {
    const aLower = String(a?.email || '').toLowerCase();
    const bLower = String(b?.email || '').toLowerCase();
    if (activeLower) {
      if (aLower === activeLower && bLower !== activeLower) return -1;
      if (bLower === activeLower && aLower !== activeLower) return 1;
    }
    return Number(b?.fetchedAtMs || 0) - Number(a?.fetchedAtMs || 0);
  });
}

export function clearAccountQuotaSnapshotsMemo(endpointId = null) {
  if (endpointId) {
    const epKey = String(endpointId);
    accountQuotaSnapshotsByEndpoint.delete(epKey);
    if (epKey === LOCAL_ENDPOINT_ID) {
      accountQuotaSnapshotsLoadedLocal = false;
    }
    return;
  }
  accountQuotaSnapshotsByEndpoint.clear();
  accountQuotaSnapshotsLoadedLocal = false;
}

export function buildForkQuotaAdditions({
  endpointId,
  isRemote,
  accountObj,
  sortedQuotaPools,
  weeklyQuota,
  officialQuotaInfo,
  recentDailyTokens,
  nowMs,
}) {
  if (officialQuotaInfo?.data && sortedQuotaPools.length > 0) {
    recordCachedAccountQuotaSnapshot({
      endpointId,
      isRemote,
      account: accountObj,
      pools: sortedQuotaPools,
      weekly: weeklyQuota,
      fetchedAtMs: officialQuotaInfo?.fetchedAtMs || Date.now(),
    });
  }
  const accountSnapshots = listAccountQuotaSnapshots(
    endpointId,
    isRemote,
    accountObj?.email || ''
  );
  const coverageForecast = buildMultiAccountCoverageForecast({
    accountSnapshots,
    recentDailyTokens,
    nowMs,
  });
  return { accountSnapshots, coverageForecast };
}
