/** @fileoverview 活跃会话的尾部检查点、模型明细和不可变轮次映射。 */

import { isDeepStrictEqual } from 'node:util';
import { computeStepCost, sameStableDynamicModelMap } from '../pricing/model-pricing.mjs';
import { accumulateStepIntoModelMap, finalizeModelBreakdownMap } from '../usage/calculation.mjs';
import { createSpeedAccumulator } from '../metrics/measurement.mjs';
import { extractLiveActivity } from '../metrics/activity.mjs';

export function sameTelemetryModelMap(a, b) {
  return sameStableDynamicModelMap(a, b);
}

export function createAssemblyModelMatcher(next) {
  const matches = new Map();
  return previous => {
    if (previous === next) return true;
    if (!matches.has(previous)) matches.set(previous, sameTelemetryModelMap(previous, next));
    return matches.get(previous);
  };
}

// 各端点保留最近一项。双窗口最多额外使用一份步骤预算，同一根会话的旧视图不计为第二个会话。
export function pruneSessionStepCache(cache, maxEntries, maxSteps) {
  while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
  let total = 0;
  for (const entry of cache.values()) total += entry.stepCount;
  if (total <= maxSteps) return;

  const latest = new Map();
  const second = new Map();
  for (const entry of Array.from(cache.values()).reverse()) {
    const first = latest.get(entry.endpointId);
    if (!first) latest.set(entry.endpointId, entry);
    else if (entry.rootKey !== first.rootKey && !second.has(entry.endpointId)) {
      second.set(entry.endpointId, entry);
    }
  }
  for (const [key, entry] of cache) {
    if (total <= maxSteps) break;
    if (entry === latest.get(entry.endpointId) || entry === second.get(entry.endpointId)) continue;
    cache.delete(key);
    total -= entry.stepCount;
  }
  for (const [key, entry] of cache) {
    if (total <= 2 * maxSteps) break;
    if (entry === latest.get(entry.endpointId)) continue;
    cache.delete(key);
    total -= entry.stepCount;
  }
}

export function resolveAgentActivity(isRunning, liveActivity, lastModifiedMs) {
  return isRunning ? liveActivity || extractLiveActivity([], true, lastModifiedMs) : null;
}

export function refreshAssemblyActivity(cached, activity, activitySig) {
  if (cached.activitySig === activitySig) return cached.result;
  const active = cached.result.activeConversation;
  const agents = active.agents.map((agent, i) => {
    const [lastModifiedMs, live] = activity[i];
    const liveActivity = resolveAgentActivity(agent.isRunning, live, lastModifiedMs);
    return { ...agent, lastModifiedMs, liveActivity };
  });
  const liveActivity = agents[0].liveActivity;
  const activeConversation = {
    ...active, agents, liveActivity,
    promptCache: { ...active.promptCache, waitingApproval: Boolean(liveActivity?.waitingApproval) },
    aggregated: cached.familyStats ? buildFamilyTelemetry(agents, cached.familyStats) : agents[0],
  };
  cached.activitySig = activitySig;
  cached.result = { ...cached.result, activeConversation };
  return cached.result;
}

