/** @fileoverview 多代理时间线跨代理通信边对齐（`railEvent` / `railIncoming` / `parentAgentId` / `railSig`）；纯计算，不持有业务状态。 */

const MAX_RAIL_EVENT_REFS = 24;

const RAIL_EVENT_KIND_PRIORITY = Object.freeze({
  spawn: 6,
  message: 5,
  return: 4,
  receive: 3,
  broadcast: 2,
  side: 1,
});

function getRailKindPriority(kind) {
  return RAIL_EVENT_KIND_PRIORITY[kind] || 0;
}

function getStepAnchorMs(st, anchor = 'start') {
  const startMs = Number(st?.createdAtMs || 0);
  if (!(startMs > 0)) return 0;
  if (anchor === 'end') {
    const durSec = Number(st?.totalDurationSec ?? st?.streamDurationSec ?? 0);
    if (Number.isFinite(durSec) && durSec > 0 && durSec < 3600) {
      return startMs + Math.round(durSec * 1000);
    }
  }
  return startMs;
}

function buildStepTimeEntries(steps, anchor = 'start') {
  if (!Array.isArray(steps) || steps.length === 0) return [];
  const entries = [];
  let sorted = true;
  let prevTs = -Infinity;
  for (let i = 0; i < steps.length; i += 1) {
    const st = steps[i];
    const ts = getStepAnchorMs(st, anchor);
    if (!(ts > 0)) continue;
    if (ts < prevTs) sorted = false;
    prevTs = ts;
    entries.push({ ts, step: st, idx: i });
  }
  if (!sorted && entries.length > 1) {
    entries.sort((a, b) => a.ts - b.ts || a.idx - b.idx);
  }
  return entries;
}

