/**
 * @fileoverview Side-panel split-pane composer capsule manager (`overlaySideComposerManager.js`).
 *
 * Dynamically injects lightweight Shadow Host capsules into visible Antigravity Desktop
 * side-panel composer bars (`[data-testid="side-question-tab-composer"]` and
 * `[data-testid="subagent-tab-composer"]`), bound strictly to each pane's own `cascadeId`
 * telemetry while sharing the single adopted `CSSStyleSheet` and cleaning up deterministically.
 */

import {
  groupCapsuleItemsByZone,
  isComposerMountZone,
  normalizeCapsuleHoverMode,
  normalizeEnableSidePanelComposerCapsule,
  normalizeTopbarCapsuleSlots,
} from '../../../../shared/settings-normalization.mjs';
import {
  isForceTopbarOverlay,
  isVsCodeExtensionHost,
  resolveClientEffectiveOverlayMountMode,
} from '../../../../shared/window-bridge-protocol.mjs';
import { h, isEventInside, patchAttr, patchClasses } from '../../../core/domPatch.js';
import { applyHostSelectedModelToQuotas } from '../../../../shared/telemetry-display-rules.mjs';
import { t } from '../../../i18n/index.js';
import {
  buildCapsuleSlotContext,
  createCapsuleSlotNode,
  syncCapsuleSlotNodes,
} from '../../widgets/CapsuleBarWidget.js';
import {
  OVERLAY_HOST_ATTR,
  attachShadowStyles,
  isIdeExtensionChatFrame,
  isImmediatelyBeforeNode,
  isOverlayHostNode,
  readSidePanelComposerModelButton,
  resolveSidePanelComposerTargets,
} from '../overlayHostAnchors.js';

function attachSideComposerHostGuards(hostEl) {
  hostEl.addEventListener?.('mousedown', (e) => e.stopPropagation?.());
  hostEl.addEventListener?.('click', (e) => e.stopPropagation?.());
  hostEl.addEventListener?.('keydown', (e) => {
    if (e?.key !== 'Escape') {
      e.stopPropagation?.();
    }
  });
}

function isSideHostBeforeAnchor(hostEl, anchorNode) {
  if (!hostEl || !anchorNode) return false;
  if (isImmediatelyBeforeNode(hostEl, anchorNode)) return true;
  let cur = hostEl.nextElementSibling !== undefined ? hostEl.nextElementSibling : hostEl.nextSibling;
  while (cur && isOverlayHostNode(cur)) {
    if (cur === anchorNode) return true;
    cur = cur.nextElementSibling !== undefined ? cur.nextElementSibling : cur.nextSibling;
  }
  return cur === anchorNode;
}

function isSideHostAtEnd(hostEl, container) {
  if (!hostEl || !container) return false;
  if ((hostEl.parentElement || hostEl.parentNode) !== container) return false;
  let cur = hostEl.nextElementSibling !== undefined ? hostEl.nextElementSibling : hostEl.nextSibling;
  while (cur && isOverlayHostNode(cur)) {
    cur = cur.nextElementSibling !== undefined ? cur.nextElementSibling : cur.nextSibling;
  }
  return !cur;
}

/**
 * Resolve which composer zones & metric slots should appear inside each side-panel composer.
 * Mirrors user-configured `composer_*` metric slots verbatim (excluding global multi-session/update);
 * in pure topbar mode (`dual` without composer slots), falls back to a sleek 1-slot `context` pill
 * at `composer_right_start` so side-panel panes still display their own context usage.
 *
 * @param {Record<string, unknown> | null | undefined} settings
 * @returns {Array<{ zoneId: string, slots: string[] }>}
 */
export function resolveSideComposerZones(settings) {
  if (isIdeExtensionChatFrame() || isVsCodeExtensionHost() || isForceTopbarOverlay()) {
    return [];
  }
  if (!normalizeEnableSidePanelComposerCapsule(settings?.enableSidePanelComposerCapsule)) {
    return [];
  }
  const mountMode = resolveClientEffectiveOverlayMountMode(settings);
  if (mountMode === 'sidebar') {
    return [];
  }
  const slotKeys = normalizeTopbarCapsuleSlots(settings?.topbarCapsuleSlots);
  const grouped = groupCapsuleItemsByZone(settings, {
    mountMode,
    forceZone: null,
    slots: slotKeys,
    includeMulti: false,
  });
  const composerZones = (grouped.orderedZones || []).filter(
    (z) => isComposerMountZone(z.zoneId) && Array.isArray(z.slots) && z.slots.length > 0
  );
  if (composerZones.length > 0) {
    return composerZones.map((z) => ({ zoneId: z.zoneId, slots: [...z.slots] }));
  }
  const fallbackSlot = slotKeys.includes('context') ? 'context' : slotKeys[0] || 'context';
  return [{ zoneId: 'composer_right_start', slots: [fallbackSlot] }];
}

