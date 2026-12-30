/**
 * @fileoverview Agent, conversation and live activity presentation.
 */

import { getEffectiveLocale, t } from '../i18n/index.js';

/**
 * 根据代理索引返回对应的微边框语义徽章样式类名。
 *
 * @param {number} [index=0]
 * @param {boolean} [isMain=false]
 * @returns {string}
 */
export function getAgentBadgeClass(index = 0, isMain = false) {
  if (isMain || index <= 0) return 'badge-main';
  const slot = ((index - 1) % 3) + 1;
  return `badge-sub-${slot}`;
}

function resolveStructuredAgentKind(agent) {
  if (!agent) return 'main';
  if (agent.agentKind) return agent.agentKind;
  if (agent.isMain) return 'main';
  if (agent.isSideQuestion || agent.typeName === 'side_question') return 'side_question';
  if (
    agent.typeName === 'worker' ||
    agent.typeName === 'swarm_worker' ||
    /^Swarm\s+Worker\s*\(/i.test(String(agent.role || ''))
  ) {
    return 'swarm_worker';
  }
  return 'subagent';
}

function normalizeSwarmMemberHandle(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return '';
  const wrapper = trimmed.match(/^Swarm\s+Worker\s*\(([^)]+)\)\s*$/i);
  const inner = (wrapper ? wrapper[1] : trimmed).replace(/^@+/, '').trim();
  if (
    !inner ||
    inner === '蜂群' ||
    inner === '工蜂' ||
    inner.toLowerCase() === 'swarm' ||
    inner.toLowerCase() === 'worker' ||
    inner.toLowerCase() === 'swarm worker'
  ) {
    return '';
  }
  return `@${inner}`;
}

/**
 * 基于结构化 `agentKind` / `agentOrdinal` 格式化主/子代理、蜂群节点或旁路提问的紧凑徽章文本（零正则反拆中文）。
 *
 * @param {object|null|undefined} agent
 * @returns {string}
 */
export function formatAgentBadgeText(agent) {
  if (!agent) return t('fmt.mainBadge');
  const kind = resolveStructuredAgentKind(agent);
  if (kind === 'all') return t('header.scopeAllShort');
  if (kind === 'main') return t('fmt.mainBadge');
  const isZhCn = getEffectiveLocale() === 'zh-CN';
  if (kind === 'side_question') {
    const ord = Number(agent.agentOrdinal || agent.sideIndex || 0);
    if (ord > 0) return t('fmt.sideBadge', { index: ord });
    if (isZhCn && agent.badgeText) return String(agent.badgeText);
    return t('fmt.sideBadgeShort');
  }
  if (kind === 'swarm_worker') {
    const ord = Number(agent.agentOrdinal || agent.index || 0);
    if (ord > 0) return t('fmt.swarmBadge', { index: ord });
    if (isZhCn && agent.badgeText) return String(agent.badgeText);
    return t('fmt.swarmBadgeShort');
  }
  const ord = Number(agent.agentOrdinal || agent.index || 0);
  if (ord > 0) return t('fmt.subBadge', { index: ord });
  if (isZhCn && agent.badgeText) return String(agent.badgeText);
  return t('fmt.subBadgeShort');
}

/**
 * 基于结构化 `agentKind` / `agentOrdinal` / `customRole` 格式化代理完整显示名称（零正则反拆中文）。
 *
 * @param {object|null|undefined} agent
 * @returns {string}
 */
