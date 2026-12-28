/**
 * @fileoverview Bespoke CustomSelect dropdown component replacing native <select> / <option>.
 * Supports both single-select and multi-select (`multiple: true`) modes, with incremental
 * option patching while open without losing focus or closing the menu.
 */

import { defineComponent } from '../../core/component.js';
import {
  h,
  isEventInside,
  patchAttr,
  patchClasses,
  patchKeyedList,
  patchText,
} from '../../core/domPatch.js';
import { positionAnchoredPopup } from '../../core/geometry.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon, patchSvgIcon } from '../../icons/SvgIcon.js';
import { CustomScrollbar } from './CustomScrollbar.js';
import { createSearchInput } from './SearchInput.js';

function normalizeMultiSelection(rawValue, options = [], allValue = '') {
  const arr = Array.isArray(rawValue)
    ? rawValue
    : rawValue !== undefined && rawValue !== null && rawValue !== ''
      ? [rawValue]
      : [];
  const clean = [];
  const seen = new Set();
  for (const item of arr) {
    const str = String(item ?? '');
    if (!str || seen.has(str)) continue;
    seen.add(str);
    clean.push(str);
  }
  if (allValue && (clean.length === 0 || clean.includes(allValue))) {
    return [allValue];
  }
  if (options.length > 0) {
    const validSet = new Set(options.map((o) => String(o.value)));
    const filtered = clean.filter((v) => validSet.has(v));
    if (filtered.length > 0) return filtered;
    return allValue ? [allValue] : [];
  }
  return clean;
}

