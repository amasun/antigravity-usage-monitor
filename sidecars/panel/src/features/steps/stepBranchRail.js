/**
 * @fileoverview Git-Graph multi-lane branch Turn Rail layout calculator & pure SVG/DOM renderer.
 * Only activates when viewing merged multi-agent steps with `showStepTurnRail` enabled;
 * single-agent sessions keep the compact 17px single vertical turn rail.
 */

import { SVG_NS } from '../../icons/SvgIcon.js';
import { formatAgentBadgeText, formatAgentLabel } from '../../domain/agentPresentation.js';
import { t } from '../../i18n/index.js';

const MAX_RAIL_LANES = 4;
const MAX_ANCHOR_SPAN_GAP = 120;
const MAX_INFERRED_RECV_GAP = 32;
export const BRANCH_LANE_STEP_PX = 9;
const LANE_SPACING_PX = BRANCH_LANE_STEP_PX;
const RAIL_PAD_X = 6;
const SVG_VIEW_H = 32;
const SVG_CY = SVG_VIEW_H / 2;
const EMPTY_ARRAY = Object.freeze([]);
const packedLaneEntriesCache = new Map();

function getPackedLaneEntries(mask) {
  let cached = packedLaneEntriesCache.get(mask);
  if (cached) return cached;
  if (mask === 0) {
    cached = Object.freeze({ entries: EMPTY_ARRAY, sig: '', maxLane: 0 });
    packedLaneEntriesCache.set(0, cached);
    return cached;
  }
  const entries = [];
  const sigParts = [];
  let maxLane = 0;
  for (let l = 0; l < MAX_RAIL_LANES; l += 1) {
    const code = (mask >>> (l * 3)) & 7;
    if (code === 0) continue;
    const col = code - 1;
    entries.push(Object.freeze([l, col]));
    sigParts.push(`${l}.${col}`);
    maxLane = l;
  }
  cached = Object.freeze({
    entries: Object.freeze(entries),
    sig: sigParts.join(','),
    maxLane,
  });
  packedLaneEntriesCache.set(mask, cached);
  return cached;
}

function upperBoundNumber(arr, target) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function lowerBoundNumber(arr, target) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function getRailEventItems(ev) {
  if (!ev) return EMPTY_ARRAY;
  if (Array.isArray(ev.events) && ev.events.length > 0) return ev.events;
  return ev.kind ? [ev] : EMPTY_ARRAY;
}

/**
 * 判断两次渲染传入的步骤数组在分支导轨相关字段上是否完全一致，用于跨轮询复用 `branchRailLayout`。
 *
 * @param {object[] | null | undefined} prevSteps
 * @param {object[] | null | undefined} nextSteps
 * @param {boolean} [useRootTurn=true]
 * @returns {boolean}
 */
export function isSameBranchRailInput(prevSteps, nextSteps, useRootTurn = true) {
  if (prevSteps === nextSteps) return true;
  if (!Array.isArray(prevSteps) || !Array.isArray(nextSteps) || prevSteps.length !== nextSteps.length) {
    return false;
  }
  for (let i = 0; i < nextSteps.length; i += 1) {
    const a = prevSteps[i];
    const b = nextSteps[i];
    if (a === b) continue;
    if (!a || !b) return false;
    const aTurn = useRootTurn ? (a.rootTurnIndex ?? a.turnIndex) : a.turnIndex;
    const bTurn = useRootTurn ? (b.rootTurnIndex ?? b.turnIndex) : b.turnIndex;
    const aStart = Boolean(useRootTurn ? (a.isRootTurnStart ?? a.isTurnStart) : a.isTurnStart);
    const bStart = Boolean(useRootTurn ? (b.isRootTurnStart ?? b.isTurnStart) : b.isTurnStart);
    if (
      aTurn !== bTurn ||
      aStart !== bStart ||
      Boolean(a.isReverted) !== Boolean(b.isReverted) ||
      Boolean(a.isSubagent) !== Boolean(b.isSubagent) ||
      String(a.agentId || '') !== String(b.agentId || '') ||
      Number(a.agentIndex || 0) !== Number(b.agentIndex || 0) ||
      String(a.agentKind || '') !== String(b.agentKind || '') ||
      Number(a.agentOrdinal || 0) !== Number(b.agentOrdinal || 0) ||
      Boolean(a.isSideQuestion) !== Boolean(b.isSideQuestion) ||
      Number(a.sideIndex || 0) !== Number(b.sideIndex || 0) ||
      String(a.parentAgentId || '') !== String(b.parentAgentId || '') ||
      String(a.agentBadge || '') !== String(b.agentBadge || '') ||
      String(a.agentLabel || '') !== String(b.agentLabel || '') ||
      String(a.agentCustomRole || '') !== String(b.agentCustomRole || '') ||
      String(a.agentRole || '') !== String(b.agentRole || '') ||
      String(a.railSig || '') !== String(b.railSig || '') ||
      Boolean(a.railEvent) !== Boolean(b.railEvent) ||
      String(a.railEvent?.summary || '') !== String(b.railEvent?.summary || '') ||
      (a.railEvent !== b.railEvent && !a.railSig && !b.railSig) ||
      String(a.turnPromptClean || a.turnPrompt || '') !== String(b.turnPromptClean || b.turnPrompt || '')
    ) {
      return false;
    }
  }
  return true;
}

export function getAgentColorSlot(agentIndex = 0, isMain = false) {
  if (isMain || agentIndex <= 0) return 0;
  return ((agentIndex - 1) % 3) + 1;
}

function formatSeqLabel(seqs = []) {
  if (!Array.isArray(seqs) || seqs.length === 0) return '';
  if (seqs.length === 1) return `#${seqs[0]}`;
  const sorted = [...seqs].sort((a, b) => a - b);
  return `#${sorted[0]}~${sorted[sorted.length - 1]}`;
}

