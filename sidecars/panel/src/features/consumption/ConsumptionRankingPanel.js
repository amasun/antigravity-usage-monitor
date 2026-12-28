/**
 * @fileoverview Model, workspace and session rankings with owned sort and animation state.
 */

import { h, patchAttr, patchKeyedList, patchText } from '../../core/domPatch.js';
import { getCanonicalModelColorSeed } from '../../domain/modelPresentation.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon, patchSvgIcon } from '../../icons/SvgIcon.js';
import { SegmentedControl } from '../../components/ui/SegmentedControl.js';
import { createBreakdownItemRow, updateBreakdownItemRow } from '../../components/widgets/ConsumptionBreakdownRows.js';
import {
  bindCanvasSubEditable,
  syncCanvasSubRestoreBar,
} from '../../registries/consumptionRegistry.js';

export const DEFAULT_VISIBLE_RANKING_MODELS = 5;

export function createConsumptionRankingPanel({
  onChange,
  onInitialDraw,
  conversationRows,
  previewEditable = false,
  onClickSubElement = null,
  onRestoreSubElement = null,
}) {
  const { createTopConversationRow, updateTopConversationRow } = conversationRows;
  let activeRankingTab = 'models';
  let modelsSortBy = 'tokens';
  let topConvsSortBy = 'cost';
  let lastAppliedDefaultTab = 'models';
  let lastAppliedDefaultModelsSort = 'tokens';
  let lastAppliedDefaultOtherSort = 'cost';
  let currentVisibleTabs = ['models', 'workspaces', 'sessions'];
  let currentModelsLimit = DEFAULT_VISIBLE_RANKING_MODELS;
  let modelsShowAll = false;
  let lastModelsCount = 0;
  let lastWorkspacesCount = 0;
  let lastConvsCount = 0;
  let hasCompletedInitialDraw = false;
  let lastAnimatedRangeSig = '';
  let lastAnimatedRankingKey = '';
  let lastAnimatedSortSig = '';
  const BAR_MORPH_DURATION_MS = 240;
  const BAR_MORPH_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
  const activeBarAnims = new Set();

  function parseSegWidthPct(segEl) {
    const raw = segEl?.style?.getPropertyValue?.('--seg-w') || '';
    const num = Number.parseFloat(raw);
    return Number.isFinite(num) && num > 0 ? num : 0;
  }

  function isElementOrAncestorHidden(el) {
    let cur = el;
    while (cur) {
      if (cur.hasAttribute?.('hidden')) return true;
      cur = cur.parentNode || cur.host || null;
    }
    return false;
  }

  function findVisibleRowTrack(rowEl) {
    if (!rowEl || typeof rowEl.querySelectorAll !== 'function') return null;
    const tracks = rowEl.querySelectorAll('.progress-track');
    for (let i = 0; i < tracks.length; i += 1) {
      if (!tracks[i].hasAttribute?.('hidden')) return tracks[i];
    }
    return null;
  }

  function captureListBarSnapshots(listEl) {
    const snapshots = [];
    if (!listEl || isElementOrAncestorHidden(listEl) || !listEl.children) return snapshots;
    const canCheckComputed =
      typeof window !== 'undefined' && typeof window.getComputedStyle === 'function';
    for (let i = 0; i < listEl.children.length; i += 1) {
      const track = findVisibleRowTrack(listEl.children[i]);
      if (!track) {
        snapshots.push({ track: null, totalPct: 0, segPcts: null });
        continue;
      }
      const segs = track.querySelectorAll('.progress-seg');
      const segPcts = new Map();
      let useLiveRects = false;
      let trackWidth = 0;
      if (canCheckComputed && Number.parseFloat(window.getComputedStyle(track)?.width || '') > 0) {
        trackWidth = Number(track.getBoundingClientRect?.()?.width || 0);
        if (trackWidth > 0) {
          let filledPx = 0;
          for (let j = 0; j < segs.length; j += 1) {
            const sw = Number(segs[j].getBoundingClientRect?.()?.width || 0);
            if (sw > 0) filledPx += sw;
          }
          if (filledPx <= trackWidth + 1) {
            useLiveRects = true;
          }
        }
      }
      let sumPct = 0;
      for (let j = 0; j < segs.length; j += 1) {
        const pct = useLiveRects
          ? Math.min(
              100,
              Math.max(0, (Number(segs[j].getBoundingClientRect?.()?.width || 0) / trackWidth) * 100)
            )
          : parseSegWidthPct(segs[j]);
        segPcts.set(segs[j], pct);
        sumPct += pct;
      }
      if (sumPct > 100) {
        const norm = 100 / sumPct;
        for (const [el, val] of segPcts.entries()) {
          segPcts.set(el, val * norm);
        }
        sumPct = 100;
      }
      snapshots.push({
        track,
        totalPct: Math.min(100, Math.max(0, sumPct)),
        segPcts,
      });
    }
    return snapshots;
  }

  function cancelActiveBarAnims() {
    if (activeBarAnims.size === 0) return false;
    for (const anim of Array.from(activeBarAnims)) {
      activeBarAnims.delete(anim);
      try {
        anim.cancel?.();
      } catch {
        // Ignore already-cancelled animation handles.
      }
    }
    return true;
  }

  function suppressListWidthTransitions(listEl) {
    if (!listEl || !listEl.classList) return;
    listEl.classList.add('is-no-width-transition');
    void listEl.offsetWidth;
    listEl.classList.remove('is-no-width-transition');
  }

  function runSegmentMorphAnim(segEl, fromPct, toPct) {
    if (typeof segEl?.animate !== 'function') return;
    try {
      const anim = segEl.animate(
        [{ width: `${fromPct.toFixed(2)}%` }, { width: `${toPct.toFixed(2)}%` }],
        { duration: BAR_MORPH_DURATION_MS, easing: BAR_MORPH_EASING }
      );
      if (!anim) return;
      activeBarAnims.add(anim);
      const cleanup = () => activeBarAnims.delete(anim);
      if (typeof anim.addEventListener === 'function') {
        anim.addEventListener('finish', cleanup, { once: true });
        anim.addEventListener('cancel', cleanup, { once: true });
      } else {
        anim.onfinish = cleanup;
        anim.oncancel = cleanup;
      }
    } catch {
      // Fallback gracefully to direct CSS width when WAAPI is unavailable.
    }
  }

  function animateListBarMorph(listEl, prevSnapshots, hadInterruptedAnims = false) {
    if (
      !listEl ||
      isElementOrAncestorHidden(listEl) ||
      !Array.isArray(prevSnapshots) ||
      prevSnapshots.length === 0 ||
      (typeof window !== 'undefined' &&
        window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches)
    ) {
      return;
    }

    const rowCount = Math.min(listEl.children?.length || 0, prevSnapshots.length);
    const pendingAnims = [];
    let needsSuppressTransitions = hadInterruptedAnims;

    for (let i = 0; i < rowCount; i += 1) {
      const snap = prevSnapshots[i];
      const fromTotal = Math.min(100, Math.max(0, Number(snap?.totalPct) || 0));
      const track = findVisibleRowTrack(listEl.children[i]);
      if (!track) continue;
      const segs = track.querySelectorAll('.progress-seg');
      if (!segs || segs.length === 0) continue;

      let toTotal = 0;
      const targets = [];
      for (let j = 0; j < segs.length; j += 1) {
        const toPct = parseSegWidthPct(segs[j]);
        targets.push(toPct);
        toTotal += toPct;
      }

      const sameTrack = Boolean(snap?.track && snap.track === track && snap.segPcts);
      if (sameTrack) {
        const fromPcts = new Array(segs.length).fill(0);
        const matchedFlags = new Array(segs.length).fill(false);
        let matchedCapturedSum = 0;
        let unmatchedTargetSum = 0;

        for (let j = 0; j < segs.length; j += 1) {
          if (snap.segPcts.has(segs[j])) {
            const cap = Math.min(100, Math.max(0, Number(snap.segPcts.get(segs[j])) || 0));
            fromPcts[j] = cap;
            matchedCapturedSum += cap;
            matchedFlags[j] = true;
          } else {
            unmatchedTargetSum += targets[j];
          }
        }

        const remainingFrom = Math.max(0, fromTotal - matchedCapturedSum);
        if (remainingFrom > 0 && unmatchedTargetSum > 0) {
          for (let j = 0; j < segs.length; j += 1) {
            if (!matchedFlags[j] && targets[j] > 0) {
              fromPcts[j] = remainingFrom * (targets[j] / unmatchedTargetSum);
            }
          }
        }

        let fromSum = 0;
        for (let j = 0; j < fromPcts.length; j += 1) fromSum += fromPcts[j];
        if (fromSum > 100) {
          const norm = 100 / fromSum;
          for (let j = 0; j < fromPcts.length; j += 1) fromPcts[j] *= norm;
        }

        for (let j = 0; j < segs.length; j += 1) {
          const fromPct = fromPcts[j];
          const toPct = targets[j];
          if (Math.abs(fromPct - toPct) >= 0.2) {
            pendingAnims.push({ segEl: segs[j], fromPct, toPct });
          } else if (hadInterruptedAnims) {
            needsSuppressTransitions = true;
          }
        }
        continue;
      }

      needsSuppressTransitions = true;
      if (Math.abs(fromTotal - toTotal) < 0.2) continue;
      if (toTotal > 0) {
        const scale = fromTotal / toTotal;
        const fromPcts = targets.map((toPct) =>
          toPct > 0 ? Math.min(100, Math.max(0, toPct * scale)) : 0
        );
        let fromSum = 0;
        for (let j = 0; j < fromPcts.length; j += 1) fromSum += fromPcts[j];
        if (fromSum > 100) {
          const norm = 100 / fromSum;
          for (let j = 0; j < fromPcts.length; j += 1) fromPcts[j] *= norm;
        }
        for (let j = 0; j < segs.length; j += 1) {
          const toPct = targets[j];
          if (toPct <= 0) continue;
          const fromPct = fromPcts[j];
          pendingAnims.push({ segEl: segs[j], fromPct, toPct });
        }
      } else if (
        fromTotal > 0 &&
        segs.length === 1 &&
        !segs[0].classList?.contains?.('seg-input')
      ) {
        pendingAnims.push({ segEl: segs[0], fromPct: fromTotal, toPct: 0 });
      }
    }

    const hasWaapi =
      typeof listEl.animate === 'function' ||
      (pendingAnims.length > 0 && typeof pendingAnims[0].segEl?.animate === 'function');
    if (hasWaapi && (needsSuppressTransitions || pendingAnims.length > 0)) {
      suppressListWidthTransitions(listEl);
    }
    if (hasWaapi && pendingAnims.length > 0) {
      for (let i = 0; i < pendingAnims.length; i += 1) {
        const { segEl, fromPct, toPct } = pendingAnims[i];
        runSegmentMorphAnim(segEl, fromPct, toPct);
      }
    }
  }

  function getRankingTabLabel(tabKey, modelsCount, convsCount, workspacesCount) {
    if (tabKey === 'workspaces') {
      return workspacesCount > 0
        ? t('cons.rankTabWorkspacesCount', { count: workspacesCount })
        : t('settings.str.consRankTabWorkspaces');
    }
    if (tabKey === 'sessions') {
      return convsCount > 0
        ? t('cons.rankTabSessionsCount', { count: convsCount })
        : t('cons.rankTabSessions');
    }
    return modelsCount > 0
      ? t('cons.rankTabModelsCount', { count: modelsCount })
      : t('cons.topModels');
  }

  function getRankingTabOptions(
    modelsCount = lastModelsCount,
    convsCount = lastConvsCount,
    workspacesCount = lastWorkspacesCount,
    allowedTabs = currentVisibleTabs
  ) {
    const tabs = Array.isArray(allowedTabs) && allowedTabs.length > 0 ? allowedTabs : ['models', 'workspaces', 'sessions'];
    const opts = [];
    for (const tabKey of tabs) {
      if (tabKey === 'workspaces' && !previewEditable && workspacesCount <= 0) continue;
      opts.push({
        value: tabKey,
        label: getRankingTabLabel(tabKey, modelsCount, convsCount, workspacesCount),
      });
    }
    if (opts.length === 0) {
      opts.push({
        value: 'models',
        label: getRankingTabLabel('models', modelsCount, convsCount, workspacesCount),
      });
    }
    return opts;
  }

  function getModelsSortOptions() {
    return [
      { value: 'tokens', label: t('cons.modelsSortTokens') },
      { value: 'cost', label: t('cons.modelsSortCost') },
      { value: 'speed', label: t('cons.modelsSortSpeed') },
      { value: 'calls', label: t('cons.modelsSortCalls') },
    ];
  }

  function getTopConvsSortOptions() {
    return [
      { value: 'cost', label: t('cons.topConvsSortCost') },
      { value: 'tokens', label: t('cons.topConvsSortTokens') },
    ];
  }

  const rankingTabSwitch = SegmentedControl({
    ariaLabel: t('cons.rankTabAria'),
    modelValue: activeRankingTab,
    options: getRankingTabOptions(0, 0, 0),
    onUpdateModelValue: (nextTab) => {
      if (nextTab !== 'models' && nextTab !== 'sessions' && nextTab !== 'workspaces') return;
      activeRankingTab = nextTab;
      rankingTabSwitch.setValue(nextTab);
      onChange();
    },
    onClickActive:
      previewEditable && typeof onClickSubElement === 'function'
        ? (_val, btnEl) => onClickSubElement('tabs', btnEl || rankingTabSwitch.el, {})
        : null,
  });

  const modelsSortSwitch = SegmentedControl({
    ariaLabel: t('cons.modelsSortAria'),
    modelValue: modelsSortBy,
    options: getModelsSortOptions(),
    onUpdateModelValue: (nextSort) => {
      if (!['tokens', 'cost', 'speed', 'calls'].includes(nextSort)) return;
      modelsSortBy = nextSort;
      modelsSortSwitch.setValue(nextSort);
      onChange();
    },
    onClickActive:
      previewEditable && typeof onClickSubElement === 'function'
        ? (_val, btnEl) => onClickSubElement('sortBar', btnEl || rankingSortWrap, {})
        : null,
  });

  const topConvsSortSwitch = SegmentedControl({
    ariaLabel: t('cons.topConvsSortAria'),
    modelValue: topConvsSortBy,
    options: getTopConvsSortOptions(),
    onUpdateModelValue: (nextSort) => {
      if (nextSort !== 'cost' && nextSort !== 'tokens') return;
      topConvsSortBy = nextSort;
      topConvsSortSwitch.setValue(nextSort);
      onChange();
    },
    onClickActive:
      previewEditable && typeof onClickSubElement === 'function'
        ? (_val, btnEl) => onClickSubElement('sortBar', btnEl || rankingSortWrap, {})
        : null,
  });
  patchAttr(topConvsSortSwitch.el, 'hidden', true);

  const singleTabTitleEl = h('span', { className: 'panel-title', hidden: true });
  const rankingSortWrap = h('div', { className: 'cons-ranking-sort-wrap' }, [
    modelsSortSwitch.el,
    topConvsSortSwitch.el,
  ]);
  const rankingHeaderEl = h('div', { className: 'panel-header cons-ranking-head' }, [
    rankingTabSwitch.el,
    singleTabTitleEl,
    rankingSortWrap,
  ]);
  const modelsListEl = h('div', { className: 'cons-item-list' });
  const modelsMoreLabelEl = h('span');
  const modelsMoreIconEl = createSvgIcon('chevron-down', { size: 12 });
  const modelsMoreBtnEl = h(
    'button',
    {
      type: 'button',
      className: 'cons-more-btn',
      hidden: true,
      'aria-expanded': 'false',
      onClick: () => {
        modelsShowAll = !modelsShowAll;
        onChange();
      },
    },
    [modelsMoreLabelEl, modelsMoreIconEl]
  );
  const topConvsListEl = h('div', { className: 'cons-item-list', hidden: true });
  const workspacesListEl = h('div', { className: 'cons-item-list', hidden: true });
  const topConvsEmptyEl = h('div', {
    className: 'cons-ranking-empty text-muted',
    hidden: true,
    text: t('cons.topConvsEmpty'),
  });
  const restoreBarEl = previewEditable
    ? h('div', { className: 'canvas-sub-restore-bar', hidden: true })
    : null;

  if (previewEditable && typeof onClickSubElement === 'function') {
    const bindPreviewSegmentedBar = (containerEl, subKey) => {
      if (!containerEl) return;
      containerEl.classList?.add?.('is-canvas-sub-editable');
      patchAttr(containerEl, 'data-sub-part', subKey);
      containerEl.addEventListener?.('pointerdown', (e) => {
        e?.stopPropagation?.();
      });
      containerEl.addEventListener?.('contextmenu', (e) => {
        e?.preventDefault?.();
        e?.stopPropagation?.();
        onClickSubElement(subKey, containerEl, {});
      });
    };
    bindPreviewSegmentedBar(rankingTabSwitch.el, 'tabs');
    bindCanvasSubEditable(singleTabTitleEl, 'tabs', {
      previewEditable: true,
      onClickSubElement,
    });
    bindPreviewSegmentedBar(rankingSortWrap, 'sortBar');
  }

  const rankingPanel = h('section', { className: 'panel cons-ranking-panel' }, [
    rankingHeaderEl,
    modelsListEl,
    modelsMoreBtnEl,
    topConvsListEl,
    workspacesListEl,
    topConvsEmptyEl,
    ...(restoreBarEl ? [restoreBarEl] : []),
  ]);


  function getSelection() {
    return { activeRankingTab, modelsSortBy, topConvsSortBy, modelsShowAll };
  }
  function render(model, { slice, activePoolFilter, totalTokens, costUsd, config = null }) {
    const cfg = config && typeof config === 'object' ? config : {};
    const showHeader = cfg.showHeader !== false;
    const showSortBar = cfg.showSortBar !== false;
    const visibleTabs =
      Array.isArray(cfg.visibleTabs) && cfg.visibleTabs.length > 0
        ? cfg.visibleTabs
        : ['models', 'workspaces', 'sessions'];
    currentVisibleTabs = visibleTabs;
    const cfgDefaultTab = visibleTabs.includes(cfg.defaultTab) ? cfg.defaultTab : visibleTabs[0];
    if (cfgDefaultTab !== lastAppliedDefaultTab) {
      lastAppliedDefaultTab = cfgDefaultTab;
      activeRankingTab = cfgDefaultTab;
    }
    const cfgDefaultModelsSort = ['tokens', 'cost', 'speed', 'calls'].includes(cfg.defaultModelsSort)
      ? cfg.defaultModelsSort
      : 'tokens';
    if (cfgDefaultModelsSort !== lastAppliedDefaultModelsSort) {
      lastAppliedDefaultModelsSort = cfgDefaultModelsSort;
      modelsSortBy = cfgDefaultModelsSort;
      modelsSortSwitch.setValue(modelsSortBy);
    }
    const cfgDefaultOtherSort = ['cost', 'tokens'].includes(cfg.defaultOtherSort)
      ? cfg.defaultOtherSort
      : 'cost';
    if (cfgDefaultOtherSort !== lastAppliedDefaultOtherSort) {
      lastAppliedDefaultOtherSort = cfgDefaultOtherSort;
      topConvsSortBy = cfgDefaultOtherSort;
      topConvsSortSwitch.setValue(topConvsSortBy);
    }
    const modelsLimit =
      Number.isInteger(Number(cfg.modelsLimit)) && Number(cfg.modelsLimit) >= 0
        ? Number(cfg.modelsLimit)
        : DEFAULT_VISIBLE_RANKING_MODELS;
    currentModelsLimit = modelsLimit;
    const rowConfig = {
      showSharePill: cfg.showSharePill !== false,
      showTotalTokens: cfg.showTotalTokens !== false,
      showCost: cfg.showCost !== false,
      showSegBar: cfg.showSegBar !== false,
      showTokenFoot: cfg.showTokenFoot !== false,
      showPerfFoot: cfg.showPerfFoot !== false,
    };
    const rowCfgSig = `${rowConfig.showSharePill ? 1 : 0}${rowConfig.showTotalTokens ? 1 : 0}${rowConfig.showCost ? 1 : 0}${rowConfig.showSegBar ? 1 : 0}${rowConfig.showTokenFoot ? 1 : 0}${rowConfig.showPerfFoot ? 1 : 0}`;
    const { models, modelsTotalTok, modelsTotalCost, modelsTotalCalls, modelsMaxAvgTps, modelsTotalsCtx, modelsCurrencySig, topConvsWithModels, topWorkspacesWithModels, localeSig, modelColorMap } = model;
    // 3. 同步统一排行卡片（分段切换「模型排行 | 项目排行 | 会话排行」及对应排序控制）
    const convsCount = topConvsWithModels.length;
    const workspacesCount = topWorkspacesWithModels.length;
    const tabOpts = getRankingTabOptions(
      models.length,
      convsCount,
      workspacesCount,
      visibleTabs
    );
    const allowedValues = tabOpts.map((o) => o.value);
    if (!allowedValues.includes(activeRankingTab)) {
      activeRankingTab = allowedValues[0] || 'models';
    }
    if (activeRankingTab === 'workspaces' && workspacesCount === 0 && !previewEditable) {
      activeRankingTab = allowedValues.find((v) => v !== 'workspaces') || 'models';
    }
    lastModelsCount = models.length;
    lastWorkspacesCount = workspacesCount;
    lastConvsCount = convsCount;
    patchAttr(rankingHeaderEl, 'hidden', !showHeader);
    rankingPanel.classList?.toggle?.('is-headerless', !showHeader);
    const isSingleTab = tabOpts.length <= 1;
    patchAttr(rankingTabSwitch.el, 'hidden', isSingleTab);
    patchAttr(singleTabTitleEl, 'hidden', !isSingleTab);
    if (isSingleTab) {
      patchText(singleTabTitleEl, tabOpts[0]?.label || t('cons.topModels'));
    } else {
      rankingTabSwitch.setProps({
        ariaLabel: t('cons.rankTabAria'),
        modelValue: activeRankingTab,
        options: tabOpts,
      });
    }
    const showSessionsTab = activeRankingTab === 'sessions';
    const showWorkspacesTab =
      activeRankingTab === 'workspaces' && (workspacesCount > 0 || previewEditable);
    const showModelsTab = !showSessionsTab && !showWorkspacesTab;

    const nextRangeSig = `${slice.range || ''}:${activePoolFilter || 'all'}:${slice.customStartMs || 0}:${slice.customEndMs || 0}`;
    const nextRankingKey = showWorkspacesTab
      ? 'workspaces'
      : showSessionsTab
        ? 'sessions'
        : 'models';
    const nextSortSig = showModelsTab ? `m:${modelsSortBy}` : `c:${topConvsSortBy}`;
    const rangeSwitched = hasCompletedInitialDraw && nextRangeSig !== lastAnimatedRangeSig;
    const tabSwitched =
      hasCompletedInitialDraw && !rangeSwitched && nextRankingKey !== lastAnimatedRankingKey;
    const sortSwitched =
      hasCompletedInitialDraw &&
      !rangeSwitched &&
      !tabSwitched &&
      nextSortSig !== lastAnimatedSortSig;
    const shouldMorphBars = rangeSwitched || tabSwitched || sortSwitched;
    let prevSnapshots = null;
    let hadInterruptedAnims = false;
    if (shouldMorphBars) {
      const prevActiveListEl =
        lastAnimatedRankingKey === 'workspaces'
          ? workspacesListEl
          : lastAnimatedRankingKey === 'sessions'
            ? topConvsListEl
            : modelsListEl;
      prevSnapshots = captureListBarSnapshots(prevActiveListEl);
      hadInterruptedAnims = cancelActiveBarAnims();
    }

    patchAttr(rankingSortWrap, 'hidden', !showSortBar);
    patchAttr(modelsSortSwitch.el, 'hidden', !showSortBar || !showModelsTab);
    patchAttr(
      topConvsSortSwitch.el,
      'hidden',
      !showSortBar ||
        showModelsTab ||
        (showSessionsTab && convsCount === 0) ||
        (showWorkspacesTab && workspacesCount === 0)
    );
    patchAttr(modelsListEl, 'hidden', !showModelsTab);
    if (modelsLimit === 0 || models.length <= modelsLimit) {
      modelsShowAll = false;
    }
    const visibleModels =
      modelsLimit === 0 || modelsShowAll ? models : models.slice(0, modelsLimit);
    const hiddenModelsCount = Math.max(0, models.length - visibleModels.length);
    const hasModelsOverflow = modelsLimit > 0 && showModelsTab && models.length > modelsLimit;
    patchAttr(modelsMoreBtnEl, 'hidden', !hasModelsOverflow);
    if (hasModelsOverflow) {
      patchAttr(modelsMoreBtnEl, 'aria-expanded', modelsShowAll ? 'true' : 'false');
      patchText(
        modelsMoreLabelEl,
        modelsShowAll
          ? t('bench.showLessModels')
          : t('bench.showMoreModels', { count: hiddenModelsCount })
      );
      patchSvgIcon(modelsMoreIconEl, modelsShowAll ? 'chevron-up' : 'chevron-down');
    }
    patchAttr(topConvsListEl, 'hidden', !showSessionsTab || convsCount === 0);
    patchAttr(workspacesListEl, 'hidden', !showWorkspacesTab);
    patchAttr(topConvsEmptyEl, 'hidden', !showSessionsTab || convsCount > 0);
    patchText(topConvsEmptyEl, t('cons.topConvsEmpty'));
    if (modelsLimit > 0 && lastModelsCount > modelsLimit) {
      const hiddenCount = modelsShowAll ? 0 : Math.max(0, lastModelsCount - modelsLimit);
      patchText(
        modelsMoreLabelEl,
        modelsShowAll
          ? t('bench.showLessModels')
          : t('bench.showMoreModels', { count: hiddenCount })
      );
    }

    const activeRankingEl = showWorkspacesTab
      ? workspacesListEl
      : showSessionsTab
        ? convsCount > 0
          ? topConvsListEl
          : topConvsEmptyEl
        : modelsListEl;

    if (showModelsTab) {
      patchKeyedList(modelsListEl, visibleModels, {
        keyFn: (m) => m.displayText || m.label || m.shortName,
        sigFn: (m) =>
          `${rowCfgSig}:${localeSig}:${modelsCurrencySig}:${modelsSortBy}:${m.displayText}:${m.displayTitle}:${m.totalTokens}:${m.inputTokens}:${m.cacheReadTokens}:${m.responseTokens}:${m.thinkingTokens}:${m.costUsd}:${m.unpricedCalls}:${m.calls}:${m.avgTokPerSec ?? ''}:${m.avgTtftSec ?? ''}:${m.cacheHitPct ?? ''}:${m.isSafetyMonitor ? 1 : 0}:${m.safetyBlockedMs || 0}:${m.estInputTokensUpper || 0}:${m.estOutputTokensUpper || 0}:${modelsTotalTok}:${modelsTotalCost.toFixed(4)}:${modelsTotalCalls}:${modelsMaxAvgTps}`,
        createRow: () =>
          createBreakdownItemRow(
            previewEditable ? { previewEditable: true, onClickSubElement } : null
          ),
        updateRow: (refs, m) => {
          updateBreakdownItemRow(
            refs,
            { ...m, label: m.displayText, title: m.displayTitle },
            modelsTotalsCtx,
            modelsSortBy,
            rowConfig
          );
        },
      });
    } else if (showSessionsTab) {
      const sortedTopConvs = [...topConvsWithModels].sort((a, b) =>
        topConvsSortBy === 'tokens'
          ? (b.totalTokens || 0) - (a.totalTokens || 0) || (b.costUsd || 0) - (a.costUsd || 0)
          : (b.costUsd || 0) - (a.costUsd || 0) || (b.totalTokens || 0) - (a.totalTokens || 0)
      );
      const topConvsBaseTokens =
        totalTokens > 0
          ? totalTokens
          : sortedTopConvs.reduce((s, c) => s + Number(c.totalTokens || 0), 0);
      const topConvsBaseCost =
        costUsd > 0
          ? costUsd
          : sortedTopConvs.reduce((s, c) => s + Math.max(0, Number(c.costUsd || 0)), 0);
      const topConvsBases = { tokens: topConvsBaseTokens, cost: topConvsBaseCost };
      patchKeyedList(topConvsListEl, sortedTopConvs, {
        keyFn: (c) => c.cascadeId,
        sigFn: (c) => {
          const modelsSig = c.mergedModels
            .map((m) => {
              const seed = getCanonicalModelColorSeed(m);
              return `${m.displayText}:${m.totalTokens}:${m.inputTokens || 0}:${m.cacheReadTokens || 0}:${m.thinkingTokens || 0}:${m.responseTokens || 0}:${m.calls}:${modelColorMap.get(seed) || ''}`;
            })
            .join('|');
          return `${rowCfgSig}:${localeSig}:${topConvsSortBy}:${c.cascadeId}:${c.title}:${c.totalTokens}:${c.inputTokens || 0}:${c.cacheReadTokens || 0}:${c.thinkingTokens || 0}:${c.responseTokens || 0}:${c.costUsd}:${c.unpricedCalls}:${c.calls}:${c.cacheHitPct}:${c.sourceName}:${c.canJump ? 1 : 0}:${topConvsBaseTokens}:${topConvsBaseCost.toFixed(4)}:${modelsSig}`;
        },
        createRow: createTopConversationRow,
        updateRow: (refs, c) =>
          updateTopConversationRow(refs, c, topConvsBases, modelColorMap, topConvsSortBy, rowConfig),
      });
    } else if (showWorkspacesTab) {
      const sortedTopWorkspaces = [...topWorkspacesWithModels].sort((a, b) =>
        topConvsSortBy === 'tokens'
          ? (b.totalTokens || 0) - (a.totalTokens || 0) || (b.costUsd || 0) - (a.costUsd || 0)
          : (b.costUsd || 0) - (a.costUsd || 0) || (b.totalTokens || 0) - (a.totalTokens || 0)
      );
      const topWsBaseTokens =
        totalTokens > 0
          ? totalTokens
          : sortedTopWorkspaces.reduce((s, w) => s + Number(w.totalTokens || 0), 0);
      const topWsBaseCost =
        costUsd > 0
          ? costUsd
          : sortedTopWorkspaces.reduce((s, w) => s + Math.max(0, Number(w.costUsd || 0)), 0);
      const topWsBases = { tokens: topWsBaseTokens, cost: topWsBaseCost };
      patchKeyedList(workspacesListEl, sortedTopWorkspaces, {
        keyFn: (w) => w.workspaceKey,
        sigFn: (w) => {
          const modelsSig = w.mergedModels
            .map((m) => {
              const seed = getCanonicalModelColorSeed(m);
              return `${m.displayText}:${m.totalTokens}:${m.inputTokens || 0}:${m.cacheReadTokens || 0}:${m.thinkingTokens || 0}:${m.responseTokens || 0}:${m.calls}:${modelColorMap.get(seed) || ''}`;
            })
            .join('|');
          return `${rowCfgSig}:${localeSig}:${topConvsSortBy}:${w.workspaceKey}:${w.label}:${w.sessionCount}:${w.totalTokens}:${w.inputTokens || 0}:${w.cacheReadTokens || 0}:${w.thinkingTokens || 0}:${w.responseTokens || 0}:${w.costUsd}:${w.unpricedCalls}:${w.calls}:${w.cacheHitPct}:${w.latestCascadeId}:${w.canJump ? 1 : 0}:${topWsBaseTokens}:${topWsBaseCost.toFixed(4)}:${modelsSig}`;
        },
        createRow: createTopConversationRow,
        updateRow: (refs, w) =>
          updateTopConversationRow(refs, w, topWsBases, modelColorMap, topConvsSortBy, rowConfig),
      });
    }

    if (restoreBarEl) {
      const hiddenItems = [];
      if (!showHeader) hiddenItems.push({ key: 'showHeader', label: t('settings.str.subHeaderBar') });
      if (showHeader && !showSortBar) hiddenItems.push({ key: 'showSortBar', label: t('settings.str.consSortBar') });
      if (!visibleTabs.includes('models')) hiddenItems.push({ key: 'tab:models', label: t('cons.topModels'), extra: { tabKey: 'models' } });
      if (!visibleTabs.includes('workspaces')) hiddenItems.push({ key: 'tab:workspaces', label: t('settings.str.consRankTabWorkspaces'), extra: { tabKey: 'workspaces' } });
      if (!visibleTabs.includes('sessions')) hiddenItems.push({ key: 'tab:sessions', label: t('cons.rankTabSessions'), extra: { tabKey: 'sessions' } });
      if (!rowConfig.showSharePill) hiddenItems.push({ key: 'showSharePill', label: t('settings.str.consRowShare') });
      if (!rowConfig.showTotalTokens) hiddenItems.push({ key: 'showTotalTokens', label: t('settings.str.consRowTokens') });
      if (!rowConfig.showCost) hiddenItems.push({ key: 'showCost', label: t('settings.str.consRowCost') });
      if (!rowConfig.showSegBar) hiddenItems.push({ key: 'showSegBar', label: t('settings.str.consSegBar') });
      if (!rowConfig.showTokenFoot) hiddenItems.push({ key: 'showTokenFoot', label: t('settings.str.consRowTokenFoot') });
      if (!rowConfig.showPerfFoot) hiddenItems.push({ key: 'showPerfFoot', label: t('settings.str.consRowPerfFoot') });
      syncCanvasSubRestoreBar(restoreBarEl, hiddenItems, onRestoreSubElement);
    }

    if (shouldMorphBars && prevSnapshots && prevSnapshots.length > 0) {
      animateListBarMorph(activeRankingEl, prevSnapshots, hadInterruptedAnims);
    }
    if (!hasCompletedInitialDraw) {
      hasCompletedInitialDraw = true;
      onInitialDraw();
    }
    lastAnimatedRangeSig = nextRangeSig;
    lastAnimatedRankingKey = nextRankingKey;
    lastAnimatedSortSig = nextSortSig;

    }
  function refreshLocale() {
    rankingTabSwitch.setProps({
      ariaLabel: t('cons.rankTabAria'),
      modelValue: activeRankingTab,
      options: getRankingTabOptions(),
    });
    modelsSortSwitch.setProps({
      ariaLabel: t('cons.modelsSortAria'),
      options: getModelsSortOptions(),
    });
    topConvsSortSwitch.setProps({
      ariaLabel: t('cons.topConvsSortAria'),
      options: getTopConvsSortOptions(),
    });
    patchText(topConvsEmptyEl, t('cons.topConvsEmpty'));
    if (currentModelsLimit > 0 && lastModelsCount > currentModelsLimit) {
      const hiddenCount = modelsShowAll
        ? 0
        : Math.max(0, lastModelsCount - currentModelsLimit);
      patchText(
        modelsMoreLabelEl,
        modelsShowAll
          ? t('bench.showLessModels')
          : t('bench.showMoreModels', { count: hiddenCount })
      );
    }
  }
  function destroy() {
    cancelActiveBarAnims();
    rankingTabSwitch.destroy();
    modelsSortSwitch.destroy();
    topConvsSortSwitch.destroy();
  }
  return { el: rankingPanel, render, getSelection, refreshLocale, destroy };
}
