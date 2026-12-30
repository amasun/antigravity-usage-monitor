/**
 * @fileoverview CloudCode 上游响应与生成请求的无状态归一化、脱敏嗅探及实验参数改写辅助函数 (`cloudcode-rewrites.mjs`)。
 */

import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import {
  countDeveloperExperimentOverrides,
  normalizeDeveloperExperimentOverrides,
} from '../settings/schema.mjs';
import {
  CC_UPLOAD_STEP_MAX_SPAN_MS,
  buildUploadProgressLiveActivity,
  ccUploadCanOverlayActivity,
  ccUploadCloneActiveConversationWithOverlays,
  correlateUploadsToSteps,
  createCloudCodeUploadTracker,
  formatCloudCodeUploadBytes,
  isAuxiliarySafetyMonitorUpload,
  toLatestUploadView,
} from './cloudcode-upload-tracker.mjs';

const CC_PROXY_CHECKPOINTER_KEY = 'CASCADE_USE_EXPERIMENT_CHECKPOINTER';
const CC_PROXY_CHECKPOINTER_PREFIX = `${CC_PROXY_CHECKPOINTER_KEY}/`;
const CC_PROXY_RAW_CATALOG_MAX_MODELS = 128;
const CC_PROXY_RAW_CATALOG_MAX_EXPS = 96;
const CC_PROXY_MAX_SYS_PROMPT_CHARS = 24 * 1024;

export function cloneBoundedUpstreamModelsCatalog(modelsMap) {
  if (!modelsMap || typeof modelsMap !== 'object' || Array.isArray(modelsMap)) {
    return null;
  }
  const out = {};
  let modelCount = 0;
  for (const [modelKey, entry] of Object.entries(modelsMap)) {
    if (modelCount >= CC_PROXY_RAW_CATALOG_MAX_MODELS) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rawExps = entry?.modelExperiments?.experiments;
    const clonedExps = {};
    if (rawExps && typeof rawExps === 'object' && !Array.isArray(rawExps)) {
      let expCount = 0;
      for (const [expKey, expVal] of Object.entries(rawExps)) {
        if (expCount >= CC_PROXY_RAW_CATALOG_MAX_EXPS) break;
        if (expVal && typeof expVal === 'object' && !Array.isArray(expVal)) {
          clonedExps[expKey] = { ...expVal };
        } else {
          clonedExps[expKey] = expVal;
        }
        expCount += 1;
      }
    }
    out[modelKey] = {
      model: typeof entry.model === 'string' ? entry.model : '',
      displayName: typeof entry.displayName === 'string' ? entry.displayName : '',
      maxTokens: Number.isFinite(entry.maxTokens) ? entry.maxTokens : undefined,
      maxOutputTokens: Number.isFinite(entry.maxOutputTokens) ? entry.maxOutputTokens : undefined,
      thinkingLevel: Number.isFinite(entry.thinkingLevel) ? entry.thinkingLevel : undefined,
      disabled: entry.disabled === true,
      tagTitle: typeof entry.tagTitle === 'string' ? entry.tagTitle : '',
      tagDescription: typeof entry.tagDescription === 'string' ? entry.tagDescription : '',
      ignoreExperiments: Array.isArray(entry.ignoreExperiments)
        ? entry.ignoreExperiments.slice(0, CC_PROXY_RAW_CATALOG_MAX_EXPS).map((x) => String(x || ''))
        : [],
      modelExperiments: { experiments: clonedExps },
    };
    modelCount += 1;
  }
  return out;
}