function formatFullRefList(refs = []) {
  const list = Array.isArray(refs) ? refs.filter(Boolean) : [];
  const names = list
    .map((r) =>
      String(
        r.id === 'main'
          ? t('fmt.mainAgent')
          : r.label || (r.handle ? `@${r.handle}` : '') || r.badge || r.id || ''
      ).trim()
    )
    .filter(Boolean);
  const sep = names.some((name) => name.includes('·')) ? ' / ' : ' · ';
  return names.join(sep);
}

function formatSingleRelationHeadline(ev) {
  if (!ev || !ev.kind) return '';

  const seqTag = formatSeqLabel(ev.seqs);
  const targetsFull = formatFullRefList(ev.targets);
  const fromsFull = formatFullRefList(ev.froms);

  let relationLine = '';
  if (ev.kind === 'spawn') {
    relationLine = seqTag
      ? `${seqTag} ${t('steps.rail.spawnTitle', { target: targetsFull })}`
      : t('steps.rail.spawnTitle', { target: targetsFull });
  } else if (ev.kind === 'message') {
    relationLine = seqTag
      ? `${seqTag} ${t('steps.rail.messageTitle', { target: targetsFull })}`
      : t('steps.rail.messageTitle', { target: targetsFull });
  } else if (ev.kind === 'return') {
    relationLine = seqTag
      ? `${seqTag} ${t('steps.rail.returnTitle', { target: targetsFull || t('fmt.mainAgent') })}`
      : t('steps.rail.returnTitle', { target: targetsFull || t('fmt.mainAgent') });
  } else if (ev.kind === 'receive') {
    relationLine = seqTag
      ? `${seqTag} ${t('steps.rail.receiveTitle', { source: fromsFull })}`
      : t('steps.rail.receiveTitle', { source: fromsFull });
  } else if (ev.kind === 'broadcast') {
    relationLine = seqTag
      ? `${seqTag} ${t('steps.rail.broadcastTitle')}`
      : t('steps.rail.broadcastTitle');
  } else if (ev.kind === 'side') {
    relationLine = t('steps.rail.sideTitle');
  }
  return relationLine;
}

function formatRelationHeadline(ev) {
  const items = getRailEventItems(ev);
  if (items.length === 0) return '';
  if (items.length === 1) return formatSingleRelationHeadline(items[0]);
  return items.map(formatSingleRelationHeadline).filter(Boolean).join(' · ');
}

function buildRelationSummary(ev) {
  const relationLine = formatRelationHeadline(ev);
  const snippet = String(ev?.summary || '').trim();
  if (snippet) {
    return relationLine ? `${relationLine}\n${snippet}` : snippet;
  }
  return relationLine;
}

function makeInferredRef(rec) {
  return {
    id: rec.agentId,
    order: rec.agentIndex || 9999,
    badge: rec.badge || '',
    label: rec.label || rec.badge || rec.agentId.slice(0, 6),
  };
}

function addInferredEvent(map, rowIdx, { kind, target = null, from = null, summary = '' }) {
  let ev = map.get(rowIdx);
  if (!ev) {
    ev = { kind, targets: [], froms: [], seqs: [], summary: '' };
    map.set(rowIdx, ev);
  } else if (ev.kind === 'receive' && (kind === 'spawn' || kind === 'return')) {
    ev.kind = kind;
  }
  if (target?.id && ev.targets.length < 24 && !ev.targets.some((x) => x.id === target.id)) {
    ev.targets.push(target);
    if (ev.targets.length > 1) ev.targets.sort((a, b) => (a.order || 9999) - (b.order || 9999));
  }
  if (from?.id && ev.froms.length < 24 && !ev.froms.some((x) => x.id === from.id)) {
    ev.froms.push(from);
    if (ev.froms.length > 1) ev.froms.sort((a, b) => (a.order || 9999) - (b.order || 9999));
  }
  if (summary && !ev.summary) ev.summary = summary;
}

/**
 * 计算多代理分支导轨布局（按展示序：index 0 最新在顶部，n-1 最旧在底部）。
 * - lane 0 恒归主代理；子代理 / 蜂群工蜂按活跃跨度贪心复用 lane 1..3，总轨数封顶 4 轨；
 * - 导轨色槽直接对齐代理胶囊（`badge-main` / `badge-sub-1..3`），竖线、曲线、圆点和悬停图例保持一致；
 * - 优先使用后端精确对齐的 `railEvent`，在旧缓存或无 `railEvent` 场景自动推断相邻主步分叉/汇入锚点。
 *
 * @param {object[]} tableSteps
 * @param {{ isBranchMode?: boolean, useRootTurn?: boolean }} [opts]
 * @returns {{ laneCount: number, railWidthPx: number, rows: object[] } | null}
 */