function sameStringArray(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function filterSelectOptionsByQuery(options = [], rawQuery = '') {
  const q = String(rawQuery || '').trim().toLowerCase();
  if (!q) return options;
  const terms = q.split(/\s+/).filter(Boolean);
  if (terms.length === 0) return options;
  const out = [];
  for (let i = 0; i < options.length; i++) {
    const opt = options[i];
    if (!opt) continue;
    const haystack =
      `${opt.label || ''} ${opt.subLabel || ''} ${opt.meta || ''} ${opt.searchText || ''} ${opt.title || ''} ${opt.value || ''}`.toLowerCase();
    let matched = true;
    for (let k = 0; k < terms.length; k++) {
      if (!haystack.includes(terms[k])) {
        matched = false;
        break;
      }
    }
    if (matched) out.push(opt);
  }
  return out;
}

const VIRTUAL_SELECT_THRESHOLD = 60;
const VIRTUAL_SELECT_ROW_H = 30;
const VIRTUAL_SELECT_DIVIDER_EXTRA_H = 9;
const VIRTUAL_SELECT_OVERSCAN = 6;
const VIRTUAL_SELECT_DEFAULT_VIEW_H = 228;

export const CustomSelect = defineComponent({
  name: 'CustomSelect',
  setup({ getProps, setProps, emit, onCleanup }) {
    let isOpen = false;
    let focusedIndex = -1;
    let lastOpenMenuLayoutSig = '';
    let searchQuery = '';
    let virtualScrollRafId = 0;
    let virtualRenderedRange = null;
    let virtualTopSpacerEl = null;
    let virtualBottomSpacerEl = null;
    let virtualModeActive = false;

    const initialIcon = getProps().icon;
    const leadIcon = createSvgIcon(initialIcon || 'bolt', { size: 13 });
    patchAttr(leadIcon, 'hidden', !initialIcon);
    const triggerLabel = h('span', { className: 'select-label' });
    const chevronIcon = createSvgIcon('chevron-down', { size: 13 });

    const triggerBtn = h(
      'button',
      {
        type: 'button',
        className: 'select-trigger',
        role: 'combobox',
        'aria-expanded': 'false',
        'aria-haspopup': 'listbox',
        onClick: (e) => {
          e.stopPropagation();
          toggleOpen(!isOpen);
        },
        onKeydown: handleKeydown,
      },
      [leadIcon, triggerLabel, chevronIcon]
    );

    const searchBox = createSearchInput({
      wrapClassName: 'select-search-wrap',
      iconClassName: 'select-search-icon',
      inputClassName: 'select-search-input',
      clearClassName: 'select-search-clear',
      placeholder: getProps().searchPlaceholder || t('select.searchPlaceholder'),
      clearAriaLabel: t('select.clearSearch'),
      hidden: true,
      stopClickPropagation: true,
      closeIconSize: 10,
      onInput: (val) => {
        searchQuery = val;
        focusedIndex = 0;
        renderMenuOptions();
      },
      onClear: () => {
        clearSearchQuery(true);
      },
      onKeydown: handleKeydown,
    });
    const searchWrap = searchBox.el;
    const searchInput = searchBox.inputEl;
    const searchClearBtn = searchBox.clearBtnEl;

    const optionsListEl = h('div', { className: 'select-options-list' });
    const optionsScrollbar = CustomScrollbar({
      contentEl: optionsListEl,
      className: 'select-options-scroll-host is-compact-scroll',
    });
    const emptyHintEl = h('div', {
      className: 'select-empty text-muted',
      hidden: true,
      text: t('select.noMatches'),
    });

    const menuEl = h(
      'div',
      {
        className: 'select-menu',
        role: 'listbox',
        hidden: true,
      },
      [searchWrap, optionsScrollbar.el, emptyHintEl]
    );

    const initialClass = [
      'custom-select',
      getProps().multiple ? 'is-multi' : '',
      getProps().className,
    ]
      .filter(Boolean)
      .join(' ');
    const rootEl = h('div', { className: initialClass }, [triggerBtn, menuEl]);

    function isSearchActiveForOptions(options) {
      const { searchable = false, searchThreshold = 6 } = getProps();
      return Boolean(searchable) && options.length >= Math.max(1, Number(searchThreshold) || 6);
    }

    function getVisibleOptions() {
      const opts = getProps().options || [];
      if (!isSearchActiveForOptions(opts) || !searchQuery.trim()) return opts;
      return filterSelectOptionsByQuery(opts, searchQuery);
    }

    function clearSearchQuery(refocus = false) {
      if (!searchQuery && !searchInput.value) return;
      searchQuery = '';
      searchInput.value = '';
      focusedIndex = 0;
      renderMenuOptions();
      if (refocus && typeof searchInput.focus === 'function') {
        searchInput.focus();
      }
    }

    function getSelectedSet() {
      const { multiple, modelValue, options = [], allValue = '' } = getProps();
      if (!multiple) {
        return new Set(modelValue !== undefined && modelValue !== null ? [modelValue] : []);
      }
      return new Set(normalizeMultiSelection(modelValue, options, allValue));
    }

    function positionMenu() {
      if (!isOpen) return;
      positionAnchoredPopup(rootEl, triggerBtn, menuEl, {
        margin: 6,
        gap: 4,
        maxHeight: isSearchActiveForOptions(getProps().options || []) ? 268 : 220,
        minFlipSpace: 140,
      });
      optionsScrollbar.refresh({ sync: true });
      optionsScrollbar.refresh();
    }

    let boundReposition = false;
    function handleViewportChange(e) {
      if (!isOpen) return;
      if (e?.type === 'scroll' && (e.target === menuEl || e.target === optionsListEl)) return;
      positionMenu();
    }

    function setRepositionListeners(active) {
      if (active === boundReposition) return;
      boundReposition = active;
      if (typeof window !== 'undefined' && window.addEventListener) {
        if (active) {
          window.addEventListener('resize', handleViewportChange, { passive: true });
          window.addEventListener('scroll', handleViewportChange, true);
        } else {
          window.removeEventListener('resize', handleViewportChange);
          window.removeEventListener('scroll', handleViewportChange, true);
        }
      }
    }

    function isVirtualizeEnabled(visibleOpts) {
      return Boolean(getProps().virtualize) && visibleOpts.length > VIRTUAL_SELECT_THRESHOLD;
    }

    function getVirtualOptionTop(visibleOpts, idx) {
      let top = idx * VIRTUAL_SELECT_ROW_H;
      if (idx > 0 && visibleOpts[0]?.dividerAfter) {
        top += VIRTUAL_SELECT_DIVIDER_EXTRA_H;
      }
      return top;
    }

    function getVirtualTotalHeight(visibleOpts) {
      if (!visibleOpts.length) return 0;
      let total = visibleOpts.length * VIRTUAL_SELECT_ROW_H;
      if (visibleOpts[0]?.dividerAfter) {
        total += VIRTUAL_SELECT_DIVIDER_EXTRA_H;
      }
      return total;
    }

    function ensureVirtualSpacers() {
      if (!virtualTopSpacerEl) {
        virtualTopSpacerEl = h('div', { className: 'select-vspacer', 'aria-hidden': 'true' });
      }
      if (!virtualBottomSpacerEl) {
        virtualBottomSpacerEl = h('div', { className: 'select-vspacer', 'aria-hidden': 'true' });
      }
    }

    function removeVirtualSpacers() {
      if (virtualTopSpacerEl?.parentNode === optionsListEl) {
        optionsListEl.removeChild(virtualTopSpacerEl);
      }
      if (virtualBottomSpacerEl?.parentNode === optionsListEl) {
        optionsListEl.removeChild(virtualBottomSpacerEl);
      }
      virtualModeActive = false;
      virtualRenderedRange = null;
    }

    function scrollFocusedOptionIntoView(visibleOpts) {
      if (focusedIndex < 0 || focusedIndex >= visibleOpts.length) return;
      if (isVirtualizeEnabled(visibleOpts)) {
        const viewH = Math.max(
          VIRTUAL_SELECT_ROW_H * 2,
          Number(optionsListEl.clientHeight || 0) || VIRTUAL_SELECT_DEFAULT_VIEW_H
        );
        const curTop = Math.max(0, Number(optionsListEl.scrollTop || 0));
        const optTop = getVirtualOptionTop(visibleOpts, focusedIndex);
        const optH =
          VIRTUAL_SELECT_ROW_H +
          (focusedIndex === 0 && visibleOpts[0]?.dividerAfter ? VIRTUAL_SELECT_DIVIDER_EXTRA_H : 0);
        const optBottom = optTop + optH;
        if (optTop < curTop) {
          optionsListEl.scrollTop = optTop;
        } else if (optBottom > curTop + viewH) {
          optionsListEl.scrollTop = Math.max(0, optBottom - viewH);
        }
        renderMenuOptions();
        return;
      }
      optionsListEl.children[focusedIndex]?.scrollIntoView?.({ block: 'nearest' });
    }

    function handleVirtualListScroll() {
      if (!isOpen || !virtualModeActive) return;
      if (virtualScrollRafId) return;
      const run = () => {
        virtualScrollRafId = 0;
        if (!isOpen || !virtualModeActive) return;
        renderMenuOptions({ fromScroll: true });
      };
      if (typeof requestAnimationFrame === 'function') {
        virtualScrollRafId = requestAnimationFrame(run);
      } else {
        run();
      }
    }

    if (typeof optionsListEl.addEventListener === 'function') {
      optionsListEl.addEventListener('scroll', handleVirtualListScroll, { passive: true });
    }

    function buildMenuLayoutSig(options = [], labelText = '') {
      const searchShown = isSearchActiveForOptions(options) ? 1 : 0;
      if (getProps().virtualize && options.length > VIRTUAL_SELECT_THRESHOLD) {
        return `v|${labelText}|${searchShown}|${searchQuery}|${options.length}|${options[0]?.value ?? ''}`;
      }
      let sig = `${labelText}|${searchShown}|${searchQuery}|${options.length}`;
      for (let i = 0; i < options.length; i++) {
        const o = options[i];
        sig += `|${o?.value ?? ''}:${o?.label ?? ''}:${o?.subLabel ?? ''}:${o?.meta ?? ''}`;
      }
      return sig;
    }

    function toggleOpen(nextOpen, { focusSearch = false } = {}) {
      isOpen = Boolean(nextOpen) && !getProps().disabled;
      if (isOpen) {
        searchQuery = '';
        searchInput.value = '';
        const opts = getProps().options || [];
        const selSet = getSelectedSet();
        focusedIndex = Math.max(
          0,
          opts.findIndex((o) => selSet.has(o.value))
        );
        if (isVirtualizeEnabled(opts)) {
          const targetTop = getVirtualOptionTop(opts, focusedIndex);
          const halfView = Math.floor(VIRTUAL_SELECT_DEFAULT_VIEW_H / 2);
          optionsListEl.scrollTop = Math.max(0, targetTop - halfView);
        }
        renderMenuOptions();
        lastOpenMenuLayoutSig = buildMenuLayoutSig(opts, triggerLabel.textContent || '');
      } else {
        searchQuery = '';
        searchInput.value = '';
        lastOpenMenuLayoutSig = '';
        if (virtualScrollRafId && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(virtualScrollRafId);
          virtualScrollRafId = 0;
        }
        if (getProps().virtualize) {
          removeVirtualSpacers();
          patchKeyedList(optionsListEl, [], {
            keyFn: (opt) => opt.value,
            createRow: () => ({ el: h('div'), refs: {} }),
          });
        }
      }
      patchClasses(rootEl, { 'is-open': isOpen });
      patchAttr(triggerBtn, 'aria-expanded', isOpen ? 'true' : 'false');
      patchAttr(menuEl, 'hidden', !isOpen);
      patchSvgIcon(chevronIcon, isOpen ? 'chevron-up' : 'chevron-down');
      setRepositionListeners(isOpen);
      if (isOpen) {
        positionMenu();
        if (focusSearch && isSearchActiveForOptions(getProps().options || [])) {
          queueMicrotask(() => {
            if (isOpen && typeof searchInput.focus === 'function') {
              searchInput.focus();
            }
          });
        }
      }
    }

    function chooseOption(option) {
      if (getProps().disabled || !option) return;
      if (option.disabled && !getSelectedSet().has(option.value)) return;
      const { multiple, options = [], allValue = '', collapseAll = false } = getProps();
      if (!multiple) {
        const prevVal = getProps().modelValue;
        toggleOpen(false);
        if (option.value !== prevVal) {
          setProps({ modelValue: option.value });
          emit('update:modelValue', option.value);
        }
        return;
      }

      const prevList = normalizeMultiSelection(getProps().modelValue, options, allValue);
      const val = String(option.value);
      let nextList;
      if (allValue && val === allValue) {
        nextList = [allValue];
      } else {
        const base = prevList.filter((v) => v !== allValue);
        if (base.includes(val)) {
          const rest = base.filter((v) => v !== val);
          nextList = rest.length > 0 ? rest : allValue ? [allValue] : [val];
        } else {
          const addedSet = new Set([...base, val]);
          const ordered = options
            .filter((o) => String(o.value) !== allValue && addedSet.has(String(o.value)))
            .map((o) => String(o.value));
          nextList = ordered.length > 0 ? ordered : [...base, val];
          if (collapseAll && allValue) {
            const nonAllTotal = options.filter((o) => String(o.value) !== allValue).length;
            if (nonAllTotal > 0 && nextList.length >= nonAllTotal) {
              nextList = [allValue];
            }
          }
        }
      }

      if (!sameStringArray(prevList, nextList)) {
        setProps({ modelValue: nextList });
        emit('update:modelValue', nextList);
      } else {
        renderMenuOptions();
      }
    }

    function handleKeydown(e) {
      if (getProps().disabled) return;
      const fromSearchInput = e?.target === searchInput;
      const visibleOpts = getVisibleOptions();

      if (e.key === 'ArrowDown') {
        if (!visibleOpts.length && isOpen) return;
        e.preventDefault();
        if (!isOpen) {
          toggleOpen(true);
        } else if (visibleOpts.length > 0) {
          focusedIndex = (focusedIndex + 1) % visibleOpts.length;
          renderMenuOptions();
          scrollFocusedOptionIntoView(visibleOpts);
        }
      } else if (e.key === 'ArrowUp') {
        if (!visibleOpts.length && isOpen) return;
        e.preventDefault();
        if (!isOpen) {
          toggleOpen(true);
        } else if (visibleOpts.length > 0) {
          focusedIndex = (focusedIndex - 1 + visibleOpts.length) % visibleOpts.length;
          renderMenuOptions();
          scrollFocusedOptionIntoView(visibleOpts);
        }
      } else if (
        (e.key === 'Enter' || (!fromSearchInput && e.key === ' ' && isOpen && getProps().multiple)) &&
        isOpen
      ) {
        if (!visibleOpts.length) return;
        e.preventDefault();
        const target = visibleOpts[focusedIndex] || visibleOpts[0];
        if (target) chooseOption(target);
      } else if (e.key === 'Escape' && isOpen) {
        e.preventDefault();
        if (fromSearchInput && searchQuery) {
          clearSearchQuery(true);
        } else {
          toggleOpen(false);
          if (fromSearchInput && typeof triggerBtn.focus === 'function') {
            triggerBtn.focus();
          }
        }
      }
    }

    function renderMenuOptions({ fromScroll = false } = {}) {
      const { options = [], multiple = false, searchPlaceholder } = getProps();
      const showSearch = isSearchActiveForOptions(options);
      const visibleOpts = getVisibleOptions();
      if (focusedIndex >= visibleOpts.length) {
        focusedIndex = visibleOpts.length > 0 ? 0 : -1;
      }
      if (!fromScroll) {
        patchAttr(searchWrap, 'hidden', !showSearch);
        patchClasses(menuEl, { 'has-search': showSearch });
        if (showSearch) {
          patchAttr(searchInput, 'placeholder', searchPlaceholder || t('select.searchPlaceholder'));
          patchAttr(searchClearBtn, 'hidden', !searchQuery);
          patchAttr(searchClearBtn, 'aria-label', t('select.clearSearch'));
        }
        patchText(emptyHintEl, t('select.noMatches'));
        const showEmpty = showSearch && visibleOpts.length === 0;
        patchAttr(emptyHintEl, 'hidden', !showEmpty);
        patchAttr(optionsScrollbar.el, 'hidden', showEmpty);
      }
      const selSet = getSelectedSet();
      patchAttr(menuEl, 'aria-multiselectable', multiple ? 'true' : null);

      const useVirtual = isVirtualizeEnabled(visibleOpts);
      let sliceOpts = visibleOpts;
      let startIdx = 0;
      let topSpacerH = 0;
      let bottomSpacerH = 0;

      if (useVirtual) {
        const viewH = Math.max(
          VIRTUAL_SELECT_ROW_H * 2,
          Number(optionsListEl.clientHeight || 0) || VIRTUAL_SELECT_DEFAULT_VIEW_H
        );
        const scrollTop = Math.max(0, Number(optionsListEl.scrollTop || 0));
        const dividerShift = visibleOpts[0]?.dividerAfter ? VIRTUAL_SELECT_DIVIDER_EXTRA_H : 0;
        const firstVis =
          scrollTop <= VIRTUAL_SELECT_ROW_H + dividerShift
            ? 0
            : Math.min(
                visibleOpts.length - 1,
                Math.floor((scrollTop - dividerShift) / VIRTUAL_SELECT_ROW_H)
              );
        const visibleCount = Math.ceil(viewH / VIRTUAL_SELECT_ROW_H) + 2;
        startIdx = Math.max(0, firstVis - VIRTUAL_SELECT_OVERSCAN);
        const endIdx = Math.min(
          visibleOpts.length,
          firstVis + visibleCount + VIRTUAL_SELECT_OVERSCAN
        );
        if (
          fromScroll &&
          virtualRenderedRange &&
          virtualRenderedRange.startIdx === startIdx &&
          virtualRenderedRange.endIdx === endIdx &&
          virtualRenderedRange.total === visibleOpts.length
        ) {
          return;
        }
        virtualRenderedRange = { startIdx, endIdx, total: visibleOpts.length };
        topSpacerH = getVirtualOptionTop(visibleOpts, startIdx);
        const totalH = getVirtualTotalHeight(visibleOpts);
        const endTop = endIdx < visibleOpts.length ? getVirtualOptionTop(visibleOpts, endIdx) : totalH;
        bottomSpacerH = Math.max(0, totalH - endTop);
        sliceOpts = visibleOpts.slice(startIdx, endIdx);
        // Remove spacers temporarily so patchKeyedList sees pure option elements, then re-attach
        if (virtualTopSpacerEl?.parentNode === optionsListEl) {
          optionsListEl.removeChild(virtualTopSpacerEl);
        }
        if (virtualBottomSpacerEl?.parentNode === optionsListEl) {
          optionsListEl.removeChild(virtualBottomSpacerEl);
        }
        virtualModeActive = true;
      } else if (virtualModeActive) {
        removeVirtualSpacers();
      }

      patchKeyedList(optionsListEl, sliceOpts, {
        keyFn: (opt) => opt.value,
        sigFn: (opt, idx) =>
          `${multiple}::${opt.value}::${opt.label}::${opt.subLabel || ''}::${opt.meta || ''}::${Boolean(opt.dimMeta)}::${Boolean(opt.dividerAfter)}::${opt.title || ''}::${Boolean(opt.disabled)}::${selSet.has(opt.value)}::${startIdx + idx === focusedIndex}`,
        createRow: (opt) => {
          const checkboxIcon = createSvgIcon('check', { size: 10 });
          const checkboxBox = h('span', { className: 'select-checkbox', hidden: true }, [
            checkboxIcon,
          ]);
          const textSpan = h('span', { className: 'select-option-text' });
          const subSpan = h('span', { className: 'text-muted select-option-sub', hidden: true });
          const bodyWrap = h('span', { className: 'select-option-body' }, [textSpan, subSpan]);
          const metaSpan = h('span', { className: 'text-muted select-option-meta' });
          const checkIcon = createSvgIcon('check', { size: 12, className: 'select-option-check' });
          const btn = h(
            'button',
            {
              type: 'button',
              role: 'option',
              className: 'select-option',
              onClick: (e) => {
                e.stopPropagation();
                const latestOpt =
                  (getProps().options || []).find((o) => o.value === opt.value) || opt;
                chooseOption(latestOpt);
              },
            },
            [checkboxBox, bodyWrap, metaSpan, checkIcon]
          );
          return {
            el: btn,
            refs: { checkboxBox, checkboxIcon, textSpan, subSpan, metaSpan, checkIcon },
          };
        },
        updateRow: (refs, opt, idx, el) => {
          const logicalIdx = startIdx + idx;
          const isMulti = Boolean(getProps().multiple);
          const selected = selSet.has(opt.value);
          const focused = logicalIdx === focusedIndex;
          const isDisabled = Boolean(opt.disabled && !selected);
          patchAttr(refs.checkboxBox, 'hidden', !isMulti);
          patchClasses(refs.checkboxBox, { 'is-checked': selected });
          patchAttr(refs.checkboxIcon, 'hidden', !selected);
          patchText(refs.textSpan, opt.label);
          patchText(refs.subSpan, opt.subLabel || '');
          patchAttr(refs.subSpan, 'hidden', !opt.subLabel);
          patchText(refs.metaSpan, opt.meta || '');
          patchAttr(refs.metaSpan, 'hidden', !opt.meta);
          patchClasses(refs.metaSpan, { 'is-dim': Boolean(opt.dimMeta) });
          patchAttr(refs.checkIcon, 'hidden', isMulti || !selected);
          patchClasses(el, {
            'is-selected': selected,
            'is-focused': focused,
            'is-disabled': isDisabled,
            'has-sub': Boolean(opt.subLabel),
            'has-divider-after': Boolean(opt.dividerAfter),
          });
          patchAttr(el, 'title', opt.title || null);
          patchAttr(el, 'disabled', isDisabled);
          patchAttr(el, 'aria-disabled', isDisabled ? 'true' : null);
          patchAttr(el, 'aria-selected', selected ? 'true' : 'false');
          patchAttr(el, 'data-value', opt.value);
        },
      });

      if (useVirtual) {
        ensureVirtualSpacers();
        if (topSpacerH > 0) {
          virtualTopSpacerEl.style.height = `${topSpacerH}px`;
          optionsListEl.insertBefore(virtualTopSpacerEl, optionsListEl.firstChild || null);
        }
        if (bottomSpacerH > 0) {
          virtualBottomSpacerEl.style.height = `${bottomSpacerH}px`;
          optionsListEl.appendChild(virtualBottomSpacerEl);
        }
      }

      if (isOpen && !fromScroll) {
        optionsScrollbar.refresh();
      }
    }

    function syncTriggerAndMenu() {
      const {
        options = [],
        modelValue,
        placeholder = t('fmt.selectPlaceholder'),
        icon,
        multiple = false,
        allValue = '',
        multiUnit = t('select.defaultUnit'),
      } = getProps();
      patchAttr(triggerBtn, 'disabled', Boolean(getProps().disabled));
      patchAttr(triggerBtn, 'aria-label', getProps().ariaLabel || null);
      if (getProps().disabled && isOpen) toggleOpen(false);
      patchClasses(rootEl, { 'is-multi': Boolean(multiple) });
      patchAttr(leadIcon, 'hidden', !icon);
      if (icon) {
        patchSvgIcon(leadIcon, icon);
      }

      let labelText = placeholder;
      let titleText = placeholder;

      if (multiple) {
        const vals = normalizeMultiSelection(modelValue, options, allValue);
        if ((allValue && vals.includes(allValue)) || vals.length === 0) {
          const allOpt = options.find((o) => String(o.value) === allValue);
          labelText = allOpt ? allOpt.label : placeholder;
          titleText = labelText;
        } else if (vals.length === 1) {
          const singleOpt = options.find((o) => String(o.value) === vals[0]);
          labelText = singleOpt ? singleOpt.label : vals[0];
          titleText = labelText;
        } else {
          const names = vals.map((v) => options.find((o) => String(o.value) === v)?.label || v);
          labelText = t('fmt.selectedCount', { count: vals.length, unit: multiUnit });
          titleText = t('fmt.selectedListTitle', {
            count: vals.length,
            names: names.join(t('select.listSep')),
          });
        }
      } else {
        const matchedOpt = options.find((o) => o.value === modelValue);
        const selectedOpt = matchedOpt || (!modelValue ? options[0] : undefined);
        const fallbackText = modelValue
          ? `${placeholder} (${String(modelValue).slice(0, 8)})`
          : placeholder;
        labelText = selectedOpt ? selectedOpt.shortLabel || selectedOpt.label : fallbackText;
        titleText = selectedOpt ? selectedOpt.title || selectedOpt.label : fallbackText;
      }

      patchText(triggerLabel, labelText);
      patchAttr(triggerBtn, 'title', getProps().title ?? titleText);
      if (isOpen) {
        renderMenuOptions();
        const nextLayoutSig = buildMenuLayoutSig(options, labelText);
        if (nextLayoutSig !== lastOpenMenuLayoutSig) {
          lastOpenMenuLayoutSig = nextLayoutSig;
          positionMenu();
        }
      }
    }

    const handleDocClick = (e) => {
      if (isOpen && !isEventInside(e, rootEl)) {
        toggleOpen(false);
      }
    };

    const cleanupSelect = () => {
      if (virtualScrollRafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(virtualScrollRafId);
        virtualScrollRafId = 0;
      }
      if (typeof optionsListEl.removeEventListener === 'function') {
        optionsListEl.removeEventListener('scroll', handleVirtualListScroll);
      }
      setRepositionListeners(false);
      optionsScrollbar.destroy();
    };

    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('click', handleDocClick, true);
      onCleanup(() => {
        document.removeEventListener('click', handleDocClick, true);
        cleanupSelect();
      });
    } else {
      onCleanup(cleanupSelect);
    }

    syncTriggerAndMenu();

    return {
      el: rootEl,
      refs: { triggerBtn, triggerLabel, menuEl, searchInput, optionsListEl },
      onPropsChange: syncTriggerAndMenu,
      methods: {
        close: () => toggleOpen(false),
        open: () => toggleOpen(true),
        openAndFocusSearch: () => toggleOpen(true, { focusSearch: true }),
      },
    };
  },
});