function inferSidePanelAgentKind(subRecord, fallbackKind = 'side_question') {
  if (subRecord?.agentKind) return subRecord.agentKind;
  if (subRecord?.isSideQuestion) return 'side_question';
  return fallbackKind === 'subagent' ? 'subagent' : 'side_question';
}

/**
 * Look up a side-panel child agent record (side question, subagent, or swarm worker) by its exact
 * `cascadeId` inside the active telemetry snapshot.
 * Checks `activeConversation.agents` first, then falls back to `runningConversations[].subagents`.
 *
 * @param {Record<string, any> | null | undefined} telemetry
 * @param {string} cascadeId
 * @param {'side_question' | 'subagent'} [fallbackKind='side_question']
 * @returns {{ agent: Record<string, any> | null, inActiveConversation: boolean }}
 */
export function resolveSidePanelAgentRecord(telemetry, cascadeId, fallbackKind = 'side_question') {
  const normId = String(cascadeId || '').trim().toLowerCase();
  if (!telemetry || !normId) {
    return { agent: null, inActiveConversation: false };
  }
  const agents = Array.isArray(telemetry.activeConversation?.agents)
    ? telemetry.activeConversation.agents
    : [];
  const activeMatch = agents.find(
    (a) =>
      a &&
      !a.isMain &&
      (String(a.cascadeId || '').trim().toLowerCase() === normId ||
        String(a.agentId || '').trim().toLowerCase() === normId)
  );
  if (activeMatch) {
    return { agent: activeMatch, inActiveConversation: true };
  }
  const running = Array.isArray(telemetry.runningConversations) ? telemetry.runningConversations : [];
  for (const conv of running) {
    const subs = Array.isArray(conv?.subagents) ? conv.subagents : [];
    const subMatch = subs.find(
      (s) =>
        s &&
        (String(s.cascadeId || '').trim().toLowerCase() === normId ||
          String(s.agentId || '').trim().toLowerCase() === normId)
    );
    if (subMatch) {
      const pct = Number(subMatch.contextUsedPct);
      const hasPct = subMatch.contextUsedPct != null && Number.isFinite(pct) && pct >= 0;
      const inferredKind = inferSidePanelAgentKind(subMatch, fallbackKind);
      return {
        agent: {
          agentId: subMatch.agentId || subMatch.cascadeId || cascadeId,
          cascadeId: subMatch.cascadeId || cascadeId,
          isMain: false,
          isSideQuestion: inferredKind === 'side_question',
          agentKind: inferredKind,
          isRunning: Boolean(subMatch.isRunning),
          latestTokPerSec: subMatch.latestTokPerSec ?? null,
          latestTtftSec: subMatch.latestTtftSec ?? null,
          stepCount: Number(subMatch.stepCount || 0),
          liveActivity: subMatch.liveActivity || null,
          contextUsedPct: hasPct ? pct : null,
          context: {},
        },
        inActiveConversation: false,
      };
    }
  }
  return { agent: null, inActiveConversation: false };
}

function makeEmptySidePanelScopedConversation(cascadeId, kind = 'side_question') {
  const isSideQ = kind !== 'subagent';
  return {
    agentId: cascadeId || (isSideQ ? '__side_question_draft__' : '__subagent_draft__'),
    cascadeId: cascadeId || '',
    title: '',
    isMain: false,
    isSideQuestion: isSideQ,
    agentKind: isSideQ ? 'side_question' : 'subagent',
    isRunning: false,
    stepCount: 0,
    turnCount: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    latestTokPerSec: null,
    latestStreamTokPerSec: null,
    avgTokPerSec: null,
    latestTtftSec: null,
    latestStreamSec: null,
    latestOutputTokens: null,
    latestStepCostUsd: null,
    sessionCostUsd: null,
    latestCacheHitPct: null,
    sessionCacheHitPct: null,
    latestPromptTokens: null,
    ttftSummary: null,
    speedSummary: null,
    promptCache: null,
    activeModel: '',
    activeModelKey: '',
    activeModelDisplay: '',
    modelKey: '',
    modelDisplay: '',
    contextUsedPct: null,
    context: {},
    recentSteps: [],
    sparklineSteps: [],
    liveActivity: null,
  };
}

