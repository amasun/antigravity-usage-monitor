/**
 * @fileoverview 云端会话轨迹分页拉取、增量尾读、运行态推断与蜂群工蜂生命周期辅助。
 *
 * 职责：
 * 1. 通过 `GetCascadeTrajectorySteps` + `GetCascadeTrajectoryGeneratorMetadata` 绕过云端 `501 cloudproxy`；
 * 2. 严守 Pitfall #21：绝不吞咽 `GetCascadeTrajectoryGeneratorMetadata` 瞬态错误或分页截断状态，防止污染已缓存账目；
 * 3. 针对未进入 `JetboxSubscribeToSummaries` 且无本地磁盘文件的云端子代理 / 蜂群工蜂，基于实时步骤与父会话状态准确推断运行态和击杀态。
 */

import {
  extractSwarmMetaFromSteps,
  isDaemonBackgroundTaskStep,
  parseSwarmWorkerRole,
} from '../metrics/activity.mjs';
import { extractModelSteps } from '../metrics/model-steps.mjs';
import { parseIsoMs } from '../metrics/measurement.mjs';
import {
  filterClonedTrajectorySteps,
  hasMissingTurnRailFields,
} from './trajectory-steps.mjs';

const CLOUD_STEPS_PAGE_CONTINUE_MIN = 50;
const CLOUD_STEPS_MAX_PAGES = 64;
const CLOUD_SUBAGENT_MID_TURN_GRACE_MS = 120_000;

const CLOUD_TERMINAL_STEP_STATUSES = new Set([
  'CORTEX_STEP_STATUS_DONE',
  'CORTEX_STEP_STATUS_CLEARED',
  'CORTEX_STEP_STATUS_ERROR',
  'CORTEX_STEP_STATUS_CANCELED',
  'CORTEX_STEP_STATUS_CANCELLED',
  'CORTEX_STEP_STATUS_INTERRUPTED',
  'CORTEX_STEP_STATUS_INVALID',
  'DONE',
  'CLEARED',
  'ERROR',
  'CANCELED',
  'CANCELLED',
  'INTERRUPTED',
  'INVALID',
]);

const CLOUD_ABORTED_STEP_STATUS_RE =
  /(?:ERROR|INVALID|CLEARED|CANCELED|CANCELLED|INTERRUPTED|FAILED)/i;

export function isCloudProxyGetTrajectoryUnsupportedError(err) {
  const msg = String(err?.message || err || '');
  return /\(501\)|cloudproxy|GetConversation:\s*unimplemented/i.test(msg);
}

function isCloudIncrementalOffsetError(err) {
  const msg = String(err?.message || err || '');
  return /\b400\b|invalid_argument|invalid\s+offset/i.test(msg);
}

function isCloudRawStepComplete(step) {
  if (!step || typeof step !== 'object') return true;
  if (typeof step.status === 'string' && step.status.trim()) {
    return CLOUD_TERMINAL_STEP_STATUSES.has(step.status.trim().toUpperCase());
  }
  return Boolean(
    step.metadata?.completedAt ||
      step.metadata?.finishedGeneratingAt ||
      step.completed_at ||
      step.completedAt
  );
}

function isCloudAuxiliaryMetaStep(step) {
  const t = String(step?.type || '').toUpperCase();
  return t.includes('MEMENTO') || t.includes('EPHEMERAL');
}

function isCloudPlannerStep(step) {
  const t = String(step?.type || '').toUpperCase();
  return (
    t === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' ||
    t === 'PLANNER_RESPONSE' ||
    Boolean(step?.plannerResponse) ||
    Array.isArray(step?.tool_calls)
  );
}

function isCloudCheckpointStep(step) {
  const t = String(step?.type || '').toUpperCase();
  return t.includes('CHECKPOINT') || Boolean(step?.checkpoint && typeof step.checkpoint === 'object');
}

