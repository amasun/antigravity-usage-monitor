/**
 * @fileoverview Top Long-Pill Navigation Bar (顶部唯一长药丸功能分割栏).
 * Splits the application into focused single-viewport views and animates
 * the active glider using GPU-accelerated translate3d.
 */

import { defineComponent } from '../../core/component.js';
import { h, patchAttr, patchClasses, patchStyleVar, patchText } from '../../core/domPatch.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';

export const TopLongPillNav = defineComponent({
  name: 'TopLongPillNav',
  setup({ getProps, emit, onCleanup }) {
    const glider = h('div', { className: 'pill-glider', 'aria-hidden': 'true' });
    const navEl = h(
      'nav',
      {
        className: 'long-pill-nav',
        role: 'tablist',
        'aria-label': t('nav.ariaMain'),
      },
      [glider]
    );

    const tabButtons = new Map();
    const parseCssPx = (raw) => {
      const n = Number.parseFloat(raw);
      return Number.isFinite(n) ? n : 0;
    };

    function syncBadgeFit() {
      const getStyle =
        typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
          ? (el) => window.getComputedStyle(el)
          : null;

      for (const entry of tabButtons.values()) {
        const { btn, iconEl, labelEl, badgeEl } = entry;
        if (!entry.hasBadge) {
          entry.minBadgeBtnWidth = 0;
          entry.compactBadgeLen = 0;
          entry.fitSig = '';
          entry.fitBadgeText = '';
          patchClasses(btn, { 'is-badge-compact': false });
          continue;
        }
        const btnW = Number(btn.clientWidth || 0);
        if (!(btnW > 0)) continue;

        const btnH = Math.round(Number(btn.offsetHeight || 0));
        const btnStyle = getStyle ? getStyle(btn) : null;
        const iconStyle = iconEl && getStyle ? getStyle(iconEl) : null;
        const labelStyle = getStyle ? getStyle(labelEl) : null;
        const fontSize = btnStyle?.fontSize || '';
        const fontWeight = btnStyle?.fontWeight || '';
        const padLeft = btnStyle?.paddingLeft || '';
        const padRight = btnStyle?.paddingRight || '';
        const gapStr = btnStyle?.columnGap || btnStyle?.gap || '';
        const iconDisp = iconStyle?.display || '';
        const iconStyleW = iconStyle?.width || '';
        const labelDisp = labelStyle?.display || '';
        const layoutSig = `${entry.labelText}\0${entry.isActive ? 1 : 0}\0${btnH}\0${fontSize}\0${fontWeight}\0${padLeft}\0${padRight}\0${gapStr}\0${iconDisp}\0${iconStyleW}\0${labelDisp}`;
        const layoutChanged = entry.fitSig !== layoutSig;
        const isCompact = Boolean(btn.classList?.contains?.('is-badge-compact'));

        if (layoutChanged) {
          entry.fitSig = layoutSig;
          entry.fitBadgeText = entry.badgeText;
          entry.minBadgeBtnWidth = 0;
          entry.compactBadgeLen = 0;
          if (isCompact) {
            patchClasses(btn, { 'is-badge-compact': false });
          }
        } else if (isCompact) {
          const badgeChanged = entry.fitBadgeText !== entry.badgeText;
          const canStayCompact =
            entry.minBadgeBtnWidth > 0 &&
            btnW < entry.minBadgeBtnWidth &&
            (!badgeChanged ||
              (entry.compactBadgeLen > 0 && entry.badgeText.length >= entry.compactBadgeLen));
          if (canStayCompact) {
            entry.fitBadgeText = entry.badgeText;
            continue;
          }
          entry.fitBadgeText = entry.badgeText;
          entry.minBadgeBtnWidth = 0;
          entry.compactBadgeLen = 0;
          patchClasses(btn, { 'is-badge-compact': false });
        } else {
          entry.fitBadgeText = entry.badgeText;
        }

        const badgeStyle = getStyle ? getStyle(badgeEl) : null;
        if (badgeStyle?.display === 'none') {
          entry.minBadgeBtnWidth = 0;
          entry.compactBadgeLen = 0;
          continue;
        }

        const badgeScrollW = Number(badgeEl.scrollWidth || 0);
        const badgeClientW = Number(badgeEl.clientWidth || 0);
        if (!(badgeScrollW > 0 || badgeClientW > 0)) {
          entry.minBadgeBtnWidth = 0;
          entry.compactBadgeLen = 0;
          continue;
        }

        const labelScrollW = Number(labelEl.scrollWidth || 0);
        const labelClientW = Number(labelEl.clientWidth || 0);
        const labelDeficit = Math.max(0, labelScrollW - labelClientW);
        const badgeDeficit = Math.max(0, badgeScrollW - badgeClientW);
        const btnDeficit = Math.max(0, Number(btn.scrollWidth || 0) - btnW);
        const rawDeficit = Math.max(labelDeficit + badgeDeficit, btnDeficit);
        const maxSingleDeficit = Math.max(labelDeficit, badgeDeficit, btnDeficit);

        const padL = parseCssPx(padLeft);
        const padR = parseCssPx(padRight);
        const hasStyleBox = padL + padR > 0;
        let effectiveDeficit = rawDeficit;
        let isTight = true;
        if (hasStyleBox) {
          const gapPx = parseCssPx(gapStr);
          const badgeMarginL = parseCssPx(badgeStyle?.marginLeft);
          const badgeMarginR = parseCssPx(badgeStyle?.marginRight);
          const iconW =
            iconEl && iconDisp !== 'none'
              ? parseCssPx(iconStyleW) ||
                Number(iconEl.offsetWidth || 0) ||
                Number(iconEl.getBoundingClientRect?.()?.width || 0)
              : 0;
          const labelNaturalW = Math.max(labelScrollW, labelClientW);
          const badgeNaturalW = Math.max(badgeScrollW, badgeClientW);
          const visibleItems =
            (iconW > 0 ? 1 : 0) + (labelNaturalW > 0 ? 1 : 0) + (badgeNaturalW > 0 ? 1 : 0);
          const naturalTotalW =
            padL +
            padR +
            iconW +
            labelNaturalW +
            badgeNaturalW +
            Math.max(0, visibleItems - 1) * gapPx +
            badgeMarginL +
            badgeMarginR;
          const naturalDeficit = Math.max(0, naturalTotalW - btnW);
          isTight = naturalDeficit >= 2 || btnDeficit >= 2;
          effectiveDeficit = Math.max(naturalDeficit, btnDeficit);
        }

        if (isTight && effectiveDeficit >= 2 && (hasStyleBox || maxSingleDeficit >= 2)) {
          entry.minBadgeBtnWidth = btnW + Math.max(effectiveDeficit, rawDeficit) + 2;
          entry.compactBadgeLen = entry.badgeText.length;
          patchClasses(btn, { 'is-badge-compact': true });
        } else {
          entry.minBadgeBtnWidth = 0;
          entry.compactBadgeLen = 0;
        }
      }
    }

    function selectValue(nextVal) {
      const current = getProps().modelValue;
      if (nextVal !== current) {
        emit('update:modelValue', nextVal);
      }
    }

    function syncTabs() {
      const { items = [], modelValue } = getProps();
      patchAttr(navEl, 'aria-label', t('nav.ariaMain'));
      patchStyleVar(navEl, '--pill-count', Math.max(1, items.length));

      const validValues = new Set(items.map((it) => it.value));
      for (const [val, entry] of tabButtons.entries()) {
        if (!validValues.has(val)) {
          if (entry.btn?.parentNode === navEl) {
            navEl.removeChild(entry.btn);
          }
          tabButtons.delete(val);
        }
      }

      let activeIdx = 0;
      items.forEach((item, index) => {
        if (item.value === modelValue) {
          activeIdx = index;
        }
        let entry = tabButtons.get(item.value);
        if (!entry) {
          const iconEl = item.icon ? createSvgIcon(item.icon, { size: 14 }) : null;
          const labelEl = h('span', { className: 'pill-tab-label', text: item.label });
          const badgeEl = h('span', { className: 'pill-tab-badge', hidden: true });
          const btn = h(
            'button',
            {
              type: 'button',
              role: 'tab',
              className: 'pill-tab',
              dataset: { pillValue: item.value },
              onClick: () => selectValue(item.value),
              onKeydown: (e) => {
                if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                  e.preventDefault();
                  const curItems = getProps().items || [];
                  if (!curItems.length) return;
                  const curIndex = Math.max(
                    0,
                    curItems.findIndex((it) => it.value === item.value)
                  );
                  const delta = e.key === 'ArrowRight' ? 1 : -1;
                  const nextIndex = (curIndex + delta + curItems.length) % curItems.length;
                  const target = curItems[nextIndex];
                  if (target) {
                    selectValue(target.value);
                    tabButtons.get(target.value)?.btn?.focus();
                  }
                }
              },
            },
            [iconEl, labelEl, badgeEl]
          );
          entry = {
            btn,
            iconEl,
            labelEl,
            badgeEl,
            hasBadge: false,
            isActive: false,
            labelText: '',
            badgeText: '',
            fitSig: '',
            fitBadgeText: '',
            compactBadgeLen: 0,
            minBadgeBtnWidth: 0,
          };
          tabButtons.set(item.value, entry);
          navEl.appendChild(btn);
        }

        patchText(entry.labelEl, item.label);
        const hasBadge = item.badge !== undefined && item.badge !== null && item.badge !== '';
        const badgeText = hasBadge ? `(${item.badge})` : '';
        entry.hasBadge = hasBadge;
        entry.labelText = String(item.label ?? '');
        entry.badgeText = badgeText;
        if (hasBadge) {
          patchAttr(entry.badgeEl, 'hidden', false);
          patchText(entry.badgeEl, badgeText);
        } else {
          patchAttr(entry.badgeEl, 'hidden', true);
        }
        patchAttr(entry.btn, 'title', hasBadge ? `${item.label} (${item.badge})` : item.label);

        const isActive = item.value === modelValue;
        entry.isActive = isActive;
        patchClasses(entry.btn, { 'is-active': isActive });
        patchAttr(entry.btn, 'aria-selected', isActive ? 'true' : 'false');
        patchAttr(entry.btn, 'tabindex', isActive ? '0' : '-1');
      });

      items.forEach((item, index) => {
        const target = tabButtons.get(item.value).btn;
        const current = navEl.children[index + 1] || null;
        if (current !== target) navEl.insertBefore(target, current);
      });
      patchStyleVar(navEl, '--active-index', activeIdx);
      syncBadgeFit();
    }

    let resizeRafId = 0;
    function scheduleBadgeFit() {
      const rafFn =
        typeof requestAnimationFrame === 'function'
          ? requestAnimationFrame
          : typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
            ? (cb) => window.requestAnimationFrame(cb)
            : null;
      if (!rafFn) {
        syncBadgeFit();
        return;
      }
      if (resizeRafId) return;
      resizeRafId = rafFn(() => {
        resizeRafId = 0;
        syncBadgeFit();
      });
    }

    let resizeObs = null;
    if (typeof ResizeObserver === 'function') {
      resizeObs = new ResizeObserver(() => {
        scheduleBadgeFit();
      });
      resizeObs.observe(navEl);
    }

    onCleanup(() => {
      if (resizeRafId) {
        if (typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(resizeRafId);
        } else if (
          typeof window !== 'undefined' &&
          typeof window.cancelAnimationFrame === 'function'
        ) {
          window.cancelAnimationFrame(resizeRafId);
        }
        resizeRafId = 0;
      }
      if (resizeObs) {
        resizeObs.disconnect();
        resizeObs = null;
      }
    });

    syncTabs();

    return {
      el: navEl,
      refs: { glider, tabButtons, syncBadgeFit },
      onPropsChange: syncTabs,
    };
  },
});