/** 返回第一个 `entries[i].ts > targetMs` 的下标（上界二分）。 */
function upperBoundTimeEntries(entries, targetMs) {
  let lo = 0;
  let hi = entries.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (entries[mid].ts <= targetMs) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function pickClosestFromEntries(
  entries,
  targetMs,
  { preferBefore = true, maxBeforeMs = 120_000, maxAfterMs = 20_000 } = {}
) {
  if (!Array.isArray(entries) || entries.length === 0 || !(targetMs > 0)) return null;
  const hi = upperBoundTimeEntries(entries, targetMs);
  let bestBefore = null;
  if (hi > 0) {
    const cand = entries[hi - 1];
    if (targetMs - cand.ts <= maxBeforeMs) bestBefore = cand.step;
  }
  let bestAfter = null;
  if (hi < entries.length) {
    const cand = entries[hi];
    if (cand.ts - targetMs <= maxAfterMs) bestAfter = cand.step;
  }
  return preferBefore ? (bestBefore || bestAfter) : (bestAfter || bestBefore);
}

function isWordCharCode(code) {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

/** 一次性扫描目标代理的 `isTurnStart` 提示词并按 `#<seq>` 建立 O(1) 查表，避免循环内构造 `RegExp`。 */
function indexTurnStartSeqs(steps) {
  const bySeq = new Map();
  if (!Array.isArray(steps) || steps.length === 0) return bySeq;
  for (let i = 0; i < steps.length; i += 1) {
    const st = steps[i];
    if (!st?.isTurnStart) continue;
    const text = String(st.turnPromptClean || st.turnPrompt || '');
    let pos = text.indexOf('#');
    while (pos >= 0) {
      const firstDigitCode = pos + 1 < text.length ? text.charCodeAt(pos + 1) : 0;
      if (firstDigitCode >= 49 && firstDigitCode <= 57) {
        let end = pos + 2;
        while (end < text.length) {
          const c = text.charCodeAt(end);
          if (c < 48 || c > 57) break;
          end += 1;
        }
        const nextCode = end < text.length ? text.charCodeAt(end) : 0;
        if (!nextCode || !isWordCharCode(nextCode)) {
          const seq = Number(text.slice(pos + 1, end));
          if (seq > 0 && !bySeq.has(seq)) bySeq.set(seq, st);
        }
        pos = text.indexOf('#', end);
      } else {
        pos = text.indexOf('#', pos + 1);
      }
    }
  }
  return bySeq;
}

function insertOrderedRailRef(list, ref) {
  if (!ref?.id || list.length >= MAX_RAIL_EVENT_REFS || list.some((x) => x.id === ref.id)) return;
  list.push(ref);
  if (list.length > 1) {
    list.sort((a, b) => (Number(a.order) || 9999) - (Number(b.order) || 9999));
  }
}

function appendSeq(list, seq) {
  const seqNum = Number(seq || 0);
  if (Number.isInteger(seqNum) && seqNum > 0 && !list.includes(seqNum)) {
    list.push(seqNum);
  }
}

function createSingleRailEvent(kind) {
  return { kind, targets: [], froms: [], seqs: [], summary: '' };
}

function populateSingleRailEvent(ev, { target = null, from = null, seq = 0, summary = '' }) {
  insertOrderedRailRef(ev.targets, target);
  insertOrderedRailRef(ev.froms, from);
  appendSeq(ev.seqs, seq);
  if (summary && !ev.summary) ev.summary = summary;
}

function cloneSubEvent(ev) {
  return {
    kind: ev.kind,
    targets: ev.targets.slice(),
    froms: ev.froms.slice(),
    seqs: ev.seqs.slice(),
    summary: ev.summary || '',
  };
}

/**
 * 合并单条事件到步骤事件记录，支持同一步骤并发承载多种角色（如对 A `message` + 对 B `spawn`）：
 * - 单种 `kind` 保持精简 `{ kind, targets, froms, seqs, summary }` 结构（零额外开销）；
 * - 多种 `kind` 共存时自动保留 `events` 分项列表并按优先级稳定排序，顶层字段保持向后兼容聚合。
 */
function mergeRailEventRecord(existing, { kind, target = null, from = null, seq = 0, summary = '' }) {
  if (!kind) return existing || null;
  if (!existing) {
    const ev = createSingleRailEvent(kind);
    populateSingleRailEvent(ev, { target, from, seq, summary });
    return ev;
  }

  if (!existing.events && existing.kind === kind) {
    populateSingleRailEvent(existing, { target, from, seq, summary });
    return existing;
  }

  if (!existing.events) {
    existing.events = [cloneSubEvent(existing)];
  }
  let sub = existing.events.find((item) => item.kind === kind);
  if (!sub) {
    sub = createSingleRailEvent(kind);
    existing.events.push(sub);
    existing.events.sort((a, b) => getRailKindPriority(b.kind) - getRailKindPriority(a.kind));
  }
  populateSingleRailEvent(sub, { target, from, seq, summary });

  if (getRailKindPriority(kind) > getRailKindPriority(existing.kind)) {
    existing.kind = kind;
  }
  populateSingleRailEvent(existing, { target, from, seq, summary });
  return existing;
}

function formatSingleEventSig(ev) {
  return `${ev.kind}:${(ev.targets || []).map((t) => t.id).join(',')}:${(ev.froms || []).map((f) => f.id).join(',')}:${(ev.seqs || []).join(',')}`;
}

function computeRailSig(ev, inc) {
  const evPart = ev
    ? Array.isArray(ev.events) && ev.events.length > 1
      ? ev.events.map(formatSingleEventSig).join(';')
      : formatSingleEventSig(ev)
    : '';
  const incPart = inc ? `${inc.fromId || ''}:${inc.seq || 0}` : '';
  return `${evPart}|${incPart}`;
}

function sameRailRefList(a, b) {
  const la = Array.isArray(a) ? a : [];
  const lb = Array.isArray(b) ? b : [];
  if (la.length !== lb.length) return false;
  for (let i = 0; i < la.length; i += 1) {
    const ra = la[i];
    const rb = lb[i];
    if (
      ra?.id !== rb?.id ||
      (ra?.order || 0) !== (rb?.order || 0) ||
      (ra?.badge || '') !== (rb?.badge || '') ||
      (ra?.label || '') !== (rb?.label || '') ||
      (ra?.handle || '') !== (rb?.handle || '')
    ) {
      return false;
    }
  }
  return true;
}

function sameNumberList(a, b) {
  const la = Array.isArray(a) ? a : [];
  const lb = Array.isArray(b) ? b : [];
  if (la.length !== lb.length) return false;
  for (let i = 0; i < la.length; i += 1) {
    if (la[i] !== lb[i]) return false;
  }
  return true;
}

function sameSingleRailEvent(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.kind === b.kind &&
    (a.summary || '') === (b.summary || '') &&
    sameRailRefList(a.targets, b.targets) &&
    sameRailRefList(a.froms, b.froms) &&
    sameNumberList(a.seqs, b.seqs)
  );
}

function sameRailEvent(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (!sameSingleRailEvent(a, b)) return false;
  const ea = Array.isArray(a.events) ? a.events : null;
  const eb = Array.isArray(b.events) ? b.events : null;
  if (!ea && !eb) return true;
  if (!ea || !eb || ea.length !== eb.length) return false;
  for (let i = 0; i < ea.length; i += 1) {
    if (!sameSingleRailEvent(ea[i], eb[i])) return false;
  }
  return true;
}

function sameRailIncoming(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    (a.fromId || '') === (b.fromId || '') &&
    (a.fromBadge || '') === (b.fromBadge || '') &&
    (a.fromLabel || '') === (b.fromLabel || '') &&
    (a.seq || 0) === (b.seq || 0)
  );
}