function parseCcProxyPositiveLimit(rawValue) {
  const num = Number(rawValue);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

/**
 * 从模型目录（`GetAvailableModels` 或 `/v1internal:fetchAvailableModels` 的 `models` 映射）中
 * 提取各模型上游原始的 `CASCADE_USE_EXPERIMENT_CHECKPOINTER.max_token_limit`。
 *
 * @param {Record<string, any>|null|undefined} modelsMap
 * @returns {Record<string, number>}
 */
export function extractUpstreamCheckpointDefaults(modelsMap) {
  const defaultsByModelId = {};
  if (!modelsMap || typeof modelsMap !== 'object' || Array.isArray(modelsMap)) {
    return defaultsByModelId;
  }
  for (const entry of Object.values(modelsMap)) {
    const modelId = typeof entry?.model === 'string' ? entry.model.trim() : '';
    if (!modelId) continue;
    const rawStr = entry?.modelExperiments?.experiments?.[CC_PROXY_CHECKPOINTER_KEY]?.stringValue;
    if (typeof rawStr !== 'string' || !rawStr.trim()) continue;
    try {
      const parsed = JSON.parse(rawStr);
      const lim = parseCcProxyPositiveLimit(parsed?.max_token_limit ?? parsed?.maxTokenLimit);
      if (lim !== null) {
        defaultsByModelId[modelId] = lim;
      }
    } catch {
      // 忽略非法 JSON
    }
  }
  return defaultsByModelId;
}

/**
 * 按解析后的 `rulesByModelId`（键为 `MODEL_*` 枚举 ID，值为数值 token 上限或命名档位）
 * 原地改写 `/v1internal:fetchAvailableModels` 响应体中的 `CASCADE_USE_EXPERIMENT_CHECKPOINTER`
 * 与开发者实验覆盖项。
 *
 * @param {any} fetchResp
 * @param {Record<string, number|string>} rulesByModelId
 * @param {Record<string, any>} [developerOverrides]
 * @returns {{ modified: boolean, applied: Array<{ modelKey: string, modelId: string, prevLimit: number|null, nextRule: number|string }>, devApplied: Array<{ modelKey: string, modelId: string }>, defaultsByModelId: Record<string, number> }}
 */
export function rewriteFetchAvailableModelsPayload(
  fetchResp,
  rulesByModelId,
  developerOverrides = {}
) {
  const models = fetchResp?.models;
  const defaultsByModelId = extractUpstreamCheckpointDefaults(models);
  const cleanDevOverrides = normalizeDeveloperExperimentOverrides(developerOverrides);
  const hasDevOverrides = countDeveloperExperimentOverrides(cleanDevOverrides) > 0;
  const hasContextRules = Boolean(
    rulesByModelId &&
      typeof rulesByModelId === 'object' &&
      !Array.isArray(rulesByModelId) &&
      Object.keys(rulesByModelId).length > 0
  );
  if (
    !models ||
    typeof models !== 'object' ||
    Array.isArray(models) ||
    (!hasContextRules && !hasDevOverrides)
  ) {
    return { modified: false, applied: [], devApplied: [], defaultsByModelId };
  }

  const applied = [];
  if (hasContextRules) {
    for (const [modelKey, entry] of Object.entries(models)) {
      if (!entry || typeof entry !== 'object') continue;
      const modelId = typeof entry.model === 'string' ? entry.model.trim() : '';
      if (!modelId || !Object.prototype.hasOwnProperty.call(rulesByModelId, modelId)) continue;
      const rule = rulesByModelId[modelId];
      const isNumericRule = typeof rule === 'number' && Number.isSafeInteger(rule) && rule > 0;
      const isNamedRule = typeof rule === 'string' && rule.trim().length > 0;
      if (!isNumericRule && !isNamedRule) continue;

      if (!entry.modelExperiments || typeof entry.modelExperiments !== 'object') {
        entry.modelExperiments = {};
      }
      if (
        !entry.modelExperiments.experiments ||
        typeof entry.modelExperiments.experiments !== 'object'
      ) {
        entry.modelExperiments.experiments = {};
      }
      const expMap = entry.modelExperiments.experiments;
      const ckKeys = Object.keys(expMap).filter(
        (k) => k === CC_PROXY_CHECKPOINTER_KEY || k.startsWith(CC_PROXY_CHECKPOINTER_PREFIX)
      );
      if (!ckKeys.includes(CC_PROXY_CHECKPOINTER_KEY)) {
        ckKeys.unshift(CC_PROXY_CHECKPOINTER_KEY);
      }

      const prevLimit = defaultsByModelId[modelId] ?? null;
      if (isNumericRule) {
        for (const ckKey of ckKeys) {
          const prevRaw = expMap[ckKey]?.stringValue;
          let ckObj = {};
          if (typeof prevRaw === 'string' && prevRaw.trim()) {
            try {
              const parsed = JSON.parse(prevRaw);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                ckObj = parsed;
              }
            } catch {
              ckObj = {};
            }
          }
          ckObj.max_token_limit = String(rule);
          delete ckObj.maxTokenLimit;
          expMap[ckKey] = {
            ...(expMap[ckKey] && typeof expMap[ckKey] === 'object' ? expMap[ckKey] : {}),
            stringValue: JSON.stringify(ckObj),
          };
        }
      } else {
        const variantKey = `${CC_PROXY_CHECKPOINTER_PREFIX}context-window_${rule.trim()}`;
        const variantRaw = expMap[variantKey]?.stringValue;
        if (typeof variantRaw !== 'string' || !variantRaw.trim()) {
          continue;
        }
        for (const ckKey of ckKeys) {
          expMap[ckKey] = {
            ...(expMap[ckKey] && typeof expMap[ckKey] === 'object' ? expMap[ckKey] : {}),
            stringValue: variantRaw,
          };
        }
      }

      if (Array.isArray(entry.ignoreExperiments)) {
        entry.ignoreExperiments = entry.ignoreExperiments.filter(
          (x) =>
            x !== CC_PROXY_CHECKPOINTER_KEY &&
            !String(x || '').startsWith(CC_PROXY_CHECKPOINTER_PREFIX) &&
            x !== 'checkpoint-variant'
        );
      }

      applied.push({ modelKey, modelId, prevLimit, nextRule: rule });
    }
  }

  const devApplied = [];
  if (hasDevOverrides) {
    const globalSpec = cleanDevOverrides['*'] || null;
    for (const [modelKey, entry] of Object.entries(models)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const modelId = typeof entry.model === 'string' ? entry.model.trim() : '';
      const keySpec = cleanDevOverrides[modelKey] || null;
      const enumSpec =
        modelId && modelId !== modelKey ? cleanDevOverrides[modelId] || null : null;
      const specs = [globalSpec, keySpec, enumSpec].filter(Boolean);
      if (specs.length === 0) continue;

      let modelTouched = false;
      for (const spec of specs) {
        if (spec.unignore.length > 0 && Array.isArray(entry.ignoreExperiments)) {
          const beforeLen = entry.ignoreExperiments.length;
          if (spec.unignore.includes('*')) {
            entry.ignoreExperiments = [];
          } else {
            const unignoreSet = new Set(spec.unignore);
            entry.ignoreExperiments = entry.ignoreExperiments.filter(
              (item) => !unignoreSet.has(String(item || ''))
            );
          }
          if (entry.ignoreExperiments.length !== beforeLen) {
            modelTouched = true;
          }
        }

        const expEntries = Object.entries(spec.experiments);
        if (expEntries.length === 0) continue;
        for (const [expKey, rule] of expEntries) {
          if (rule.mode === 'delete') {
            if (
              entry.modelExperiments?.experiments &&
              Object.prototype.hasOwnProperty.call(entry.modelExperiments.experiments, expKey)
            ) {
              delete entry.modelExperiments.experiments[expKey];
              modelTouched = true;
            }
            continue;
          }

          if (!entry.modelExperiments || typeof entry.modelExperiments !== 'object') {
            entry.modelExperiments = {};
          }
          if (
            !entry.modelExperiments.experiments ||
            typeof entry.modelExperiments.experiments !== 'object'
          ) {
            entry.modelExperiments.experiments = {};
          }
          const expMap = entry.modelExperiments.experiments;
          const prevCell =
            expMap[expKey] && typeof expMap[expKey] === 'object' && !Array.isArray(expMap[expKey])
              ? expMap[expKey]
              : {};
          const nextCell = {};
          if (rule.valueType === 'bool') {
            nextCell.boolValue = rule.value === 'true';
          } else if (rule.valueType === 'int') {
            if (Object.prototype.hasOwnProperty.call(prevCell, 'numValue')) {
              nextCell.numValue = Number(rule.value);
            } else {
              nextCell.intValue =
                typeof prevCell.intValue === 'number' ? Number(rule.value) : String(rule.value);
            }
          } else if (rule.valueType === 'double') {
            if (Object.prototype.hasOwnProperty.call(prevCell, 'numValue')) {
              nextCell.numValue = Number(rule.value);
            } else {
              nextCell.doubleValue = Number(rule.value);
            }
          } else {
            nextCell.stringValue = String(rule.value ?? '');
          }
          expMap[expKey] = nextCell;
          if (Array.isArray(entry.ignoreExperiments)) {
            entry.ignoreExperiments = entry.ignoreExperiments.filter(
              (item) => String(item || '') !== expKey
            );
          }
          modelTouched = true;
        }
      }

      if (modelTouched) {
        devApplied.push({ modelKey, modelId: modelId || modelKey });
      }
    }
  }

  return {
    modified: applied.length > 0 || devApplied.length > 0,
    applied,
    devApplied,
    defaultsByModelId,
  };
}