export function buildFamilyTelemetry(allAgents, {
  activeCascadeId, aggregatedRoleLabel, turnCount, combinedLastKnownTtftSec, combinedLastKnownTokPerSec,
  combinedAvgTokPerSec, combinedSpeed, combinedTtft, totalCostUsd, totalUnpricedCalls, totalFamilyInputTokens,
  totalFamilyCacheReadTokens, totalFamilyOutputTokens, combinedSessionCacheHitPct, cacheMissSummary, combinedModelBreakdown,
}) {
  const mainAgentTelemetry = allAgents[0];
  const runningAgent = allAgents.find((a) => a.isRunning);
  const latestActiveAgent =
    runningAgent ||
    allAgents
      .slice()
      .sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0))[0] ||
    mainAgentTelemetry;

  const agentsWithSteps = allAgents.filter((a) => a.stepCount > 0);
  const latestMetricAgent =
    latestActiveAgent.stepCount > 0
      ? latestActiveAgent
      : agentsWithSteps.find((a) => a.isRunning) ||
        agentsWithSteps
          .slice()
          .sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0))[0] ||
        latestActiveAgent;

  // 汇总视图与自动跟随上下文始终锁定主线（主代理与常规子代理），防止旁路提问抽屉篡改主会话 10 通道上下文水位
  const mainlineAgents = allAgents.filter((a) => !a.isSideQuestion);
  const activeMainlineAgent = !latestActiveAgent.isSideQuestion
    ? latestActiveAgent
    : mainlineAgents.find((a) => a.isRunning) ||
      mainlineAgents
        .slice()
        .sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0))[0] ||
      mainAgentTelemetry;
  const mainlineWithSteps = mainlineAgents.filter((a) => a.stepCount > 0);
  const contextMetricAgent = !latestMetricAgent.isSideQuestion
    ? latestMetricAgent
    : mainlineWithSteps.find((a) => a.isRunning) ||
      mainlineWithSteps
        .slice()
        .sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0))[0] ||
      mainAgentTelemetry;

  const runningSubs = allAgents.filter((a) => !a.isMain && a.isRunning);
  const primaryRunningSub = runningSubs
    .slice()
    .sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0))[0];
  const activeActivityAgent =
    primaryRunningSub || (mainAgentTelemetry.isRunning ? mainAgentTelemetry : null);
  const aggregatedLiveActivity = activeActivityAgent?.liveActivity
    ? {
        ...activeActivityAgent.liveActivity,
        agentId: activeActivityAgent.agentId,
        agentKind: activeActivityAgent.agentKind || (activeActivityAgent.isMain ? 'main' : activeActivityAgent.isSideQuestion ? 'side_question' : 'subagent'),
        agentOrdinal: activeActivityAgent.agentOrdinal || 0,
        agentBadge: activeActivityAgent.badgeText,
        agentShortLabel: activeActivityAgent.shortLabel,
        agentRole: activeActivityAgent.role,
        agentIndex: activeActivityAgent.index,
        isMain: Boolean(activeActivityAgent.isMain),
        ...(activeActivityAgent.isSideQuestion
          ? { isSideQuestion: true, sideIndex: activeActivityAgent.sideIndex || 0 }
          : {}),
        parallelCount: runningSubs.length > 1 ? runningSubs.length : 1,
      }
    : null;

  return {
    agentId: 'all',
    cascadeId: activeCascadeId,
    isMain: false,
    agentKind: 'all',
    agentOrdinal: 0,
    index: -1,
    shortLabel: '全部汇总',
    badgeText: '全部',
    role: aggregatedRoleLabel,
    typeName: 'all',
    activeAgentId: activeMainlineAgent.agentId,
    activeAgentKind: activeMainlineAgent.agentKind || (activeMainlineAgent.isMain ? 'main' : activeMainlineAgent.isSideQuestion ? 'side_question' : 'subagent'),
    activeAgentOrdinal: activeMainlineAgent.agentOrdinal || 0,
    activeAgentShortLabel: activeMainlineAgent.shortLabel,
    activeAgentBadge: activeMainlineAgent.badgeText,
    activeAgentRole: activeMainlineAgent.role,
    isRunning: allAgents.some((a) => a.isRunning),
    status: allAgents.some((a) => a.isRunning) ? 'CASCADE_RUN_STATUS_RUNNING' : 'IDLE',
    liveActivity: aggregatedLiveActivity,
    stepCount: allAgents.reduce((sum, a) => sum + Number(a.stepCount || 0), 0),
    turnCount,
    latestTokPerSec: latestMetricAgent.latestTokPerSec,
    lastKnownTokPerSec: combinedLastKnownTokPerSec ?? latestMetricAgent.lastKnownTokPerSec ?? null,
    latestStreamTokPerSec: latestMetricAgent.latestStreamTokPerSec ?? null,
    latestStreamSec: latestMetricAgent.latestStreamSec ?? null,
    latestDurationSec: latestMetricAgent.latestDurationSec ?? null,
    latestStreamSpeedReason: latestMetricAgent.latestStreamSpeedReason ?? null,
    latestStreamBufferedHint: Boolean(latestMetricAgent.latestStreamBufferedHint),
    latestOutputTokens: latestMetricAgent.latestOutputTokens ?? null,
    latestThinkingTokens: latestMetricAgent.latestThinkingTokens ?? null,
    latestTtftSec: latestMetricAgent.latestTtftSec,
    lastKnownTtftSec: combinedLastKnownTtftSec ?? latestMetricAgent.lastKnownTtftSec ?? null,
    latestSpeedReason: latestMetricAgent.latestSpeedReason,
    avgTokPerSec: combinedAvgTokPerSec,
    speedSummary: combinedSpeed,
    ttftSummary: combinedTtft,
    latestStepCostUsd: latestMetricAgent.latestStepCostUsd,
    sessionCostUsd: totalCostUsd,
    sessionUnpricedCalls: totalUnpricedCalls,
    inputTokens: totalFamilyInputTokens,
    cacheReadTokens: totalFamilyCacheReadTokens,
    outputTokens: totalFamilyOutputTokens,
    totalTokens: totalFamilyInputTokens + totalFamilyCacheReadTokens + totalFamilyOutputTokens,
    latestPromptTokens: latestMetricAgent.latestPromptTokens ?? 0,
    latestCacheHitPct: latestMetricAgent.latestCacheHitPct,
    sessionCacheHitPct: combinedSessionCacheHitPct,
    cacheMissSummary,
    hasKnownModel: Boolean(latestMetricAgent.hasKnownModel),
    activeModelKey: latestMetricAgent.activeModelKey || '',
    latestModelKey: latestMetricAgent.latestModelKey || latestMetricAgent.activeModelKey || '',
    activeBaseModelShort: latestMetricAgent.activeBaseModelShort || '',
    activeBaseModelLabel: latestMetricAgent.activeBaseModelLabel || '',
    activeModelShort: latestMetricAgent.activeModelShort,
    activeModelLabel: latestMetricAgent.activeModelLabel,
    activeModelUpstream: latestMetricAgent.activeModelUpstream,
    context: contextMetricAgent.context,
    modelBreakdown: combinedModelBreakdown,
    lastModifiedMs: latestActiveAgent.lastModifiedMs,
  };
}

