/**
 * @fileoverview CLI 历史与用量报表 9 语言终端 / Hook 渲染器 (`usage-render.mjs`)。
 *
 * 纯计算模块（零磁盘 / 网络 I/O）：
 * - 复用 `shared/telemetry-display-rules.mjs` 色阶阈值与紧凑数值格式；
 * - 复用 `shared/currency-catalog.mjs` 多币种次级参考金额；
 * - 复用 `backend/cli/terminal.mjs` 的 `cliDisplayWidth` / `detectCliHostLocale` / `detectCliAsciiGlyphs`；
 * - 支持 24-bit ANSI（终端）、纯文本无转义（`agy` `PreInvocation` Hook）与旧版 Windows 控制台 ASCII 符号自动回退。
 */

import {
  formatConvertedApprox,
  normalizeDisplayCurrency,
} from '../../shared/currency-catalog.mjs';
import {
  normalizeLanguageSetting,
  normalizeTokenUnitMode,
  resolveLocaleFromLanguageTag,
} from '../../shared/settings-normalization.mjs';
import {
  classifyCacheTier,
  classifySpeedTier,
  classifyTtftTier,
  formatCompactCapsuleCost,
  formatCompactCapsuleTtft,
  formatCompactTokens,
} from '../../shared/telemetry-display-rules.mjs';
import {
  CLI_SGR_PALETTE,
  cliDisplayWidth,
  cliTierToSgr,
  detectCliAsciiGlyphs,
  detectCliHostLocale,
} from './terminal.mjs';
import { CLI_USAGE_RENDER_COPY } from './usage-render-copy.mjs';

const CLI_USAGE_ASCII_MAP = Object.freeze({
  '█': '#',
  '░': '-',
  '▁': '_',
  '▂': '.',
  '▃': ':',
  '▄': '-',
  '▅': '=',
  '▆': '+',
  '▇': '*',
  '·': '|',
  '─': '-',
  '↻': '~',
  '≈': '~',
  '↑': '^',
  '↓': 'v',
  '→': '>',
  '…': '.',
  '×': 'x',
  '’': "'",
});

function cliUsageToAsciiSafe(text) {
  return String(text || '').replace(/[█░▁-▇·─↻≈↑↓→…×’]/g, (ch) => CLI_USAGE_ASCII_MAP[ch] || ch);
}

function cliUsageResolveRenderLocale(explicitLang, settingsLang) {
  const raw = String(explicitLang || '').trim();
  if (raw && raw.toLowerCase() !== 'auto') {
    return resolveLocaleFromLanguageTag(raw, 'en-US');
  }
  const normSetting = normalizeLanguageSetting(settingsLang);
  return normSetting === 'auto' ? detectCliHostLocale() : normSetting;
}

function cliUsageTruncateCols(text, maxCols) {
  const str = String(text || '').replace(/[\r\n\t]+/g, ' ').trim();
  if (maxCols <= 0 || cliDisplayWidth(str) <= maxCols) return str;
  let out = '';
  let used = 0;
  for (const ch of str) {
    const w = cliDisplayWidth(ch) || 1;
    if (used + w > maxCols - 1) break;
    out += ch;
    used += w;
  }
  return `${out}…`;
}

function cliUsagePadRightCols(str, width) {
  const cur = cliDisplayWidth(str);
  return cur >= width ? str : `${str}${' '.repeat(width - cur)}`;
}

function cliUsagePadLeftCols(str, width) {
  const cur = cliDisplayWidth(str);
  return cur >= width ? str : `${' '.repeat(width - cur)}${str}`;
}

function cliUsageFormatAge(ageMs, w) {
  if (ageMs == null || !Number.isFinite(ageMs)) return '';
  const mins = Math.floor(ageMs / 60_000);
  if (mins < 1) return w.justNow;
  if (mins < 60) return w.minAgo(mins);
  if (mins < 1440) return w.hourAgo(Math.floor(mins / 60));
  return w.dayAgo(Math.floor(mins / 1440));
}