export function rewriteListExperimentsPayload(listResp, developerOverrides = {}) {
  if (!listResp || typeof listResp !== 'object' || Array.isArray(listResp)) {
    return { modified: false, appliedCount: 0, rawFlags: [] };
  }
  const rawList = Array.isArray(listResp.flags) ? listResp.flags : [];
  const rawFlags = [];
  for (const f of rawList.slice(0, 256)) {
    if (!f || typeof f !== 'object' || typeof f.name !== 'string') continue;
    const cleanName = f.name.trim();
    if (!cleanName) continue;
    let valType = 'string';
    let valStr = '';
    if (typeof f.boolValue === 'boolean') {
      valType = 'bool';
      valStr = f.boolValue ? 'true' : 'false';
    } else if (f.intValue !== undefined && f.intValue !== null) {
      valType = 'int';
      valStr = String(f.intValue);
    } else if (typeof f.floatValue === 'number') {
      valType = 'double';
      valStr = String(f.floatValue);
    } else if (typeof f.stringValue === 'string') {
      valType = 'string';
      valStr = f.stringValue;
    } else if (Array.isArray(f.stringListValue?.values)) {
      valType = 'json';
      valStr = JSON.stringify(f.stringListValue.values);
    } else if (Array.isArray(f.int32ListValue?.values)) {
      valType = 'json';
      valStr = JSON.stringify(f.int32ListValue.values);
    }
    rawFlags.push({ name: cleanName, valueType: valType, value: valStr });
  }

  const cleanDev = normalizeDeveloperExperimentOverrides(developerOverrides);
  const globalSpec = cleanDev['*'];
  if (!globalSpec) {
    return { modified: false, appliedCount: 0, rawFlags };
  }

  const expEntries = Object.entries(globalSpec.experiments || {});
  const unignoreSet = new Set(globalSpec.unignore || []);
  if (expEntries.length === 0 && unignoreSet.size === 0) {
    return { modified: false, appliedCount: 0, rawFlags };
  }

  let modified = false;
  let appliedCount = 0;
  let nextFlags = Array.isArray(listResp.flags) ? [...listResp.flags] : [];

  if (Array.isArray(listResp.filteredFlags) && unignoreSet.size > 0) {
    const beforeLen = listResp.filteredFlags.length;
    listResp.filteredFlags = unignoreSet.has('*')
      ? []
      : listResp.filteredFlags.filter((it) => !unignoreSet.has(String(it?.name || '')));
    if (listResp.filteredFlags.length !== beforeLen) {
      modified = true;
    }
  }

  for (const [expKey, rule] of expEntries) {
    if (rule.mode === 'delete') {
      const filtered = nextFlags.filter((it) => String(it?.name || '') !== expKey);
      if (filtered.length !== nextFlags.length) {
        nextFlags = filtered;
        modified = true;
        appliedCount += 1;
      }
      continue;
    }
    const nextEntry = { name: expKey };
    if (rule.valueType === 'bool') {
      nextEntry.boolValue = rule.value === 'true';
    } else if (rule.valueType === 'int') {
      nextEntry.intValue = String(rule.value);
    } else if (rule.valueType === 'double') {
      nextEntry.floatValue = Number(rule.value);
    } else {
      nextEntry.stringValue = String(rule.value ?? '');
    }
    const existIdx = nextFlags.findIndex((it) => String(it?.name || '') === expKey);
    if (existIdx >= 0) {
      nextFlags[existIdx] = nextEntry;
    } else {
      nextFlags.push(nextEntry);
    }
    if (Array.isArray(listResp.filteredFlags)) {
      listResp.filteredFlags = listResp.filteredFlags.filter(
        (it) => String(it?.name || '') !== expKey
      );
    }
    modified = true;
    appliedCount += 1;
  }

  if (modified) {
    listResp.flags = nextFlags;
  }
  return { modified, appliedCount, rawFlags };
}