// 保留尾端和前一个块边界。仅当原步骤前缀完全一致时，才能延续累计浮点数和缓存诊断。
export function activeStepPrefix(oldSteps, steps) {
  if (!oldSteps) return 0;
  const n = Math.min(oldSteps.length, steps.length);
  let i = 0;
  while (i < n && (oldSteps[i] === steps[i] || isDeepStrictEqual(oldSteps[i], steps[i]))) i++;
  return i;
}

export function activeTailBoundary(length) {
  return Math.max(0, Math.floor((length - 1) / 64) * 64);
}

export function selectActiveCheckpoint(previous, common, boundary) {
  if (!previous) return null;
  const limit = boundary && boundary !== previous.block?.count ? Math.min(common, boundary) : common;
  if (previous.end.count <= limit) return previous.end;
  return previous.block?.count <= limit ? previous.block : null;
}

export function cloneMissAccumulator(acc) {
  return { ...acc, byReason: new Map(Array.from(acc.byReason, ([key, v]) => [key, { ...v }])) };
}

function copyActiveModels(source) {
  const result = new Map();
  for (const [key, m] of source) {
    const speed = createSpeedAccumulator();
    const excludedReasons = Object.assign(speed.excludedReasons, m.speedAccumulator.excludedReasons);
    result.set(key, {
      ...m,
      shortNameCounts: new Map(m.shortNameCounts),
      upstreamModelCounts: new Map(m.upstreamModelCounts),
      modelKeyCounts: new Map(m.modelKeyCounts),
      anomalyByKind: { ...m.anomalyByKind },
      speedAccumulator: Object.assign(speed, m.speedAccumulator, { excludedReasons }),
    });
  }
  return result;
}