export function computeStepBranchRailLayout(tableSteps, { isBranchMode = false, useRootTurn = true } = {}) {
  const n = Array.isArray(tableSteps) ? tableSteps.length : 0;
  if (!isBranchMode || n === 0) return null;

  // 1. 统计每个非主代理在可见步骤表中的 [topIdx, bottomIdx] 跨度（topIdx <= bottomIdx）和每行轮次键
  const childSpans = new Map();
  let mainTopIdx = n;
  let mainBottomIdx = -1;
  let hasAnyBackendRailEvent = false;
  const mainIndices = [];
  const turnKeys = new Array(n);
  let hasAnyTurnKey = false;

  for (let idx = 0; idx < n; idx += 1) {
    const st = tableSteps[idx];
    const tIdx = useRootTurn ? (st?.rootTurnIndex ?? st?.turnIndex) : st?.turnIndex;
    if (Number.isInteger(tIdx) && tIdx > 0) {
      turnKeys[idx] = `${st?.isReverted ? 'rev:' : ''}${tIdx}`;
      hasAnyTurnKey = true;
    } else {
      turnKeys[idx] = '';
    }
    if (st?.railEvent) hasAnyBackendRailEvent = true;
    const isMain = !st?.isSubagent;
    const aid = isMain ? 'main' : String(st?.agentId || `sub:${st?.agentIndex || 1}`);
    if (isMain) {
      mainIndices.push(idx);
      if (idx < mainTopIdx) mainTopIdx = idx;
      if (idx > mainBottomIdx) mainBottomIdx = idx;
      continue;
    }
    let rec = childSpans.get(aid);
    const stepOwnPrompt = String(st?.turnPromptClean || st?.turnPrompt || '').trim();
    if (!rec) {
      const formattedBadge = formatAgentBadgeText({
        agentKind:
          st?.agentKind ||
          (!st?.isSubagent ? 'main' : st?.isSideQuestion ? 'side_question' : 'subagent'),
        agentOrdinal:
          st?.agentOrdinal || (st?.isSideQuestion ? st?.sideIndex || 0 : st?.agentIndex || 0),
        isMain: false,
        isSideQuestion: Boolean(st?.isSideQuestion),
        sideIndex: st?.sideIndex || 0,
        index: st?.agentIndex || 0,
        badgeText: st?.agentBadge,
      });
      const formattedLabel = formatAgentLabel({
        agentKind:
          st?.agentKind ||
          (!st?.isSubagent ? 'main' : st?.isSideQuestion ? 'side_question' : 'subagent'),
        agentOrdinal:
          st?.agentOrdinal || (st?.isSideQuestion ? st?.sideIndex || 0 : st?.agentIndex || 0),
        customRole: st?.agentCustomRole,
        isMain: false,
        isSideQuestion: Boolean(st?.isSideQuestion),
        sideIndex: st?.sideIndex || 0,
        index: st?.agentIndex || 0,
        role: st?.agentRole || '',
        shortLabel: st?.agentLabel || '',
      });
      rec = {
        agentId: aid,
        topIdx: idx,
        bottomIdx: idx,
        topEdge: idx,
        bottomEdge: idx,
        spawnIdx: -1,
        recvIdx: -1,
        parentId: String(st?.parentAgentId || 'main'),
        isSide: Boolean(st?.isSideQuestion || st?.agentKind === 'side_question'),
        badge: formattedBadge,
        label: formattedLabel,
        firstPrompt: stepOwnPrompt,
        agentIndex: Number(st?.agentIndex || 0),
        colorSlot: getAgentColorSlot(Number(st?.agentIndex || 0), false),
        lane: 1,
      };
      childSpans.set(aid, rec);
    } else {
      if (idx < rec.topIdx) rec.topIdx = idx;
      if (idx > rec.bottomIdx) rec.bottomIdx = idx;
      if (stepOwnPrompt) rec.firstPrompt = stepOwnPrompt;
    }
  }

  if (childSpans.size === 0) return null;

  // 2. 绑定 spawn / receive 锚点行索引；当后端未携带 railEvent（如旧缓存/热更新前/远端降级）时自动推断视觉锚点
  const inferredEvents = hasAnyBackendRailEvent ? null : new Map();
  if (hasAnyBackendRailEvent) {
    for (let idx = 0; idx < n; idx += 1) {
      const ev = tableSteps[idx]?.railEvent;
      if (!ev) continue;
      const items = getRailEventItems(ev);
      for (let ei = 0; ei < items.length; ei += 1) {
        const item = items[ei];
        if (item.kind === 'spawn') {
          for (const target of item.targets || []) {
            const rec = childSpans.get(target.id);
            if (rec && idx > rec.bottomIdx && idx - rec.bottomIdx <= MAX_ANCHOR_SPAN_GAP) {
              if (rec.spawnIdx < 0 || idx < rec.spawnIdx) rec.spawnIdx = idx;
            }
          }
        }
        if (item.froms && item.froms.length > 0) {
          for (const from of item.froms) {
            const rec = childSpans.get(from.id);
            if (rec && !rec.isSide && idx < rec.topIdx && rec.topIdx - idx <= MAX_ANCHOR_SPAN_GAP) {
              if (rec.recvIdx < 0 || idx > rec.recvIdx) rec.recvIdx = idx;
            }
          }
        }
      }
    }
  } else if (mainIndices.length > 0) {
    const mainRef = { id: 'main', order: 0, badge: t('fmt.mainBadge'), label: t('fmt.mainAgent') };
    for (const rec of childSpans.values()) {
      if (rec.isSide) {
        addInferredEvent(inferredEvents, rec.bottomIdx, { kind: 'side', from: mainRef });
        continue;
      }
      // 二分找最近一条位于 rec.bottomIdx 下方（时间更早）的主代理步骤作为视觉分叉点（有轮次键时不跨轮误连）
      const childBotTurnKey = turnKeys[rec.bottomIdx];
      let prevMain = -1;
      const afterPos = upperBoundNumber(mainIndices, rec.bottomIdx);
      if (afterPos < mainIndices.length) {
        const mi = mainIndices[afterPos];
        if (
          mi - rec.bottomIdx <= MAX_ANCHOR_SPAN_GAP &&
          (!childBotTurnKey || !turnKeys[mi] || turnKeys[mi] === childBotTurnKey)
        ) {
          prevMain = mi;
        }
      }
      if (prevMain > rec.bottomIdx) {
        rec.spawnIdx = prevMain;
        addInferredEvent(inferredEvents, prevMain, { kind: 'spawn', target: makeInferredRef(rec) });
      }
      // 二分找最近一条位于 rec.topIdx 上方（时间更新）的主代理步骤作为视觉汇入点（有轮次键时不跨轮误连）
      const childTopTurnKey = turnKeys[rec.topIdx];
      let nextMain = -1;
      const beforePos = lowerBoundNumber(mainIndices, rec.topIdx) - 1;
      if (beforePos >= 0) {
        const mi = mainIndices[beforePos];
        if (
          rec.topIdx - mi <= MAX_INFERRED_RECV_GAP &&
          (!childTopTurnKey || !turnKeys[mi] || turnKeys[mi] === childTopTurnKey)
        ) {
          nextMain = mi;
        }
      }
      if (nextMain >= 0 && nextMain < rec.topIdx) {
        rec.recvIdx = nextMain;
        addInferredEvent(inferredEvents, rec.topIdx, { kind: 'return', target: mainRef });
        addInferredEvent(inferredEvents, nextMain, { kind: 'receive', from: makeInferredRef(rec) });
      }
    }
  }

  // 3. 贪心分配分支轨 1..3（按时间最早启动优先，即 spanBottom 越大越早；结束后立即回收轨道）
  const orderedChildren = Array.from(childSpans.values()).sort((a, b) => {
    const aBot = a.spawnIdx >= 0 ? a.spawnIdx : a.bottomIdx;
    const bBot = b.spawnIdx >= 0 ? b.spawnIdx : b.bottomIdx;
    if (bBot !== aBot) return bBot - aBot;
    return a.agentIndex - b.agentIndex;
  });

  const laneLastTop = new Array(MAX_RAIL_LANES).fill(Infinity);
  let maxUsedLane = 1;
  for (const rec of orderedChildren) {
    const spanTop = rec.recvIdx >= 0 ? rec.recvIdx : rec.topIdx;
    const spanBottom = rec.spawnIdx >= 0 ? rec.spawnIdx : rec.bottomIdx;
    let chosen = -1;
    for (let l = 1; l < MAX_RAIL_LANES; l += 1) {
      if (laneLastTop[l] > spanBottom) {
        chosen = l;
        break;
      }
    }
    if (chosen < 0) {
      chosen = 1;
      for (let l = 2; l < MAX_RAIL_LANES; l += 1) {
        if (laneLastTop[l] > laneLastTop[chosen]) chosen = l;
      }
    }
    rec.lane = chosen;
    laneLastTop[chosen] = Math.min(laneLastTop[chosen], spanTop);
    if (chosen > maxUsedLane) maxUsedLane = chosen;
  }

  const laneCount = Math.min(MAX_RAIL_LANES, Math.max(2, maxUsedLane + 1));
  const railWidthPx = RAIL_PAD_X * 2 + (laneCount - 1) * LANE_SPACING_PX;
  // 父子代理被筛选或无步骤时统一回退到 lane 0（主代理），与浮层归属文案保持一致
  const getAgentLane = (aid) => (aid === 'main' ? 0 : childSpans.get(aid)?.lane ?? 0);
  // 优先使用和代理胶囊（badge-main / badge-sub-1..3）完全一致的色槽
  const getAgentColor = (aid) => {
    if (aid === 'main') return 0;
    const rec = childSpans.get(aid);
    return rec ? rec.colorSlot : 0;
  };

  // 4. 扫描线 O(steps + children log children) 生成上下竖轨、稀疏连线、节点类型与因果签名
  const lane0Mask = new Uint8Array(n); // bit 1 = up, bit 2 = down
  const connBucketByRow = new Map();
  const pushRowConn = (rowIdx, conn) => {
    const key = `${conn.type}:${conn.fromLane}:${conn.toLane}`;
    let bucket = connBucketByRow.get(rowIdx);
    if (!bucket) {
      bucket = { list: [], seen: new Set() };
      connBucketByRow.set(rowIdx, bucket);
    }
    if (bucket.seen.has(key)) return;
    bucket.seen.add(key);
    bucket.list.push(conn);
  };

  // 主轨 lane 0 按轮次分段贯穿，跨轮边界不连线（和单代理轮次导轨视觉一致）
  if (!hasAnyTurnKey) {
    if (mainBottomIdx > mainTopIdx) {
      for (let idx = mainTopIdx; idx <= mainBottomIdx; idx += 1) {
        let mask = 0;
        if (idx > mainTopIdx) mask |= 1;
        if (idx < mainBottomIdx) mask |= 2;
        lane0Mask[idx] = mask;
      }
    }
  } else {
    const mainLaneAnchorSet = new Set(mainIndices);
    for (let i = 0; i < orderedChildren.length; i += 1) {
      const rec = orderedChildren[i];
      if (rec.isSide && getAgentLane(rec.parentId) === 0 && rec.bottomIdx >= 0) {
        mainLaneAnchorSet.add(rec.bottomIdx);
      }
    }
    const mainLaneAnchors = Array.from(mainLaneAnchorSet).sort((a, b) => a - b);
    for (let m = 0; m + 1 < mainLaneAnchors.length; m += 1) {
      const a = mainLaneAnchors[m];
      const b = mainLaneAnchors[m + 1];
      const tKey = turnKeys[a];
      if (!tKey || turnKeys[b] !== tKey) continue;
      lane0Mask[a] |= 2;
      for (let idx = a + 1; idx < b; idx += 1) {
        lane0Mask[idx] |= 3;
      }
      lane0Mask[b] |= 1;
    }
  }

  // 子轨 lane 1..3 用起止事件扫描线维护，避免 O(children × steps) 嵌套遍历与每行 Map/Set 分配
  const upEvents = [];
  const downEvents = [];
  for (let ci = 0; ci < orderedChildren.length; ci += 1) {
    const rec = orderedChildren[ci];
    const l = rec.lane;
    const col = rec.colorSlot;
    const parentLane = getAgentLane(rec.parentId);
    const hasSpawn = rec.spawnIdx > rec.bottomIdx;
    const hasRecv = !rec.isSide && rec.recvIdx >= 0 && rec.recvIdx < rec.topIdx;

    const topEdge = hasRecv ? rec.recvIdx : rec.topIdx;
    const bottomEdge = hasSpawn ? rec.spawnIdx : rec.bottomIdx;
    rec.topEdge = topEdge;
    rec.bottomEdge = bottomEdge;

    if (hasSpawn) {
      pushRowConn(rec.spawnIdx, {
        type: 'fork',
        fromLane: parentLane,
        toLane: l,
        colorSlot: col,
      });
    }
    if (hasRecv) {
      pushRowConn(rec.recvIdx, {
        type: 'merge',
        fromLane: l,
        toLane: parentLane,
        colorSlot: col,
      });
    }
    if (rec.isSide && rec.bottomIdx >= 0) {
      pushRowConn(rec.bottomIdx, {
        type: 'side',
        fromLane: parentLane,
        toLane: l,
        colorSlot: col,
      });
    }

    const innerTop = hasRecv ? topEdge + 1 : topEdge;
    const innerBottom = hasSpawn ? bottomEdge - 1 : bottomEdge;
    const upStart = topEdge + 1;
    const upEnd = innerBottom;
    if (upStart <= upEnd) {
      upEvents.push({ row: upStart, delta: 1, lane: l, ci, col });
      upEvents.push({ row: upEnd + 1, delta: -1, lane: l, ci, col });
    }
    const downStart = innerTop;
    const downEnd = bottomEdge - 1;
    if (downStart <= downEnd) {
      downEvents.push({ row: downStart, delta: 1, lane: l, ci, col });
      downEvents.push({ row: downEnd + 1, delta: -1, lane: l, ci, col });
    }
  }

  const compareSweepEvents = (a, b) => a.row - b.row || a.delta - b.delta;
  if (upEvents.length > 1) upEvents.sort(compareSweepEvents);
  if (downEvents.length > 1) downEvents.sort(compareSweepEvents);

  const activeUp = Array.from({ length: MAX_RAIL_LANES }, () => []);
  const activeDown = Array.from({ length: MAX_RAIL_LANES }, () => []);
  const upColor = new Int8Array(MAX_RAIL_LANES).fill(-1);
  const downColor = new Int8Array(MAX_RAIL_LANES).fill(-1);

  const refreshLaneColor = (activeList, colorArr, lane) => {
    const list = activeList[lane];
    if (list.length === 0) {
      colorArr[lane] = -1;
      return;
    }
    let bestCi = -1;
    let bestCol = -1;
    for (let k = 0; k < list.length; k += 1) {
      if (list[k].ci >= bestCi) {
        bestCi = list[k].ci;
        bestCol = list[k].col;
      }
    }
    colorArr[lane] = bestCol;
  };

  const applySweepEvent = (activeList, colorArr, ev) => {
    const list = activeList[ev.lane];
    if (ev.delta > 0) {
      list.push(ev);
    } else {
      for (let k = list.length - 1; k >= 0; k -= 1) {
        if (list[k].ci === ev.ci) {
          list.splice(k, 1);
          break;
        }
      }
    }
    refreshLaneColor(activeList, colorArr, ev.lane);
  };

  let upPtr = 0;
  let downPtr = 0;
  const rows = new Array(n);
  for (let idx = 0; idx < n; idx += 1) {
    while (upPtr < upEvents.length && upEvents[upPtr].row <= idx) {
      applySweepEvent(activeUp, upColor, upEvents[upPtr]);
      upPtr += 1;
    }
    while (downPtr < downEvents.length && downEvents[downPtr].row <= idx) {
      applySweepEvent(activeDown, downColor, downEvents[downPtr]);
      downPtr += 1;
    }

    const st = tableSteps[idx];
    const isMain = !st?.isSubagent;
    const aid = isMain ? 'main' : String(st?.agentId || `sub:${st?.agentIndex || 1}`);
    const myLane = getAgentLane(aid);
    const myColor = isMain ? 0 : getAgentColorSlot(Number(st?.agentIndex || 0), false);
    const ev = st?.railEvent || inferredEvents?.get(idx) || null;
    const evItems = getRailEventItems(ev);

    for (let ei = 0; ei < evItems.length; ei += 1) {
      const item = evItems[ei];
      if (item.kind === 'message') {
        for (const target of item.targets || []) {
          if (target.id !== 'main' && !childSpans.has(target.id)) continue;
          const tl = getAgentLane(target.id);
          if (tl !== myLane) {
            pushRowConn(idx, {
              type: 'cross',
              fromLane: myLane,
              toLane: tl,
              colorSlot: getAgentColor(target.id),
            });
          }
        }
      } else if (item.kind === 'return' && !isMain) {
        const rec = childSpans.get(aid);
        const hasRecv = rec && rec.recvIdx >= 0 && rec.recvIdx < rec.topIdx;
        if (!hasRecv) {
          const targetId = item.targets?.[0]?.id || rec?.parentId || 'main';
          const tl = getAgentLane(targetId);
          if (tl !== myLane) {
            pushRowConn(idx, {
              type: 'merge-out',
              fromLane: myLane,
              toLane: tl,
              colorSlot: myColor,
            });
          }
        }
      }
    }

    const l0 = lane0Mask[idx];
    const upMask =
      (l0 & 1 ? 1 : 0) |
      (upColor[1] >= 0 ? (upColor[1] + 1) << 3 : 0) |
      (upColor[2] >= 0 ? (upColor[2] + 1) << 6 : 0) |
      (upColor[3] >= 0 ? (upColor[3] + 1) << 9 : 0);
    const downMask =
      (l0 & 2 ? 1 : 0) |
      (downColor[1] >= 0 ? (downColor[1] + 1) << 3 : 0) |
      (downColor[2] >= 0 ? (downColor[2] + 1) << 6 : 0) |
      (downColor[3] >= 0 ? (downColor[3] + 1) << 9 : 0);
    const upPacked = getPackedLaneEntries(upMask);
    const downPacked = getPackedLaneEntries(downMask);
    const connectors = connBucketByRow.get(idx)?.list || EMPTY_ARRAY;

    const myHasUp = myLane === 0 ? Boolean(l0 & 1) : upColor[myLane] >= 0;
    const myHasDown = myLane === 0 ? Boolean(l0 & 2) : downColor[myLane] >= 0;
    const isStart = Boolean(useRootTurn ? (st?.isRootTurnStart ?? st?.isTurnStart) : st?.isTurnStart);
    const isSide = Boolean(st?.isSideQuestion || st?.agentKind === 'side_question');
    let nodeKind = 'dot';
    if (isSide && ev?.kind === 'side') nodeKind = 'side';
    else if (ev && ev.kind !== 'side') nodeKind = 'comm';
    else if (isMain && isStart) nodeKind = 'origin';
    else if (!myHasUp && myHasDown) nodeKind = 'cap';

    if (!ev && connectors.length === 0) {
      let plainPool = computeStepBranchRailLayout._plainRowPool;
      if (!plainPool) {
        plainPool = new Map();
        computeStepBranchRailLayout._plainRowPool = plainPool;
      }
      const plainKey = `${upMask}|${downMask}|${myLane}|${myColor}|${nodeKind}`;
      let plainDesc = plainPool.get(plainKey);
      if (!plainDesc) {
        let maxRowLane = myLane;
        if (upPacked.maxLane > maxRowLane) maxRowLane = upPacked.maxLane;
        if (downPacked.maxLane > maxRowLane) maxRowLane = downPacked.maxLane;
        const rowLaneSpan = Math.min(MAX_RAIL_LANES, Math.max(1, maxRowLane + 1));
        const rowRailWidthPx = RAIL_PAD_X * 2 + (rowLaneSpan - 1) * LANE_SPACING_PX;
        plainDesc = Object.freeze({
          lane: myLane,
          rowLaneSpan,
          rowRailWidthPx,
          colorSlot: myColor,
          upEntries: upPacked.entries,
          downEntries: downPacked.entries,
          connectors: EMPTY_ARRAY,
          nodeKind,
          event: null,
          relationLine: '',
          svgSig: `${rowLaneSpan}|${myLane}:${myColor}:${nodeKind}|u:${upPacked.sig}|d:${downPacked.sig}|c:`,
        });
        if (plainPool.size >= 512) {
          plainPool.delete(plainPool.keys().next().value);
        }
        plainPool.set(plainKey, plainDesc);
      }
      rows[idx] = plainDesc;
      continue;
    }

    const relationLine = ev ? buildRelationSummary(ev) : '';
    let maxRowLane = myLane;
    if (upPacked.maxLane > maxRowLane) maxRowLane = upPacked.maxLane;
    if (downPacked.maxLane > maxRowLane) maxRowLane = downPacked.maxLane;
    let connSig = '';
    if (connectors.length > 0) {
      const parts = new Array(connectors.length);
      for (let c = 0; c < connectors.length; c += 1) {
        const conn = connectors[c];
        if (conn.fromLane > maxRowLane) maxRowLane = conn.fromLane;
        if (conn.toLane > maxRowLane) maxRowLane = conn.toLane;
        parts[c] = `${conn.type}:${conn.fromLane}>${conn.toLane}.${conn.colorSlot}`;
      }
      connSig = parts.join(',');
    }
    const rowLaneSpan = Math.min(MAX_RAIL_LANES, Math.max(1, maxRowLane + 1));
    const rowRailWidthPx = RAIL_PAD_X * 2 + (rowLaneSpan - 1) * LANE_SPACING_PX;
    const svgSig = `${rowLaneSpan}|${myLane}:${myColor}:${nodeKind}|u:${upPacked.sig}|d:${downPacked.sig}|c:${connSig}`;

    rows[idx] = {
      lane: myLane,
      rowLaneSpan,
      rowRailWidthPx,
      colorSlot: myColor,
      upEntries: upPacked.entries,
      downEntries: downPacked.entries,
      connectors,
      nodeKind,
      event: ev,
      relationLine,
      svgSig,
    };
  }

  return { laneCount, railWidthPx, rows, childSpans, orderedChildren, mainTopIdx, mainBottomIdx };
}