function buildStrictSideConversationProjection(scopedObj, cascadeId) {
  const ownSteps = Array.isArray(scopedObj.recentSteps) ? scopedObj.recentSteps : [];
  const ownSparkline = Array.isArray(scopedObj.sparklineSteps) ? scopedObj.sparklineSteps : [];
  const singleAgent = {
    ...scopedObj,
    recentSteps: ownSteps,
    sparklineSteps: ownSparkline,
  };
  return {
    cascadeId: String(scopedObj.cascadeId || cascadeId || ''),
    title: String(scopedObj.title || ''),
    hasSubagents: false,
    agents: [singleAgent],
    aggregated: singleAgent,
    isRunning: Boolean(scopedObj.isRunning),
    stepCount: Number(scopedObj.stepCount ?? 0),
    turnCount: Number(scopedObj.turnCount ?? 0),
    inputTokens: Number(scopedObj.inputTokens ?? 0),
    cacheReadTokens: Number(scopedObj.cacheReadTokens ?? 0),
    outputTokens: Number(scopedObj.outputTokens ?? 0),
    totalTokens: scopedObj.totalTokens ?? 0,
    latestTokPerSec: scopedObj.latestTokPerSec ?? null,
    latestStreamTokPerSec: scopedObj.latestStreamTokPerSec ?? null,
    avgTokPerSec: scopedObj.avgTokPerSec ?? null,
    latestTtftSec: scopedObj.latestTtftSec ?? null,
    latestStreamSec: scopedObj.latestStreamSec ?? null,
    latestOutputTokens: scopedObj.latestOutputTokens ?? null,
    latestStepCostUsd: scopedObj.latestStepCostUsd ?? null,
    sessionCostUsd: scopedObj.sessionCostUsd ?? null,
    latestCacheHitPct: scopedObj.latestCacheHitPct ?? null,
    sessionCacheHitPct: scopedObj.sessionCacheHitPct ?? null,
    latestPromptTokens: scopedObj.latestPromptTokens ?? null,
    ttftSummary: scopedObj.ttftSummary ?? null,
    speedSummary: scopedObj.speedSummary ?? null,
    promptCache: scopedObj.promptCache || null,
    activeModel: scopedObj.activeModel ?? scopedObj.modelDisplay ?? '',
    activeModelKey: scopedObj.activeModelKey ?? scopedObj.modelKey ?? '',
    activeModelDisplay: scopedObj.activeModelDisplay ?? scopedObj.modelDisplay ?? '',
    modelKey: scopedObj.modelKey ?? scopedObj.activeModelKey ?? '',
    modelDisplay: scopedObj.modelDisplay ?? scopedObj.activeModelDisplay ?? '',
    contextUsedPct: scopedObj.contextUsedPct ?? null,
    context: scopedObj.context || {},
    recentSteps: ownSteps,
    sparklineSteps: ownSparkline,
    liveActivity: scopedObj.liveActivity || null,
    modelBreakdown: Array.isArray(scopedObj.modelBreakdown) ? scopedObj.modelBreakdown : [],
  };
}

function filterRunningConversationsForSidePanel(runningList, cascadeId, kind = 'side_question') {
  const normId = String(cascadeId || '').trim().toLowerCase();
  if (!normId || !Array.isArray(runningList) || runningList.length === 0) return [];
  const filtered = [];
  for (const conv of runningList) {
    if (!conv || typeof conv !== 'object') continue;
    const matchedSubs = (Array.isArray(conv.subagents) ? conv.subagents : []).filter(
      (s) =>
        s &&
        (String(s.cascadeId || '').trim().toLowerCase() === normId ||
          String(s.agentId || '').trim().toLowerCase() === normId)
    );
    if (matchedSubs.length === 0) continue;
    const sub = matchedSubs[0];
    if (!sub.isRunning) continue;
    const inferredKind = inferSidePanelAgentKind(sub, kind);
    const isSwarm = inferredKind === 'swarm_worker';
    const isSideQ = inferredKind === 'side_question';
    filtered.push({
      ...conv,
      cascadeId: sub.cascadeId || cascadeId,
      title: sub.title || conv.title || '',
      isRunning: true,
      mainIsRunning: false,
      mainActivity: sub.liveActivity || null,
      subagents: matchedSubs,
      subagentCount: matchedSubs.length,
      runningSubagentCount: matchedSubs.length,
      runningSwarmCount: isSwarm ? matchedSubs.length : 0,
      runningSideQuestionCount: isSideQ ? matchedSubs.length : 0,
      latestTokPerSec: sub.latestTokPerSec ?? null,
      contextUsedPct: sub.contextUsedPct ?? null,
    });
  }
  return filtered;
}