export function reduceActiveModels(steps, resolveStepModel, previous) {
  const common = activeStepPrefix(previous?.steps, steps);
  if (common === steps.length && common === previous?.steps.length) return previous;
  const boundary = activeTailBoundary(steps.length);
  const start = selectActiveCheckpoint(previous, common, boundary);
  const stats = start ? copyActiveModels(start.stats) : new Map();
  let block = start && previous.block?.count === boundary ? previous.block : null;
  for (let i = start?.count || 0; i < steps.length; i++) {
    if (i === boundary && i > 0) block = { count: i, stats: copyActiveModels(stats) };
    const st = steps[i];
    if (!st || typeof st !== 'object') continue;
    const info = resolveStepModel(st);
    accumulateStepIntoModelMap(stats, st, info, computeStepCost(st, info.pricing));
  }
  return { steps, block, end: { count: steps.length, stats }, rows: finalizeModelBreakdownMap(stats) };
}

export function assignActiveTurns(activeSteps, enrichedActiveSteps, reused) {
  // 关联每轮用户提问摘要与最新轮次标识，供步骤表极简导轨与气泡展示（已回退步骤保持自身历史摘要，不与新分支混并）
  let maxTurnIndex = 0;
  const promptByTurn = new Map();
  const mediaByTurn = new Map();
  for (const st of activeSteps) {
    if (st.isReverted) continue;
    const tIdx = st.turnIndex;
    if (!Number.isInteger(tIdx) || tIdx <= 0) continue;
    if (tIdx > maxTurnIndex) maxTurnIndex = tIdx;
    if (st.turnPrompt && (st.isTurnStart || !promptByTurn.has(tIdx))) {
      promptByTurn.set(tIdx, st.turnPrompt);
    }
    if (st.isTurnStart || !mediaByTurn.has(tIdx)) {
      mediaByTurn.set(tIdx, {
        cleanPrompt: st.turnPromptClean ?? '',
        hasMedia: Boolean(st.turnHasMedia),
        mediaOnly: Boolean(st.turnMediaOnly),
      });
    }
  }
  for (let i = 0; i < enrichedActiveSteps.length; i++) {
    let st = enrichedActiveSteps[i];
    const tIdx = st.turnIndex;
    if (!Number.isInteger(tIdx) || tIdx <= 0) {
      if (i < reused) continue;
      st.turnIndex = null;
      st.isTurnStart = false;
      st.isLatestTurn = false;
      st.turnPrompt = '';
      st.turnPromptClean = '';
      st.turnHasMedia = false;
      st.turnMediaOnly = false;
      continue;
    }
    if (st.isReverted) {
      if (i < reused) continue;
      st.isTurnStart = Boolean(st.isTurnStart);
      st.isLatestTurn = false;
      st.turnPrompt = st.turnPrompt || '';
      st.turnPromptClean = st.turnPromptClean ?? '';
      st.turnHasMedia = Boolean(st.turnHasMedia);
      st.turnMediaOnly = Boolean(st.turnMediaOnly);
      continue;
    }
    const turnMedia = mediaByTurn.get(tIdx);
    if (i < reused) {
      if (st.isLatestTurn === (tIdx === maxTurnIndex) &&
          st.turnPrompt === (promptByTurn.get(tIdx) || '') &&
          st.turnPromptClean === (turnMedia?.cleanPrompt || '') &&
          st.turnHasMedia === Boolean(turnMedia?.hasMedia) &&
          st.turnMediaOnly === Boolean(turnMedia?.mediaOnly)) continue;
      st = enrichedActiveSteps[i] = { ...st };
    }
    st.isTurnStart = Boolean(st.isTurnStart);
    st.isLatestTurn = tIdx === maxTurnIndex;
    st.turnPrompt = promptByTurn.get(tIdx) || '';
    st.turnPromptClean = turnMedia?.cleanPrompt || '';
    st.turnHasMedia = Boolean(turnMedia?.hasMedia);
    st.turnMediaOnly = Boolean(turnMedia?.mediaOnly);
  }
}

