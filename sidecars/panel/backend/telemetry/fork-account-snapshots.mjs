/**
 * @fileoverview Fork-isolated multi-account quota snapshot cache & coverage forecast builder.
 */

import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  ACCOUNT_QUOTAS_CACHE_FILE,
  lsRuntimeEndpoint,
} from '../core/environment.mjs';
import { loadJson, saveJson } from '../storage/cache/json-files.mjs';
import { withReadOnlySqliteDb } from '../storage/sqlite/client.mjs';
import { LOCAL_ENDPOINT_ID } from '../../shared/window-bridge-protocol.mjs';
import { buildMultiAccountCoverageForecast } from './coverage-forecast.mjs';

const accountQuotaSnapshotsByEndpoint = new Map();
let accountQuotaSnapshotsLoadedLocal = false;
let cockpitObsMemo = { dir: '', sig: '', map: new Map() };

const MAX_ACCOUNT_QUOTA_SNAPSHOTS = 20;

function normalizeCockpitTsMs(raw) {
  const v = Number(raw);
  if (!Number.isFinite(v) || !(v > 0)) return 0;
  return v > 1e12 ? Math.round(v) : Math.round(v * 1000);
}

function buildCockpitFilesSig(cockpitDir) {
  try {
    const accStat = statSync(join(cockpitDir, 'antigravity_accounts.sqlite'));
    const histStat = statSync(join(cockpitDir, 'platform-quota-history-v1.sqlite'));
    let walSig = '0:0';
    try {
      const walStat = statSync(join(cockpitDir, 'platform-quota-history-v1.sqlite-wal'));
      walSig = `${walStat.mtimeMs}:${walStat.size}`;
    } catch {
      walSig = '0:0';
    }
    return `${accStat.mtimeMs}:${accStat.size}|${histStat.mtimeMs}:${histStat.size}|${walSig}`;
  } catch {
    return '';
  }
}

function isClaudePool(pool) {
  const tag = `${pool?.poolKey || ''} ${pool?.family || ''} ${pool?.poolLabel || ''} ${pool?.poolName || ''}`.toLowerCase();
  return /\b(claude|gpt|third[-_\s]?party)\b/.test(tag);
}

export function readCockpitToolsQuotaObservations(cockpitDir = join(homedir(), '.cockpit_tools')) {
  const dir = String(cockpitDir || '').trim();
  if (!dir) return new Map();
  const sig = buildCockpitFilesSig(dir);
  if (!sig) {
    cockpitObsMemo = { dir, sig: '', map: new Map() };
    return cockpitObsMemo.map;
  }
  if (cockpitObsMemo.dir === dir && cockpitObsMemo.sig === sig) {
    return cockpitObsMemo.map;
  }
  const map = new Map();
  try {
    const accounts = withReadOnlySqliteDb(
      join(dir, 'antigravity_accounts.sqlite'),
      (db) => db.prepare('SELECT account_id, email, created_at, plan_type FROM summaries').all()
    );
    if (Array.isArray(accounts) && accounts.length > 0) {
      withReadOnlySqliteDb(
        join(dir, 'platform-quota-history-v1.sqlite'),
        (db) => {
          const exactStmt = db.prepare(
            "SELECT observed_at, remaining, reset_at FROM quota_observations WHERE platform = 'antigravity' AND account_id = ? AND account_created_at = ? AND metric = ? ORDER BY observed_at DESC LIMIT 1"
          );
          const fallbackStmt = db.prepare(
            "SELECT observed_at, remaining, reset_at FROM quota_observations WHERE platform = 'antigravity' AND account_id = ? AND metric = ? ORDER BY observed_at DESC LIMIT 1"
          );
          for (const acc of accounts) {
            const email = String(acc?.email || '').trim();
            const emailLower = email.toLowerCase();
            const aid = String(acc?.account_id || '').trim();
            if (!emailLower || !aid) continue;
            const createdAt = Number(acc?.created_at || 0);
            const q5h =
              (createdAt > 0 ? exactStmt.get(aid, createdAt, 'gemini-5h') : null) ||
              fallbackStmt.get(aid, 'gemini-5h') ||
              null;
            const qWk =
              (createdAt > 0 ? exactStmt.get(aid, createdAt, 'gemini-weekly') : null) ||
              fallbackStmt.get(aid, 'gemini-weekly') ||
              null;
            const obs5hMs = normalizeCockpitTsMs(q5h?.observed_at);
            const obsWkMs = normalizeCockpitTsMs(qWk?.observed_at);
            const observedAtMs = Math.max(obs5hMs, obsWkMs);
            if (!(observedAtMs > 0)) continue;
            const rem5hPct = q5h && Number.isFinite(Number(q5h.remaining))
              ? Math.min(100, Math.max(0, Number(q5h.remaining)))
              : null;
            const remWkPct = qWk && Number.isFinite(Number(qWk.remaining))
              ? Math.min(100, Math.max(0, Number(qWk.remaining)))
              : null;
            map.set(emailLower, {
              email,
              planType: String(acc?.plan_type || '').trim(),
              observedAtMs,
              rem5hPct,
              reset5hMs: normalizeCockpitTsMs(q5h?.reset_at),
              remWkPct,
              resetWkMs: normalizeCockpitTsMs(qWk?.reset_at),
            });
          }
        }
      );
    }
  } catch {
    return new Map();
  }
  cockpitObsMemo = { dir, sig, map };
  return map;
}