function getCloudStepToolCalls(step) {
  if (Array.isArray(step?.plannerResponse?.toolCalls)) return step.plannerResponse.toolCalls;
  if (Array.isArray(step?.tool_calls)) return step.tool_calls;
  if (Array.isArray(step?.toolCalls)) return step.toolCalls;
  return [];
}

function normalizeCloudToolName(rawToolCall) {
  return String(
    rawToolCall?.name || rawToolCall?.toolName || rawToolCall?.function?.name || ''
  )
    .trim()
    .toLowerCase()
    .replace(/^default_api:/, '');
}

function getCloudRawStepTimestampMs(step) {
  if (!step || typeof step !== 'object') return 0;
  const m = step.metadata || {};
  return Math.floor(
    parseIsoMs(
      m.completedAt ||
        m.finishedGeneratingAt ||
        step.completed_at ||
        step.completedAt ||
        m.viewableAt ||
        m.createdAt ||
        step.created_at ||
        step.createdAt
    ) || 0
  );
}

export function getCloudRawStepsLatestTimestampMs(rawSteps = []) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return 0;
  let latest = 0;
  for (let i = rawSteps.length - 1; i >= Math.max(0, rawSteps.length - 6); i -= 1) {
    const ms = getCloudRawStepTimestampMs(rawSteps[i]);
    if (ms > latest) latest = ms;
  }
  return latest;
}

const cloudSwarmMetaIndexCache = new WeakMap();

function getNormalizedCloudSwarmMetaIndex(swarmMeta) {
  if (!swarmMeta || typeof swarmMeta !== 'object') return null;
  const cached = cloudSwarmMetaIndexCache.get(swarmMeta);
  if (cached) return cached;
  const killedByMember = new Map();
  const workerByCid = new Map();
  if (swarmMeta.killedMembers && typeof swarmMeta.killedMembers === 'object') {
    for (const [memberKey, killMs] of Object.entries(swarmMeta.killedMembers)) {
      const norm = String(memberKey || '').trim().toLowerCase();
      if (!norm) continue;
      const numMs = Number(killMs || 0);
      const prevMs = killedByMember.get(norm);
      if (prevMs === undefined || numMs > prevMs) killedByMember.set(norm, numMs);
    }
  }
  if (swarmMeta.workerMembers && typeof swarmMeta.workerMembers === 'object') {
    for (const [workerCid, memberName] of Object.entries(swarmMeta.workerMembers)) {
      const normCid = String(workerCid || '').trim().toLowerCase();
      const cleanName = String(memberName || '').trim();
      if (normCid && cleanName && !workerByCid.has(normCid)) {
        workerByCid.set(normCid, cleanName);
      }
    }
  }
  const index = { killedByMember, workerByCid };
  cloudSwarmMetaIndexCache.set(swarmMeta, index);
  return index;
}

/**
 * 判断云端蜂群工蜂是否已在父/根会话的 `swarmMeta.killedMembers` 中被击杀。
 */