function cliUsageFormatCountdown(targetMs, nowMs) {
  if (!targetMs || !Number.isFinite(targetMs)) return '';
  const sec = Math.max(0, Math.round((targetMs - nowMs) / 1000));
  if (sec < 60) return '<1m';
  if (sec < 3600) return `${Math.ceil(sec / 60)}m`;
  if (sec < 86_400) return `${Math.floor(sec / 3600)}h${Math.floor((sec % 3600) / 60)}m`;
  return `${Math.floor(sec / 86_400)}d${Math.floor((sec % 86_400) / 3600)}h`;
}

function cliUsageFormatShortDateTime(tsMs, nowMs) {
  if (!tsMs || !Number.isFinite(tsMs) || tsMs <= 0) return '--';
  const d = new Date(tsMs);
  const now = new Date(nowMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return `${hh}:${mm}`;
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${mo}-${da} ${hh}:${mm}`;
}

function cliUsageRenderSparkline(values, ascii = false) {
  const ticks = ascii ? '.:-=+*#@' : '▁▂▃▄▅▆▇█';
  const zero = ascii ? '.' : '·';
  let maxVal = 0;
  for (const v of values) {
    if (v > maxVal) maxVal = v;
  }
  return values
    .map((v) => {
      if (!(v > 0) || !(maxVal > 0)) return zero;
      const idx = Math.min(ticks.length - 1, Math.floor((v / maxVal) * (ticks.length - 0.001)));
      return ticks[idx];
    })
    .join('');
}

function cliUsageQuotaPctSgr(remPct) {
  if (remPct == null) return CLI_SGR_PALETTE.muted;
  if (remPct <= 15) return `${CLI_SGR_PALETTE.bold}${CLI_SGR_PALETTE.danger}`;
  if (remPct <= 30) return `${CLI_SGR_PALETTE.bold}${CLI_SGR_PALETTE.warn}`;
  return CLI_SGR_PALETTE.good;
}

function cliUsageColWidth(minWidth, headerText, pad = 1) {
  return Math.max(minWidth, cliDisplayWidth(headerText) + pad);
}

/**
 * 将结构化 `report` 渲染为适合终端或 `agy` Hook 展示的紧凑多行文本。
 *
 * @param {object} report
 * @param {{
 *   language?: string,
 *   currency?: string,
 *   color?: boolean,
 *   ascii?: boolean,
 *   width?: number,
 *   forHook?: boolean,
 * }} [options={}]
 * @returns {string}
 */
export function renderCliUsageReport(
  report,
  {
    language = '',
    currency = '',
    color = false,
    ascii,
    width = 76,
    forHook = false,
  } = {}
) {
  const pal = CLI_SGR_PALETTE;
  const useAscii = typeof ascii === 'boolean' ? ascii : detectCliAsciiGlyphs();
  const locale = cliUsageResolveRenderLocale(language, report?.settings?.language);
  const w = CLI_USAGE_RENDER_COPY[locale] || CLI_USAGE_RENDER_COPY['en-US'];
  const displayCurrency = currency
    ? normalizeDisplayCurrency(currency)
    : report?.settings?.displayCurrency || 'auto';
  const tokenUnitMode = normalizeTokenUnitMode(report?.settings?.tokenUnitMode);
  const fmtTok = (n) => formatCompactTokens(n, { tokenUnitMode, locale });
  const fxStatus = report?.fxStatus || null;
  const maxWidth = Math.max(40, Math.min(140, Math.floor(Number(width) || 76)));
  const ruleWidth = Math.min(maxWidth, 64);

  const paint = (text, sgr) => (color && sgr ? `${sgr}${text}${pal.reset}` : String(text));
  const bold = (text, sgr = pal.bright) =>
    color ? `${pal.bold}${sgr}${text}${pal.reset}` : String(text);
  const dim = (text) => paint(text, pal.dim);
  const muted = (text) => paint(text, pal.muted);

  const fmtBucketCost = (usd, calls = 0, unpricedCalls = 0, withApprox = false) => {
    if (usd == null || !Number.isFinite(Number(usd))) return '--';
    const numUsd = Number(usd);
    const totalCalls = Number(calls || 0);
    const unpriced = Number(unpricedCalls || 0);
    // 严格遵守未定价模型不伪造 $0.00 的红线：全未定价显示 '--'，部分未定价在金额后标注 '+'
    if (unpriced > 0 && (unpriced >= totalCalls || !(numUsd > 0))) {
      return '--';
    }
    const base = formatCompactCapsuleCost(numUsd);
    const primary = unpriced > 0 && numUsd > 0 ? `${base}+` : base;
    if (!withApprox || !(numUsd > 0)) return primary;
    const approx = formatConvertedApprox(numUsd, {
      displayCurrency,
      locale,
      fxStatus,
    });
    return approx ? `${primary} (${approx})` : primary;
  };

  const view = report?.view || 'overview';
  const rangeLabel = w.ranges[report?.range] || report?.range || '7d';
  const sourceBadge =
    report?.source && report.source !== 'all'
      ? ` · ${w.srcLabels[report.source] || report.source}`
      : '';

  const lines = [
    `${bold(`Usage Monitor · ${w.title}`, pal.accent)}${dim(` · ${rangeLabel}${sourceBadge}`)}`,
    dim('─'.repeat(ruleWidth)),
  ];

  if (!report?.hasData && view !== 'quota' && !report?.statement && !report?.failedSessions) {
    lines.push(w.noData);
    if (forHook) {
      lines.push('', dim(w.hookFooter));
    }
    const emptyLines =
      color && forHook ? lines.map((line) => `${pal.reset}${line}${pal.reset}`) : lines;
    const raw = emptyLines.join('\n');
    return useAscii ? cliUsageToAsciiSafe(raw) : raw;
  }

  const pushSessionSection = (includeStepTable = false) => {
    const sess = report.session;
    if (!sess) {
      lines.push(w.sessionNotFound);
      return;
    }
    const heading =
      report.sessionLabelMode === 'selected'
        ? w.selectedSession
        : report.isCurrentSession
          ? w.currentSession
          : w.recentSession;
    const titlePart = sess.title
      ? ` · ${cliUsageTruncateCols(sess.title, Math.max(16, maxWidth - 36))}`
      : '';
    const srcTag = w.srcLabels[sess.appSource] || sess.appSource;
    lines.push(`${bold(heading)} ${muted(`[${srcTag}]`)}${dim(titlePart)}`);

    if (sess.aroundFound === false) {
      lines.push(paint(`  ${w.missingStep} #${sess.aroundStepIndex} (${sess.rawTargetCid})`, pal.warn));
      return;
    }
    if (!(Number(sess.stepCount) > 0) && !sess.aroundFound) {
      lines.push(`  ${muted(w.sessionNotFound)}`);
      return;
    }

    const metaParts = [
      sess.model,
      `${sess.stepCount} ${w.steps}`,
      sess.subagentCount > 0 ? `${sess.subagentCount} ${w.subagents}` : '',
      sess.workspaceName ? cliUsageTruncateCols(sess.workspaceName, 22) : '',
    ].filter(Boolean);
    lines.push(`  ${muted(metaParts.join(' · '))}`);

    const tokParts = [
      `↑${bold(fmtTok(sess.inputTokens + sess.cacheReadTokens))}`,
      `↓${bold(fmtTok(sess.outputTokens))}`,
      dim(
        `(${w.cache} ${fmtTok(sess.cacheReadTokens)}${
          sess.thinkingTokens > 0 ? ` · think ${fmtTok(sess.thinkingTokens)}` : ''
        })`
      ),
    ];
    lines.push(`  ${cliUsagePadRightCols(w.tokens, 10)}${tokParts.join(' ')}`);

    const perfParts = [];
    if (sess.cacheHitPct != null) {
      perfParts.push(
        `${w.cache} ${paint(`${sess.cacheHitPct}%`, cliTierToSgr(classifyCacheTier(sess.cacheHitPct, sess.inputTokens + sess.cacheReadTokens)))}`
      );
    }
    if (sess.latestTps != null || sess.avgTps != null) {
      const spdVal = sess.latestTps ?? sess.avgTps;
      const spdText =
        sess.latestTps != null && sess.avgTps != null && Math.abs(sess.latestTps - sess.avgTps) >= 1
          ? `${sess.latestTps} t/s ${dim(`(avg ${sess.avgTps})`)}`
          : `${spdVal} t/s`;
      perfParts.push(`${w.speed} ${paint(spdText, cliTierToSgr(classifySpeedTier(spdVal)))}`);
    }
    if (sess.latestTtftSec != null || sess.avgTtftSec != null) {
      const ttftVal = sess.latestTtftSec ?? sess.avgTtftSec;
      perfParts.push(
        `${w.ttft} ${paint(formatCompactCapsuleTtft(ttftVal), cliTierToSgr(classifyTtftTier(ttftVal)))}`
      );
    }
    if (perfParts.length > 0) {
      lines.push(`  ${cliUsagePadRightCols(w.perf, 10)}${perfParts.join(dim(' · '))}`);
    }

    const costText = fmtBucketCost(sess.costUsd, sess.stepCount, sess.unpricedCalls, true);
    const costParts = [paint(costText, costText === '--' ? pal.muted : pal.cost)];
    if (sess.savedCostUsd >= 0.01) {
      costParts.push(dim(`${w.saved} ${formatCompactCapsuleCost(sess.savedCostUsd)}`));
    }
    if (sess.usedPct != null) {
      const ctxSgr = sess.usedPct >= 88 ? pal.danger : sess.usedPct >= 70 ? pal.warn : pal.accent;
      costParts.push(
        `${w.context} ${paint(`${Math.round(sess.usedPct)}%`, ctxSgr)}${
          sess.limitTokens ? dim(`/${fmtTok(sess.limitTokens)}`) : ''
        }`
      );
    }
    if (sess.anomalyCount > 0) {
      costParts.push(paint(`! ${w.anomalies}×${sess.anomalyCount}`, pal.warn));
    }
    lines.push(`  ${cliUsagePadRightCols(w.cost, 10)}${costParts.join(dim(' · '))}`);

    if (includeStepTable && Array.isArray(sess.recentSteps) && sess.recentSteps.length > 0) {
      let maxIdxW = 3;
      for (const st of sess.recentSteps) {
        const tag = st.isCompaction ? 'C' : st.isSubagent ? 'S' : '';
        const iw = cliDisplayWidth(`${st.index}${tag}`);
        if (iw > maxIdxW) maxIdxW = iw;
      }
      const idxW = Math.max(4, maxIdxW + 1);
      const cacheW = cliUsageColWidth(6, w.cache);
      const costW = cliUsageColWidth(8, w.cost);
      const stepsTitle = sess.aroundFound
        ? `${w.context} · ${sess.rawTargetCid.slice(0, 8)} #${sess.aroundStepIndex}`
        : w.stepsTitle;
      lines.push('', bold(`${stepsTitle} (${sess.recentSteps.length})`));
      if (sess.aroundMatches?.length > 1) {
        const matches = sess.aroundMatches.map((m) => {
          const time = cliUsageFormatShortDateTime(m.createdAtMs, report.nowMs);
          return `${m.isAroundTarget ? '> ' : ''}#${m.stepIndex} ${time}${m.isReverted ? ' [rev]' : ''}`;
        });
        lines.push(dim(matches.join(' · ')));
      }
      lines.push(
        dim(
          `  ${cliUsagePadRightCols('#', idxW)}${cliUsagePadRightCols('Model', 18)}${cliUsagePadLeftCols('TPS', 7)}${cliUsagePadLeftCols('TTFT', 7)}${cliUsagePadLeftCols('Tok', 8)}${cliUsagePadLeftCols(w.cache, cacheW)}${cliUsagePadLeftCols(w.cost, costW)}`
        )
      );
      for (const st of sess.recentSteps) {
        const tag = st.isCompaction ? 'C' : st.isSubagent ? 'S' : '';
        const idxCol = cliUsagePadRightCols(`${st.index}${tag}`, idxW);
        const modCol = cliUsagePadRightCols(cliUsageTruncateCols(st.model, 17), 18);
        const tpsStr = st.tps != null ? `${st.tps}` : '--';
        const tpsCol = cliUsagePadLeftCols(
          paint(tpsStr, st.tps != null ? cliTierToSgr(classifySpeedTier(st.tps)) : pal.muted),
          7
        );
        const ttftStr = st.ttftSec != null ? formatCompactCapsuleTtft(st.ttftSec) : '--';
        const ttftCol = cliUsagePadLeftCols(
          paint(ttftStr, st.ttftSec != null ? cliTierToSgr(classifyTtftTier(st.ttftSec)) : pal.muted),
          7
        );
        const tokCol = cliUsagePadLeftCols(
          fmtTok(st.inputTokens + st.cacheReadTokens + st.outputTokens),
          8
        );
        const cacheCol = cliUsagePadLeftCols(
          st.cacheHitPct != null ? `${Math.round(st.cacheHitPct)}%` : '--',
          cacheW
        );
        const costCol = cliUsagePadLeftCols(
          st.costUsd != null ? formatCompactCapsuleCost(st.costUsd) : '--',
          costW
        );
        const tail = st.anomalyKind
          ? ` ${paint(`!${st.anomalyKind}`, pal.warn)}`
          : st.isReverted
            ? dim(' [rev]')
            : '';
        const marker = st.isAroundTarget ? bold('> ', pal.accent) : '  ';
        lines.push(`${marker}${idxCol}${modCol}${tpsCol}${ttftCol}${tokCol}${cacheCol}${costCol}${tail}`);
      }
    }
  };

  const pushWindowsSection = () => {
    const tokW = cliUsageColWidth(9, w.tokens);
    const cacheW = cliUsageColWidth(7, w.cache);
    const costW = cliUsageColWidth(10, w.cost);
    const callsW = cliUsageColWidth(7, w.calls);
    const sessW = cliUsageColWidth(7, w.sessions);
    lines.push('', bold(w.overview));
    lines.push(
      dim(
        `  ${cliUsagePadRightCols('', 10)}${cliUsagePadLeftCols(w.tokens, tokW)}${cliUsagePadLeftCols(w.cache, cacheW)}${cliUsagePadLeftCols(w.cost, costW)}${cliUsagePadLeftCols(w.calls, callsW)}${cliUsagePadLeftCols(w.sessions, sessW)}`
      )
    );
    const rows = [
      ['today', w.today],
      ['7d', w.d7],
      ['30d', w.d30],
      ['all', w.all],
    ];
    for (const [key, label] of rows) {
      const b = report.windows?.[key];
      if (!b) continue;
      const tokCol = cliUsagePadLeftCols(bold(fmtTok(b.totalTokens)), tokW);
      const cacheStr = b.cacheHitPct != null ? `${Math.round(b.cacheHitPct)}%` : '--';
      const cacheCol = cliUsagePadLeftCols(
        paint(cacheStr, b.cacheHitPct != null ? cliTierToSgr(classifyCacheTier(b.cacheHitPct)) : pal.muted),
        cacheW
      );
      const bCostText = fmtBucketCost(b.costUsd, b.calls, b.unpricedCalls, false);
      const costCol = cliUsagePadLeftCols(
        paint(bCostText, bCostText === '--' ? pal.muted : pal.cost),
        costW
      );
      const callsCol = cliUsagePadLeftCols(String(b.calls), callsW);
      const sessCol = cliUsagePadLeftCols(String(b.sessions), sessW);
      const approx =
        (key === 'today' || key === '30d') && bCostText !== '--' && Number(b.costUsd) > 0
          ? formatConvertedApprox(b.costUsd, { displayCurrency, locale, fxStatus })
          : '';
      const approxTail = approx && maxWidth >= 68 ? dim(`  ${approx}`) : '';
      lines.push(
        `  ${cliUsagePadRightCols(label, 10)}${tokCol}${cacheCol}${costCol}${callsCol}${sessCol}${approxTail}`
      );
    }
    if (Array.isArray(report.daily14) && report.daily14.length > 0) {
      const spark = cliUsageRenderSparkline(
        report.daily14.map((d) => d.totalTokens),
        useAscii
      );
      const firstDate = report.daily14[0]?.date?.slice(5) || '';
      const lastDate = report.daily14[report.daily14.length - 1]?.date?.slice(5) || '';
      lines.push(
        `  ${cliUsagePadRightCols(w.daily14, 10)}${paint(spark, pal.accent)}${dim(`  ${firstDate} → ${lastDate}`)}`
      );
    }
  };

  const pushModelsSection = (maxRows = 5, detailed = false) => {
    const list = Array.isArray(report.models) ? report.models : [];
    if (list.length === 0) {
      if (detailed) {
        lines.push('', `${bold(w.models)} ${dim(`· ${rangeLabel}`)}`, `  ${muted(w.noData)}`);
      }
      return;
    }
    lines.push('', `${bold(w.models)} ${dim(`· ${rangeLabel}`)}`);
    const visible = list.slice(0, maxRows);
    if (detailed) {
      const callsW = cliUsageColWidth(6, w.calls);
      const tokW = cliUsageColWidth(8, w.tokens);
      const cacheW = cliUsageColWidth(6, w.cache);
      const tpsW = 6;
      const costW = cliUsageColWidth(9, w.cost);
      const shareW = 6;
      lines.push(
        dim(
          `  ${cliUsagePadRightCols('Model', 22)}${cliUsagePadLeftCols(w.calls, callsW)}${cliUsagePadLeftCols(w.tokens, tokW)}${cliUsagePadLeftCols(w.cache, cacheW)}${cliUsagePadLeftCols('TPS', tpsW)}${cliUsagePadLeftCols(w.cost, costW)}${cliUsagePadLeftCols('%', shareW)}`
        )
      );
      for (const m of visible) {
        const nameCol = cliUsagePadRightCols(cliUsageTruncateCols(m.shortName || m.label, 21), 22);
        const callsCol = cliUsagePadLeftCols(String(m.calls), callsW);
        const tokCol = cliUsagePadLeftCols(fmtTok(m.totalTokens), tokW);
        const cacheCol = cliUsagePadLeftCols(
          m.cacheHitPct != null ? `${Math.round(m.cacheHitPct)}%` : '--',
          cacheW
        );
        const tpsCol = cliUsagePadLeftCols(m.avgTps != null ? `${m.avgTps}` : '--', tpsW);
        const mCostText = fmtBucketCost(m.costUsd, m.calls, m.unpricedCalls, false);
        const costCol = cliUsagePadLeftCols(
          paint(mCostText, mCostText === '--' ? pal.muted : pal.cost),
          costW
        );
        const shareCol = cliUsagePadLeftCols(`${Math.round(m.tokenSharePct)}%`, shareW);
        lines.push(`  ${nameCol}${callsCol}${tokCol}${cacheCol}${tpsCol}${costCol}${shareCol}`);
      }
    } else {
      for (const m of visible) {
        const filled = Math.max(0, Math.min(10, Math.round(m.tokenSharePct / 10)));
        const bar = `${paint('█'.repeat(filled), pal.accent)}${dim('░'.repeat(10 - filled))}`;
        const nameCol = cliUsagePadRightCols(cliUsageTruncateCols(m.shortName || m.label, 22), 23);
        const tokCol = cliUsagePadLeftCols(fmtTok(m.totalTokens), 7);
        const mCostText = fmtBucketCost(m.costUsd, m.calls, m.unpricedCalls, false);
        const costCol = cliUsagePadLeftCols(
          paint(mCostText, mCostText === '--' ? pal.muted : pal.cost),
          8
        );
        const pctCol = cliUsagePadLeftCols(`${Math.round(m.tokenSharePct)}%`, 4);
        lines.push(`  ${nameCol}${tokCol} ${costCol}  ${bar} ${pctCol}`);
      }
    }
    if (list.length > visible.length) {
      lines.push(`  ${dim(w.moreTruncated(list.length - visible.length))}`);
    }
  };

  const pushSourcesAndWorkspaces = () => {
    if (Array.isArray(report.sources) && report.sources.length > 1) {
      const parts = report.sources.map(
        (s) =>
          `${w.srcLabels[s.source] || s.source} ${fmtTok(s.totalTokens)} (${fmtBucketCost(s.costUsd, s.calls, s.unpricedCalls, false)})`
      );
      lines.push('', `${bold(w.sources)}  ${muted(parts.join(' · '))}`);
    }
    if (Array.isArray(report.workspaces) && report.workspaces.length > 0 && !forHook) {
      const topWs = report.workspaces
        .slice(0, 3)
        .map(
          (ws) =>
            `${cliUsageTruncateCols(ws.workspaceName, 18)} ${fmtBucketCost(ws.costUsd, ws.calls, ws.unpricedCalls, false)}`
        );
      lines.push(`${bold(w.workspaces)}  ${muted(topWs.join(' · '))}`);
    }
  };

  const pushHistorySection = () => {
    const list = Array.isArray(report.history) ? report.history : [];
    lines.push(
      '',
      `${bold(w.historyTitle)} ${dim(`(${list.length}/${report.historyTotalCount || list.length})`)}`
    );
    if (list.length === 0) {
      lines.push(`  ${muted(w.noData)}`);
      return;
    }
    const costW = cliUsageColWidth(8, w.cost);
    const titleWidth = Math.max(14, Math.min(28, maxWidth - (44 + costW)));
    lines.push(
      dim(
        `  ${cliUsagePadRightCols('Time', 12)}${cliUsagePadRightCols('Src', 5)}${cliUsagePadRightCols('Session', titleWidth + 1)}${cliUsagePadRightCols('Model', 13)}${cliUsagePadLeftCols('Tok', 7)}${cliUsagePadLeftCols(w.cost, costW)}`
      )
    );
    for (const item of list) {
      const timeCol = cliUsagePadRightCols(
        cliUsageFormatShortDateTime(item.lastModifiedMs, report.nowMs),
        12
      );
      const srcCol = cliUsagePadRightCols(w.srcLabels[item.appSource] || item.appSource, 5);
      const label = item.archived
        ? w.deleted
        : item.title || item.workspaceName || item.shortId || w.untitled;
      const titleCol = cliUsagePadRightCols(cliUsageTruncateCols(label, titleWidth), titleWidth + 1);
      const modCol = cliUsagePadRightCols(cliUsageTruncateCols(item.primaryModel, 12), 13);
      const tokCol = cliUsagePadLeftCols(fmtTok(item.totalTokens), 7);
      const hCostText = fmtBucketCost(item.costUsd, item.stepCount, item.unpricedCalls, false);
      const costCol = cliUsagePadLeftCols(
        paint(hCostText, hCostText === '--' ? pal.muted : pal.cost),
        costW
      );
      lines.push(`  ${dim(timeCol)}${muted(srcCol)}${titleCol}${muted(modCol)}${tokCol}${costCol}`);
    }
    if (report.historyTotalCount > list.length) {
      lines.push(`  ${dim(w.moreTruncated(report.historyTotalCount - list.length))}`);
    }
  };

  const pushQuotasSection = (explicitView = false) => {
    const q = report.quotas;
    if (!q || !Array.isArray(q.pools) || q.pools.length === 0) {
      if (explicitView) {
        lines.push('', bold(w.quotaTitle), `  ${muted(w.quotaMissing)}`);
      }
      return;
    }
    const ageText = q.ageMs != null ? cliUsageFormatAge(q.ageMs, w) : '';
    const freshness = [ageText, q.isStale && w.quotaStale].filter(Boolean).join(' · ');
    lines.push('', `${bold(w.quotaTitle)}${freshness ? dim(` · ${freshness}`) : ''}`);
    const showUsed = report?.settings?.quotaDisplayMode === 'used';
    for (const p of q.pools) {
      const segs = [];
      if (p.remaining5hPct != null) {
        const displayPct = showUsed ? 100 - p.remaining5hPct : p.remaining5hPct;
        const pctLabel = showUsed ? `${w.quotaUsed} ${displayPct}%` : `${w.quotaRem} ${displayPct}%`;
        const cd = p.reset5hMs ? cliUsageFormatCountdown(p.reset5hMs, report.nowMs) : '';
        const filledCells = Math.max(0, Math.min(10, Math.round(displayPct / 10)));
        const bar = explicitView
          ? ` ${paint('█'.repeat(filledCells), cliUsageQuotaPctSgr(p.remaining5hPct))}${dim('░'.repeat(10 - filledCells))}`
          : '';
        segs.push(
          `5h ${paint(pctLabel, cliUsageQuotaPctSgr(p.remaining5hPct))}${bar}${cd ? dim(` ↻${cd}`) : ''}`
        );
      }
      if (p.remainingWeeklyPct != null) {
        const displayPct = showUsed ? 100 - p.remainingWeeklyPct : p.remainingWeeklyPct;
        const pctLabel = showUsed ? `${w.quotaUsed} ${displayPct}%` : `${w.quotaRem} ${displayPct}%`;
        const cd = p.resetWeeklyMs ? cliUsageFormatCountdown(p.resetWeeklyMs, report.nowMs) : '';
        segs.push(
          `${w.week} ${paint(pctLabel, cliUsageQuotaPctSgr(p.remainingWeeklyPct))}${cd ? dim(` ↻${cd}`) : ''}`
        );
      }
      lines.push(
        `  ${cliUsagePadRightCols(bold(cliUsageTruncateCols(p.poolKey, 13)), 14)}${segs.join(dim(' · '))}`
      );
    }
  };

  if (view === 'statement') {
    const { rows, summary } = report.statement;
    const visible = rows.slice(0, report.limit || 12);
    const metrics = (r) => [
      `${w.calls} ${r.calls}`, `↑${fmtTok(r.inputTokens)}`, `${w.cache} ${fmtTok(r.cacheReadTokens)}`,
      `↓${fmtTok(r.outputTokens)}`, paint(fmtBucketCost(r.costUsd, r.calls, r.unpricedCalls, true), pal.cost),
    ].join(' · ');
    lines.push(bold(`${w.statement} (${visible.length}/${summary.rowCount})`));
    for (const r of visible) {
      const label = r.archived ? w.deleted : r.title || w.untitled;
      const workspace = cliUsageTruncateCols(r.workspaceLabel || w.unbound, 22);
      lines.push(`  ${bold(workspace)}  ${dim(r.cascadeId.slice(0, 8))}  ${cliUsageTruncateCols(label, maxWidth - 36)}`);
      lines.push(`    ${cliUsageTruncateCols(r.model, 24)} · ${metrics(r)}`);
    }
    lines.push('', `${bold(w.total)}  ${metrics(summary)}`);
  } else if (view === 'history' && report.failedSessions) {
    const list = report.failedSessions;
    lines.push(bold(`${w.failed} (${list.length}/${report.failedSessionsTotalCount})`));
    for (const r of list) {
      const time = cliUsageFormatShortDateTime(r.failedAtMs, report.nowMs);
      const agent = r.isSubagent ? ` → ${w.subagents} ${r.cascadeId.slice(0, 8)}` : '';
      const src = w.srcLabels[r.appSource] || r.appSource;
      lines.push(`  ${dim(time)}  [${src}] ${r.rootCascadeId.slice(0, 8)}${agent}  #${r.stepIndex ?? '--'}`);
      const model = cliUsageTruncateCols(r.model, 22);
      lines.push(`    ${bold(r.anomalyCategory, pal.warn)} · ${model}  ${cliUsageTruncateCols(r.title, maxWidth - 38)}`);
    }
  } else if (view === 'history') {
    pushHistorySection();
  } else if (view === 'models') {
    pushModelsSection(report.limit || 12, true);
  } else if (view === 'steps') {
    pushSessionSection(true);
  } else if (view === 'quota') {
    pushQuotasSection(true);
  } else {
    pushSessionSection(false);
    pushWindowsSection();
    pushModelsSection(forHook ? 4 : 6, false);
    pushSourcesAndWorkspaces();
    pushQuotasSection(false);
  }

  if (report?.diagnostics?.liveScanTruncated) {
    lines.push('', dim(w.scanHint(report.diagnostics.liveScannedCount)));
  }
  if (forHook) {
    lines.push('', dim(w.hookFooter));
  }

  const finalLines =
    color && forHook ? lines.map((line) => `${pal.reset}${line}${pal.reset}`) : lines;
  const output = finalLines.join('\n');
  return useAscii ? cliUsageToAsciiSafe(output) : output;
}