export function extractSanitizedGenerateRequestSummary(parsed, endpointName = 'streamGenerateContent') {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const inner =
    parsed.request && typeof parsed.request === 'object' && !Array.isArray(parsed.request)
      ? parsed.request
      : parsed;
  const rawModel = String(parsed.model || inner.model || 'unknown')
    .replace(/^models\//, '')
    .trim();
  const model = rawModel || 'unknown';

  const sysObj =
    inner.systemInstruction ??
    inner.system_instruction ??
    parsed.systemInstruction ??
    parsed.system_instruction ??
    null;
  let sysText = '';
  if (typeof sysObj === 'string') {
    sysText = sysObj;
  } else if (sysObj && typeof sysObj === 'object' && Array.isArray(sysObj.parts)) {
    sysText = sysObj.parts
      .map((p) => (typeof p?.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n\n');
  }

  const toolNames = [];
  const seenTools = new Set();
  const rawTools = Array.isArray(inner.tools) ? inner.tools : [];
  for (const toolGroup of rawTools) {
    if (!toolGroup || typeof toolGroup !== 'object') continue;
    const decls = Array.isArray(toolGroup.functionDeclarations)
      ? toolGroup.functionDeclarations
      : Array.isArray(toolGroup.function_declarations)
        ? toolGroup.function_declarations
        : [];
    for (const fn of decls) {
      const fnName = String(fn?.name || '').trim();
      if (fnName && !seenTools.has(fnName) && toolNames.length < 120) {
        seenTools.add(fnName);
        toolNames.push(fnName);
      }
    }
    for (const builtinTool of ['googleSearch', 'urlContext', 'codeExecution']) {
      if (toolGroup[builtinTool] && !seenTools.has(builtinTool) && toolNames.length < 120) {
        seenTools.add(builtinTool);
        toolNames.push(builtinTool);
      }
    }
  }

  const gen =
    (inner.generationConfig && typeof inner.generationConfig === 'object'
      ? inner.generationConfig
      : inner.generation_config && typeof inner.generation_config === 'object'
        ? inner.generation_config
        : {}) || {};
  const thinkCfg = gen.thinkingConfig || gen.thinking_config || {};
  const generationConfig = {};
  if (Number.isFinite(Number(gen.maxOutputTokens ?? gen.max_output_tokens))) {
    generationConfig.maxOutputTokens = Number(gen.maxOutputTokens ?? gen.max_output_tokens);
  }
  if (Number.isFinite(Number(gen.temperature))) {
    generationConfig.temperature = Number(gen.temperature);
  }
  const thinkBudget = thinkCfg.thinkingBudget ?? thinkCfg.thinking_budget;
  if (thinkBudget !== undefined && thinkBudget !== null) {
    generationConfig.thinkingBudget = Number(thinkBudget);
  }
  const thinkLevel = thinkCfg.thinkingLevel ?? thinkCfg.thinking_level;
  if (thinkLevel !== undefined && thinkLevel !== null && thinkLevel !== '') {
    generationConfig.thinkingLevel = String(thinkLevel);
  }

  if (!sysText && toolNames.length === 0 && Object.keys(generationConfig).length === 0) {
    return null;
  }

  return {
    model,
    endpoint: endpointName,
    capturedAtMs: Date.now(),
    systemPromptChars: sysText.length,
    systemPromptHash: sysText
      ? createHash('sha256').update(sysText).digest('hex').slice(0, 12)
      : '',
    systemPromptTruncated: sysText.length > CC_PROXY_MAX_SYS_PROMPT_CHARS,
    systemPromptText: sysText.slice(0, CC_PROXY_MAX_SYS_PROMPT_CHARS),
    toolCount: toolNames.length,
    toolNames,
    generationConfig,
  };
}

export function extractPassivePolicySnapshotPatch(methodName, parsed, capturedAtMs = Date.now()) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (methodName === 'loadCodeAssist') {
    return {
      loadCodeAssist: {
        capturedAtMs,
        tierId: String(parsed?.currentTier?.id || parsed?.currentTier?.name || ''),
        allowedTiers: Array.isArray(parsed?.allowedTiers) ? parsed.allowedTiers.length : 0,
      },
    };
  }
  if (methodName === 'listModelConfigs') {
    return {
      listModelConfigs: {
        capturedAtMs,
        defaultModel: String(
          parsed?.defaultAgentModelConfig?.model ||
            parsed?.defaultAgentModelConfig?.displayName ||
            ''
        ),
        allowedCount: Array.isArray(parsed?.allowedModelConfigs)
          ? parsed.allowedModelConfigs.length
          : 0,
      },
    };
  }
  if (methodName === 'battleModeOverrides') {
    return {
      battleModeOverrides: {
        capturedAtMs,
        shouldOverride: Boolean(parsed?.shouldOverride),
        overrideModelIds: Array.isArray(parsed?.overrideModelIds)
          ? parsed.overrideModelIds.slice(0, 12).map((x) => String(x || ''))
          : [],
      },
    };
  }
  if (methodName === 'fetchCodeCustomizationState') {
    return {
      fetchCodeCustomizationState: {
        capturedAtMs,
        keys: Object.keys(parsed).slice(0, 16),
      },
    };
  }
  return null;
}

export function buildObservedCloudCodeTrafficSnapshot({
  blockedTelemetryCount = 0,
  rewrittenRequestsCount = 0,
  endpointStatsMap,
  observedPromptsMap,
  upstreamListExperiments = null,
  observedPolicies = {},
} = {}) {
  const endpoints = endpointStatsMap
    ? Array.from(endpointStatsMap.values())
        .map((e) => ({ ...e }))
        .sort((a, b) => b.count - a.count || b.lastAtMs - a.lastAtMs)
    : [];
  const prompts = observedPromptsMap
    ? Array.from(observedPromptsMap.values())
        .map((p) => ({
          ...p,
          toolNames: [...p.toolNames],
          generationConfig: { ...p.generationConfig },
        }))
        .sort((a, b) => b.capturedAtMs - a.capturedAtMs)
    : [];
  return {
    blockedTelemetryCount,
    rewrittenRequestsCount,
    observedPromptsCount: prompts.length,
    endpoints,
    prompts,
    cloudExperiments: upstreamListExperiments
      ? {
          capturedAtMs: upstreamListExperiments.capturedAtMs,
          experimentIds: [...upstreamListExperiments.experimentIds],
          filteredFlagsCount: upstreamListExperiments.filteredFlagsCount,
          flags: upstreamListExperiments.flags.map((f) => ({ ...f })),
        }
      : null,
    policySnapshots: { ...observedPolicies },
  };
}

export function sanitizeCcProxyRules(rulesByModelId) {
  const out = {};
  if (!rulesByModelId || typeof rulesByModelId !== 'object' || Array.isArray(rulesByModelId)) {
    return out;
  }
  for (const [modelId, value] of Object.entries(rulesByModelId)) {
    if (!modelId) continue;
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
      out[modelId] = value;
    } else if (typeof value === 'string' && value.trim().length > 0) {
      out[modelId] = value.trim();
    }
  }
  return out;
}

export function canonicalizeCcProxyRules(rules) {
  const keys = Object.keys(rules).sort();
  return JSON.stringify(keys.map((k) => [k, rules[k]]));
}

export function decompressCcProxyBody(zlib, buf, encoding) {
  const enc = String(encoding || '').toLowerCase();
  if (enc.includes('gzip')) return zlib.gunzipSync(buf);
  if (enc.includes('deflate')) return zlib.inflateSync(buf);
  if (enc.includes('br')) return zlib.brotliDecompressSync(buf);
  return buf;
}

const CC_UPLOAD_HISTORY_MAX_ITEMS = 200;
const CC_UPLOAD_HISTORY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const CC_UPLOAD_HISTORY_FILENAME = 'cloudcode-upload-history.json';

export function resolveCloudCodeUploadHistoryPath(stateFilePath) {
  const raw = String(stateFilePath || '').trim();
  if (!raw) return '';
  return join(dirname(raw), CC_UPLOAD_HISTORY_FILENAME);
}

export function sanitizePersistedUploadHistory(
  raw,
  {
    maxItems = CC_UPLOAD_HISTORY_MAX_ITEMS,
    maxAgeMs = CC_UPLOAD_HISTORY_MAX_AGE_MS,
    nowMs = Date.now(),
  } = {}
) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.records) ? raw.records : [];
  if (list.length === 0) return [];
  const limit = Math.max(1, Math.floor(Number(maxItems || CC_UPLOAD_HISTORY_MAX_ITEMS)));
  const minTs = nowMs - Math.max(60_000, Number(maxAgeMs || CC_UPLOAD_HISTORY_MAX_AGE_MS));
  const maxTs = nowMs + 60_000;
  const dedup = new Map();
  for (let i = 0; i < list.length; i += 1) {
    const rec = list[i];
    if (!rec || typeof rec !== 'object') continue;
    const totalBytes = Math.floor(Number(rec.totalBytes || rec.uploadedBytes || 0));
    const startedAtMs = Math.floor(Number(rec.startedAtMs || 0));
    if (!(totalBytes > 0) || !(startedAtMs > 0)) continue;
    if (startedAtMs < minTs || startedAtMs > maxTs) continue;
    const id = String(rec.id || '').trim().slice(0, 64) || `up_${startedAtMs}_${totalBytes}`;
    const endpoint = String(rec.endpoint || 'streamGenerateContent').trim().slice(0, 64);
    const uploadDoneAtMs = Math.max(startedAtMs, Math.floor(Number(rec.uploadDoneAtMs || startedAtMs)));
    const completedAtMs = Math.max(uploadDoneAtMs, Math.floor(Number(rec.completedAtMs || uploadDoneAtMs)));
    const durationMs = Math.max(0, Math.floor(Number(rec.durationMs || 0)));
    const speedBytesPerSec = Math.max(0, Math.round(Number(rec.speedBytesPerSec || 0)));
    const model = String(rec.model || '').trim().toLowerCase().slice(0, 96);
    const cascadeId = String(rec.cascadeId || '').trim().toLowerCase().slice(0, 64);
    const cascadeIdExplicit = Boolean(cascadeId && rec.cascadeIdExplicit === true);
    dedup.set(id, {
      id,
      endpoint,
      phase: 'done',
      uploadedBytes: totalBytes,
      totalBytes,
      percent: 100,
      speedBytesPerSec,
      durationMs,
      startedAtMs,
      uploadDoneAtMs,
      completedAtMs,
      ...(model ? { model } : {}),
      ...(cascadeId ? { cascadeId, cascadeIdExplicit } : {}),
    });
  }
  const normalized = Array.from(dedup.values()).sort((a, b) => a.startedAtMs - b.startedAtMs);
  return normalized.length > limit ? normalized.slice(normalized.length - limit) : normalized;
}

