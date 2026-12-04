/**
 * @fileoverview Fork-isolated 2-column other-accounts quota snapshot grid widget.
 */

import { h, patchAttr, patchKeyedList, patchText } from '../../core/domPatch.js';
import { formatCountdown, formatPctNumber } from '../../core/formatters.js';
import { getEffectiveLocale, t } from '../../i18n/index.js';

function formatSnapshotAge(fetchedAtMs) {
  const ts = Number(fetchedAtMs || 0);
  if (!(ts > 0)) return t('quota.snapshotJustNow');
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60000));
  if (diffMin < 1) return t('quota.snapshotJustNow');
  if (diffMin < 60) return t('quota.snapshotMinsAgo', { m: diffMin });
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return t('quota.snapshotHoursAgo', { h: diffHours });
  return t('quota.snapshotDaysAgo', { d: Math.floor(diffHours / 24) });
}

function isClaudeQuotaPool(pool) {
  return /claude/i.test(`${pool?.family || ''} ${pool?.poolKey || ''} ${pool?.poolLabel || ''}`);
}

function resolveQuotaPctPair(usedRaw, remainingRaw) {
  const hasUsed = Number.isFinite(Number(usedRaw));
  const hasRem = Number.isFinite(Number(remainingRaw));
  if (!hasUsed && !hasRem) return null;
  const used = hasUsed
    ? Math.max(0, Math.min(100, Number(usedRaw)))
    : Math.max(0, Math.min(100, 100 - Number(remainingRaw)));
  const remaining = hasRem
    ? Math.max(0, Math.min(100, Number(remainingRaw)))
    : Math.max(0, Math.min(100, 100 - used));
  return { used, remaining };
}

function buildOtherAccountCards(snapshots, activeEmailLower, quotaDisplayMode, minuteTick) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) return [];
  const out = [];
  const seen = new Set([activeEmailLower].filter(Boolean));
  for (const snap of snapshots) {
    const email = String(snap?.email || '').trim();
    const lower = email.toLowerCase();
    if (!lower || seen.has(lower)) continue;
    seen.add(lower);
    const rawPools = Array.isArray(snap?.pools) ? snap.pools : [];
    const pools = [];
    for (const p of rawPools) {
      if (!p || isClaudeQuotaPool(p)) continue;
      const p5h = resolveQuotaPctPair(p.usedPct, p.remainingPct);
      const pWk = resolveQuotaPctPair(p.weeklyUsedPct, p.weeklyRemainingPct);
      if (!p5h && !pWk) continue;
      pools.push({
        poolKey: p.poolKey || p.family || p.poolLabel || 'Pool',
        poolLabel: p.poolLabel || p.poolKey || p.family || 'Pool',
        p5h,
        resetTime: p.resetTime || '',
        pWk,
        weeklyResetTime: p.weeklyResetTime || '',
      });
    }
    if (pools.length === 0) continue;
    out.push({
      key: lower,
      email,
      fetchedAtMs: Number(snap?.fetchedAtMs || 0),
      pools,
      quotaDisplayMode,
      minuteTick,
    });
  }
  return out;
}

function otherAccountCardSig(item) {
  const poolSig = item.pools
    .map(
      (p) =>
        `${p.poolKey}:${p.poolLabel}:${p.p5h?.used ?? ''}:${p.p5h?.remaining ?? ''}:${p.resetTime}:${p.pWk?.used ?? ''}:${p.pWk?.remaining ?? ''}:${p.weeklyResetTime}`
    )
    .join('|');
  return `${getEffectiveLocale()}:${item.email}:${item.fetchedAtMs}:${item.quotaDisplayMode}:${item.minuteTick}:${poolSig}`;
}

function createOtherMetricBlock(labelText, pctPair, resetIso, quotaDisplayMode) {
  const isRem = quotaDisplayMode === 'remaining';
  const displayPct = isRem ? pctPair.remaining : pctPair.used;
  const toneClass =
    pctPair.used >= 90 ? 'is-danger' : pctPair.used >= 75 ? 'is-warn' : 'is-ok';
  const resetText = resetIso ? formatCountdown(resetIso) : '';
  const pctWidth = Math.max(0, Math.min(100, displayPct));
  const barFillEl = h('div', {
    className: `quota-other-bar-fill ${toneClass}`,
  });
  barFillEl.style.width = `${pctWidth}%`;
  return h('div', { className: 'quota-other-metric' }, [
    h('div', { className: 'quota-other-metric-row' }, [
      h('span', { className: 'quota-other-metric-label', text: labelText }),
      h('span', { className: 'quota-other-metric-val', text: `${formatPctNumber(displayPct)}%` }),
      ...(resetText ? [h('span', { className: 'quota-other-reset', text: resetText })] : []),
    ]),
    h('div', { className: 'quota-other-bar' }, [barFillEl]),
  ]);
}

function createOtherAccountCard(item) {
  const emailEl = h('span', { className: 'quota-other-email', text: item.email, title: item.email });
  const ageEl = h('span', { className: 'quota-other-age' });
  const poolsEl = h('div', { className: 'quota-other-pools' });
  const rootEl = h('div', { className: 'quota-other-account-card' }, [
    h('div', { className: 'quota-other-card-head' }, [emailEl, ageEl]),
    poolsEl,
  ]);
  const refs = { emailEl, ageEl, poolsEl };
  syncOtherAccountCard(refs, item);
  return { el: rootEl, refs };
}

function syncOtherAccountCard(refs, item) {
  patchText(refs.emailEl, item.email);
  patchAttr(refs.emailEl, 'title', item.email);
  patchText(refs.ageEl, formatSnapshotAge(item.fetchedAtMs));
  const poolsEl = refs.poolsEl;
  while (poolsEl.firstChild) {
    poolsEl.removeChild(poolsEl.firstChild);
  }
  const weeklyLabel = t('quota.otherWeeklyShort');
  for (const pool of item.pools) {
    const children = [h('div', { className: 'quota-other-pool-name', text: pool.poolLabel })];
    if (pool.p5h) {
      children.push(createOtherMetricBlock('5h', pool.p5h, pool.resetTime, item.quotaDisplayMode));
    }
    if (pool.pWk) {
      children.push(
        createOtherMetricBlock(weeklyLabel, pool.pWk, pool.weeklyResetTime, item.quotaDisplayMode)
      );
    }
    poolsEl.appendChild(h('div', { className: 'quota-other-pool-item' }, children));
  }
}

export function createOtherAccountsGrid() {
  const titleEl = h('div', {
    className: 'quota-other-accounts-title',
    text: t('quota.otherAccountsTitle'),
  });
  const gridEl = h('div', { className: 'quota-other-accounts-grid' });
  const sectionEl = h('div', { className: 'quota-other-accounts-section', hidden: true }, [
    titleEl,
    gridEl,
  ]);

  function hide() {
    patchAttr(sectionEl, 'hidden', true);
  }

  function update({ accountSnapshots, activeEmailLower, quotaDisplayMode, minuteTick } = {}) {
    patchText(titleEl, t('quota.otherAccountsTitle'));
    const otherCards = buildOtherAccountCards(
      accountSnapshots,
      activeEmailLower,
      quotaDisplayMode,
      minuteTick
    );
    patchAttr(sectionEl, 'hidden', otherCards.length === 0);
    patchKeyedList(gridEl, otherCards, {
      keyFn: (item) => item.key,
      sigFn: otherAccountCardSig,
      createRow: createOtherAccountCard,
      updateRow: syncOtherAccountCard,
    });
  }

  return {
    sectionEl,
    gridEl,
    hide,
    update,
  };
}