/**
 * Project a telemetry snapshot so hover widgets (`ContextWindowWidget`, `MetricMatrixWidget`,
 * `HoverCanvasHost`, `LiveActivityWidget`, `QuotaPoolsWidget`) render metrics strictly for the
 * hovered side-panel conversation (side question, subagent, or swarm worker) without leaking
 * mainline data, and apply the side composer's selected model to `quotas.activePool`.
 *
 * @param {Record<string, any> | null | undefined} telemetry
 * @param {string} cascadeId
 * @param {'side_question' | 'subagent'} [kind='side_question']
 * @param {string} [modelText='']
 * @returns {{ scopedData: Record<string, any> | null, ctxAgentId: string | null }}
 */
export function buildSidePanelHoverTelemetry(
  telemetry,
  cascadeId,
  kind = 'side_question',
  modelText = ''
) {
  if (!telemetry) return { scopedData: null, ctxAgentId: null };
  const { agent } = resolveSidePanelAgentRecord(telemetry, cascadeId, kind);
  const scopedObj = agent || makeEmptySidePanelScopedConversation(cascadeId, kind);
  const projectedActive = buildStrictSideConversationProjection(scopedObj, cascadeId);
  const filteredRunning = filterRunningConversationsForSidePanel(
    telemetry.runningConversations,
    cascadeId,
    kind
  );
  const trimmedModelText = String(modelText || '').trim();
  const effectiveQuotas =
    trimmedModelText && telemetry.quotas
      ? applyHostSelectedModelToQuotas(telemetry.quotas, trimmedModelText)
      : telemetry.quotas;
  return {
    scopedData: {
      ...telemetry,
      ...(effectiveQuotas !== telemetry.quotas ? { quotas: effectiveQuotas } : {}),
      activeConversation: projectedActive,
      runningConversations: filteredRunning,
    },
    ctxAgentId: String(
      scopedObj.agentId ||
        scopedObj.cascadeId ||
        (kind === 'subagent' ? '__subagent_draft__' : '__side_question_draft__')
    ),
  };
}