export function loadPersistedUploadHistory(filePath, loadJsonFn, opts = {}) {
  if (!filePath || typeof loadJsonFn !== 'function') return [];
  try {
    return sanitizePersistedUploadHistory(loadJsonFn(filePath, null), opts);
  } catch {
    return [];
  }
}

export function savePersistedUploadHistory(filePath, records, saveJsonFn, opts = {}) {
  if (!filePath || typeof saveJsonFn !== 'function') return false;
  try {
    const nowMs = Number(opts.nowMs || Date.now());
    const clean = sanitizePersistedUploadHistory(records, { ...opts, nowMs });
    saveJsonFn(filePath, { version: 1, updatedAtMs: nowMs, records: clean });
    return true;
  } catch {
    return false;
  }
}

export function createUploadHistoryPersister({
  stateFilePath = '',
  loadJsonFn = null,
  saveJsonFn = null,
  debounceMs = 1500,
} = {}) {
  const filePath = resolveCloudCodeUploadHistoryPath(stateFilePath);
  let timer = null;
  let dirty = false;
  let getRecordsFn = () => [];
  const flush = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!dirty || !filePath) return false;
    dirty = false;
    return savePersistedUploadHistory(filePath, getRecordsFn(), saveJsonFn);
  };
  const schedule = () => {
    if (!filePath) return;
    dirty = true;
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, debounceMs);
    timer?.unref?.();
  };
  return {
    filePath,
    loadInitial: () => loadPersistedUploadHistory(filePath, loadJsonFn),
    bindGetter: (fn) => {
      if (typeof fn === 'function') getRecordsFn = fn;
    },
    schedule,
    flush,
  };
}