export function assignFamilyTurns(mainStepsForFamily, allCombinedEnrichedSteps, previous) {
  const byStep = new WeakMap();
  // 在多代理汇总视图下，将并行交错的子代理步骤按时间归入对应的主会话用户轮次，避免导轨被交错步骤切碎
  const mainTurnByIdx = new Map();
  let maxRootTurn = 0;
  for (const mSt of mainStepsForFamily) {
    if (mSt.isReverted) continue;
    const tIdx = mSt.turnIndex;
    if (!Number.isInteger(tIdx) || tIdx <= 0) continue;
    if (tIdx > maxRootTurn) maxRootTurn = tIdx;
    if (!mainTurnByIdx.has(tIdx) || mSt.isTurnStart) {
      mainTurnByIdx.set(tIdx, {
        turnIndex: tIdx,
        startMs: mSt.createdAtMs || 0,
        prompt: mSt.turnPrompt || '',
        cleanPrompt: mSt.turnPromptClean ?? '',
        hasMedia: Boolean(mSt.turnHasMedia),
        mediaOnly: Boolean(mSt.turnMediaOnly),
      });
    }
  }
  const mainTurns = Array.from(mainTurnByIdx.values()).sort(
    (a, b) => a.turnIndex - b.turnIndex
  );
  if (mainTurns.length > 0) {
    const mainTurnsByStart = mainTurns
      .slice()
      .sort((a, b) => a.startMs - b.startMs || a.turnIndex - b.turnIndex);
    let turnCursor = 0;
    let runningMaxTurn = null;
    const seenRootStarts = new Set();
    for (let i = 0; i < allCombinedEnrichedSteps.length; i++) {
      const st = allCombinedEnrichedSteps[i];
      const prior = previous?.get(st);
      if (st.isReverted) {
        if (Number.isInteger(st.turnIndex) && st.turnIndex > 0) {
          const row = prior || {
            ...st, rootTurnIndex: st.turnIndex, isRootLatestTurn: false,
            isRootTurnStart: Boolean(st.isTurnStart), rootTurnPrompt: st.turnPrompt || '',
            rootTurnPromptClean: st.turnPromptClean ?? '', rootTurnHasMedia: Boolean(st.turnHasMedia),
            rootTurnMediaOnly: Boolean(st.turnMediaOnly),
          };
          byStep.set(st, row);
          allCombinedEnrichedSteps[i] = row;
        }
        continue;
      }
      let matched = null;
      if (!st.isSubagent && Number.isInteger(st.turnIndex) && st.turnIndex > 0) {
        matched = mainTurnByIdx.get(st.turnIndex) || null;
      } else {
        const ts = st.createdAtMs || 0;
        while (turnCursor < mainTurnsByStart.length && mainTurnsByStart[turnCursor].startMs <= ts) {
          const candTurn = mainTurnsByStart[turnCursor];
          if (!runningMaxTurn || candTurn.turnIndex > runningMaxTurn.turnIndex) {
            runningMaxTurn = candTurn;
          }
          turnCursor += 1;
        }
        matched = runningMaxTurn || mainTurns[0];
      }
      if (matched) {
        const latest = matched.turnIndex === maxRootTurn;
        const first = !seenRootStarts.has(matched.turnIndex);
        if (first) seenRootStarts.add(matched.turnIndex);
        const row = prior && prior.rootTurnIndex === matched.turnIndex &&
          prior.isRootLatestTurn === latest && prior.isRootTurnStart === first &&
          prior.rootTurnPrompt === matched.prompt && prior.rootTurnPromptClean === matched.cleanPrompt &&
          prior.rootTurnHasMedia === matched.hasMedia && prior.rootTurnMediaOnly === matched.mediaOnly
          ? prior : {
            ...st, rootTurnIndex: matched.turnIndex, isRootLatestTurn: latest,
            rootTurnPrompt: matched.prompt, rootTurnPromptClean: matched.cleanPrompt,
            rootTurnHasMedia: matched.hasMedia, rootTurnMediaOnly: matched.mediaOnly,
            isRootTurnStart: first,
          };
        byStep.set(st, row);
        allCombinedEnrichedSteps[i] = row;
      }
    }
  }
  return byStep;
}

