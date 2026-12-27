/**
 * @fileoverview Multi-account token coverage & gap-risk forecast calendar widget (`CoverageForecastCalendar.js`).
 */

import { defineComponent } from '../../core/component.js';
import { h, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { formatTokens } from '../../core/formatters.js';
import { getEffectiveLocale, t } from '../../i18n/index.js';
import { createSvgIcon, SVG_NS } from '../../icons/SvgIcon.js';

let geminiGradSeq = 0;

function createGeminiLogoIcon({ size = 12 } = {}) {
  const gradId = `cons-fc-gemini-grad-${++geminiGradSeq}`;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('class', 'cons-fc-gemini-logo');
  svg.setAttribute('data-icon', 'gemini-logo');
  svg.setAttribute('aria-hidden', 'true');

  const defs = document.createElementNS(SVG_NS, 'defs');
  const grad = document.createElementNS(SVG_NS, 'linearGradient');
  grad.setAttribute('id', gradId);
  grad.setAttribute('x1', '0%');
  grad.setAttribute('y1', '0%');
  grad.setAttribute('x2', '100%');
  grad.setAttribute('y2', '100%');

  for (const [offset, color] of [
    ['0%', '#4285F4'],
    ['55%', '#9B72CB'],
    ['100%', '#D96570'],
  ]) {
    const stop = document.createElementNS(SVG_NS, 'stop');
    stop.setAttribute('offset', offset);
    stop.setAttribute('stop-color', color);
    grad.appendChild(stop);
  }
  defs.appendChild(grad);
  svg.appendChild(defs);

  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute(
    'd',
    'M8 0.5C8 4.642 11.358 8 15.5 8C11.358 8 8 11.358 8 15.5C8 11.358 4.642 8 0.5 8C4.642 8 8 4.642 8 0.5Z'
  );
  path.setAttribute('fill', `url(#${gradId})`);
  svg.appendChild(path);
  return svg;
}

function formatMonthDay(dateStr) {
  const parts = String(dateStr || '').split('-');
  if (parts.length !== 3) return String(dateStr || '');
  return `${Number(parts[1])}/${Number(parts[2])}`;
}

function formatResetShort(ms) {
  const n = Number(ms || 0);
  if (!(n > 0)) return '—';
  const d = new Date(n);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function shortEmail(email) {
  const raw = String(email || '').trim();
  const at = raw.indexOf('@');
  return at > 0 ? raw.slice(0, at) : raw;
}

function setChildren(parent, children = []) {
  if (!parent) return;
  if (typeof parent.replaceChildren === 'function') {
    parent.replaceChildren(...children);
    return;
  }
  parent.textContent = '';
  for (const ch of children) {
    if (ch) parent.appendChild(ch);
  }
}

export const CoverageForecastCalendar = defineComponent({
  name: 'CoverageForecastCalendar',
  setup() {
    const titleSpan = h('span', { text: t('cons.forecastTitle') });
    const summaryBadge = h('span', { className: 'cons-fc-badge is-safe', text: '' });
    const riskBadge = h('span', { className: 'cons-fc-badge is-risk', hidden: true, text: '' });
    const dailyAvgBadge = h('span', { className: 'cons-fc-meta panel-meta text-mono', text: '' });

    const accountsRowEl = h('div', { className: 'cons-fc-accounts' });
    const intradayTitleEl = h('span', { className: 'cons-fc-intraday-title', text: t('cons.forecastToday5hTitle') });
    const intradayBadgeEl = h('span', { className: 'cons-fc-badge is-safe', text: '' });
    const intradayGridEl = h('div', { className: 'cons-fc-intraday-grid' });
    const intradayEl = h('div', { className: 'cons-fc-intraday', hidden: true }, [
      h('div', { className: 'cons-fc-intraday-head' }, [intradayTitleEl, intradayBadgeEl]),
      intradayGridEl,
    ]);
    const weekdayLabels = [
      'cons.forecastMon',
      'cons.forecastTue',
      'cons.forecastWed',
      'cons.forecastThu',
      'cons.forecastFri',
      'cons.forecastSat',
      'cons.forecastSun',
    ];
    const weekdayCells = weekdayLabels.map((key) =>
      h('span', { className: 'cons-fc-weekday', text: t(key) })
    );
    const weekdaysRowEl = h('div', { className: 'cons-fc-weekdays' }, weekdayCells);
    const gridEl = h('div', { className: 'cons-fc-grid' });
    const detailEl = h('div', { className: 'cons-fc-detail', hidden: true });
    const emptyEl = h('div', {
      className: 'cons-fc-empty text-muted',
      hidden: true,
      text: t('cons.forecastEmpty'),
    });

    const bodyEl = h('div', { className: 'cons-fc-body' }, [
      accountsRowEl,
      intradayEl,
      weekdaysRowEl,
      gridEl,
      detailEl,
    ]);

    const rootEl = h('section', { className: 'panel cons-forecast-card' }, [
      h('div', { className: 'panel-header cons-fc-head' }, [
        h('span', { className: 'panel-title' }, [
          createSvgIcon('calendar', { size: 13 }),
          titleSpan,
          summaryBadge,
          riskBadge,
        ]),
        dailyAvgBadge,
      ]),
      bodyEl,
      emptyEl,
    ]);

    let lastForecast = null;
    let selectedDate = '';
    let selectedSlotId = '';
    let lastLocale = getEffectiveLocale();

    function syncSelectionHighlights() {
      for (const child of gridEl.children) {
        if (child.tagName === 'BUTTON') {
          const isSelected = Boolean(selectedDate) && child.getAttribute('data-date') === selectedDate;
          patchClasses(child, { 'is-selected': isSelected });
          patchAttr(child, 'aria-pressed', String(isSelected));
        }
      }
      for (const child of intradayGridEl.children) {
        if (child.tagName === 'BUTTON') {
          const isSelected = Boolean(selectedSlotId) && child.getAttribute('data-slot-id') === selectedSlotId;
          patchClasses(child, { 'is-selected': isSelected });
          patchAttr(child, 'aria-pressed', String(isSelected));
        }
      }
    }

    function renderSlotDetail(forecast, slotId) {
      const slots = Array.isArray(forecast?.intraday?.slots) ? forecast.intraday.slots : [];
      const slot = slots.find((s) => s.id === slotId && !s.isPast) || null;
      if (!slot) return;
      selectedSlotId = slot.id;
      selectedDate = '';
      syncSelectionHighlights();
      patchAttr(detailEl, 'hidden', false);

      const statusKey =
        slot.status === 'risk'
          ? 'cons.forecastStatusRisk'
          : slot.status === 'tight'
            ? 'cons.forecastStatusTight'
            : 'cons.forecastStatusSafe';
      const sourceText =
        Array.isArray(slot.contributors) && slot.contributors.length > 0
          ? slot.contributors.map((c) => `${shortEmail(c.email)} ${formatTokens(c.tokens)}`).join(' · ')
          : '—';
      const resetText =
        Array.isArray(slot.resets) && slot.resets.length > 0
          ? slot.resets.map((r) => `${shortEmail(r.email)} (${r.poolLabel})`).join(' · ')
          : '';

      setChildren(detailEl, [
        h('div', { className: 'cons-fc-detail-top' }, [
          h('strong', { className: 'text-mono', text: `${t('cons.forecastToday')} ${slot.label}` }),
          h('span', { className: `cons-fc-badge is-${slot.status}`, text: t(statusKey) }),
          h('span', {
            className: 'text-muted text-mono',
            text: `${t('cons.forecastDetailDemand')}: ${formatTokens(slot.demandTokens)} · ${t('cons.forecastDetailCovered')}: ${formatTokens(slot.coveredTokens)} · ${formatTokens(slot.endRemainingTokens || 0)} (${slot.remainingPct}%)`,
          }),
          ...(slot.shortfallTokens > 0
            ? [
                h('span', {
                  className: 'cons-fc-shortfall text-mono',
                  text: `${t('cons.forecastDetailShortfall')}: ${formatTokens(slot.shortfallTokens)}`,
                }),
              ]
            : []),
        ]),
        h('div', { className: 'cons-fc-detail-sub text-muted' }, [
          h('span', { text: `${t('cons.forecastDetailSources')}: ${sourceText}` }),
          ...(resetText
            ? [
                h('span', { className: 'cons-fc-detail-resets' }, [
                  createGeminiLogoIcon({ size: 11 }),
                  h('span', { text: `${t('cons.forecastDetailResets')}: ${resetText}` }),
                ]),
              ]
            : []),
        ]),
      ]);
    }

    function renderIntraday(forecast) {
      const intraday = forecast?.intraday;
      const slots = Array.isArray(intraday?.slots) ? intraday.slots : [];
      if (slots.length === 0) {
        patchAttr(intradayEl, 'hidden', true);
        setChildren(intradayGridEl, []);
        return;
      }
      patchAttr(intradayEl, 'hidden', false);
      patchText(intradayTitleEl, t('cons.forecastToday5hTitle'));
      if (intraday.riskSlotCount > 0) {
        patchText(intradayBadgeEl, t('cons.forecastToday5hRisk', { count: intraday.riskSlotCount }));
        patchClasses(intradayBadgeEl, { 'is-safe': false, 'is-risk': true });
      } else {
        patchText(intradayBadgeEl, t('cons.forecastToday5hSafe'));
        patchClasses(intradayBadgeEl, { 'is-safe': true, 'is-risk': false });
      }

      const nodes = slots.map((slot) => {
        if (slot.isPast) {
          const pastFill = h('span', { className: 'cons-fc-bar-fill is-past' });
          pastFill.style.width = '0%';
          return h('div', { className: 'cons-fc-cell cons-fc-intraday-cell is-past' }, [
            h('div', { className: 'cons-fc-cell-top' }, [
              h('span', { className: 'cons-fc-date text-mono', text: slot.label }),
            ]),
            h('div', { className: 'cons-fc-bar-track', 'aria-hidden': 'true' }, [pastFill]),
            h('div', { className: 'cons-fc-cell-status', text: t('cons.forecastPast') }),
          ]);
        }

        const hasReset = Array.isArray(slot.resets) && slot.resets.length > 0;
        const hasCycleReset = hasReset && slot.resets.some((r) => r.kind === 'cycle');
        const pctMissing = Math.max(1, Math.round((1 - Number(slot.coverageRatio || 0)) * 100));
        const remPct = Math.min(100, Math.max(0, Number(slot.remainingPct || 0)));
        const barWidth =
          slot.status === 'risk'
            ? 0
            : Math.max(remPct, Number(slot.endRemainingTokens || 0) > 0 ? 4 : 0);
        const subText = slot.status === 'risk' ? `-${pctMissing}%` : `${remPct}%`;

        const slotFill = h('span', { className: `cons-fc-bar-fill is-${slot.status}` });
        slotFill.style.width = `${barWidth}%`;
        return h(
          'button',
          {
            type: 'button',
            className: `cons-fc-cell cons-fc-intraday-cell is-${slot.status}${slot.isCurrent ? ' is-today' : ''}${slot.id === selectedSlotId ? ' is-selected' : ''}`,
            'data-slot-id': slot.id,
            'aria-pressed': String(slot.id === selectedSlotId),
            title: `${slot.label} · ${remPct}%`,
            onClick: () => renderSlotDetail(lastForecast, slot.id),
          },
          [
            h('div', { className: 'cons-fc-cell-top' }, [
              h('span', { className: 'cons-fc-date text-mono', text: slot.label }),
              ...(slot.isCurrent
                ? [h('span', { className: 'cons-fc-today-tag', text: t('cons.forecastNow') })]
                : []),
              ...(hasCycleReset
                ? [
                    h(
                      'span',
                      { className: 'cons-fc-reset-tag is-gemini', title: t('cons.forecastResetTag') },
                      [createGeminiLogoIcon({ size: 11 })]
                    ),
                  ]
                : hasReset
                  ? [h('span', { className: 'cons-fc-reset-tag', title: t('cons.forecastResetTag'), text: '↻' })]
                  : []),
            ]),
            h('div', { className: 'cons-fc-bar-track', 'aria-hidden': 'true' }, [slotFill]),
            h('div', { className: 'cons-fc-cell-status text-mono', text: subText }),
          ]
        );
      });
      setChildren(intradayGridEl, nodes);
    }

    function renderDetail(forecast, dateKey) {
      const days = Array.isArray(forecast?.days) ? forecast.days : [];
      const day = days.find((d) => d.date === dateKey) || days[0] || null;
      if (!day) {
        patchAttr(detailEl, 'hidden', true);
        return;
      }
      selectedDate = day.date;
      patchAttr(detailEl, 'hidden', false);

      const statusKey =
        day.status === 'risk'
          ? 'cons.forecastStatusRisk'
          : day.status === 'tight'
            ? 'cons.forecastStatusTight'
            : 'cons.forecastStatusSafe';

      const sourceText =
        Array.isArray(day.contributors) && day.contributors.length > 0
          ? day.contributors
              .map((c) => `${shortEmail(c.email)} ${formatTokens(c.tokens)}`)
              .join(' · ')
          : '—';

      const resetText =
        Array.isArray(day.resets) && day.resets.length > 0
          ? day.resets.map((r) => `${shortEmail(r.email)} (${r.poolLabel})`).join(' · ')
          : '';
      const totalCap = Math.max(1, Number(forecast?.totalFullCycleTokens || 0));
      const remPct = Math.min(
        100,
        Math.max(0, Math.round((Number(day.endOfDayRemainingTokens || 0) / totalCap) * 100))
      );

      setChildren(detailEl, [
        h('div', { className: 'cons-fc-detail-top' }, [
          h('strong', { className: 'text-mono', text: day.date }),
          h('span', {
            className: `cons-fc-badge is-${day.status}`,
            text: t(statusKey),
          }),
          h('span', {
            className: 'text-muted text-mono',
            text: `${t('cons.forecastDetailDemand')}: ${formatTokens(day.demandTokens)} · ${t('cons.forecastDetailCovered')}: ${formatTokens(day.coveredTokens)} · ${formatTokens(day.endOfDayRemainingTokens || 0)} (${remPct}%)`,
          }),
          ...(day.shortfallTokens > 0
            ? [
                h('span', {
                  className: 'cons-fc-shortfall text-mono',
                  text: `${t('cons.forecastDetailShortfall')}: ${formatTokens(day.shortfallTokens)}`,
                }),
              ]
            : []),
        ]),
        h('div', { className: 'cons-fc-detail-sub text-muted' }, [
          h('span', { text: `${t('cons.forecastDetailSources')}: ${sourceText}` }),
          ...(resetText
            ? [
                h('span', { className: 'cons-fc-detail-resets' }, [
                  createGeminiLogoIcon({ size: 11 }),
                  h('span', { text: `${t('cons.forecastDetailResets')}: ${resetText}` }),
                ]),
              ]
            : []),
        ]),
      ]);
    }

    function renderGrid(forecast) {
      const days = Array.isArray(forecast?.days) ? forecast.days : [];
      if (days.length === 0) {
        setChildren(gridEl, []);
        return;
      }

      if (!selectedSlotId && (!selectedDate || !days.some((d) => d.date === selectedDate))) {
        const firstRisk = days.find((d) => d.status === 'risk');
        selectedDate = firstRisk ? firstRisk.date : days[0].date;
      }

      const nodes = [];
      const leadingEmpty = (Number(days[0].dayOfWeek || 0) + 6) % 7;
      for (let i = 0; i < leadingEmpty; i += 1) {
        nodes.push(h('div', { className: 'cons-fc-spacer', 'aria-hidden': 'true' }));
      }

      const totalCap = Math.max(1, Number(forecast?.totalFullCycleTokens || 0));
      for (const day of days) {
        const hasReset = Array.isArray(day.resets) && day.resets.length > 0;
        const resetTitle = hasReset
          ? `${t('cons.forecastResetTag')}: ${day.resets.map((r) => shortEmail(r.email)).join(' · ')}`
          : '';
        const pctMissing = Math.max(1, Math.round((1 - Number(day.coverageRatio || 0)) * 100));
        const remPct = Math.min(
          100,
          Math.max(0, Math.round((Number(day.endOfDayRemainingTokens || 0) / totalCap) * 100))
        );
        const barWidth =
          day.status === 'risk'
            ? 0
            : Math.max(remPct, Number(day.endOfDayRemainingTokens || 0) > 0 ? 4 : 0);
        const subText = day.status === 'risk' ? `-${pctMissing}%` : `${remPct}%`;

        const dayFill = h('span', { className: `cons-fc-bar-fill is-${day.status}` });
        dayFill.style.width = `${barWidth}%`;
        const cellBtn = h(
          'button',
          {
            type: 'button',
            className: `cons-fc-cell is-${day.status}${day.isToday ? ' is-today' : ''}${day.date === selectedDate ? ' is-selected' : ''}`,
            'data-date': day.date,
            'aria-pressed': String(day.date === selectedDate),
            title: `${day.date} · ${remPct}%`,
            onClick: () => {
              selectedDate = day.date;
              selectedSlotId = '';
              syncSelectionHighlights();
              renderDetail(lastForecast, selectedDate);
            },
          },
          [
            h('div', { className: 'cons-fc-cell-top' }, [
              h('span', { className: 'cons-fc-date text-mono', text: formatMonthDay(day.date) }),
              ...(day.isToday
                ? [h('span', { className: 'cons-fc-today-tag', text: t('cons.forecastToday') })]
                : []),
              ...(hasReset
                ? [
                    h(
                      'span',
                      {
                        className: 'cons-fc-reset-tag is-gemini',
                        title: resetTitle,
                      },
                      [createGeminiLogoIcon({ size: 12 })]
                    ),
                  ]
                : []),
            ]),
            h('div', { className: 'cons-fc-bar-track', 'aria-hidden': 'true' }, [dayFill]),
            h('div', { className: 'cons-fc-cell-status text-mono', text: subText }),
          ]
        );
        nodes.push(cellBtn);
      }

      setChildren(gridEl, nodes);
      if (!selectedSlotId && selectedDate) {
        renderDetail(forecast, selectedDate);
      }
    }

    function update({ forecast } = {}) {
      lastForecast = forecast || null;
      const curLocale = getEffectiveLocale();
      if (curLocale !== lastLocale) {
        lastLocale = curLocale;
        refreshLabels();
      }

      if (!forecast || forecast.status !== 'ready' || !Array.isArray(forecast.days) || !forecast.days.length) {
        patchAttr(bodyEl, 'hidden', true);
        patchAttr(emptyEl, 'hidden', false);
        patchAttr(summaryBadge, 'hidden', true);
        patchAttr(riskBadge, 'hidden', true);
        patchText(dailyAvgBadge, '');
        patchText(emptyEl, t('cons.forecastEmpty'));
        return;
      }

      patchAttr(bodyEl, 'hidden', false);
      patchAttr(emptyEl, 'hidden', true);
      patchAttr(summaryBadge, 'hidden', false);

      if (forecast.riskDayCount === 0) {
        patchText(summaryBadge, t('cons.forecastSafeAll', { days: forecast.horizonDays || 14 }));
        patchClasses(summaryBadge, { 'is-safe': true, 'is-tight': false });
        patchAttr(riskBadge, 'hidden', true);
      } else {
        patchText(summaryBadge, t('cons.forecastSafeDays', { days: forecast.continuousSafeDays || 0 }));
        patchClasses(summaryBadge, { 'is-safe': false, 'is-tight': true });
        patchAttr(riskBadge, 'hidden', false);
        patchText(riskBadge, t('cons.forecastRiskDays', { count: forecast.riskDayCount }));
      }

      patchText(
        dailyAvgBadge,
        t('cons.forecastDailyAvg', { tokens: formatTokens(forecast.avgDailyTokens || 0) })
      );

      const acctNodes = (Array.isArray(forecast.accounts) ? forecast.accounts : []).map((acc) => {
        const tierLabel = String(acc.planName || acc.tierName || 'Pro').replace(/^Google AI\s+/i, '');
        const cycleLabel = t('cons.forecastCycleDays', { days: acc.cycleDays || 7 });
        const resetStr = acc.nextResetMs
          ? `↻ ${formatResetShort(acc.nextResetMs)}`
          : acc.isStandby
            ? t('cons.forecastStandby')
            : '—';
        const remPct = Number(acc.remainingPct || 0);
        const acctTone = remPct <= 10 ? 'risk' : remPct <= 25 ? 'tight' : 'safe';
        return h('span', { className: 'cons-fc-acct-pill', title: acc.email }, [
          h('span', { className: 'cons-fc-acct-name' }, [
            h('span', { className: `dot-swatch cons-fc-acct-dot is-${acctTone}`, 'aria-hidden': 'true' }),
            h('strong', { text: shortEmail(acc.email) }),
          ]),
          h('span', { className: 'cons-fc-acct-tier', text: tierLabel }),
          h('span', { className: 'cons-fc-acct-cycle', text: cycleLabel }),
          h('span', { className: `cons-fc-acct-pct text-mono is-${acctTone}`, text: `${acc.remainingPct}%` }),
          h('span', { className: 'cons-fc-acct-reset text-mono', text: resetStr }),
        ]);
      });
      setChildren(accountsRowEl, acctNodes);

      if (selectedSlotId) {
        const slots = Array.isArray(forecast?.intraday?.slots) ? forecast.intraday.slots : [];
        const stillValid = slots.some((s) => s.id === selectedSlotId && !s.isPast);
        if (!stillValid) {
          selectedSlotId = '';
        }
      }
      renderIntraday(forecast);
      renderGrid(forecast);
      if (selectedSlotId) {
        renderSlotDetail(forecast, selectedSlotId);
      }
    }

    function refreshLabels() {
      patchText(titleSpan, t('cons.forecastTitle'));
      patchText(emptyEl, t('cons.forecastEmpty'));
      weekdayLabels.forEach((key, idx) => {
        if (weekdayCells[idx]) patchText(weekdayCells[idx], t(key));
      });
      if (lastForecast) {
        update({ forecast: lastForecast });
      }
    }

    return {
      el: rootEl,
      refs: {
        update,
        refreshLabels,
      },
    };
  },
});