export function isCloudSubagentKilledByParent(subConv, subCached, parentCached, rootCached) {
  if (!subConv) return false;
  const rootMeta = rootCached?.swarmMeta;
  const parentMeta = parentCached?.swarmMeta;
  const subMeta = subCached?.swarmMeta;
  const metas = [];
  if (rootMeta && typeof rootMeta === 'object') metas.push(rootMeta);
  if (parentMeta && typeof parentMeta === 'object' && parentMeta !== rootMeta) metas.push(parentMeta);
  if (subMeta && typeof subMeta === 'object' && subMeta !== rootMeta && subMeta !== parentMeta) {
    metas.push(subMeta);
  }
  if (metas.length === 0) return false;

  const indices = [];
  let hasAnyKilled = false;
  for (let i = 0; i < metas.length; i += 1) {
    const idx = getNormalizedCloudSwarmMetaIndex(metas[i]);
    if (!idx) continue;
    indices.push(idx);
    if (idx.killedByMember.size > 0) hasAnyKilled = true;
  }
  if (!hasAnyKilled) return false;

  const subLower = String(subConv.cascadeId || '').trim().toLowerCase();
  let mappedWorkerName = '';
  for (let i = 0; i < indices.length; i += 1) {
    const hit = indices[i].workerByCid.get(subLower);
    if (hit) {
      mappedWorkerName = hit;
      break;
    }
  }
  const rpcMemberName =
    mappedWorkerName ||
    subMeta?.selfMemberName ||
    (subMeta?.isWorkerSteps
      ? String(subConv.subagentSpec?.role || subCached?.subagentSpec?.role || subConv.title || '').trim()
      : '');
  const parsed = parseSwarmWorkerRole({
    role: subConv.subagentSpec?.role || subCached?.subagentSpec?.role || '',
    typeName: subConv.subagentSpec?.typeName || subCached?.subagentSpec?.typeName || '',
    agentScriptName: subConv.agentScriptName || subCached?.agentScriptName || '',
    memberName: rpcMemberName,
  });
  if (!parsed.isSwarmWorker || !parsed.memberName) return false;
  const memberKey = parsed.memberName.trim().toLowerCase();
  let foundKilled = false;
  let rpcKilledAtMs = -Infinity;
  for (let i = 0; i < indices.length; i += 1) {
    const km = indices[i].killedByMember;
    if (!km.has(memberKey)) continue;
    const ms = km.get(memberKey);
    if (!foundKilled || ms > rpcKilledAtMs) {
      rpcKilledAtMs = ms;
      foundKilled = true;
    }
  }
  if (!foundKilled) return false;
  const subCreatedMs =
    subConv.createdTimeMs || subCached?.createdTimeMs || subCached?.steps?.[0]?.createdAtMs || 0;
  const subLastStepMs = subCached?.steps?.[subCached.steps.length - 1]?.createdAtMs || 0;
  return !(
    rpcKilledAtMs > 0 &&
    ((subCreatedMs > 0 && subCreatedMs > rpcKilledAtMs) || subLastStepMs > rpcKilledAtMs)
  );
}

/**
 * 为未出现在 `JetboxSubscribeToSummaries` 且无本地磁盘文件的云端子代理/工蜂，
 * 在阶段 1 `toFetch` 判定前同步父会话运行态、击杀态与上一轮延续运行态。
 */
export function applyCloudUnsummarizedSubagentContext(
  rawConversations,
  getEntry,
  nowMs = Date.now(),
  staleRunningMaxAgeMs = 10 * 60_000
) {
  if (!Array.isArray(rawConversations) || rawConversations.length === 0) return;
  const byLower = new Map();
  for (const conv of rawConversations) {
    if (conv?.cascadeId) byLower.set(conv.cascadeId.toLowerCase(), conv);
  }
  for (const conv of rawConversations) {
    if (!conv || !conv.isCloud || !conv.isSubagent || conv.inSummaries || conv.dbPath) continue;
    const cached = getEntry(conv.cascadeId);
    const parentConv = conv.parentConversationId ? byLower.get(conv.parentConversationId) : null;
    const rootConv = conv.rootConversationId ? byLower.get(conv.rootConversationId) : null;
    const parentCached = parentConv ? getEntry(parentConv.cascadeId) : null;
    const rootCached = rootConv ? getEntry(rootConv.cascadeId) : null;
    const parentRunning = Boolean(
      parentConv?.status === 'CASCADE_RUN_STATUS_RUNNING' ||
        rootConv?.status === 'CASCADE_RUN_STATUS_RUNNING'
    );
    const killedByParent = isCloudSubagentKilledByParent(conv, cached, parentCached, rootCached);
    conv.parentIsRunning = parentRunning;
    if (killedByParent) {
      conv.killed = true;
      conv.status = 'IDLE';
      continue;
    }
    if (cached?.wasRunning) {
      const lastTouchMs = Math.max(Number(conv.lastModifiedMs || 0), Number(cached.lastModifiedMs || 0));
      const isFresh = lastTouchMs <= 0 || nowMs - lastTouchMs <= staleRunningMaxAgeMs;
      if (parentRunning || isFresh) {
        conv.status = 'CASCADE_RUN_STATUS_RUNNING';
      }
    }
  }
}