const LARGE_SWARM_SLIM_HYDRATE_THRESHOLD = 48;
const LARGE_SWARM_RECENT_HYDRATE_LIMIT = 24;
const MAX_STORE_HOT_SESSION_CAP = 256;
const LARGE_SWARM_LRU_HEADROOM = 16;

export function isNewerOrderedStep(a, b) {
  if (!b) return true;
  const am = a?.createdAtMs || 0;
  const bm = b?.createdAtMs || 0;
  if (am !== bm) return am > bm;
  const ai = a?.agentIndex || 0;
  const bi = b?.agentIndex || 0;
  if (ai !== bi) return ai > bi;
  return (a?.stepIndex || 0) > (b?.stepIndex || 0);
}

function isValidTtftStep(st) {
  const v = st?.ttftSec;
  return v != null && Number.isFinite(Number(v)) && Number(v) >= 0;
}

function isValidTokPerSecStep(st) {
  if (!st || st.isCompactionStep || st.isImageGenStep || st.isReverted || st.isFailedAttemptStep) {
    return false;
  }
  const v = st.tokPerSec;
  return v != null && Number.isFinite(Number(v)) && Number(v) > 0;
}

export function summarizeAgentOrderedSteps(steps) {
  let maxOrderedStep = null;
  let latestTtftStep = null;
  let latestTpsStep = null;
  if (!Array.isArray(steps) || steps.length === 0) {
    return { maxOrderedStep, latestTtftStep, latestTpsStep };
  }
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const st = steps[i];
    if (!st) continue;
    if (!maxOrderedStep || isNewerOrderedStep(st, maxOrderedStep)) maxOrderedStep = st;
    if (isValidTtftStep(st) && (!latestTtftStep || isNewerOrderedStep(st, latestTtftStep))) {
      latestTtftStep = st;
    }
    if (isValidTokPerSecStep(st) && (!latestTpsStep || isNewerOrderedStep(st, latestTpsStep))) {
      latestTpsStep = st;
    }
  }
  return { maxOrderedStep, latestTtftStep, latestTpsStep };
}

function hasSparklineMetric(st) {
  if (!st || typeof st !== 'object') return false;
  if (Number.isFinite(Number(st.tokPerSec)) && Number(st.tokPerSec) > 0) return true;
  if (Number.isFinite(Number(st.streamTokPerSec)) && Number(st.streamTokPerSec) > 0) return true;
  if (st.ttftSec != null && Number.isFinite(Number(st.ttftSec)) && Number(st.ttftSec) >= 0) return true;
  if (st.costUsd != null && Number.isFinite(Number(st.costUsd)) && Number(st.costUsd) >= 0) return true;
  if (st.cacheHitPct != null && Number.isFinite(Number(st.cacheHitPct)) && Number(st.cacheHitPct) >= 0) return true;
  if (Number.isFinite(Number(st.contextTokens)) && Number(st.contextTokens) > 0) return true;
  if (Number.isFinite(Number(st.inputTokens)) && Number(st.inputTokens) > 0) return true;
  if (Number.isFinite(Number(st.cacheReadTokens)) && Number(st.cacheReadTokens) > 0) return true;
  if (Number.isFinite(Number(st.outputTokens)) && Number(st.outputTokens) > 0) return true;
  return false;
}

export function sliceRecentSparklineSteps(steps, maxValid = 64) {
  if (!Array.isArray(steps) || steps.length === 0 || maxValid <= 0) return [];
  const out = [];
  for (let i = steps.length - 1; i >= 0 && out.length < maxValid; i -= 1) {
    const st = steps[i];
    if (hasSparklineMetric(st)) out.push(st);
  }
  return out;
}

export function resolveColdStepContextLimit(stepFlags, modelKey) {
  if (!modelKey) return 0;
  const limitsList = Array.isArray(stepFlags?.modelLimits) ? stepFlags.modelLimits : [];
  for (let i = 0; i < limitsList.length; i += 1) {
    const item = limitsList[i];
    if (item && item[0] === modelKey && Number(item[1]) > 0) return Number(item[1]);
  }
  return 0;
}

