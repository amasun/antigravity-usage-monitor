/** @fileoverview 本机运行中会话与支线提问的只读尾部 RPC 实时探针（含冷却、偏移校验与端点隔离熔断）。 */

import { lsRuntimeEndpoint } from '../core/environment.mjs';
import {
  clearSideQuestionLiveStateMemos,
  isRpcPromotedSideQuestion,
} from '../storage/sqlite/native-live.mjs';

const LOCAL_LIVE_TAIL_MAX_CONVS = 6;
const LOCAL_LIVE_TAIL_MAX_SPECULATIVE_SIDE_QUESTIONS = 2;
const LOCAL_LIVE_TAIL_TIMEOUT_MS = 1200;
const LOCAL_LIVE_TAIL_ERROR_COOLDOWN_MS = 30_000;
const LOCAL_LIVE_TAIL_SHORT_COOLDOWN_MS = 6_000;
const MAX_LOCAL_LIVE_TAIL_COOLDOWNS = 256;
const MAX_LOCAL_LIVE_TAIL_UNSUPPORTED_ENDPOINTS = 32;
const LOCAL_LIVE_TAIL_LOOKBACK_STEPS = 4;
const LOCAL_LIVE_TAIL_MAX_STEPS = 64;
const localLiveTailErrorCooldownMap = new Map();
const localLiveTailUnsupportedEndpoints = new Set();
const localLiveTailConfirmedEndpoints = new Set();

export function clearLocalLiveTailState() {
  localLiveTailErrorCooldownMap.clear();
  localLiveTailUnsupportedEndpoints.clear();
  localLiveTailConfirmedEndpoints.clear();
  clearSideQuestionLiveStateMemos();
}

function markLocalLiveTailEndpointConfirmed(endpointKey) {
  if (!endpointKey) return;
  localLiveTailConfirmedEndpoints.delete(endpointKey);
  while (localLiveTailConfirmedEndpoints.size >= MAX_LOCAL_LIVE_TAIL_UNSUPPORTED_ENDPOINTS) {
    const oldestKey = localLiveTailConfirmedEndpoints.keys().next().value;
    if (oldestKey === undefined) break;
    localLiveTailConfirmedEndpoints.delete(oldestKey);
  }
  localLiveTailConfirmedEndpoints.add(endpointKey);
}

function markLocalLiveTailEndpointUnsupported(endpointKey) {
  if (!endpointKey) return;
  localLiveTailConfirmedEndpoints.delete(endpointKey);
  localLiveTailUnsupportedEndpoints.delete(endpointKey);
  while (localLiveTailUnsupportedEndpoints.size >= MAX_LOCAL_LIVE_TAIL_UNSUPPORTED_ENDPOINTS) {
    const oldestKey = localLiveTailUnsupportedEndpoints.keys().next().value;
    if (oldestKey === undefined) break;
    localLiveTailUnsupportedEndpoints.delete(oldestKey);
  }
  localLiveTailUnsupportedEndpoints.add(endpointKey);
}

function recordLocalLiveTailCooldown(cidLower, nowMs, cooldownMs = LOCAL_LIVE_TAIL_ERROR_COOLDOWN_MS) {
  if (!cidLower) return;
  const safeCooldownMs = Math.max(1000, Math.min(LOCAL_LIVE_TAIL_ERROR_COOLDOWN_MS, Number(cooldownMs) || LOCAL_LIVE_TAIL_ERROR_COOLDOWN_MS));
  localLiveTailErrorCooldownMap.delete(cidLower);
  if (localLiveTailErrorCooldownMap.size >= MAX_LOCAL_LIVE_TAIL_COOLDOWNS) {
    for (const [k, expiresAt] of localLiveTailErrorCooldownMap.entries()) {
      if (nowMs >= expiresAt || expiresAt - nowMs > LOCAL_LIVE_TAIL_ERROR_COOLDOWN_MS) {
        localLiveTailErrorCooldownMap.delete(k);
      }
    }
    while (localLiveTailErrorCooldownMap.size >= MAX_LOCAL_LIVE_TAIL_COOLDOWNS) {
      const oldestKey = localLiveTailErrorCooldownMap.keys().next().value;
      if (oldestKey === undefined) break;
      localLiveTailErrorCooldownMap.delete(oldestKey);
    }
  }
  localLiveTailErrorCooldownMap.set(cidLower, nowMs + safeCooldownMs);
}