function normalizeCompareText(str) {
  return String(str || '').replace(/\s+/g, ' ').trim();
}

function resolveRefLabel(ref, childSpans) {
  if (!ref) return '';
  if (ref.id === 'main') return t('fmt.mainAgent');
  const rec = ref.id ? childSpans?.get(ref.id) : null;
  return String(rec?.label || ref.label || (ref.handle ? `@${ref.handle}` : '') || ref.badge || ref.id || '').trim();
}

function resolveRowActiveLanes(layout, rowIdx, selfAgentId, rowMeta) {
  if (!layout || !rowMeta || Number(rowMeta.rowLaneSpan || 1) < 2) return [];
  const laneSet = new Set([rowMeta.lane]);
  for (let i = 0; i < rowMeta.upEntries.length; i += 1) laneSet.add(rowMeta.upEntries[i][0]);
  for (let i = 0; i < rowMeta.downEntries.length; i += 1) laneSet.add(rowMeta.downEntries[i][0]);
  for (let i = 0; i < rowMeta.connectors.length; i += 1) {
    laneSet.add(rowMeta.connectors[i].fromLane);
    laneSet.add(rowMeta.connectors[i].toLane);
  }
  const sortedLanes = Array.from(laneSet).sort((a, b) => a - b);
  if (sortedLanes.length < 2) return [];

  const mainBadge = t('fmt.mainBadge');
  const mainLabel = t('fmt.mainAgent');
  const out = [];
  for (const lane of sortedLanes) {
    if (lane === 0) {
      out.push({
        lane: 0,
        colorSlot: 0,
        badge: mainBadge,
        label: mainLabel,
        isSelf: selfAgentId === 'main',
      });
      continue;
    }
    let owner = null;
    if (selfAgentId !== 'main' && lane === rowMeta.lane) {
      owner = layout.childSpans?.get(selfAgentId) || null;
    }
    if (!owner && Array.isArray(layout.orderedChildren)) {
      for (let i = 0; i < layout.orderedChildren.length; i += 1) {
        const rec = layout.orderedChildren[i];
        if (rec.lane === lane && rowIdx >= rec.topEdge && rowIdx <= rec.bottomEdge) {
          owner = rec;
          break;
        }
      }
    }
    if (!owner) continue;
    out.push({
      lane,
      colorSlot: owner.colorSlot ?? getAgentColorSlot(owner.agentIndex, false),
      badge: owner.badge || owner.label,
      label: owner.label || owner.badge,
      isSelf: owner.agentId === selfAgentId,
    });
  }
  return out.length >= 2 ? out : [];
}