export function summarizeStepAnomalies(steps, { newestFirst = false } = {}) {
  if (!Array.isArray(steps) || steps.length === 0) {
    return { sessionAnomalyCount: 0, latestAnomaly: null };
  }
  let sessionAnomalyCount = 0;
  for (let i = 0; i < steps.length; i += 1) {
    const n = Number(steps[i]?.anomaly?.count || 0);
    if (n > 0) sessionAnomalyCount += n;
  }
  const latestStep = newestFirst ? steps[0] : steps[steps.length - 1];
  return { sessionAnomalyCount, latestAnomaly: latestStep?.anomaly || null };
}

/**
 * 为大 Swarm 选择需要从 SQLite 水合完整 `detail_json` 的子代理集合，并按需扩容热缓存。
 */
export function selectSwarmSubagentHydrationSet(
  subagentSummaries,
  cacheStore,
  { omitSteps = false, lookupEntry = null } = {}
) {
  const subs = Array.isArray(subagentSummaries) ? subagentSummaries : [];
  if (subs.length === 0) return null;

  const canExpand = typeof cacheStore?.ensureHotSessionCapacity === 'function';
  const currentLimit =
    typeof cacheStore?.getHotSessionLimit === 'function'
      ? Math.max(1, Number(cacheStore.getHotSessionLimit()) || 64)
      : 64;
  const maxStoreCap = canExpand ? Math.max(currentLimit, MAX_STORE_HOT_SESSION_CAP) : currentLimit;
  const lruHeadroom = Math.min(LARGE_SWARM_LRU_HEADROOM, Math.floor(Math.max(0, maxStoreCap) / 4));
  const maxHydratableSubs = Math.max(0, maxStoreCap - 1 - lruHeadroom);

  const needsSelectiveHydration =
    subs.length > maxHydratableSubs ||
    (Boolean(omitSteps) && subs.length > LARGE_SWARM_SLIM_HYDRATE_THRESHOLD);

  if (!needsSelectiveHydration) {
    const requiredHotSessions = subs.length + 1 + lruHeadroom;
    if (requiredHotSessions > currentLimit && canExpand) {
      cacheStore.ensureHotSessionCapacity(Math.min(maxStoreCap, requiredHotSessions));
    }
    return null;
  }

  const readRawEntry =
    typeof lookupEntry === 'function'
      ? lookupEntry
      : (cid) =>
          cacheStore?.getCachedTrajectoryEntryByLower?.(cid)?.entry ||
          cacheStore?.getCachedTrajectory?.(cid) ||
          null;

  const runningMainline = [];
  const runningSide = [];
  const idleMainlineWithSteps = [];
  const idleSideWithSteps = [];
  let hasRunningWithRealSteps = false;

  for (let i = 0; i < subs.length; i += 1) {
    const subSum = subs[i];
    const cidLower = String(subSum?.cascadeId || '').toLowerCase();
    if (!cidLower) continue;
    const cachedRaw = readRawEntry(subSum.cascadeId);
    const isSideQ = Boolean(
      subSum?.isSideQuestion ||
        cachedRaw?.isSideQuestion ||
        subSum?.subagentSpec?.typeName === 'side_question' ||
        cachedRaw?.subagentSpec?.typeName === 'side_question'
    );
    const cachedSteps = Array.isArray(cachedRaw?.steps) ? cachedRaw.steps : null;
    const lastStepMs =
      cachedSteps && cachedSteps.length > 0
        ? Number(cachedSteps[cachedSteps.length - 1]?.createdAtMs || 0)
        : 0;
    const modMs = lastStepMs || Number(subSum?.lastModifiedMs || cachedRaw?.lastModifiedMs || 0);
    const hasRealSteps = cachedSteps
      ? cachedSteps.some((st) => st && !st.isFailedAttemptStep)
      : Number(subSum?.stepCount || 0) > 0;

    if (subSum?.status === 'CASCADE_RUN_STATUS_RUNNING') {
      if (hasRealSteps) hasRunningWithRealSteps = true;
      (isSideQ ? runningSide : runningMainline).push({ cidLower, modMs });
    } else if (hasRealSteps) {
      (isSideQ ? idleSideWithSteps : idleMainlineWithSteps).push({ cidLower, modMs });
    }
  }

  const byModDesc = (a, b) => b.modMs - a.modMs;
  runningMainline.sort(byModDesc);
  runningSide.sort(byModDesc);
  idleMainlineWithSteps.sort(byModDesc);
  idleSideWithSteps.sort(byModDesc);

  const runningTotal = runningMainline.length + runningSide.length;
  const targetMax = omitSteps
    ? Math.min(maxHydratableSubs, runningTotal + LARGE_SWARM_RECENT_HYDRATE_LIMIT)
    : maxHydratableSubs;

  const hydrateSet = new Set();
  const addFrom = (list) => {
    for (let i = 0; i < list.length && hydrateSet.size < targetMax; i += 1) {
      hydrateSet.add(list[i].cidLower);
    }
  };
  addFrom(runningMainline);
  addFrom(runningSide);
  // 优先保障主线上下文代理（idleMainlineWithSteps[0]）与无有效运行代理时的最新测速代理获得水合
  if (idleMainlineWithSteps.length > 0 && hydrateSet.size < targetMax) {
    hydrateSet.add(idleMainlineWithSteps[0].cidLower);
  }
  if (
    !hasRunningWithRealSteps &&
    idleSideWithSteps.length > 0 &&
    (idleMainlineWithSteps.length === 0 || idleSideWithSteps[0].modMs > idleMainlineWithSteps[0].modMs) &&
    hydrateSet.size < targetMax
  ) {
    hydrateSet.add(idleSideWithSteps[0].cidLower);
  }
  addFrom(idleMainlineWithSteps);
  addFrom(idleSideWithSteps);

  const requiredHotSessions = hydrateSet.size + 1 + lruHeadroom;
  if (requiredHotSessions > currentLimit && canExpand) {
    cacheStore.ensureHotSessionCapacity(Math.min(maxStoreCap, requiredHotSessions));
  }
  return hydrateSet;
}