export function createOverlaySideComposerManager({
  capsuleHost,
  portalHost,
  stylesCss,
  getTelemetry,
  onCapsuleClick,
  onCapsuleContextmenu,
  onCapsuleMouseenter,
  onCapsuleMouseleave,
  onSlotMouseenter,
  onHostsTopologyChanged = null,
}) {
  /**
   * @type {Map<Element, {
   *   composerWrap: Element,
   *   cascadeId: string,
   *   parentCascadeId: string,
   *   modelText: string,
   *   footerRow: Element | null,
   *   zones: Record<string, any>,
   *   patchedActionToolbar: Element | null,
   *   patchedPrevMargin: string,
   *   entries: Map<string, {
   *     zoneId: string,
   *     host: HTMLElement,
   *     shadow: ShadowRoot,
   *     capsuleBtn: HTMLButtonElement,
   *     slots: Array<any>,
   *     seps: Array<HTMLElement>,
   *     slotKeys: string[],
   *     isSideComposer: true,
   *   }>,
   * }>}
   */
  const panes = new Map();
  let lastTopologySig = '';

  function restorePanePatchedToolbar(pane) {
    if (!pane?.patchedActionToolbar) return;
    if (pane.patchedActionToolbar.style) {
      pane.patchedActionToolbar.style.marginLeft = pane.patchedPrevMargin;
    }
    pane.patchedActionToolbar = null;
    pane.patchedPrevMargin = '';
  }

  function createZoneHostEntry(pane, zoneId) {
    const host = document.createElement('div');
    host.className = 'wm-capsule-host wm-zone-satellite wm-side-panel-capsule';
    host.setAttribute(OVERLAY_HOST_ATTR, '1');
    host.setAttribute('data-side-composer', '1');
    host.setAttribute('data-side-kind', pane.kind || 'side_question');
    host.setAttribute('data-zone-id', zoneId);
    host.setAttribute('data-dock', 'composer');
    host.setAttribute('data-layout', 'wide');
    host.setAttribute('data-side-cascade-id', pane.cascadeId || '');
    attachSideComposerHostGuards(host);

    const shadow = host.attachShadow({ mode: 'open' });
    attachShadowStyles(shadow, stylesCss, { slimCapsule: true });

    const slots = [
      createCapsuleSlotNode(0, 'none'),
      createCapsuleSlotNode(1, 'none'),
      createCapsuleSlotNode(2, 'none'),
      createCapsuleSlotNode(3, 'none'),
      createCapsuleSlotNode(4, 'none'),
    ];
    const seps = [
      h('span', { className: 'wm-sep', hidden: true }),
      h('span', { className: 'wm-sep', hidden: true }),
      h('span', { className: 'wm-sep', hidden: true }),
      h('span', { className: 'wm-sep', hidden: true }),
    ];

    const entry = {
      zoneId,
      host,
      shadow,
      capsuleBtn: null,
      slots,
      seps,
      slotKeys: [],
      slotIndices: [],
      isPrimary: false,
      hasMulti: false,
      isUpdateOwner: false,
      isSideComposer: true,
      get kind() {
        return pane.kind || 'side_question';
      },
      get cascadeId() {
        return pane.cascadeId;
      },
      get parentCascadeId() {
        return pane.parentCascadeId;
      },
      get modelText() {
        return pane.modelText || '';
      },
    };

    const btn = h(
      'button',
      {
        type: 'button',
        className: 'wm-capsule-btn',
        'aria-label': t('capsule.ariaMonitor'),
        'aria-expanded': 'false',
        onClick: (e) => onCapsuleClick?.(e, btn, entry),
        onContextmenu: (e) => onCapsuleContextmenu?.(e, btn, entry),
        onMouseenter: (e) => onCapsuleMouseenter?.(e, btn, entry),
        onMouseleave: (e) => onCapsuleMouseleave?.(e, btn, entry),
      },
      [
        slots[0].el,
        seps[0],
        slots[1].el,
        seps[1],
        slots[2].el,
        seps[2],
        slots[3].el,
        seps[3],
        slots[4].el,
      ]
    );
    entry.capsuleBtn = btn;

    for (let i = 0; i < slots.length; i += 1) {
      const slotNode = slots[i];
      const onEnter = (e) => onSlotMouseenter?.(e, slotNode.el, btn, entry);
      slotNode.el.addEventListener?.('mouseenter', onEnter);
      slotNode._sideEnterCleanup = () => slotNode.el.removeEventListener?.('mouseenter', onEnter);
    }

    shadow.appendChild(btn);
    return entry;
  }

  function destroyZoneHostEntry(entry) {
    if (!entry) return;
    for (const slot of entry.slots || []) {
      slot._sideEnterCleanup?.();
      slot._sideEnterCleanup = null;
    }
    entry.host.remove?.();
  }

  function destroyPane(composerWrap) {
    const pane = panes.get(composerWrap);
    if (!pane) return;
    restorePanePatchedToolbar(pane);
    for (const entry of pane.entries.values()) {
      destroyZoneHostEntry(entry);
    }
    pane.entries.clear();
    panes.delete(composerWrap);
  }

  function buildSlotCtxForPane(telemetry, pane) {
    if (!telemetry) return { hasTelemetry: false };
    const { agent } = resolveSidePanelAgentRecord(telemetry, pane.cascadeId, pane.kind);
    const scoped = agent || makeEmptySidePanelScopedConversation(pane.cascadeId, pane.kind);
    const slotCtx = buildCapsuleSlotContext(telemetry, {
      scopedConv: scoped,
      overviewConv: scoped,
      ctxAgent: scoped,
      aggregated: scoped,
      strictScope: true,
    });
    if (pane.modelText && slotCtx.quotas) {
      const effectiveQuotas = applyHostSelectedModelToQuotas(slotCtx.quotas, pane.modelText);
      if (effectiveQuotas !== slotCtx.quotas) {
        slotCtx.quotas = effectiveQuotas;
      }
    }
    return slotCtx;
  }

  function refreshPaneModelText(pane) {
    if (!pane?.composerWrap) return false;
    const { btn, text: nextText } = readSidePanelComposerModelButton(
      pane.composerWrap,
      capsuleHost,
      portalHost
    );
    pane.modelBtn = btn || null;
    if (nextText !== (pane.modelText || '')) {
      pane.modelText = nextText;
      return true;
    }
    return false;
  }

  function renderPaneTelemetry(pane, telemetry) {
    refreshPaneModelText(pane);
    const settings = telemetry?.settings || null;
    const isSlotHoverMode = normalizeCapsuleHoverMode(settings?.capsuleHoverMode) === 'slot';
    const slotCtx = buildSlotCtxForPane(telemetry, pane);
    const isRunning = Boolean(slotCtx.hasTelemetry && slotCtx.isRunning);

    for (const entry of pane.entries.values()) {
      const keys = entry.slotKeys;
      syncCapsuleSlotNodes(entry.slots, entry.seps, keys, slotCtx);
      const isSingleSlot = keys.length === 1;
      const useSlotHoverMode = isSlotHoverMode && keys.length > 1;
      patchAttr(entry.host, 'data-side-kind', pane.kind || 'side_question');
      patchAttr(entry.host, 'data-side-cascade-id', pane.cascadeId || '');
      patchAttr(entry.capsuleBtn, 'hidden', keys.length === 0);
      patchAttr(entry.capsuleBtn, 'data-zone-id', entry.zoneId);
      patchAttr(entry.capsuleBtn, 'data-single-slot', isSingleSlot ? '1' : null);
      patchClasses(entry.capsuleBtn, {
        'is-running': isRunning,
        'is-slot-hover-mode': useSlotHoverMode,
      });
      const isSingleGraphic =
        isSingleSlot && Boolean(entry.slots[0]?.el?.classList?.contains?.('is-graphic-only'));
      patchAttr(entry.capsuleBtn, 'data-single-graphic', isSingleGraphic ? '1' : null);
      patchAttr(entry.host, 'hidden', keys.length === 0);
    }
  }

  function dockSideEntry(pane, entry, dockTarget) {
    const hostEl = entry.host;
    if (!dockTarget || !dockTarget.targetContainer) {
      hostEl.remove?.();
      return;
    }
    const { targetContainer, actionToolbar } = dockTarget;
    if (targetContainer === hostEl || hostEl.contains?.(targetContainer)) return;
    if (hostEl.style.display === 'none') {
      hostEl.style.display = '';
    }
    if (actionToolbar && pane.patchedActionToolbar !== actionToolbar) {
      restorePanePatchedToolbar(pane);
      if (actionToolbar.style) {
        pane.patchedActionToolbar = actionToolbar;
        pane.patchedPrevMargin = actionToolbar.style.marginLeft || '';
        actionToolbar.style.marginLeft = '0px';
      }
    }
    if (dockTarget.anchorNode) {
      if (
        (hostEl.parentElement || hostEl.parentNode) !== targetContainer ||
        !isSideHostBeforeAnchor(hostEl, dockTarget.anchorNode)
      ) {
        targetContainer.insertBefore(hostEl, dockTarget.anchorNode);
      }
    } else if (
      (hostEl.parentElement || hostEl.parentNode) !== targetContainer ||
      !isSideHostAtEnd(hostEl, targetContainer)
    ) {
      targetContainer.appendChild(hostEl);
    }
    patchAttr(hostEl, 'data-dock', 'composer');
    patchAttr(hostEl, 'data-composer-zone', dockTarget.zoneId || entry.zoneId);
    patchAttr(hostEl, 'data-composer-group', dockTarget.composerGroup || 'right');
    patchAttr(hostEl, 'data-composer-push', dockTarget.needsAutoMarginTransfer ? '1' : null);
  }

  function syncDock({ telemetry = null } = {}) {
    const curTel = telemetry !== undefined && telemetry !== null ? telemetry : getTelemetry?.();
    const desiredZones = resolveSideComposerZones(curTel?.settings || null);

    if (desiredZones.length === 0) {
      if (panes.size > 0) {
        for (const wrap of Array.from(panes.keys())) {
          destroyPane(wrap);
        }
        lastTopologySig = '';
        onHostsTopologyChanged?.();
      }
      return [];
    }

    const targets = resolveSidePanelComposerTargets({
      capsuleNode: capsuleHost,
      portalNode: portalHost,
      getPatchedNode: (wrap) => panes.get(wrap)?.patchedActionToolbar || null,
    });

    const activeWraps = new Set(targets.map((t) => t.composerWrap));
    let topologyChanged = false;

    for (const wrap of Array.from(panes.keys())) {
      if (!activeWraps.has(wrap)) {
        destroyPane(wrap);
        topologyChanged = true;
      }
    }

    const desiredZoneIds = new Set(desiredZones.map((z) => z.zoneId));

    for (const target of targets) {
      let pane = panes.get(target.composerWrap);
      if (!pane) {
        pane = {
          kind: target.kind || 'side_question',
          composerWrap: target.composerWrap,
          cascadeId: target.cascadeId,
          parentCascadeId: target.parentCascadeId,
          modelBtn: target.modelBtn || null,
          modelText: target.modelText || '',
          footerRow: target.footerRow || null,
          zones: target.zones || {},
          patchedActionToolbar: null,
          patchedPrevMargin: '',
          entries: new Map(),
        };
        panes.set(target.composerWrap, pane);
        topologyChanged = true;
      } else {
        pane.kind = target.kind || 'side_question';
        pane.cascadeId = target.cascadeId;
        pane.parentCascadeId = target.parentCascadeId;
        pane.modelBtn = target.modelBtn || null;
        pane.modelText = target.modelText || '';
        pane.footerRow = target.footerRow || null;
        pane.zones = target.zones || {};
      }

      for (const zId of Array.from(pane.entries.keys())) {
        if (!desiredZoneIds.has(zId)) {
          destroyZoneHostEntry(pane.entries.get(zId));
          pane.entries.delete(zId);
          topologyChanged = true;
        }
      }

      let anyActionToolbar = null;
      for (const zSpec of desiredZones) {
        const dockTarget = target.zones?.[zSpec.zoneId] || target.defaultRightDesc || null;
        if (dockTarget?.actionToolbar) {
          anyActionToolbar = dockTarget.actionToolbar;
        }
        let entry = pane.entries.get(zSpec.zoneId);
        if (!entry) {
          entry = createZoneHostEntry(pane, zSpec.zoneId);
          pane.entries.set(zSpec.zoneId, entry);
          topologyChanged = true;
        }
        entry.slotKeys = [...zSpec.slots];
        entry.slotIndices = zSpec.slots.map((_, idx) => idx);
        dockSideEntry(pane, entry, dockTarget);
      }
      if (!anyActionToolbar) {
        restorePanePatchedToolbar(pane);
      }
      renderPaneTelemetry(pane, curTel);
    }

    const sigParts = [];
    for (const pane of panes.values()) {
      for (const entry of pane.entries.values()) {
        sigParts.push(`${pane.kind || 'side_question'}|${pane.cascadeId}|${pane.modelText || ''}|${entry.zoneId}|${entry.slotKeys.join(',')}`);
      }
    }
    const nextSig = sigParts.join(';');
    if (topologyChanged || nextSig !== lastTopologySig) {
      lastTopologySig = nextSig;
      onHostsTopologyChanged?.();
    }

    return getEntriesWithTargets();
  }

  function syncTelemetry(telemetry) {
    const curTel = telemetry !== undefined ? telemetry : getTelemetry?.();
    const desiredZones = resolveSideComposerZones(curTel?.settings || null);
    if (desiredZones.length === 0) {
      if (panes.size > 0) {
        syncDock({ telemetry: curTel });
        return true;
      }
      return false;
    }
    if (panes.size === 0) {
      return false;
    }
    const desiredZoneMap = new Map(desiredZones.map((z) => [z.zoneId, z.slots]));
    let needsResync = false;
    for (const pane of panes.values()) {
      if (!pane.composerWrap?.isConnected) {
        needsResync = true;
        break;
      }
      if (pane.entries.size !== desiredZoneMap.size) {
        needsResync = true;
        break;
      }
      for (const [zId, slots] of desiredZoneMap.entries()) {
        const entry = pane.entries.get(zId);
        if (!entry || !entry.host.isConnected) {
          needsResync = true;
          break;
        }
        entry.slotKeys = [...slots];
        entry.slotIndices = slots.map((_, idx) => idx);
      }
      if (needsResync) break;
    }
    if (needsResync) {
      syncDock({ telemetry: curTel });
      return true;
    }
    for (const pane of panes.values()) {
      renderPaneTelemetry(pane, curTel);
    }
    return false;
  }

  function isPlacementSynced() {
    const curTel = getTelemetry?.();
    const desiredZones = resolveSideComposerZones(curTel?.settings || null);
    const liveTargets =
      desiredZones.length > 0
        ? resolveSidePanelComposerTargets({
            capsuleNode: capsuleHost,
            portalNode: portalHost,
            getPatchedNode: (wrap) => panes.get(wrap)?.patchedActionToolbar || null,
          })
        : [];
    if (liveTargets.length !== panes.size) return false;
    for (const target of liveTargets) {
      const pane = panes.get(target.composerWrap);
      if (!pane) return false;
      if (
        (pane.kind || 'side_question') !== (target.kind || 'side_question') ||
        pane.cascadeId !== target.cascadeId ||
        pane.parentCascadeId !== target.parentCascadeId ||
        (pane.modelText || '') !== (target.modelText || '')
      ) {
        return false;
      }
      if (pane.entries.size !== desiredZones.length) return false;
      for (const zSpec of desiredZones) {
        const entry = pane.entries.get(zSpec.zoneId);
        const dockTarget = target.zones?.[zSpec.zoneId] || target.defaultRightDesc || null;
        if (!entry || !dockTarget?.targetContainer) return false;
        if (!entry.host.isConnected || !dockTarget.targetContainer.contains?.(entry.host)) {
          return false;
        }
        if (dockTarget.anchorNode) {
          if (!isSideHostBeforeAnchor(entry.host, dockTarget.anchorNode)) return false;
        } else if (!isSideHostAtEnd(entry.host, dockTarget.targetContainer)) {
          return false;
        }
      }
    }
    return true;
  }

  function getEntriesWithTargets() {
    const out = [];
    for (const pane of panes.values()) {
      for (const entry of pane.entries.values()) {
        const dockTarget = pane.zones?.[entry.zoneId] || null;
        out.push({ entry, dockTarget, pane });
      }
    }
    return out;
  }

  function getAllHosts() {
    const out = [];
    for (const pane of panes.values()) {
      for (const entry of pane.entries.values()) {
        out.push(entry.host);
      }
    }
    return out;
  }

  function getAllCapsuleButtons() {
    const out = [];
    for (const pane of panes.values()) {
      for (const entry of pane.entries.values()) {
        if (entry.capsuleBtn) out.push(entry.capsuleBtn);
      }
    }
    return out;
  }

  function getObservedFooterRows() {
    const out = [];
    for (const pane of panes.values()) {
      if (pane.footerRow) out.push(pane.footerRow);
      else if (pane.composerWrap) out.push(pane.composerWrap);
    }
    return out;
  }

  function isNodeInsideSideModelButton(node) {
    if (!node || panes.size === 0) return false;
    for (const pane of panes.values()) {
      if (pane.modelBtn?.isConnected && pane.modelBtn.contains?.(node)) {
        return true;
      }
      if (pane.composerWrap?.isConnected && pane.composerWrap.contains?.(node)) {
        const tag = String(node.tagName || '').toUpperCase();
        if (tag === 'BUTTON') return true;
        let cur = node.parentElement || node.parentNode;
        while (cur && cur !== pane.composerWrap) {
          if (String(cur.tagName || '').toUpperCase() === 'BUTTON') return true;
          cur = cur.parentElement || cur.parentNode;
        }
      }
    }
    return false;
  }

  function getEntryForButton(btn) {
    if (!btn) return null;
    for (const pane of panes.values()) {
      for (const entry of pane.entries.values()) {
        if (entry.capsuleBtn === btn) return entry;
      }
    }
    return null;
  }

  function getEntryForSlotEl(slotEl) {
    if (!slotEl) return null;
    for (const pane of panes.values()) {
      for (const entry of pane.entries.values()) {
        if (entry.capsuleBtn === slotEl.parentNode || entry.capsuleBtn?.contains?.(slotEl)) {
          return entry;
        }
      }
    }
    return null;
  }

  function isEventInsideAnyHost(e) {
    for (const pane of panes.values()) {
      for (const entry of pane.entries.values()) {
        if (isEventInside(e, entry.host)) return true;
      }
    }
    return false;
  }

  function isNodeManagedHost(node) {
    if (!node) return false;
    for (const pane of panes.values()) {
      for (const entry of pane.entries.values()) {
        if (entry.host === node) return true;
      }
    }
    return false;
  }

  function syncPopoverOpenState(popoverOpen, activeTriggerBtn) {
    const open = Boolean(popoverOpen);
    for (const pane of panes.values()) {
      for (const entry of pane.entries.values()) {
        const isTrigger = open && entry.capsuleBtn === activeTriggerBtn;
        patchClasses(entry.capsuleBtn, { 'is-open': isTrigger });
        patchAttr(entry.capsuleBtn, 'aria-expanded', isTrigger ? 'true' : 'false');
      }
    }
  }

  function refreshLocale() {
    const ariaMonitor = t('capsule.ariaMonitor');
    for (const pane of panes.values()) {
      for (const entry of pane.entries.values()) {
        patchAttr(entry.capsuleBtn, 'aria-label', ariaMonitor);
      }
    }
  }

  function dispose() {
    for (const wrap of Array.from(panes.keys())) {
      destroyPane(wrap);
    }
    lastTopologySig = '';
  }

  return {
    syncDock,
    syncTelemetry,
    isPlacementSynced,
    getEntriesWithTargets,
    getAllHosts,
    getAllCapsuleButtons,
    getObservedFooterRows,
    isNodeInsideSideModelButton,
    getEntryForButton,
    getEntryForSlotEl,
    isEventInsideAnyHost,
    isNodeManagedHost,
    syncPopoverOpenState,
    refreshLocale,
    dispose,
  };
}