const CC_UPLOAD_RECENT_UNBOUND_TTL_MS = 10 * 60_000;

export function applyActiveUploadsToRunningViews(
  runningConversations,
  activeUploadsOrHistory,
  activeConversation = null
) {
  const isHistoryObj =
    activeUploadsOrHistory &&
    typeof activeUploadsOrHistory === 'object' &&
    !Array.isArray(activeUploadsOrHistory);
  const activeUploads = isHistoryObj
    ? Array.isArray(activeUploadsOrHistory.active)
      ? activeUploadsOrHistory.active
      : []
    : Array.isArray(activeUploadsOrHistory)
      ? activeUploadsOrHistory
      : [];
  const recentUploads = isHistoryObj && Array.isArray(activeUploadsOrHistory.recent)
    ? activeUploadsOrHistory.recent
    : [];
  const bindCascadeId =
    isHistoryObj && typeof activeUploadsOrHistory.bindCascadeId === 'function'
      ? activeUploadsOrHistory.bindCascadeId
      : null;

  if (activeUploads.length === 0 && recentUploads.length === 0) {
    return activeConversation;
  }

  const nowMs = Date.now();
  const targets = [];
  const targetsByLower = new Map();
  const knownConversationIds = new Set();
  const registerKnownId = (rawId) => {
    const lower = String(rawId || '').trim().toLowerCase();
    if (lower) knownConversationIds.add(lower);
    return lower;
  };
  if (activeConversation && typeof activeConversation === 'object') {
    registerKnownId(activeConversation.cascadeId);
    for (const ag of activeConversation.agents || []) registerKnownId(ag?.cascadeId);
  }

  const overlaidByCidLower = new Map();
  const latestUploadByCidLower = new Map();
  const runningList = Array.isArray(runningConversations) ? runningConversations : [];
  for (const conv of runningList) {
    if (!conv) continue;
    const cidLower = registerKnownId(conv.cascadeId);
    if (conv.isMainRunning) {
      const target = {
        cidLower,
        model: String(conv.model || '').trim().toLowerCase(),
        isSelected: Boolean(conv.isCurrentSelected),
        lastModifiedMs: Number(conv.lastModifiedMs || 0),
        getAct: () => conv.mainActivity,
        setAct: (next) => {
          conv.mainActivity = next;
          if (cidLower) overlaidByCidLower.set(cidLower, next);
        },
        setLatestUpload: (uView) => {
          if (!uView) return;
          conv.latestUpload = uView;
          target.currentUpload = uView;
          if (cidLower) latestUploadByCidLower.set(cidLower, uView);
        },
        matched: false,
        hasUpload: false,
        hasActiveUpload: false,
        currentUpload: null,
      };
      targets.push(target);
      if (cidLower) targetsByLower.set(cidLower, target);
    }
    for (const sub of conv.subagents || []) {
      if (!sub) continue;
      const subLower = registerKnownId(sub.cascadeId);
      if (!sub.isRunning) continue;
      const target = {
        cidLower: subLower,
        model: String(sub.model || '').trim().toLowerCase(),
        isSelected: false,
        lastModifiedMs: Number(sub.lastModifiedMs || 0),
        getAct: () => sub.liveActivity,
        setAct: (next) => {
          sub.liveActivity = next;
          if (subLower) overlaidByCidLower.set(subLower, next);
        },
        setLatestUpload: (uView) => {
          if (!uView) return;
          sub.latestUpload = uView;
          target.currentUpload = uView;
          if (subLower) latestUploadByCidLower.set(subLower, uView);
        },
        matched: false,
        hasUpload: false,
        hasActiveUpload: false,
        currentUpload: null,
      };
      targets.push(target);
      if (subLower) targetsByLower.set(subLower, target);
    }
  }

  for (let i = 0; i < recentUploads.length; i += 1) {
    const rec = recentUploads[i];
    const cidLower = String(rec?.cascadeId || '').trim().toLowerCase();
    if (!cidLower) continue;
    const view = toLatestUploadView(rec, nowMs);
    if (!view) continue;
    const prev = latestUploadByCidLower.get(cidLower);
    if (!prev || view.startedAtMs >= prev.startedAtMs) {
      latestUploadByCidLower.set(cidLower, view);
    }
  }

  const remainingUploads = [];
  for (const upload of activeUploads) {
    const cidLower = String(upload?.cascadeId || '').trim().toLowerCase();
    const uView = toLatestUploadView(upload, nowMs);
    if (cidLower && uView) {
      latestUploadByCidLower.set(cidLower, uView);
    }
    const exact = cidLower ? targetsByLower.get(cidLower) : null;
    if (exact) {
      if (uView) {
        exact.setLatestUpload(uView);
        exact.hasUpload = true;
        exact.hasActiveUpload = true;
      }
      if (!exact.matched && ccUploadCanOverlayActivity(exact.getAct())) {
        exact.matched = true;
        exact.setAct(buildUploadProgressLiveActivity(upload, exact.getAct()));
      }
      continue;
    }
    if (cidLower && knownConversationIds.has(cidLower)) continue;
    remainingUploads.push(upload);
  }

  if (remainingUploads.length > 0 && targets.length > 0) {
    const eligibleTargets = targets
      .filter((t) => !t.matched && ccUploadCanOverlayActivity(t.getAct()))
      .sort((a, b) => {
        const aWait = String(a.getAct()?.signature || '').startsWith('waiting-ttft:') ? 0 : 1;
        const bWait = String(b.getAct()?.signature || '').startsWith('waiting-ttft:') ? 0 : 1;
        if (aWait !== bWait) return aWait - bWait;
        if (a.isSelected !== b.isSelected) return a.isSelected ? -1 : 1;
        return b.lastModifiedMs - a.lastModifiedMs;
      });
    const pairCount = Math.min(remainingUploads.length, eligibleTargets.length);
    for (let i = 0; i < pairCount; i += 1) {
      const target = eligibleTargets[i];
      const up = remainingUploads[i];
      target.matched = true;
      target.setAct(buildUploadProgressLiveActivity(up, target.getAct()));
      if (target.cidLower && up?.id) bindCascadeId?.(up.id, target.cidLower);
      const uView = toLatestUploadView(up, nowMs);
      if (uView) {
        target.setLatestUpload(uView);
        target.hasUpload = true;
        target.hasActiveUpload = true;
      }
    }
    if (pairCount < remainingUploads.length) {
      const fallbackActiveTargets = targets
        .filter((t) => !t.hasActiveUpload)
        .sort((a, b) => {
          if (a.isSelected !== b.isSelected) return a.isSelected ? -1 : 1;
          return b.lastModifiedMs - a.lastModifiedMs;
        });
      const extraPairs = Math.min(remainingUploads.length - pairCount, fallbackActiveTargets.length);
      for (let i = 0; i < extraPairs; i += 1) {
        const target = fallbackActiveTargets[i];
        const up = remainingUploads[pairCount + i];
        if (target.cidLower && up?.id) bindCascadeId?.(up.id, target.cidLower);
        const uView = toLatestUploadView(up, nowMs);
        if (uView) {
          target.setLatestUpload(uView);
          target.hasUpload = true;
          target.hasActiveUpload = true;
        }
      }
    }
  }

  for (const target of targets) {
    if (target.hasUpload || !target.cidLower) continue;
    const knownView = latestUploadByCidLower.get(target.cidLower);
    if (knownView) {
      target.setLatestUpload(knownView);
      target.hasUpload = true;
    }
  }

  const unboundFreshRecent = [];
  for (let i = recentUploads.length - 1; i >= 0; i -= 1) {
    const rec = recentUploads[i];
    if (!rec || rec.cascadeId) continue;
    const completedAt = Number(rec.completedAtMs || rec.startedAtMs || 0);
    if (completedAt > 0 && nowMs - completedAt <= CC_UPLOAD_RECENT_UNBOUND_TTL_MS) {
      unboundFreshRecent.push(rec);
    }
  }
  const consumedUnboundIds = new Set();
  if (unboundFreshRecent.length > 0 && targets.length > 0) {
    const boundTargetsThisPass = new Set();
    for (let uIdx = 0; uIdx < unboundFreshRecent.length; uIdx += 1) {
      const rec = unboundFreshRecent[uIdx];
      const uStart = Number(rec.startedAtMs || 0);
      const uDone = Number(rec.completedAtMs || uStart);
      const recModel = String(rec.model || '').trim().toLowerCase();
      const candidates = targets.filter((t) => {
        if (t.hasActiveUpload || boundTargetsThisPass.has(t)) return false;
        if (recModel && t.model && recModel.includes('flash-lite') && !t.model.includes('flash-lite')) {
          return false;
        }
        const prevStart = Number(t.currentUpload?.startedAtMs || 0);
        if (t.currentUpload && !(uStart > prevStart)) return false;
        const refTs = Math.max(Number(t.getAct?.()?.startedAtMs || 0), t.lastModifiedMs);
        if (refTs > 0 && Math.min(Math.abs(uStart - refTs), Math.abs(uDone - refTs)) > CC_UPLOAD_STEP_MAX_SPAN_MS) {
          return false;
        }
        return true;
      });
      if (candidates.length === 0) continue;
      candidates.sort((a, b) => {
        if (recModel) {
          const aMatch = a.model && (a.model === recModel || a.model.includes(recModel) || recModel.includes(a.model)) ? 0 : 1;
          const bMatch = b.model && (b.model === recModel || b.model.includes(recModel) || recModel.includes(b.model)) ? 0 : 1;
          if (aMatch !== bMatch) return aMatch - bMatch;
        }
        const aRef = Math.max(Number(a.getAct?.()?.startedAtMs || 0), a.lastModifiedMs);
        const bRef = Math.max(Number(b.getAct?.()?.startedAtMs || 0), b.lastModifiedMs);
        const aDist = aRef > 0 ? Math.min(Math.abs(uStart - aRef), Math.abs(uDone - aRef)) : Number.MAX_SAFE_INTEGER;
        const bDist = bRef > 0 ? Math.min(Math.abs(uStart - bRef), Math.abs(uDone - bRef)) : Number.MAX_SAFE_INTEGER;
        if (Math.abs(aDist - bDist) > 3000) return aDist - bDist;
        const aMissing = a.currentUpload ? 1 : 0;
        const bMissing = b.currentUpload ? 1 : 0;
        if (aMissing !== bMissing) return aMissing - bMissing;
        if (a.isSelected !== b.isSelected) return a.isSelected ? -1 : 1;
        return b.lastModifiedMs - a.lastModifiedMs;
      });
      const chosen = candidates[0];
      const uView = toLatestUploadView(rec, nowMs);
      if (uView) {
        if (chosen.cidLower && rec.id) {
          bindCascadeId?.(rec.id, chosen.cidLower);
          consumedUnboundIds.add(rec.id);
        }
        chosen.setLatestUpload(uView);
        chosen.hasUpload = true;
        boundTargetsThisPass.add(chosen);
      }
    }
  }

  const allStepUploadCandidates = [
    ...recentUploads,
    ...activeUploads.filter((u) => Number(u?.totalBytes || 0) > 0),
  ];
  const matchedStepsMap = correlateUploadsToSteps(activeConversation, allStepUploadCandidates, bindCascadeId);

  let fallbackActiveUpload = null;
  const activeCidLower = String(activeConversation?.cascadeId || '').trim().toLowerCase();
  const existingActiveUpload = activeCidLower ? latestUploadByCidLower.get(activeCidLower) : null;
  const unconsumedUnbound = unboundFreshRecent.find((r) => !consumedUnboundIds.has(r.id));
  if (activeConversation && unconsumedUnbound) {
    const cand = unconsumedUnbound;
    const candStart = Number(cand.startedAtMs || 0);
    const existingStart = Number(existingActiveUpload?.startedAtMs || 0);
    if (!existingActiveUpload || (existingActiveUpload.phase === 'done' && candStart > existingStart)) {
      const newestStepTs = Number(activeConversation.recentSteps?.[0]?.createdAtMs || 0);
      const convModTs = Number(activeConversation.lastModifiedMs || 0);
      const refTs = Math.max(newestStepTs, convModTs);
      if (activeConversation.isRunning || (refTs > 0 && Math.abs(candStart - refTs) <= 180_000)) {
        fallbackActiveUpload = toLatestUploadView(cand, nowMs);
        if (fallbackActiveUpload && activeCidLower && cand.id) {
          bindCascadeId?.(cand.id, activeCidLower);
          latestUploadByCidLower.set(activeCidLower, fallbackActiveUpload);
        }
      }
    }
  }

  return ccUploadCloneActiveConversationWithOverlays(
    activeConversation,
    overlaidByCidLower,
    latestUploadByCidLower,
    matchedStepsMap,
    fallbackActiveUpload
  );
}