function isLocalLiveTailInCooldown(cidLower, nowMs) {
  const expiresAt = localLiveTailErrorCooldownMap.get(cidLower);
  if (!expiresAt) return false;
  if (nowMs >= expiresAt || expiresAt - nowMs > LOCAL_LIVE_TAIL_ERROR_COOLDOWN_MS) {
    localLiveTailErrorCooldownMap.delete(cidLower);
    return false;
  }
  return true;
}

/**
 * 为本机正在运行的会话按轻量尾部 `GetCascadeTrajectorySteps(stepOffset)` 探测 Language Server
 * 内存中的实时流式步骤（如尚未刷入 SQLite 的 `GENERATING` 思考/回复/首字等待/工具调用）。
 * 严格只读，不修改缓存或 SQLite，带并发上限、超时、单会话错误冷却与忽略偏移熔断。
 *
 * @param {{
 *   rawConversations?: Array<object>,
 *   getEntry?: (cascadeId: string) => object | null,
 *   reqLower?: string,
 *   callLsRpcFn?: Function | null,
 *   lsEndpoint?: object | null,
 *   useDefaultRpc?: boolean,
 *   nowMs?: number,
 * }} [options={}]
 * @returns {Promise<Map<string, Array<object>>>}
 */
export async function probeLocalRunningLiveTailSteps({
  rawConversations = [],
  getEntry = null,
  reqLower = '',
  callLsRpcFn = null,
  lsEndpoint = null,
  useDefaultRpc = false,
  nowMs = Date.now(),
} = {}) {
  const results = new Map();
  if (!Array.isArray(rawConversations) || rawConversations.length === 0) {
    return results;
  }
  if (typeof callLsRpcFn !== 'function') {
    return results;
  }
  const effectiveLsEndpoint = lsEndpoint || lsRuntimeEndpoint;
  const effectiveBaseUrl = String(
    effectiveLsEndpoint?.baseUrl || effectiveLsEndpoint?.origin || ''
  ).trim();
  const hasRemoteTier2Targets = Boolean(
    lsEndpoint?.isRemote &&
      lsEndpoint.targets instanceof Map &&
      lsEndpoint.targets.size > 0
  );
  if (
    useDefaultRpc &&
    ((!effectiveBaseUrl && !hasRemoteTier2Targets) ||
      String(effectiveLsEndpoint?.addr || '').trim() === 'test.invalid')
  ) {
    return results;
  }
  const endpointKey =
    effectiveBaseUrl || String(lsEndpoint?.id || '').trim() || '__injected__';
  if (localLiveTailUnsupportedEndpoints.has(endpointKey)) {
    return results;
  }
  const rpcInvoker = callLsRpcFn;
  const rpcEndpoint = lsEndpoint || null;
  const targetReqLower = String(reqLower || '').trim().toLowerCase();
  const parentRawStepCountByLower = new Map();
  const rootGroupModMsByLower = new Map();
  for (let i = 0; i < rawConversations.length; i += 1) {
    const c = rawConversations[i];
    if (!c || c.isCloud || c.appSource === 'cloud') continue;
    const lower = String(c.cascadeId || '').trim().toLowerCase();
    if (!lower) continue;
    const modMs = Number(c.lastModifiedMs || 0);
    if (!c.isSubagent && !c.isSideQuestion) {
      const cachedRoot = typeof getEntry === 'function' ? getEntry(c.cascadeId) : null;
      parentRawStepCountByLower.set(
        lower,
        Math.max(
          0,
          Math.floor(Number(c.rawStepCount || 0)),
          Math.floor(Number(cachedRoot?.rawStepCount || 0))
        )
      );
      if (!c.killed) {
        const prevMod = rootGroupModMsByLower.get(lower) ?? -1;
        if (modMs > prevMod) rootGroupModMsByLower.set(lower, modMs);
      }
    } else if (!c.killed) {
      const rootKey = String(c.rootConversationId || c.parentConversationId || '')
        .trim()
        .toLowerCase();
      if (rootKey && rootKey !== lower) {
        const prevMod = rootGroupModMsByLower.get(rootKey) ?? -1;
        if (modMs > prevMod) rootGroupModMsByLower.set(rootKey, modMs);
      }
    }
  }
  let autoFocusRootLower = '';
  let autoFocusRootModMs = -1;
  for (const [rootLower, groupModMs] of rootGroupModMsByLower.entries()) {
    if (!parentRawStepCountByLower.has(rootLower)) continue;
    if (groupModMs >= autoFocusRootModMs) {
      autoFocusRootModMs = groupModMs;
      autoFocusRootLower = rootLower;
    }
  }
  const effectiveFocusLower = targetReqLower || autoFocusRootLower;

  const candidates = [];
  const speculativeSideCandidates = [];
  for (let i = 0; i < rawConversations.length; i += 1) {
    const conv = rawConversations[i];
    if (!conv || conv.killed) continue;
    if (conv.isBackgroundTaskOnly) continue;
    if (conv.isCloud || conv.appSource === 'cloud') continue;
    if (conv.appSource === 'cli' && !conv.inSummaries) continue;
    const cid = String(conv.cascadeId || '').trim();
    if (!cid) continue;
    const cidLower = cid.toLowerCase();
    if (isLocalLiveTailInCooldown(cidLower, nowMs)) continue;
    const parentOrRoot = String(conv.rootConversationId || conv.parentConversationId || '')
      .trim()
      .toLowerCase();
    const isTrackedRpcSide = Boolean(conv.isSideQuestion && isRpcPromotedSideQuestion(cidLower, nowMs));
    if (conv.status === 'CASCADE_RUN_STATUS_RUNNING' || isTrackedRpcSide) {
      const priority =
        effectiveFocusLower && cidLower === effectiveFocusLower
          ? 0
          : effectiveFocusLower && parentOrRoot === effectiveFocusLower
            ? 1
            : 2;
      candidates.push({ conv, cid, cidLower, priority });
    } else if (
      conv.isSideQuestion &&
      !conv.inSummaries &&
      effectiveFocusLower &&
      (cidLower === effectiveFocusLower || parentOrRoot === effectiveFocusLower)
    ) {
      const cached = typeof getEntry === 'function' ? getEntry(cid) : null;
      const baseStepCount = Math.max(
        0,
        Math.floor(Number(conv.rawStepCount || 0)),
        Math.floor(Number(cached?.rawStepCount || 0))
      );
      const parentRawSteps = parentRawStepCountByLower.get(parentOrRoot) ?? Infinity;
      if (baseStepCount > 0 || parentRawSteps <= LOCAL_LIVE_TAIL_MAX_STEPS) {
        speculativeSideCandidates.push({ conv, cid, cidLower, priority: 3 });
      }
    }
  }
  if (candidates.length === 0 && speculativeSideCandidates.length === 0) return results;

  candidates.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return Number(b.conv.lastModifiedMs || 0) - Number(a.conv.lastModifiedMs || 0);
  });
  const selected = candidates.slice(0, LOCAL_LIVE_TAIL_MAX_CONVS);
  const remainingSlots = Math.min(
    LOCAL_LIVE_TAIL_MAX_SPECULATIVE_SIDE_QUESTIONS,
    LOCAL_LIVE_TAIL_MAX_CONVS - selected.length
  );
  if (remainingSlots > 0 && speculativeSideCandidates.length > 0) {
    speculativeSideCandidates.sort(
      (a, b) => Number(b.conv.lastModifiedMs || 0) - Number(a.conv.lastModifiedMs || 0)
    );
    selected.push(...speculativeSideCandidates.slice(0, remainingSlots));
  }

  const probeOneCandidate = async ({ conv, cid, cidLower, baseStepCount, stepOffset }) => {
    if (localLiveTailUnsupportedEndpoints.has(endpointKey)) return;
    try {
      const res = await rpcInvoker(
        'GetCascadeTrajectorySteps',
        { cascadeId: cid, stepOffset },
        LOCAL_LIVE_TAIL_TIMEOUT_MS,
        rpcEndpoint
      );
      const rawTailSteps = Array.isArray(res?.steps) ? res.steps : [];
      if (rawTailSteps.length === 0) return;
      let derivedFirstIdx = undefined;
      for (let k = 0; k < rawTailSteps.length; k += 1) {
        const candStep = rawTailSteps[k];
        const candOrigin = String(
          candStep?.metadata?.sourceTrajectoryStepInfo?.cascadeId || ''
        )
          .trim()
          .toLowerCase();
        if (candOrigin && candOrigin !== cidLower) continue;
        const candIdx =
          candStep?.step_index ??
          candStep?.stepIndex ??
          candStep?.metadata?.sourceTrajectoryStepInfo?.stepIndex;
        if (candIdx !== undefined && candIdx !== null && Number.isFinite(Number(candIdx))) {
          derivedFirstIdx = Number(candIdx) - k;
          break;
        }
      }
      const hasExplicitFirstIdx = derivedFirstIdx !== undefined;
      if (stepOffset >= 8) {
        if (hasExplicitFirstIdx) {
          if (derivedFirstIdx === 0 && rawTailSteps.length >= baseStepCount) {
            markLocalLiveTailEndpointUnsupported(endpointKey);
            return;
          }
          if (derivedFirstIdx < stepOffset - 1) {
            recordLocalLiveTailCooldown(cidLower, nowMs, LOCAL_LIVE_TAIL_SHORT_COOLDOWN_MS);
            return;
          }
          markLocalLiveTailEndpointConfirmed(endpointKey);
        } else if (rawTailSteps.length > LOCAL_LIVE_TAIL_MAX_STEPS) {
          recordLocalLiveTailCooldown(cidLower, nowMs, LOCAL_LIVE_TAIL_SHORT_COOLDOWN_MS);
          return;
        }
      }
      const offsetShift =
        rawTailSteps.length > LOCAL_LIVE_TAIL_MAX_STEPS
          ? rawTailSteps.length - LOCAL_LIVE_TAIL_MAX_STEPS
          : 0;
      const boundedTailSteps = offsetShift > 0 ? rawTailSteps.slice(offsetShift) : rawTailSteps;
      const normalized = [];
      for (let localIdx = 0; localIdx < boundedTailSteps.length; localIdx += 1) {
        const st = boundedTailSteps[localIdx];
        if (!st || typeof st !== 'object') continue;
        const originCid = String(st?.metadata?.sourceTrajectoryStepInfo?.cascadeId || '')
          .trim()
          .toLowerCase();
        if (originCid && originCid !== cidLower) continue;
        const existingDirect = st.step_index ?? st.stepIndex;
        if (existingDirect !== undefined && existingDirect !== null) {
          const numIdx = Number(existingDirect);
          normalized.push(
            st.idx !== undefined || !Number.isFinite(numIdx) ? st : { ...st, idx: numIdx }
          );
          continue;
        }
        const explicitMetaIdx = st?.metadata?.sourceTrajectoryStepInfo?.stepIndex;
        const globalIdx =
          explicitMetaIdx !== undefined && Number.isFinite(Number(explicitMetaIdx))
            ? Number(explicitMetaIdx)
            : stepOffset + offsetShift + localIdx;
        normalized.push({
          ...st,
          stepIndex: globalIdx,
          idx: globalIdx,
        });
      }
      if (normalized.length > 0) {
        results.set(cidLower, normalized);
      }
    } catch (err) {
      const msg = String(err?.message || err || '');
      if (
        /\b501\b|unimplemented|not implemented|unknown method|method not found|404 page not found/i.test(
          msg
        )
      ) {
        markLocalLiveTailEndpointUnsupported(endpointKey);
      } else {
        recordLocalLiveTailCooldown(cidLower, nowMs);
      }
    }
  };

  const prepared = selected.map((item) => {
    const cached = typeof getEntry === 'function' ? getEntry(item.cid) : null;
    const baseStepCount = Math.max(
      0,
      Math.floor(Number(item.conv.rawStepCount || 0)),
      Math.floor(Number(cached?.rawStepCount || 0))
    );
    const stepOffset = Math.max(0, baseStepCount - LOCAL_LIVE_TAIL_LOOKBACK_STEPS);
    return { ...item, baseStepCount, stepOffset };
  });

  // 未确认偏移能力的端点先串行探测 1 个具非零偏移的候选，确认后再并发其余候选，避免不支持偏移时并发拉回多份完整轨迹
  let remaining = prepared;
  if (prepared.length > 1 && !localLiveTailConfirmedEndpoints.has(endpointKey)) {
    const canaryIdx = prepared.findIndex((item) => item.stepOffset >= 8);
    if (canaryIdx >= 0) {
      await probeOneCandidate(prepared[canaryIdx]);
      if (localLiveTailUnsupportedEndpoints.has(endpointKey)) {
        return results;
      }
      remaining = prepared.filter((_, idx) => idx !== canaryIdx);
    }
  }

  await Promise.all(remaining.map(probeOneCandidate));

  return results;
}