/**
 * 悬停惰性构造分支导轨的结构化「关系 + 内容 + 并行车道图例」浮层数据（零渲染期分配）。
 *
 * @param {object} layout `computeStepBranchRailLayout` 返回对象
 * @param {object[]} tableSteps 当前步骤列表
 * @param {number} rowIdx 当前行在 `tableSteps` 中的索引
 * @param {{ rootPrompt?: string, ownPrompt?: string, turnIndex?: number }} [opts]
 * @returns {object|null}
 */
export function buildBranchRailTooltipData(
  layout,
  tableSteps,
  rowIdx,
  { rootPrompt = '', ownPrompt = '', turnIndex = 0 } = {}
) {
  const rowMeta = layout?.rows?.[rowIdx];
  const st = tableSteps?.[rowIdx];
  if (!rowMeta || !st) return null;

  const isMain = !st.isSubagent;
  const aid = isMain ? 'main' : String(st.agentId || `sub:${st.agentIndex || 1}`);
  const childRec = !isMain ? layout.childSpans?.get(aid) || null : null;
  const agentLabel = isMain
    ? t('fmt.mainAgent')
    : childRec?.label ||
      formatAgentLabel({
        agentKind: st.agentKind || (st.isSideQuestion ? 'side_question' : 'subagent'),
        agentOrdinal: st.agentOrdinal || (st.isSideQuestion ? st.sideIndex || 0 : st.agentIndex || 0),
        customRole: st.agentCustomRole,
        isMain: false,
        isSideQuestion: Boolean(st.isSideQuestion),
        sideIndex: st.sideIndex || 0,
        index: st.agentIndex || 0,
        role: st.agentRole || '',
        shortLabel: st.agentLabel || '',
      });
  const stepNum = Number(st.stepIndex);
  const stepLabel = Number.isFinite(stepNum) && stepNum > 0 ? `#${stepNum}` : '';
  const ev = rowMeta.event || null;
  const seqTag = formatSeqLabel(ev?.seqs || (st.railIncoming?.seq ? [st.railIncoming.seq] : []));

  const activeLanes = resolveRowActiveLanes(layout, rowIdx, aid, rowMeta);
  const cleanOwn = String(ownPrompt || '').trim();
  const cleanRoot = String(rootPrompt || '').trim();
  const parentId = childRec?.parentId || String(st.parentAgentId || 'main');
  const parentLabel =
    parentId === 'main'
      ? t('fmt.mainAgent')
      : layout.childSpans?.get(parentId)?.label || t('fmt.mainAgent');

  let inlineOrigin = '';
  let relationText = '';
  let contentText = '';
  let contentIsRoot = false;

  if (ev && ev.kind) {
    relationText = formatRelationHeadline(ev);
    const items = getRailEventItems(ev);
    const evSummary =
      String(ev.summary || '').trim() ||
      items.map((item) => String(item.summary || '').trim()).find(Boolean) ||
      '';
    if (evSummary) {
      contentText = evSummary;
    } else {
      for (let ei = 0; ei < items.length && !contentText; ei += 1) {
        const item = items[ei];
        if (item.kind === 'spawn' || item.kind === 'message') {
          contentText =
            (item.targets || [])
              .map((ref) => layout.childSpans?.get(ref.id)?.firstPrompt || '')
              .find(Boolean) || '';
        } else if (item.kind === 'return') {
          contentText = cleanOwn || childRec?.firstPrompt || '';
        } else if (item.kind === 'receive') {
          contentText =
            (item.froms || [])
              .map((ref) => layout.childSpans?.get(ref.id)?.firstPrompt || '')
              .find(Boolean) || '';
        } else if (item.kind === 'side') {
          contentText = cleanOwn || childRec?.firstPrompt || '';
        }
      }
    }
    if (!contentText && cleanRoot) {
      contentText = cleanRoot;
      contentIsRoot = true;
    }
  } else if (!isMain) {
    const isSide = Boolean(st.isSideQuestion || st.agentKind === 'side_question');
    if (st.railIncoming) {
      const srcLabel =
        resolveRefLabel(
          { id: st.railIncoming.fromId, badge: st.railIncoming.fromBadge, label: st.railIncoming.fromLabel },
          layout.childSpans
        ) || parentLabel;
      const incSeq = st.railIncoming.seq > 0 ? `#${st.railIncoming.seq} ` : '';
      relationText = `${incSeq}${t('steps.rail.incomingTitle', { source: srcLabel })}`;
    } else if (isSide) {
      relationText = t('steps.rail.sideTitle');
    } else {
      inlineOrigin = `← ${parentLabel}`;
    }
    const taskText = cleanOwn || childRec?.firstPrompt || '';
    if (taskText) {
      contentText = taskText;
    } else if (cleanRoot) {
      contentText = cleanRoot;
      contentIsRoot = true;
    }
  } else {
    contentText = cleanOwn || cleanRoot;
    contentIsRoot = true;
  }

  let secondaryText = '';
  if (
    cleanRoot &&
    !contentIsRoot &&
    normalizeCompareText(cleanRoot) !== normalizeCompareText(contentText)
  ) {
    secondaryText = `${t('steps.rail.tipRootPrefix')}${cleanRoot}`;
  }

  const key = `branch:${rowIdx}:${stepLabel}:${rowMeta.svgSig}:${inlineOrigin}:${relationText}:${contentText}:${secondaryText}`;
  return {
    isBranchCard: true,
    key,
    colorSlot: rowMeta.colorSlot,
    agentLabel,
    inlineOrigin,
    stepLabel,
    metaTag: seqTag,
    relationText,
    contentText,
    secondaryText,
    activeLanes,
  };
}