/**
 * 基于拉取到的原始步骤与父/蜂群状态推断未入摘要云端子代理（及工蜂）的实际运行态。
 */
export function inferCloudUnsummarizedRunningState(
  rawSteps = [],
  {
    parentRunning = false,
    isKilled = false,
    isParkedSwarm = false,
    hasActiveBgTasks = false,
    prevWasRunning = false,
    nowMs = Date.now(),
  } = {}
) {
  if (isKilled || isParkedSwarm) return false;
  if (hasActiveBgTasks) return true;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    return Boolean(parentRunning);
  }

  let lastIdx = rawSteps.length - 1;
  while (lastIdx > 0 && isCloudAuxiliaryMetaStep(rawSteps[lastIdx]) && isCloudRawStepComplete(rawSteps[lastIdx])) {
    lastIdx -= 1;
  }

  let turnStartIdx = 0;
  let lastPlannerIdx = -1;
  for (let i = lastIdx; i >= 0; i -= 1) {
    const st = rawSteps[i];
    if (lastPlannerIdx === -1 && isCloudPlannerStep(st)) {
      lastPlannerIdx = i;
    }
    const t = String(st?.type || '').toUpperCase();
    if (t.includes('USER_INPUT') || t.includes('SYSTEM_MESSAGE') || isCloudCheckpointStep(st)) {
      turnStartIdx = i;
      break;
    }
  }

  // 当前回合任意非守护步骤尚未到达终态（GENERATING / RUNNING / PENDING / WAITING 等）即确定处于运行中
  for (let i = rawSteps.length - 1; i >= turnStartIdx; i -= 1) {
    const st = rawSteps[i];
    if (!st || typeof st !== 'object') continue;
    if (isDaemonBackgroundTaskStep(st)) continue;
    if (!isCloudRawStepComplete(st)) {
      return true;
    }
  }

  const lastStep = rawSteps[lastIdx];
  const lastStatus = String(lastStep?.status || '').trim().toUpperCase();
  if (lastStatus && CLOUD_ABORTED_STEP_STATUS_RE.test(lastStatus)) {
    return false;
  }
  const lastType = String(lastStep?.type || '').toUpperCase();
  if (lastType.includes('ERROR_MESSAGE') || Boolean(lastStep?.errorMessage)) {
    return false;
  }

  const lastStepMs = getCloudRawStepTimestampMs(lastStep);
  const withinGrace = lastStepMs > 0 && nowMs - lastStepMs <= CLOUD_SUBAGENT_MID_TURN_GRACE_MS;

  if (isCloudPlannerStep(lastStep)) {
    const pTools = getCloudStepToolCalls(lastStep);
    if (pTools.length === 0) {
      return false;
    }
    return Boolean(parentRunning || withinGrace);
  }

  if (
    lastType.includes('USER_INPUT') ||
    lastType.includes('SYSTEM_MESSAGE') ||
    isCloudCheckpointStep(lastStep)
  ) {
    return Boolean(parentRunning || (prevWasRunning && withinGrace));
  }

  // 末尾是已完成工具步骤：检查是否还有未执行完的同轮工具，或正等待下一轮 Planner 响应
  if (lastPlannerIdx >= turnStartIdx && lastPlannerIdx < lastIdx) {
    const pTools = getCloudStepToolCalls(rawSteps[lastPlannerIdx]);
    let completedToolSteps = 0;
    for (let k = lastPlannerIdx + 1; k <= lastIdx; k += 1) {
      if (!isCloudAuxiliaryMetaStep(rawSteps[k]) && !isCloudCheckpointStep(rawSteps[k])) {
        completedToolSteps += 1;
      }
    }
    if (pTools.length > completedToolSteps) {
      return Boolean(parentRunning || withinGrace);
    }
  }

  const lastToolName = normalizeCloudToolName(lastStep?.metadata?.toolCall);
  if (lastToolName === 'swarm_wait' || lastToolName === 'send_message') {
    return false;
  }
  return Boolean(parentRunning || (prevWasRunning && withinGrace));
}