export function mergeCockpitToolsObservationsIntoSnapshots(snapshots, cockpitObsMap) {
  const baseList = Array.isArray(snapshots) ? snapshots : [];
  if (!(cockpitObsMap instanceof Map) || cockpitObsMap.size === 0) {
    return baseList;
  }
  const byEmail = new Map();
  const merged = baseList.map((snap) => {
    const clone = snap && typeof snap === 'object' ? { ...snap } : snap;
    const emailLower = String(clone?.email || '').trim().toLowerCase();
    if (emailLower) byEmail.set(emailLower, clone);
    return clone;
  });

  for (const [emailLower, obs] of cockpitObsMap.entries()) {
    const existing = byEmail.get(emailLower);
    if (existing) {
      if (!(obs.observedAtMs > Number(existing.fetchedAtMs || 0))) continue;
      existing.fetchedAtMs = obs.observedAtMs;
      const origPools = Array.isArray(existing.pools) ? existing.pools : [];
      if (origPools.length > 0) {
        let targetIdx = origPools.findIndex((p) => !isClaudePool(p));
        if (targetIdx < 0) targetIdx = 0;
        existing.pools = origPools.map((pool, idx) => {
          if (idx !== targetIdx) return pool;
          const nextPool = { ...pool, observedAtMs: obs.observedAtMs };
          if (obs.rem5hPct !== null) {
            nextPool.has5h = true;
            nextPool.remainingPct = obs.rem5hPct;
            nextPool.usedPct = +(100 - obs.rem5hPct).toFixed(1);
            nextPool.remainingFraction = obs.rem5hPct / 100;
            if (obs.reset5hMs > 0) nextPool.resetTime = new Date(obs.reset5hMs).toISOString();
          }
          if (obs.remWkPct !== null) {
            nextPool.hasWeekly = true;
            nextPool.weeklyRemainingPct = obs.remWkPct;
            nextPool.weeklyUsedPct = +(100 - obs.remWkPct).toFixed(1);
            nextPool.weeklyRemainingFraction = obs.remWkPct / 100;
            if (obs.resetWkMs > 0) nextPool.weeklyResetTime = new Date(obs.resetWkMs).toISOString();
          }
          return nextPool;
        });
      }
    } else {
      const rem5h = obs.rem5hPct ?? 100;
      const remWk = obs.remWkPct ?? 100;
      const tier = obs.planType || 'Google AI Pro';
      const synth = {
        email: obs.email,
        tierName: tier,
        planName: tier,
        fetchedAtMs: obs.observedAtMs,
        pools: [
          {
            poolKey: 'Gemini',
            poolLabel: 'Gemini',
            family: 'Gemini',
            isAvailable: true,
            has5h: obs.rem5hPct !== null,
            remainingPct: rem5h,
            usedPct: obs.rem5hPct !== null ? +(100 - rem5h).toFixed(1) : 0,
            remainingFraction: rem5h / 100,
            resetTime: obs.reset5hMs > 0 ? new Date(obs.reset5hMs).toISOString() : null,
            hasWeekly: obs.remWkPct !== null,
            weeklyRemainingPct: remWk,
            weeklyUsedPct: obs.remWkPct !== null ? +(100 - remWk).toFixed(1) : 0,
            weeklyRemainingFraction: remWk / 100,
            weeklyResetTime: obs.resetWkMs > 0 ? new Date(obs.resetWkMs).toISOString() : null,
            observedAtMs: obs.observedAtMs,
          },
        ],
        weekly: { isOfficial: true },
      };
      byEmail.set(emailLower, synth);
      merged.push(synth);
    }
  }
  return merged;
}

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
  const isLocalLive = !isRemote && epKey === LOCAL_ENDPOINT_ID;
  const map = isLocalLive
    ? loadLocalAccountQuotaSnapshots()
    : accountQuotaSnapshotsByEndpoint.get(epKey);
  const rawList = map && map.size > 0 ? Array.from(map.values()) : [];
  const combined =
    isLocalLive && lsRuntimeEndpoint.addr !== 'test.invalid'
      ? mergeCockpitToolsObservationsIntoSnapshots(rawList, readCockpitToolsQuotaObservations())
      : rawList;
  if (combined.length === 0) return [];
  const activeLower = String(activeEmailLower || '').trim().toLowerCase();
  return combined.sort((a, b) => {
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
      cockpitObsMemo = { dir: '', sig: '', map: new Map() };
    }
    return;
  }
  accountQuotaSnapshotsByEndpoint.clear();
  accountQuotaSnapshotsLoadedLocal = false;
  cockpitObsMemo = { dir: '', sig: '', map: new Map() };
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