export function shouldReassertCloudCodeProxyLease({
  lsSwitched = false,
  hasServer = false,
  lastSetUrlAtMs = 0,
  lastProxyTrafficAtMs = 0,
  lastProxyGenerateAtMs = 0,
  runningConversations = null,
  activeConversation = null,
  nowMs = Date.now(),
  minCooldownMs = 25_000,
  bypassGraceMs = 8_000,
  idleResyncMs = 180_000,
  trafficSilenceMs = 60_000,
} = {}) {
  if (!lsSwitched || !hasServer || !(lastSetUrlAtMs > 0)) return false;
  if (nowMs - lastSetUrlAtMs < minCooldownMs) return false;
  let newestStepMs = Number(activeConversation?.recentSteps?.[0]?.createdAtMs || 0);
  const runningList = Array.isArray(runningConversations) ? runningConversations : [];
  for (let i = 0; i < runningList.length; i += 1) {
    const conv = runningList[i];
    if (!conv) continue;
    const cm = Number(conv.lastModifiedMs || 0);
    if (cm > newestStepMs) newestStepMs = cm;
    for (const sub of conv.subagents || []) {
      const sm = Number(sub?.lastModifiedMs || 0);
      if (sub?.isRunning && sm > newestStepMs) newestStepMs = sm;
    }
  }
  if (
    newestStepMs > 0 &&
    nowMs - newestStepMs <= 90_000 &&
    newestStepMs > lastProxyGenerateAtMs + bypassGraceMs &&
    newestStepMs > lastSetUrlAtMs + bypassGraceMs
  ) {
    return true;
  }
  return (
    nowMs - lastSetUrlAtMs >= idleResyncMs &&
    nowMs - lastProxyTrafficAtMs >= trafficSilenceMs
  );
}

export {
  buildUploadProgressLiveActivity,
  createCloudCodeUploadTracker,
  formatCloudCodeUploadBytes,
  isAuxiliarySafetyMonitorUpload,
};