/**
 * 统计当前真正进入视口的行区间 `[firstVis, lastVis]` 所需的最大分支轨数（1..4）。
 *
 * @param {{ rows: object[] } | null} layout
 * @param {number} firstVis
 * @param {number} lastVis
 * @returns {number}
 */
export function computeVisibleMaxRailLanes(layout, firstVis, lastVis) {
  const rows = layout?.rows;
  if (!Array.isArray(rows) || rows.length === 0) return 1;
  const from = Math.max(0, Math.floor(firstVis || 0));
  const to = Math.min(rows.length - 1, Math.floor(lastVis ?? rows.length - 1));
  let maxSpan = 1;
  for (let i = from; i <= to; i += 1) {
    const span = Number(rows[i]?.rowLaneSpan || 1);
    if (span > maxSpan) {
      maxSpan = span;
      if (maxSpan >= MAX_RAIL_LANES) return MAX_RAIL_LANES;
    }
  }
  return maxSpan;
}

function createSvgEl(tag, attrs) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
}

/**
 * 将单行分支导轨增量渲染为无缝 SVG 曲线层 + 1:1 像素不形变 HTML 节点层（零内联色值与位置样式）。
 *
 * @param {HTMLElement} railEl
 * @param {object} rowMeta
 * @param {number} laneCount
 */