function normalizeCloudStepIndices(rawSteps, baseOffset = 0) {
  return (rawSteps || []).map((s, localIdx) => {
    if (!s || typeof s !== 'object') return s;
    const explicitIdx = s.metadata?.sourceTrajectoryStepInfo?.stepIndex;
    if (explicitIdx !== undefined && Number.isFinite(Number(explicitIdx))) return s;
    const globalIdx = baseOffset + localIdx;
    return {
      ...s,
      idx: globalIdx,
      metadata: {
        ...(s.metadata || {}),
        sourceTrajectoryStepInfo: {
          ...(s.metadata?.sourceTrajectoryStepInfo || {}),
          stepIndex: globalIdx,
        },
      },
    };
  });
}

export async function paginateCloudStepsFromOffset({
  cascadeId,
  startOffset,
  firstPageSteps,
  callRpc,
  shouldAbort,
  maxStepPages = CLOUD_STEPS_MAX_PAGES,
}) {
  const combined = normalizeCloudStepIndices(firstPageSteps, startOffset);
  if (combined.length < CLOUD_STEPS_PAGE_CONTINUE_MIN) {
    return { steps: combined, truncated: false };
  }
  let reachedEnd = false;
  for (let page = 1; page < maxStepPages; page += 1) {
    if (shouldAbort?.()) return null;
    const nextOffset = startOffset + combined.length;
    const pageRes = await callRpc('GetCascadeTrajectorySteps', { cascadeId, stepOffset: nextOffset });
    if (shouldAbort?.()) return null;
    const rawPage = Array.isArray(pageRes?.steps) ? pageRes.steps : [];
    if (rawPage.length === 0) {
      reachedEnd = true;
      break;
    }
    const firstIdx = rawPage[0]?.metadata?.sourceTrajectoryStepInfo?.stepIndex;
    if (firstIdx !== undefined && Number.isFinite(Number(firstIdx)) && Number(firstIdx) < nextOffset - 1) {
      reachedEnd = true;
      break;
    }
    const normalizedPage = normalizeCloudStepIndices(rawPage, nextOffset);
    let added = 0;
    for (let j = 0; j < normalizedPage.length; j += 1) {
      const st = normalizedPage[j];
      const idx = Number(st?.metadata?.sourceTrajectoryStepInfo?.stepIndex ?? nextOffset + j);
      if (Number.isFinite(idx) && idx < nextOffset) continue;
      combined.push(st);
      added += 1;
    }
    if (added === 0 || rawPage.length < CLOUD_STEPS_PAGE_CONTINUE_MIN) {
      reachedEnd = true;
      break;
    }
  }
  return { steps: combined, truncated: !reachedEnd };
}

/**
 * 面向云端对话（`cloud: true` 或 `GetCascadeTrajectory` 返回 `501 cloudproxy: unimplemented`）：
 * 优先复用 `remoteIncrementalCursorMap`（`cloud::<cid>`）做 `GetCascadeTrajectorySteps(stepOffset)` 增量尾读，
 * 冷启动、强刷或遇回退/无新步签名变更时自动全量分页拉取并同步拉取 `GetCascadeTrajectoryGeneratorMetadata`。
 * 任何 `GetCascadeTrajectoryGeneratorMetadata` RPC 失败或分页截断均向上抛出/标记，绝不静默以残缺数据封口签名。
 */