function sameStepRailAnnotations(step, parentId, ev, inc, sig) {
  if (!step) return false;
  return (
    (step.parentAgentId || undefined) === (parentId || undefined) &&
    (step.railSig || undefined) === (sig || undefined) &&
    sameRailEvent(step.railEvent || undefined, ev || undefined) &&
    sameRailIncoming(step.railIncoming || undefined, inc || undefined)
  );
}

/**
 * 为多代理汇总时间线补齐跨代理通信边（`railEvent` / `railIncoming` / `parentAgentId` / `railSig`）：
 * - 蜂群优先对齐本地 `board.jsonl` 的 `#seq` / `@mention` 真实留言记录；
 * - 常规子代理、旁路提问和远端缺失 `board.jsonl` 的蜂群工蜂按父子归属和轮次时间窗自动还原派发、追问和回传关系；
 * - 全程按代理建立有序时间索引走二分查找，并在 `immutable: true` 下写时复制 + 复用 `previous` 映射，保持未变更步骤对象引用稳定。
 */
export function attachMultiAgentRailRelations({
  activeCascadeId = '',
  mainStepsForFamily = [],
  subagentSummaries = [],
  subAgentTelemetries = [],
  allCombinedEnrichedSteps = [],
  swarmBoard = null,
  immutable = false,
  previous = null,
}) {
  if (!Array.isArray(allCombinedEnrichedSteps) || allCombinedEnrichedSteps.length === 0) return null;

  const rootCidLower = String(activeCascadeId || '').trim().toLowerCase();
  const stepsByAgent = new Map();
  for (let i = 0; i < allCombinedEnrichedSteps.length; i += 1) {
    const st = allCombinedEnrichedSteps[i];
    if (!st || st.isReverted) continue;
    const aid = st.agentId || 'main';
    let arr = stepsByAgent.get(aid);
    if (!arr) {
      arr = [];
      stepsByAgent.set(aid, arr);
    }
    arr.push(st);
  }

  // 惰性按步骤列表缓存 start/end 二分索引、按轮分组索引及 `#seq` 首步查表
  const startIndexBySteps = new WeakMap();
  const endIndexBySteps = new WeakMap();
  const turnStartIndexBySteps = new WeakMap();
  const seqIndexBySteps = new WeakMap();

  const getStartEntries = (steps) => {
    if (!Array.isArray(steps) || steps.length === 0) return [];
    let entries = startIndexBySteps.get(steps);
    if (!entries) {
      entries = buildStepTimeEntries(steps, 'start');
      startIndexBySteps.set(steps, entries);
    }
    return entries;
  };
  const getEndEntries = (steps) => {
    if (!Array.isArray(steps) || steps.length === 0) return [];
    let entries = endIndexBySteps.get(steps);
    if (!entries) {
      entries = buildStepTimeEntries(steps, 'end');
      endIndexBySteps.set(steps, entries);
    }
    return entries;
  };
  const getTurnStartEntries = (steps, turnIdx) => {
    if (!Array.isArray(steps) || steps.length === 0 || !(turnIdx > 0)) return [];
    let byTurn = turnStartIndexBySteps.get(steps);
    if (!byTurn) {
      byTurn = new Map();
      const allStart = getStartEntries(steps);
      for (let i = 0; i < allStart.length; i += 1) {
        const entry = allStart[i];
        const t = Number(entry.step?.rootTurnIndex ?? entry.step?.turnIndex ?? 0);
        if (!(t > 0)) continue;
        let list = byTurn.get(t);
        if (!list) {
          list = [];
          byTurn.set(t, list);
        }
        list.push(entry);
      }
      turnStartIndexBySteps.set(steps, byTurn);
    }
    return byTurn.get(turnIdx) || [];
  };
  const getSeqStep = (steps, seq) => {
    if (!Array.isArray(steps) || steps.length === 0 || !(seq > 0)) return null;
    let bySeq = seqIndexBySteps.get(steps);
    if (!bySeq) {
      bySeq = indexTurnStartSeqs(steps);
      seqIndexBySteps.set(steps, bySeq);
    }
    return bySeq.get(seq) || null;
  };
  const pickClosestStep = (steps, targetMs, opts = {}) => {
    const entries = opts.anchor === 'end' ? getEndEntries(steps) : getStartEntries(steps);
    return pickClosestFromEntries(entries, targetMs, opts);
  };

  const parentByStep = new Map();
  const eventByStep = new Map();
  const incomingByStep = new Map();

  const attachEvent = (step, payload) => {
    if (!step || !payload?.kind) return;
    const merged = mergeRailEventRecord(eventByStep.get(step), payload);
    if (merged) eventByStep.set(step, merged);
  };
  const setIncomingIfAbsent = (step, incoming) => {
    if (!step || !incoming || incomingByStep.has(step)) return;
    incomingByStep.set(step, incoming);
  };

  const agentMetaById = new Map();
  const agentIdByLower = new Map();
  const agentIdByHandle = new Map([['coordinator', 'main']]);
  const mainRef = {
    id: 'main',
    order: 0,
    badge: '主',
    label: '主代理',
    handle: 'coordinator',
    isSide: false,
    isSwarm: false,
    parentId: '',
  };
  agentMetaById.set('main', mainRef);
  if (rootCidLower) agentIdByLower.set(rootCidLower, 'main');

  const subMetas = [];
  for (let i = 0; i < subAgentTelemetries.length; i += 1) {
    const subTel = subAgentTelemetries[i];
    const subSum = subagentSummaries[i] || {};
    const id = String(subTel?.agentId || subSum?.cascadeId || '').trim();
    if (!id) continue;
    const idLower = id.toLowerCase();
    const rawHandle = String(subTel?.customRole || subSum?.swarmMemberName || '')
      .replace(/^@+/, '')
      .trim()
      .toLowerCase();
    const meta = {
      id,
      idLower,
      order: Number(subTel?.agentOrdinal || subTel?.agentIndex || i + 1),
      badge: String(subTel?.badgeText || ''),
      label: String(subTel?.agentLabel || subTel?.shortLabel || id.slice(0, 8)),
      handle: rawHandle,
      isSide: Boolean(subTel?.isSideQuestion || subSum?.isSideQuestion),
      isSwarm: subTel?.agentKind === 'swarm_worker' || Boolean(subSum?.isSwarmWorker),
      isRunning: Boolean(subTel?.isRunning),
      rawParentLower: String(subSum?.parentConversationId || '').trim().toLowerCase(),
      createdTimeMs: Number(subSum?.createdTimeMs || 0),
      parentId: 'main',
    };
    agentMetaById.set(id, meta);
    agentIdByLower.set(idLower, id);
    if (meta.isSwarm && rawHandle && !agentIdByHandle.has(rawHandle)) {
      agentIdByHandle.set(rawHandle, id);
    }
    subMetas.push(meta);
  }
  for (let i = 0; i < subMetas.length; i += 1) {
    const meta = subMetas[i];
    const resolvedParent = meta.rawParentLower ? agentIdByLower.get(meta.rawParentLower) : '';
    meta.parentId = resolvedParent && resolvedParent !== meta.id ? resolvedParent : 'main';
    const subSteps = stepsByAgent.get(meta.id);
    if (subSteps) {
      for (let j = 0; j < subSteps.length; j += 1) {
        parentByStep.set(subSteps[j], meta.parentId);
      }
    }
  }

  const refById = new Map();
  const toRef = (id) => {
    let cached = refById.get(id);
    if (cached !== undefined) return cached;
    const m = agentMetaById.get(id);
    cached = m
      ? {
          id: m.id,
          order: m.order || 0,
          badge: m.badge,
          label: m.label,
          ...(m.handle ? { handle: m.handle } : {}),
        }
      : null;
    refById.set(id, cached);
    return cached;
  };

  // 1. 蜂群真实留言板（board.jsonl）精确对齐 #seq / @mention
  const swarmLinkedSubIds = new Set();
  const swarmReturnedSubIds = new Set();
  const boardEntries = Array.isArray(swarmBoard?.entries) ? swarmBoard.entries : [];
  for (let bi = 0; bi < boardEntries.length; bi += 1) {
    const post = boardEntries[bi];
    const senderId = agentIdByHandle.get(post.agent);
    if (!senderId) continue;
    const targetIds = [];
    for (const handle of post.targets || []) {
      const tid = agentIdByHandle.get(handle);
      if (tid && tid !== senderId && !targetIds.includes(tid)) targetIds.push(tid);
    }
    const senderStep = pickClosestStep(stepsByAgent.get(senderId), post.timeMs, {
      preferBefore: true,
      anchor: 'end',
      maxBeforeMs: 120_000,
      maxAfterMs: 15_000,
    });
    if (senderStep) {
      let kind = 'broadcast';
      if (post.kind === 'brief' && targetIds.length > 0) {
        kind = 'spawn';
        for (const tid of targetIds) swarmLinkedSubIds.add(tid);
      } else if (targetIds.length === 1 && targetIds[0] === 'main' && senderId !== 'main') {
        kind = 'return';
        swarmReturnedSubIds.add(senderId);
      } else if (targetIds.length > 0) {
        kind = 'message';
      }
      if (targetIds.length > 0) {
        for (const tid of targetIds) {
          attachEvent(senderStep, { kind, target: toRef(tid), seq: post.seq, summary: post.snippet });
        }
      } else {
        attachEvent(senderStep, { kind: 'broadcast', seq: post.seq, summary: post.snippet });
      }
    }
    for (let ti = 0; ti < targetIds.length; ti += 1) {
      const tid = targetIds[ti];
      const targetSteps = stepsByAgent.get(tid);
      if (!targetSteps?.length) continue;
      let recvStep = post.seq > 0 ? getSeqStep(targetSteps, post.seq) : null;
      if (!recvStep && post.timeMs > 0) {
        recvStep = pickClosestStep(targetSteps, post.timeMs - 1500, {
          preferBefore: false,
          maxBeforeMs: 0,
          maxAfterMs: 180_000,
        });
      }
      if (!recvStep) continue;
      if (tid === 'main' && senderId !== 'main') {
        attachEvent(recvStep, {
          kind: 'receive',
          from: toRef(senderId),
          seq: post.seq,
          summary: post.snippet,
        });
      } else {
        const sRef = toRef(senderId);
        if (sRef) {
          setIncomingIfAbsent(recvStep, {
            fromId: sRef.id,
            fromBadge: sRef.badge,
            fromLabel: sRef.label,
            ...(post.seq > 0 ? { seq: post.seq } : {}),
          });
        }
      }
    }
  }

  // 2. 常规子代理、旁路提问和无本地 board.jsonl 的远端蜂群工蜂
  for (let mi = 0; mi < subMetas.length; mi += 1) {
    const meta = subMetas[mi];
    const subSteps = stepsByAgent.get(meta.id);
    if (!subSteps?.length) continue;
    const parentSteps =
      stepsByAgent.get(meta.parentId) || stepsByAgent.get('main') || mainStepsForFamily;
    const parentRef = toRef(meta.parentId) || mainRef;
    const selfRef = toRef(meta.id);

    if (meta.isSide) {
      attachEvent(subSteps[0], {
        kind: 'side',
        from: parentRef,
        summary: String(subSteps[0].turnPromptClean || subSteps[0].turnPrompt || '').slice(0, 160),
      });
      continue;
    }

    const firstStep = subSteps[0];
    let spawnParentStep = null;
    if (!swarmLinkedSubIds.has(meta.id)) {
      const spawnAnchorMs = Number(firstStep.createdAtMs || meta.createdTimeMs || 0);
      spawnParentStep = pickClosestStep(parentSteps, spawnAnchorMs + 1500, {
        preferBefore: true,
        anchor: 'end',
        maxBeforeMs: 300_000,
        maxAfterMs: 0,
      });
      if (spawnParentStep && selfRef) {
        attachEvent(spawnParentStep, {
          kind: 'spawn',
          target: selfRef,
          summary: String(firstStep.turnPromptClean || firstStep.turnPrompt || '').slice(0, 160),
        });
        setIncomingIfAbsent(firstStep, {
          fromId: parentRef.id,
          fromBadge: parentRef.badge,
          fromLabel: parentRef.label,
        });
      }

      for (let i = 1; i < subSteps.length; i += 1) {
        const st = subSteps[i];
        if (!st.isTurnStart || !(Number(st.turnIndex) > 1)) continue;
        const prevTs = Number(subSteps[i - 1]?.createdAtMs || 0);
        const currTs = Number(st.createdAtMs || 0);
        if (!(currTs > 0)) continue;
        const msgParentStep = pickClosestStep(parentSteps, currTs + 1500, {
          preferBefore: true,
          anchor: 'end',
          maxBeforeMs: prevTs > 0 ? Math.max(2_000, currTs - prevTs + 1500) : 180_000,
          maxAfterMs: 0,
        });
        if (msgParentStep && msgParentStep !== spawnParentStep && selfRef) {
          attachEvent(msgParentStep, {
            kind: 'message',
            target: selfRef,
            summary: String(st.turnPromptClean || st.turnPrompt || '').slice(0, 160),
          });
          setIncomingIfAbsent(st, {
            fromId: parentRef.id,
            fromBadge: parentRef.badge,
            fromLabel: parentRef.label,
          });
        }
      }
    }

    const lastStep = subSteps[subSteps.length - 1];
    const lastTs = Number(lastStep?.createdAtMs || 0);
    if (lastTs > 0 && !meta.isRunning && !swarmReturnedSubIds.has(meta.id) && !eventByStep.has(lastStep)) {
      const subRootTurn = Number(lastStep.rootTurnIndex || 0);
      const sameTurnEntries =
        subRootTurn > 0 ? getTurnStartEntries(parentSteps, subRootTurn) : getStartEntries(parentSteps);
      let returnParentStep = pickClosestFromEntries(sameTurnEntries, lastTs - 500, {
        preferBefore: false,
        maxBeforeMs: 0,
        maxAfterMs: 300_000,
      });
      if (!returnParentStep && subRootTurn > 0) {
        const cand = pickClosestStep(parentSteps, lastTs - 500, {
          preferBefore: false,
          anchor: 'start',
          maxBeforeMs: 0,
          maxAfterMs: 30_000,
        });
        if (cand && !cand.isTurnStart) returnParentStep = cand;
      }
      if (returnParentStep && returnParentStep !== spawnParentStep && selfRef) {
        attachEvent(lastStep, { kind: 'return', target: parentRef });
        attachEvent(returnParentStep, { kind: 'receive', from: selfRef });
      }
    }
  }

  // 3. 写回或写时复制（`immutable: true` 时优先复用 `previous` 中的稳定引用）
  const replaced = immutable ? new WeakMap() : null;
  for (let i = 0; i < allCombinedEnrichedSteps.length; i += 1) {
    const orig = allCombinedEnrichedSteps[i];
    if (!orig || orig.isReverted) continue;
    const parentId = parentByStep.get(orig) || undefined;
    const ev = eventByStep.get(orig) || undefined;
    const inc = incomingByStep.get(orig) || undefined;
    const sig = ev || inc ? computeRailSig(ev, inc) : undefined;

    if (!immutable) {
      if (parentId !== undefined) orig.parentAgentId = parentId;
      else delete orig.parentAgentId;
      if (ev !== undefined) orig.railEvent = ev;
      else delete orig.railEvent;
      if (inc !== undefined) orig.railIncoming = inc;
      else delete orig.railIncoming;
      if (sig !== undefined) orig.railSig = sig;
      else delete orig.railSig;
      continue;
    }

    if (sameStepRailAnnotations(orig, parentId, ev, inc, sig)) {
      continue;
    }
    const prior = previous?.get(orig);
    if (prior && sameStepRailAnnotations(prior, parentId, ev, inc, sig)) {
      allCombinedEnrichedSteps[i] = prior;
      replaced.set(orig, prior);
      continue;
    }
    const copy = { ...orig };
    if (parentId !== undefined) copy.parentAgentId = parentId;
    else delete copy.parentAgentId;
    if (ev !== undefined) copy.railEvent = ev;
    else delete copy.railEvent;
    if (inc !== undefined) copy.railIncoming = inc;
    else delete copy.railIncoming;
    if (sig !== undefined) copy.railSig = sig;
    else delete copy.railSig;
    allCombinedEnrichedSteps[i] = copy;
    replaced.set(orig, copy);
  }
  return replaced;
}