/**
 * 主代理空闲而子代理/蜂群/旁路提问仍在运行时，构造卡片主行的回退活动摘要。
 *
 * @param {Array<object>} runningSubList
 * @param {number} [rootFallbackMs=0]
 * @returns {{ activity: object, runningSwarmCount: number, runningSideQuestionCount: number }}
 */
export function resolveRunningSubagentFallbackActivity(runningSubList = [], rootFallbackMs = 0) {
  const list = Array.isArray(runningSubList) ? runningSubList : [];
  const runningSwarmCount = list.filter((s) => s?.agentKind === 'swarm_worker').length;
  const runningSideQuestionCount = list.filter(
    (s) => s?.agentKind === 'side_question' || s?.isSideQuestion
  ).length;
  const allSwarm = list.length > 0 && runningSwarmCount === list.length;
  const allSide = list.length > 0 && runningSideQuestionCount === list.length;
  const detail = list.map((s) => s?.customRole || s?.role).join(', ');
  const startedAtMs = list[0]?.liveActivity?.startedAtMs || rootFallbackMs;
  if (allSide) {
    const phase = list.some((s) => s?.liveActivity?.phase === 'waiting')
      ? 'waiting'
      : list[0]?.liveActivity?.phase || 'thinking';
    return {
      runningSwarmCount,
      runningSideQuestionCount,
      activity: {
        phase,
        actionKey: 'running_side_question',
        waitingApproval: list.some((s) => Boolean(s?.liveActivity?.waitingApproval)),
        detailKey: '',
        label: '旁路提问中',
        detail,
        stepProgress: '',
        startedAtMs,
        signature: `run-side:${list.length}:${list[0]?.cascadeId || ''}:${phase}`,
      },
    };
  }
  return {
    runningSwarmCount,
    runningSideQuestionCount,
    activity: {
      phase: 'waiting',
      actionKey: allSwarm ? 'waiting_swarm' : 'waiting_subagent',
      waitingApproval: false,
      detailKey: '',
      label: allSwarm ? '等待工蜂' : '等待子代理',
      detail,
      stepProgress: '',
      startedAtMs,
      signature: `wait-subs:${list.length}:${list[0]?.cascadeId || ''}`,
    },
  };
}