export function formatAgentLabel(agent) {
  if (!agent) return t('fmt.mainAgent');
  const kind = resolveStructuredAgentKind(agent);
  if (kind === 'all') return t('header.scopeAll');
  if (kind === 'main') return t('fmt.mainAgent');

  const rawCustom =
    agent.customRole !== undefined
      ? String(agent.customRole || '').trim()
      : String(agent.role || '').trim();
  if (kind === 'side_question') {
    const ord = Number(agent.agentOrdinal || agent.sideIndex || 0);
    const baseLabel = ord > 0 ? `${t('fmt.sideQuestion')} #${ord}` : t('fmt.sideQuestion');
    const isGeneric =
      !rawCustom ||
      rawCustom === baseLabel ||
      rawCustom === agent.shortLabel ||
      rawCustom === t('fmt.sideQuestion') ||
      rawCustom === 'Side Question' ||
      rawCustom === 'side_question';
    return isGeneric ? baseLabel : `${baseLabel} · ${rawCustom}`;
  }

  if (kind === 'swarm_worker') {
    const ord = Number(agent.agentOrdinal || agent.index || 0);
    const baseLabel = ord > 0 ? `${t('fmt.swarmAgent')} #${ord}` : t('fmt.swarmAgent');
    const handle = normalizeSwarmMemberHandle(rawCustom || agent.role || '');
    if (!handle) return baseLabel;
    let auxSuffix = '';
    if (/^@monitor(?:-\d+)?$/i.test(handle)) {
      auxSuffix = ` (${t('fmt.swarmMonitorHint')})`;
    } else if (/^@narrator(?:-\d+)?$/i.test(handle)) {
      auxSuffix = ` (${t('fmt.swarmNarratorHint')})`;
    }
    return `${baseLabel} · ${handle}${auxSuffix}`;
  }

  const ord = Number(agent.agentOrdinal || agent.index || 0);
  const baseLabel = ord > 0 ? `${t('fmt.subAgent')} #${ord}` : t('fmt.subAgent');
  const isGeneric =
    !rawCustom ||
    rawCustom === baseLabel ||
    rawCustom === agent.shortLabel ||
    rawCustom === t('fmt.subAgent') ||
    rawCustom === 'Subagent';
  return isGeneric ? baseLabel : `${baseLabel} · ${rawCustom}`;
}

/**
 * 格式化会话选项右侧元信息（自适应区分纯蜂群、蜂群+子代理混合、常规子代理与单会话步数）。
 *
 * @param {object|null|undefined} conv
 * @returns {string}
 */
export function formatConversationMeta(conv) {
  if (!conv) return '';
  const main = Number(conv.stepCount || 0);
  const totalSubs = Number(conv.subagentCount || 0);
  const swarm = Number(conv.swarmCount || 0);
  const otherSubs = Math.max(0, totalSubs - swarm);
  const total = Number(conv.totalStepCount ?? conv.totalStepsAllAgents ?? main);
  if (swarm > 0 && otherSubs > 0) {
    return t('header.convMetaWithSwarmAndSubs', { main, swarm, subs: otherSubs, total });
  }
  if (swarm > 0) {
    return t('header.convMetaWithSwarm', { main, swarm, total });
  }
  if (totalSubs > 0) {
    return t('header.convMetaWithSubs', { main, subs: totalSubs, total });
  }
  return t('header.convMetaSteps', { count: main });
}

/**
 * 基于后端结构化 `actionKey` + `waitingApproval` 渲染实时动作短标题（兼容自定义 `label` 回退）。
 *
 * @param {object|null|undefined} act
 * @param {string} [fallbackKey='live.thinking']
 * @returns {string}
 */
export function formatLiveActivityLabel(act, fallbackKey = 'live.thinking') {
  if (!act || typeof act !== 'object') return t(fallbackKey);
  let baseLabel = '';
  if (act.actionKey) {
    const i18nKey = `live.act.${act.actionKey}`;
    const translated = t(i18nKey);
    if (translated && translated !== i18nKey) {
      baseLabel = translated;
    }
  }
  if (!baseLabel) {
    baseLabel = String(act.label || '').trim() || t(fallbackKey);
  }
  if (act.waitingApproval) {
    return t('live.act.awaitingApproval', { label: baseLabel });
  }
  return baseLabel;
}