export function patchBranchRailSvg(railEl, rowMeta, fallbackLaneCount = 1) {
  if (!railEl || !rowMeta) return;
  if (railEl.dataset?.branchSvgSig === rowMeta.svgSig && railEl.firstChild) {
    return;
  }
  if (railEl.dataset) {
    railEl.dataset.branchSvgSig = rowMeta.svgSig;
  }
  const span = Math.max(1, Math.min(MAX_RAIL_LANES, Number(rowMeta.rowLaneSpan || fallbackLaneCount || 1)));
  const width = RAIL_PAD_X * 2 + (span - 1) * LANE_SPACING_PX;
  const laneX = (l) => RAIL_PAD_X + Math.max(0, Math.min(span - 1, l)) * LANE_SPACING_PX;

  let svg = railEl.firstChild;
  if (!svg || svg.tagName?.toLowerCase() !== 'svg') {
    while (railEl.firstChild) railEl.removeChild(railEl.firstChild);
    svg = createSvgEl('svg', {
      class: 'turn-rail-svg',
      'aria-hidden': 'true',
      preserveAspectRatio: 'none',
    });
    railEl.appendChild(svg);
  } else {
    while (railEl.children.length > 1) {
      railEl.removeChild(railEl.children[railEl.children.length - 1]);
    }
  }
  svg.setAttribute('viewBox', `0 0 ${width} ${SVG_VIEW_H}`);
  svg.setAttribute('width', String(width));
  while (svg.firstChild) svg.removeChild(svg.firstChild);

  // 1. 上下半段竖轨
  for (const [lane, col] of rowMeta.upEntries) {
    const x = laneX(lane);
    svg.appendChild(
      createSvgEl('line', {
        x1: x,
        y1: 0,
        x2: x,
        y2: SVG_CY,
        class: `rail-seg rail-lane-${col}`,
      })
    );
  }
  for (const [lane, col] of rowMeta.downEntries) {
    const x = laneX(lane);
    svg.appendChild(
      createSvgEl('line', {
        x1: x,
        y1: SVG_CY,
        x2: x,
        y2: SVG_VIEW_H,
        class: `rail-seg rail-lane-${col}`,
      })
    );
  }

  // 2. 分叉 / 汇入 / 跨轨通信连线
  const targetPips = [];
  for (const conn of rowMeta.connectors) {
    const x1 = laneX(conn.fromLane);
    const x2 = laneX(conn.toLane);
    if (conn.type === 'fork') {
      svg.appendChild(
        createSvgEl('path', {
          d: `M ${x1} ${SVG_CY} C ${x1} ${SVG_CY - 12}, ${x2} ${SVG_CY - 4}, ${x2} 0`,
          class: `rail-curve rail-lane-${conn.colorSlot}`,
        })
      );
    } else if (conn.type === 'merge') {
      svg.appendChild(
        createSvgEl('path', {
          d: `M ${x1} ${SVG_VIEW_H} C ${x1} ${SVG_CY + 5}, ${x2} ${SVG_CY + 11}, ${x2} ${SVG_CY}`,
          class: `rail-curve is-dashed rail-lane-${conn.colorSlot}`,
        })
      );
    } else if (conn.type === 'merge-out') {
      svg.appendChild(
        createSvgEl('path', {
          d: `M ${x1} ${SVG_CY} C ${x1} ${SVG_CY - 11}, ${x2} ${SVG_CY - 4}, ${x2} 0`,
          class: `rail-curve is-dashed rail-lane-${conn.colorSlot}`,
        })
      );
    } else if (conn.type === 'cross' || conn.type === 'side') {
      svg.appendChild(
        createSvgEl('line', {
          x1,
          y1: SVG_CY,
          x2,
          y2: SVG_CY,
          class: `rail-curve is-dashed rail-lane-${conn.colorSlot}`,
        })
      );
      if (conn.type === 'cross') {
        targetPips.push({ lane: conn.toLane, colorSlot: conn.colorSlot });
      }
    }
  }

  // 3. 1:1 像素不形变的跨轨落点与当前行节点（避免 SVG 纵向拉伸压扁圆点）
  for (const pip of targetPips) {
    const pipEl = document.createElement('span');
    pipEl.className = `rail-target-pip rail-x-${pip.lane} rail-lane-${pip.colorSlot}`;
    railEl.appendChild(pipEl);
  }
  const nodeEl = document.createElement('span');
  nodeEl.className = `rail-node-dot is-${rowMeta.nodeKind} rail-x-${rowMeta.lane} rail-lane-${rowMeta.colorSlot}`;
  railEl.appendChild(nodeEl);
}