export async function fetchCloudTrajectoryViaStepsRpc({
  conv,
  prev,
  cidLower,
  sig,
  isRunning,
  forceRefresh,
  shouldAbort,
  callRpc,
  hasMissingStepFieldsFn,
  cursorMap,
  buildSeedCursorFn,
  maxStepPages = CLOUD_STEPS_MAX_PAGES,
}) {
  const cloudCursorKey = `cloud::${cidLower}`;
  if (!forceRefresh && prev && cursorMap && typeof buildSeedCursorFn === 'function') {
    let candCursor = cursorMap.get(cloudCursorKey) || null;
    if (!candCursor || prev.steps !== candCursor.stepsRef.deref()) {
      candCursor = buildSeedCursorFn(prev, conv);
    }
    const canUseCloudInc = Boolean(
      candCursor &&
        prev.steps === candCursor.stepsRef.deref() &&
        !prev.offlineTranscriptFallback &&
        prev.contextLimitTelemetry &&
        prev.speedClearedTelemetry &&
        prev.turnRailTelemetry &&
        Number(prev.contextGroupsTelemetry || 0) >= 3 &&
        Number(prev.anomalyTelemetry || 0) >= 2 &&
        Number(prev.contextDetailsTelemetry || 0) >= 1 &&
        prev.imageGenTelemetry &&
        !hasMissingStepFieldsFn(prev) &&
        !hasMissingTurnRailFields(prev) &&
        Array.isArray(prev.subagentRefs) &&
        !prev.swarmMeta &&
        prev.steps.length >= candCursor.stableModelStepsCount &&
        candCursor.stableRawStepOffset > 0
    );
    if (canUseCloudInc) {
      try {
        const [stepsRes, gmRes] = await Promise.all([
          callRpc('GetCascadeTrajectorySteps', {
            cascadeId: conv.cascadeId,
            stepOffset: candCursor.stableRawStepOffset,
          }),
          callRpc('GetCascadeTrajectoryGeneratorMetadata', {
            cascadeId: conv.cascadeId,
            generatorMetadataOffset: candCursor.stableGenMetaOffset,
          }),
        ]);
        if (shouldAbort?.()) return { aborted: true };
        const rawTailSteps = Array.isArray(stepsRes?.steps) ? stepsRes.steps : [];
        const rawTailGm = Array.isArray(gmRes?.generatorMetadata) ? gmRes.generatorMetadata : [];
        if (rawTailSteps.length > 0) {
          const firstIdx = rawTailSteps[0]?.metadata?.sourceTrajectoryStepInfo?.stepIndex;
          const serverIgnoredOffset =
            firstIdx !== undefined &&
            Number.isFinite(Number(firstIdx)) &&
            Number(firstIdx) < candCursor.stableRawStepOffset - 1;
          if (!serverIgnoredOffset) {
            const fullTailRes = await paginateCloudStepsFromOffset({
              cascadeId: conv.cascadeId,
              startOffset: candCursor.stableRawStepOffset,
              firstPageSteps: rawTailSteps,
              callRpc,
              shouldAbort,
              maxStepPages,
            });
            if (fullTailRes === null) return { aborted: true };
            if (fullTailRes.truncated) {
              throw new Error('Incomplete cloud trajectory pagination; reached page limit');
            }
            const fullTail = fullTailRes.steps;
            const filteredTail = filterClonedTrajectorySteps(fullTail, rawTailGm, cidLower);
            const tailSwarm = extractSwarmMetaFromSteps(filteredTail.steps);
            if (filteredTail.steps.length === fullTail.length && !tailSwarm) {
              const tailModelSteps = extractModelSteps(filteredTail.steps, filteredTail.generatorMeta, {
                turnCounter: candCursor.turnCounter,
                activeTurnIndex: candCursor.activeTurnIndex,
                hasHumanUserTurn: candCursor.hasHumanUserTurn,
                lastCompactionStepIdx: candCursor.lastCompactionStepIdx,
                lastKnownGmStepIdx: candCursor.lastKnownGmStepIdx,
                orchestratorExecModels: candCursor.orchestratorExecModels,
                lastExplicitDonorStep: candCursor.lastExplicitDonorStep,
              });
              const totalRawLen = candCursor.stableRawStepOffset + filteredTail.steps.length;
              const canAcceptEmptyModelTail =
                tailModelSteps.length === 0 &&
                (prev.steps.length === candCursor.stableModelStepsCount ||
                  (isRunning && totalRawLen >= Number(prev.rawStepCount || 0)));
              if (tailModelSteps.length > 0 || canAcceptEmptyModelTail) {
                return {
                  aborted: false,
                  usedIncremental: true,
                  prevCursor: candCursor,
                  incrementalTailModelSteps: tailModelSteps,
                  incrementalKeepPrevSteps: canAcceptEmptyModelTail,
                  trajRes: {
                    incremental: true,
                    isCloudTrajectory: true,
                    cascadeId: conv.cascadeId,
                    numTotalSteps: totalRawLen,
                    rawTableStepCount: totalRawLen,
                    isSideQuestion: candCursor.isSideQuestion,
                    trajectoryType: candCursor.trajectoryType,
                    forkParentConversationId: candCursor.forkParentConversationId,
                    firstOwnUserPrompt: candCursor.firstOwnUserPrompt,
                    trajectory: {
                      metadata: conv.cloudTrajectoryMetadata || candCursor.trajectoryMetadata || {},
                      steps: filteredTail.steps,
                      generatorMetadata: filteredTail.generatorMeta,
                    },
                  },
                };
              }
            }
          }
        } else if (
          conv.inSummaries &&
          isRunning &&
          prev.signature === sig &&
          prev.steps.length === candCursor.stableModelStepsCount
        ) {
          const totalRaw = Math.max(Number(prev.rawStepCount || 0), candCursor.stableRawStepOffset);
          return {
            aborted: false,
            usedIncremental: true,
            prevCursor: candCursor,
            incrementalTailModelSteps: [],
            incrementalKeepPrevSteps: true,
            trajRes: {
              incremental: true,
              isCloudTrajectory: true,
              cascadeId: conv.cascadeId,
              numTotalSteps: totalRaw,
              rawTableStepCount: totalRaw,
              isSideQuestion: candCursor.isSideQuestion,
              trajectoryType: candCursor.trajectoryType,
              forkParentConversationId: candCursor.forkParentConversationId,
              firstOwnUserPrompt: candCursor.firstOwnUserPrompt,
              trajectory: {
                metadata: conv.cloudTrajectoryMetadata || candCursor.trajectoryMetadata || {},
                steps: [],
                generatorMetadata: rawTailGm,
              },
            },
          };
        }
      } catch (incErr) {
        if (!isCloudIncrementalOffsetError(incErr)) {
          throw incErr;
        }
        // Only fall through to full paginated fetch when offset argument itself is rejected
      }
    }
  }

  const [firstStepsRes, gmRes] = await Promise.all([
    callRpc('GetCascadeTrajectorySteps', { cascadeId: conv.cascadeId, stepOffset: 0 }),
    callRpc('GetCascadeTrajectoryGeneratorMetadata', { cascadeId: conv.cascadeId }),
  ]);
  if (shouldAbort?.()) return { aborted: true };
  const firstPage = Array.isArray(firstStepsRes?.steps) ? firstStepsRes.steps : [];
  const allStepsRes = await paginateCloudStepsFromOffset({
    cascadeId: conv.cascadeId,
    startOffset: 0,
    firstPageSteps: firstPage,
    callRpc,
    shouldAbort,
    maxStepPages,
  });
  if (allStepsRes === null) return { aborted: true };
  const allSteps = allStepsRes.steps;
  const truncated = Boolean(allStepsRes.truncated);
  const allGenMeta = Array.isArray(gmRes?.generatorMetadata) ? gmRes.generatorMetadata : [];
  return {
    aborted: false,
    usedIncremental: false,
    prevCursor: null,
    incrementalTailModelSteps: null,
    incrementalKeepPrevSteps: false,
    trajRes: {
      isCloudTrajectory: true,
      ...(truncated ? { truncated: true } : {}),
      cascadeId: conv.cascadeId,
      numTotalSteps: allSteps.length + (truncated ? 1 : 0),
      rawTableStepCount: allSteps.length,
      trajectory: {
        metadata: conv.cloudTrajectoryMetadata || {},
        steps: allSteps,
        generatorMetadata: allGenMeta,
      },
    },
  };
}