export function formatLiveUploadBytes(rawBytes, { compact = false } = {}) {
  const bytes = Math.max(0, Number(rawBytes || 0));
  if (!Number.isFinite(bytes) || bytes < 1024) {
    return compact ? `${Math.round(bytes)}B` : `${Math.round(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    const num = kb >= 100 ? Math.round(kb) : kb.toFixed(1);
    return compact ? `${num}K` : `${num} KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    const mb = bytes / (1024 * 1024);
    const num = mb >= 100 ? Math.round(mb) : mb.toFixed(mb >= 10 ? 1 : 2);
    return compact ? `${num}M` : `${num} MB`;
  }
  const gb = (bytes / (1024 * 1024 * 1024)).toFixed(2);
  return compact ? `${gb}G` : `${gb} GB`;
}

export function formatLiveUploadDurationSec(durationMs) {
  const ms = Math.max(0, Number(durationMs || 0));
  if (!Number.isFinite(ms) || ms <= 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  return sec >= 10 ? `${sec.toFixed(1)}s` : `${sec.toFixed(2).replace(/0$/, '')}s`;
}

export function formatLiveUploadBadge(upload, { compact = false, includeSpeed = false } = {}) {
  if (!upload || typeof upload !== 'object') return '';
  const phase = String(upload.phase || 'done');
  const uploaded = Math.max(0, Number(upload.uploadedBytes || 0));
  const total = Math.max(0, Number(upload.totalBytes || 0));
  const speed = Math.max(0, Number(upload.speedBytesPerSec || 0));
  const speedSuffix =
    includeSpeed && speed > 0 ? ` · ${formatLiveUploadBytes(speed, { compact })}/s` : '';
  if (phase === 'uploading') {
    if (total > 0) {
      const upStr = formatLiveUploadBytes(uploaded, { compact: true });
      const totStr = formatLiveUploadBytes(total, { compact: true });
      const base = compact ? `↑${upStr}/${totStr}` : `↑ ${upStr}/${totStr}`;
      return `${base}${speedSuffix}`;
    }
    if (uploaded > 0) {
      const upStr = formatLiveUploadBytes(uploaded, { compact });
      const base = compact ? `↑${upStr}` : `↑ ${upStr}`;
      return `${base}${speedSuffix}`;
    }
    return '';
  }
  const doneBytes = total || uploaded;
  if (!(doneBytes > 0)) return '';
  const sizeStr = formatLiveUploadBytes(doneBytes, { compact });
  const base = compact ? `↑${sizeStr}` : `↑ ${sizeStr}`;
  return `${base}${speedSuffix}`;
}

export function formatLiveUploadSpeed(rawSpeedBps, { compact = false } = {}) {
  const speed = Number(rawSpeedBps || 0);
  if (!Number.isFinite(speed) || !(speed > 0)) return '';
  return `${formatLiveUploadBytes(speed, { compact })}/s`;
}

export function formatStepUploadCellText(rawBytes) {
  const bytes = Number(rawBytes || 0);
  if (!Number.isFinite(bytes) || !(bytes > 0)) return '';
  return formatLiveUploadBytes(bytes);
}

export function formatLiveUploadTooltip(upload) {
  if (!upload || typeof upload !== 'object') return '';
  const phase = String(upload.phase || 'done');
  const uploaded = Math.max(0, Number(upload.uploadedBytes || 0));
  const total = Math.max(0, Number(upload.totalBytes || 0));
  const speed = Math.max(0, Number(upload.speedBytesPerSec || 0));
  const durationMs = Math.max(0, Number(upload.durationMs || 0));
  if (phase === 'uploading') {
    const sizePart =
      total > 0
        ? `${formatLiveUploadBytes(uploaded)} / ${formatLiveUploadBytes(total)}`
        : formatLiveUploadBytes(uploaded);
    const speedPart = speed > 0 ? ` · ${formatLiveUploadBytes(speed)}/s` : '';
    return `${t('live.act.uploading')} ${sizePart}${speedPart}`;
  }
  const doneBytes = total || uploaded;
  if (!(doneBytes > 0)) return '';
  const parts = [t('live.uploadTipSize', { size: formatLiveUploadBytes(doneBytes) })];
  const durStr = formatLiveUploadDurationSec(durationMs);
  if (durStr) parts.push(t('live.uploadTipDuration', { duration: durStr }));
  if (speed > 0) parts.push(t('live.uploadTipSpeed', { speed: `${formatLiveUploadBytes(speed)}/s` }));
  return parts.join(' · ');
}

export function getLatestUploadSignature(upload) {
  if (!upload || typeof upload !== 'object') return '';
  const uploaded = Math.floor(Number(upload.uploadedBytes || 0));
  const total = Math.floor(Number(upload.totalBytes || 0));
  if (!(uploaded > 0) && !(total > 0)) return '';
  return `${upload.id || ''}:${upload.phase || ''}:${uploaded}:${total}:${Math.round(Number(upload.speedBytesPerSec || 0))}:${Math.floor(Number(upload.durationMs || 0))}`;
}

/**
 * 基于后端结构化 `detailKey` 渲染实时动作补充说明（兼容自由文本 `detail`）。
 *
 * @param {object|null|undefined} act
 * @returns {string}
 */
export function formatLiveActivityDetail(act) {
  if (!act || typeof act !== 'object') return '';
  if (act.detailKey === 'compaction_resuming') {
    return t('live.act.compactionResuming');
  }
  if (act.detailKey === 'upload_completed') {
    const up = act.uploadProgress;
    const doneBytes = Number(up?.totalBytes || up?.uploadedBytes || 0);
    if (doneBytes > 0) {
      return t('live.uploadCompleted', { size: formatLiveUploadBytes(doneBytes) });
    }
  }
  if (act.actionKey === 'uploading' && act.uploadProgress && typeof act.uploadProgress === 'object') {
    const uploaded = Number(act.uploadProgress.uploadedBytes || 0);
    const total = Number(act.uploadProgress.totalBytes || 0);
    const speed = Number(act.uploadProgress.speedBytesPerSec || 0);
    const sizePart =
      total > 0
        ? `${formatLiveUploadBytes(uploaded)} / ${formatLiveUploadBytes(total)}`
        : formatLiveUploadBytes(uploaded);
    return speed > 0 ? `${sizePart} · ${formatLiveUploadBytes(speed)}/s` : sizePart;
  }
  return String(act.detail || '');
}

/**
 * 为 `liveActivity.taskSteps` 生成稳定的轻量级变更签名，供遥测等价判断与列表键控复用。
 *
 * @param {object|null|undefined} taskSteps
 * @returns {string}
 */
export function getTaskStepsSignature(taskSteps) {
  if (!taskSteps || typeof taskSteps !== 'object' || !(Number(taskSteps.total) > 0)) {
    return '';
  }
  const items = Array.isArray(taskSteps.items) ? taskSteps.items : [];
  const itemsPart = items
    .map((it) => `${String(it?.status || 'pending')[0] || 'p'}:${String(it?.title || '')}`)
    .join('|');
  return `${Number(taskSteps.done || 0)}/${Number(taskSteps.total || 0)}:${Number(taskSteps.inProgress || 0)}:${Number(taskSteps.failed || 0)}:${Number(taskSteps.skipped || 0)}:${String(taskSteps.currentTitle || '')}:${itemsPart}`;
}

/**
 * 格式化任务步骤清单的紧凑状态文案（如 `步骤 2/5`）。
 *
 * @param {object|null|undefined} taskSteps
 * @returns {string}
 */
export function formatLiveTaskStepsProgress(taskSteps) {
  if (!taskSteps || !(Number(taskSteps.total) > 0)) return '';
  return t('live.stepsProgress', {
    done: Math.max(0, Number(taskSteps.done || 0)),
    total: Math.max(1, Number(taskSteps.total || 0)),
  });
}
