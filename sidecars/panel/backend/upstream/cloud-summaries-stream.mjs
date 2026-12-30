/**
 * @fileoverview 本机 Language Server 云端会话摘要 Connect 流订阅与状态管理 (`JetboxSubscribeToSummaries`)。
 *
 * 职责：
 * 1. 通过 `.unref()` HTTP/HTTPS 套接字维护长连接 Connect 服务端流（首帧短等、断流退避、404/501 熔断）；
 * 2. 解析 Connect 长度前缀帧并维护权威云端摘要快照（断流重连首帧以服务端快照为准自动裁剪已删除会话）；
 * 3. 在账号切换、登出或本地 LS 不可用时确定性中止活跃流、清理重连定时器与超时等待回调，防止泄漏和死锁。
 */

import { lsRuntimeEndpoint } from '../core/environment.mjs';

const CLOUD_SUMMARIES_BACKEND_CLOUD = 2;
const CLOUD_SUMMARIES_MAX_FRAME_BYTES = 16 * 1024 * 1024;
const CLOUD_SUMMARIES_MAX_ERR_BODY_BYTES = 64 * 1024;
const CLOUD_SUMMARIES_INITIAL_WAIT_MS = 450;
const CLOUD_SUMMARIES_FORCE_WAIT_MS = 1200;
const CLOUD_SUMMARIES_HEADER_TIMEOUT_MS = 8000;
const CLOUD_SUMMARIES_ERROR_BODY_TIMEOUT_MS = 2000;
const CLOUD_SUMMARIES_AUTH_BACKOFF_MS = 60_000;
const CLOUD_SUMMARIES_BACKOFF_MS = Object.freeze([2000, 5000, 15_000, 30_000, 60_000]);
const CLOUD_SUMMARIES_EMPTY_OBJ = Object.freeze({});

let cloudSummariesCustomOpener = null;

const cloudSummariesState = {
  baseUrl: '',
  csrfToken: '',
  accountKey: '',
  summariesByLower: new Map(),
  summariesObj: CLOUD_SUMMARIES_EMPTY_OBJ,
  summariesObjDirty: false,
  revision: 0,
  hasInitialSnapshot: false,
  hasCurrentStreamSnapshot: false,
  connected: false,
  unsupportedBaseUrl: '',
  consecutiveErrors: 0,
  nextRetryAtMs: 0,
  lastFrameAtMs: 0,
  abortController: null,
  reconnectTimer: null,
  streamRunId: 0,
  initialWaitResolvers: [],
};

export function createConnectFrameDecoder(maxFrameBytes = CLOUD_SUMMARIES_MAX_FRAME_BYTES) {
  const headerBuf = Buffer.allocUnsafe(5);
  let headerLen = 0;
  let frameFlags = 0;
  let frameLen = -1;
  let frameBuf = null;
  let frameOffset = 0;

  return {
    push(inputChunk) {
      const chunk = Buffer.isBuffer(inputChunk) ? inputChunk : Buffer.from(inputChunk || []);
      const frames = [];
      let pos = 0;
      while (pos < chunk.length) {
        if (frameLen < 0) {
          const need = 5 - headerLen;
          const take = Math.min(need, chunk.length - pos);
          chunk.copy(headerBuf, headerLen, pos, pos + take);
          headerLen += take;
          pos += take;
          if (headerLen < 5) break;
          frameFlags = headerBuf[0];
          frameLen = headerBuf.readUInt32BE(1);
          headerLen = 0;
          if (frameLen > maxFrameBytes) {
            throw new Error(`Connect stream frame exceeds limit (${frameLen} bytes)`);
          }
          if ((frameFlags & 1) !== 0) {
            throw new Error('Compressed Connect stream frame is unsupported');
          }
          if (frameLen === 0) {
            frames.push({ flags: frameFlags, endStream: (frameFlags & 2) !== 0, message: {} });
            frameLen = -1;
            continue;
          }
          // Fast zero-copy path when the full frame is already contiguous inside this chunk
          if (chunk.length - pos >= frameLen) {
            const rawSlice = chunk.subarray(pos, pos + frameLen);
            pos += frameLen;
            let message = {};
            const text = rawSlice.toString('utf8').trim();
            if (text) message = JSON.parse(text);
            frames.push({ flags: frameFlags, endStream: (frameFlags & 2) !== 0, message });
            frameLen = -1;
            continue;
          }
          frameBuf = Buffer.allocUnsafe(frameLen);
          frameOffset = 0;
        }
        const remaining = frameLen - frameOffset;
        const copyLen = Math.min(remaining, chunk.length - pos);
        chunk.copy(frameBuf, frameOffset, pos, pos + copyLen);
        frameOffset += copyLen;
        pos += copyLen;
        if (frameOffset === frameLen) {
          let message = {};
          const text = frameBuf.toString('utf8').trim();
          if (text) message = JSON.parse(text);
          frames.push({ flags: frameFlags, endStream: (frameFlags & 2) !== 0, message });
          frameBuf = null;
          frameOffset = 0;
          frameLen = -1;
        }
      }
      return frames;
    },
  };
}

export function materializeCloudSummariesObj(state) {
  if (!state || !(state.summariesByLower instanceof Map)) return CLOUD_SUMMARIES_EMPTY_OBJ;
  if (!state.summariesObjDirty && state.summariesObj) return state.summariesObj;
  if (state.summariesByLower.size === 0) {
    state.summariesObj = CLOUD_SUMMARIES_EMPTY_OBJ;
  } else {
    const nextObj = {};
    for (const { rawId, summary } of state.summariesByLower.values()) {
      nextObj[rawId] = summary;
    }
    state.summariesObj = nextObj;
  }
  state.summariesObjDirty = false;
  return state.summariesObj;
}

export function encodeConnectStreamFrame(payloadObj) {
  const payload = Buffer.from(JSON.stringify(payloadObj ?? {}), 'utf8');
  const frame = Buffer.allocUnsafe(5 + payload.length);
  frame[0] = 0;
  frame.writeUInt32BE(payload.length, 1);
  payload.copy(frame, 5);
  return frame;
}

export function drainConnectStreamFrames(inputBuffer, maxFrameBytes = CLOUD_SUMMARIES_MAX_FRAME_BYTES) {
  const buf = Buffer.isBuffer(inputBuffer) ? inputBuffer : Buffer.from(inputBuffer || []);
  const frames = [];
  let offset = 0;
  while (buf.length - offset >= 5) {
    const flags = buf[offset];
    const msgLen = buf.readUInt32BE(offset + 1);
    if (msgLen > maxFrameBytes) {
      throw new Error(`Connect stream frame exceeds limit (${msgLen} bytes)`);
    }
    if ((flags & 1) !== 0) {
      throw new Error('Compressed Connect stream frame is unsupported');
    }
    if (buf.length - offset < 5 + msgLen) {
      break;
    }
    const rawSlice = buf.subarray(offset + 5, offset + 5 + msgLen);
    offset += 5 + msgLen;
    let message = {};
    if (rawSlice.length > 0) {
      const text = rawSlice.toString('utf8').trim();
      if (text) message = JSON.parse(text);
    }
    frames.push({ flags, endStream: (flags & 2) !== 0, message });
  }
  const remainder = offset === 0 ? buf : offset >= buf.length ? Buffer.alloc(0) : buf.subarray(offset);
  return { frames, remainder };
}

export function applyCloudSummariesFrame(
  state,
  message,
  { replaceSnapshot = false, deferMaterialize = false } = {}
) {
  if (!state || !(state.summariesByLower instanceof Map) || !message || typeof message !== 'object') {
    return false;
  }
  const updates =
    message.updates && typeof message.updates === 'object'
      ? message.updates
      : message.trajectorySummaries && typeof message.trajectorySummaries === 'object'
        ? message.trajectorySummaries
        : null;
  const deletes = Array.isArray(message.deletes) ? message.deletes : null;
  let mutated = false;
  const snapshotIds = replaceSnapshot ? new Set() : null;
  if (updates) {
    for (const [rawId, rawSummary] of Object.entries(updates)) {
      const lower = String(rawId || '').trim().toLowerCase();
      if (!lower || !rawSummary || typeof rawSummary !== 'object') continue;
      if (snapshotIds) snapshotIds.add(lower);
      const summary = rawSummary.cloud === true ? rawSummary : { ...rawSummary, cloud: true };
      state.summariesByLower.set(lower, { rawId, summary });
      mutated = true;
    }
  }
  if (replaceSnapshot && state.summariesByLower.size > 0) {
    for (const existingLower of Array.from(state.summariesByLower.keys())) {
      if (!snapshotIds.has(existingLower)) {
        state.summariesByLower.delete(existingLower);
        mutated = true;
      }
    }
  }
  if (deletes) {
    for (const delId of deletes) {
      const lower = String(delId || '').trim().toLowerCase();
      if (lower && state.summariesByLower.delete(lower)) {
        mutated = true;
      }
    }
  }
  if (mutated) {
    state.summariesObjDirty = true;
    if (!deferMaterialize) {
      materializeCloudSummariesObj(state);
    }
    state.revision = Number(state.revision || 0) + 1;
  }
  state.lastFrameAtMs = Date.now();
  return mutated;
}

function resolveCloudSummariesInitialWaiters() {
  if (cloudSummariesState.initialWaitResolvers.length === 0) return;
  for (const fn of cloudSummariesState.initialWaitResolvers.splice(0)) {
    try { fn(); } catch { /* ignore */ }
  }
}

function clearCloudSummariesReconnectTimer() {
  if (cloudSummariesState.reconnectTimer) {
    clearTimeout(cloudSummariesState.reconnectTimer);
    cloudSummariesState.reconnectTimer = null;
  }
}

function createCloudStreamAbortController() {
  if (typeof AbortController === 'function') return new AbortController();
  const listeners = [];
  const signal = {
    aborted: false,
    addEventListener(type, fn) {
      if (type === 'abort' && typeof fn === 'function') listeners.push(fn);
    },
    removeEventListener(type, fn) {
      if (type !== 'abort' || typeof fn !== 'function') return;
      const idx = listeners.indexOf(fn);
      if (idx >= 0) listeners.splice(idx, 1);
    },
  };
  return {
    signal,
    abort() {
      if (signal.aborted) return;
      signal.aborted = true;
      for (const fn of listeners.splice(0)) {
        try { fn(); } catch { /* ignore */ }
      }
    },
  };
}

export function stopLocalCloudSummariesStream() {
  cloudSummariesState.streamRunId += 1;
  clearCloudSummariesReconnectTimer();
  const ac = cloudSummariesState.abortController;
  cloudSummariesState.abortController = null;
  cloudSummariesState.connected = false;
  cloudSummariesState.hasCurrentStreamSnapshot = false;
  if (ac) { try { ac.abort(); } catch { /* ignore */ } }
  resolveCloudSummariesInitialWaiters();
}

export function resetLocalCloudSummariesState() {
  stopLocalCloudSummariesStream();
  Object.assign(cloudSummariesState, {
    baseUrl: '', csrfToken: '', accountKey: '',
    summariesObj: CLOUD_SUMMARIES_EMPTY_OBJ, summariesObjDirty: false, revision: 0,
    hasInitialSnapshot: false, hasCurrentStreamSnapshot: false,
    unsupportedBaseUrl: '', consecutiveErrors: 0,
    nextRetryAtMs: 0, lastFrameAtMs: 0,
  });
  cloudSummariesState.summariesByLower.clear();
}

export function setCloudSummariesStreamOpener(opener) {
  cloudSummariesCustomOpener = typeof opener === 'function' ? opener : null;
}

export function peekLocalCloudSummariesSnapshot() {
  return materializeCloudSummariesObj(cloudSummariesState);
}

export function hasLocalCloudSummariesAuthority() {
  return Boolean(
    cloudSummariesState.hasInitialSnapshot &&
      cloudSummariesState.hasCurrentStreamSnapshot &&
      cloudSummariesState.connected
  );
}

export function getCloudSummariesDebugState() {
  return {
    pendingInitialWaiters: cloudSummariesState.initialWaitResolvers.length,
    connected: cloudSummariesState.connected,
    hasInitialSnapshot: cloudSummariesState.hasInitialSnapshot,
    hasCurrentStreamSnapshot: cloudSummariesState.hasCurrentStreamSnapshot,
    hasAbortController: Boolean(cloudSummariesState.abortController),
    hasReconnectTimer: Boolean(cloudSummariesState.reconnectTimer),
    summaryCount: cloudSummariesState.summariesByLower.size,
  };
}

function scheduleCloudSummariesReconnect(baseUrl, csrfToken, delayMs) {
  clearCloudSummariesReconnectTimer();
  const safeDelay = Math.max(500, Number(delayMs) || CLOUD_SUMMARIES_BACKOFF_MS[0]);
  cloudSummariesState.nextRetryAtMs = Date.now() + safeDelay;
  const timer = setTimeout(() => {
    cloudSummariesState.reconnectTimer = null;
    if (
      cloudSummariesState.baseUrl === baseUrl &&
      cloudSummariesState.csrfToken === csrfToken &&
      !cloudSummariesState.abortController &&
      cloudSummariesState.unsupportedBaseUrl !== baseUrl
    ) {
      startLocalCloudSummariesStream(baseUrl, csrfToken);
    }
  }, safeDelay);
  timer?.unref?.();
  cloudSummariesState.reconnectTimer = timer;
}

export function openUnrefConnectStream(
  baseUrl,
  csrfToken,
  bodyFrame,
  signal,
  {
    headerTimeoutMs = CLOUD_SUMMARIES_HEADER_TIMEOUT_MS,
    errorBodyTimeoutMs = CLOUD_SUMMARIES_ERROR_BODY_TIMEOUT_MS,
  } = {}
) {
  const urlStr = `${baseUrl}/exa.language_server_pb.LanguageServerService/JetboxSubscribeToSummaries`;
  const headers = {
    'Content-Type': 'application/connect+json',
    'Connect-Protocol-Version': '1',
    ...(csrfToken ? { 'X-Codeium-Csrf-Token': csrfToken } : {}),
  };
  if (signal?.aborted) {
    return Promise.reject(new Error('Connect stream aborted'));
  }
  const getBuiltin = typeof process?.getBuiltinModule === 'function' ? process.getBuiltinModule : null;
  if (!getBuiltin) {
    return fetch(urlStr, { method: 'POST', headers, body: bodyFrame, signal });
  }
  const parsed = new URL(urlStr);
  const isHttps = parsed.protocol === 'https:';
  const mod = getBuiltin(isHttps ? 'node:https' : 'node:http');
  const safeHeaderTimeoutMs = Math.max(10, Number(headerTimeoutMs) || CLOUD_SUMMARIES_HEADER_TIMEOUT_MS);
  const safeErrBodyTimeoutMs = Math.max(10, Number(errorBodyTimeoutMs) || CLOUD_SUMMARIES_ERROR_BODY_TIMEOUT_MS);

  return new Promise((resolve, reject) => {
    let settled = false;
    let headerTimer = null;
    let onResponseAbort = null;
    let onResponseReqError = null;
    let req = null;

    const clearHeaderTimer = () => {
      if (headerTimer) {
        clearTimeout(headerTimer);
        headerTimer = null;
      }
    };
    const cleanupSignal = () => {
      signal?.removeEventListener?.('abort', onAbort);
    };
    const failOpen = (err) => {
      clearHeaderTimer();
      cleanupSignal();
      if (!settled) {
        settled = true;
        reject(err);
      }
    };
    const onAbort = () => {
      if (!settled) {
        failOpen(new Error('Connect stream aborted'));
        try { req?.destroy(); } catch { /* ignore */ }
      } else if (onResponseAbort) {
        onResponseAbort();
      } else {
        cleanupSignal();
        try { req?.destroy(); } catch { /* ignore */ }
      }
    };

    headerTimer = setTimeout(() => {
      if (settled) return;
      const timeoutErr = new Error(`Connect stream header timeout after ${safeHeaderTimeoutMs}ms`);
      failOpen(timeoutErr);
      try { req?.destroy(timeoutErr); } catch { /* ignore */ }
    }, safeHeaderTimeoutMs);
    headerTimer?.unref?.();

    req = mod.request(
      {
        hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
        port: Number(parsed.port || (isHttps ? 443 : 80)),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        ...(isHttps ? { rejectUnauthorized: false } : {}),
        headers: { ...headers, 'Content-Length': bodyFrame.length },
      },
      (res) => {
        clearHeaderTimer();
        res.socket?.unref?.();
        if (settled || signal?.aborted) {
          cleanupSignal();
          try { res.destroy(); } catch { /* ignore */ }
          return;
        }
        const status = Number(res.statusCode || 0);
        const ok = status >= 200 && status < 300;
        const chunks = [];
        let errBodyBytes = 0;
        let readWaiter = null;
        let ended = false;
        let streamErr = null;
        const wake = (val, isErr = false) => {
          if (!readWaiter) return;
          const w = readWaiter;
          readWaiter = null;
          if (isErr) w.reject(val);
          else w.resolve(val);
        };
        const finishStream = (err = null, dropChunks = false) => {
          if (ended) return;
          ended = true;
          cleanupSignal();
          if (err) {
            streamErr = err;
            chunks.length = 0;
            wake(err, true);
          } else {
            if (dropChunks) chunks.length = 0;
            wake({ done: true, value: undefined });
          }
        };
        onResponseAbort = () => {
          finishStream(new Error('Connect stream aborted'), true);
          try { res.destroy(); } catch { /* ignore */ }
          try { req.destroy(); } catch { /* ignore */ }
        };
        onResponseReqError = (err) => {
          finishStream(err || new Error('Connect stream request error'), true);
        };
        res.on('data', (chunk) => {
          if (ended) return;
          if (ok) {
            if (readWaiter) wake({ done: false, value: chunk });
            else chunks.push(chunk);
          } else if (errBodyBytes < CLOUD_SUMMARIES_MAX_ERR_BODY_BYTES) {
            const remaining = CLOUD_SUMMARIES_MAX_ERR_BODY_BYTES - errBodyBytes;
            const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
            chunks.push(slice);
            errBodyBytes += slice.length;
          }
        });
        res.on('end', () => finishStream(null, false));
        res.on('error', (err) => finishStream(err || new Error('Connect stream response error'), true));
        res.on('close', () => {
          if (!ended) {
            const closeErr = signal?.aborted
              ? new Error('Connect stream aborted')
              : res.complete
                ? null
                : new Error('Connect stream closed unexpectedly');
            finishStream(closeErr, Boolean(closeErr));
          }
        });
        settled = true;
        resolve({
          ok,
          status,
          text: () => {
            if (ended) {
              const out = Buffer.concat(chunks).toString('utf8');
              chunks.length = 0;
              return Promise.resolve(out);
            }
            return new Promise((resolveText) => {
              let textDone = false;
              let textTimer = null;
              const doneText = () => {
                if (textDone) return;
                textDone = true;
                if (textTimer) clearTimeout(textTimer);
                res.off?.('end', doneText);
                res.off?.('close', doneText);
                res.off?.('error', doneText);
                signal?.removeEventListener?.('abort', onAbortText);
                const out = Buffer.concat(chunks).toString('utf8');
                chunks.length = 0;
                resolveText(out);
              };
              const onAbortText = () => {
                try { res.destroy(); } catch { /* ignore */ }
                try { req.destroy(); } catch { /* ignore */ }
                doneText();
              };
              res.once('end', doneText);
              res.once('close', doneText);
              res.once('error', doneText);
              if (signal?.aborted) {
                onAbortText();
                return;
              }
              signal?.addEventListener?.('abort', onAbortText, { once: true });
              textTimer = setTimeout(() => {
                try { res.destroy(); } catch { /* ignore */ }
                try { req.destroy(); } catch { /* ignore */ }
                doneText();
              }, safeErrBodyTimeoutMs);
              textTimer?.unref?.();
            });
          },
          body: {
            getReader: () => ({
              read: () => {
                if (chunks.length > 0) return Promise.resolve({ done: false, value: chunks.shift() });
                if (streamErr) return Promise.reject(streamErr);
                if (ended) return Promise.resolve({ done: true, value: undefined });
                return new Promise((resP, rejP) => {
                  readWaiter = { resolve: resP, reject: rejP };
                });
              },
              releaseLock: () => {
                chunks.length = 0;
                wake({ done: true, value: undefined });
              },
            }),
          },
        });
      }
    );
    req.on('socket', (sock) => sock?.unref?.());
    req.on('error', (err) => {
      if (!settled) failOpen(err);
      else onResponseReqError?.(err);
    });
    req.on('close', () => {
      if (!settled) {
        failOpen(
          signal?.aborted
            ? new Error('Connect stream aborted')
            : new Error('Connect stream closed before headers')
        );
      }
    });
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req.write(bodyFrame);
    req.end();
  });
}

function startLocalCloudSummariesStream(baseUrl, csrfToken) {
  if (!baseUrl || cloudSummariesState.unsupportedBaseUrl === baseUrl || cloudSummariesState.abortController) return;
  clearCloudSummariesReconnectTimer();
  const runId = ++cloudSummariesState.streamRunId;
  const ac = createCloudStreamAbortController();
  cloudSummariesState.abortController = ac;
  cloudSummariesState.baseUrl = baseUrl;
  cloudSummariesState.csrfToken = csrfToken;
  cloudSummariesState.hasCurrentStreamSnapshot = false;

  const openStream = cloudSummariesCustomOpener || openUnrefConnectStream;
  (async () => {
    let endStreamErrCode = '';
    let isUnsupported = false;
    let isAuthBlocked = false;
    let receivedFirstFrame = false;
    try {
      const bodyFrame = encodeConnectStreamFrame({ backend: CLOUD_SUMMARIES_BACKEND_CLOUD });
      const res = await openStream(baseUrl, csrfToken, bodyFrame, ac.signal);
      if (runId !== cloudSummariesState.streamRunId) return;
      if (!res || !res.ok) {
        const status = Number(res?.status || 0);
        const errBody = await res?.text?.().catch(() => '') || '';
        if (status === 404 || status === 501 || /unimplemented|unknown method/i.test(errBody)) isUnsupported = true;
        else if (status === 401 || status === 403) isAuthBlocked = true;
        throw new Error(`JetboxSubscribeToSummaries failed (${status})`);
      }
      cloudSummariesState.connected = true;
      const reader = typeof res.body?.getReader === 'function' ? res.body.getReader() : null;
      if (!reader) throw new Error('JetboxSubscribeToSummaries response body is not readable');
      const decoder = createConnectFrameDecoder();
      try {
        while (runId === cloudSummariesState.streamRunId) {
          const { done, value } = await reader.read();
          if (done || runId !== cloudSummariesState.streamRunId) break;
          if (!value || value.length === 0) continue;
          const frames = decoder.push(value);
          for (const frame of frames) {
            if (frame.endStream) {
              endStreamErrCode = String(frame.message?.error?.code || '').trim().toLowerCase();
              if (endStreamErrCode === 'unimplemented') isUnsupported = true;
              else if (endStreamErrCode === 'unauthenticated' || endStreamErrCode === 'permission_denied') isAuthBlocked = true;
              break;
            }
            const isInitialStreamFrame = !receivedFirstFrame;
            receivedFirstFrame = true;
            applyCloudSummariesFrame(cloudSummariesState, frame.message, {
              replaceSnapshot: isInitialStreamFrame,
              deferMaterialize: true,
            });
            if (isInitialStreamFrame) {
              cloudSummariesState.consecutiveErrors = 0;
              cloudSummariesState.nextRetryAtMs = 0;
            }
            cloudSummariesState.hasCurrentStreamSnapshot = true;
            if (!cloudSummariesState.hasInitialSnapshot) {
              cloudSummariesState.hasInitialSnapshot = true;
              resolveCloudSummariesInitialWaiters();
            }
          }
          if (endStreamErrCode) break;
        }
      } finally {
        try { ac.abort(); } catch { /* ignore */ }
        try { reader.releaseLock(); } catch { /* ignore */ }
      }
    } catch {
      // handled in finally via backoff / circuit breaker
    } finally {
      try { ac.abort(); } catch { /* ignore */ }
      if (runId !== cloudSummariesState.streamRunId) return;
      cloudSummariesState.abortController = null;
      cloudSummariesState.connected = false;
      cloudSummariesState.hasCurrentStreamSnapshot = false;
      resolveCloudSummariesInitialWaiters();
      if (isUnsupported) {
        cloudSummariesState.unsupportedBaseUrl = baseUrl;
        cloudSummariesState.hasInitialSnapshot = true;
        return;
      }
      if (isAuthBlocked) {
        scheduleCloudSummariesReconnect(baseUrl, csrfToken, CLOUD_SUMMARIES_AUTH_BACKOFF_MS);
        return;
      }
      cloudSummariesState.consecutiveErrors += 1;
      const backoffIdx = Math.min(cloudSummariesState.consecutiveErrors - 1, CLOUD_SUMMARIES_BACKOFF_MS.length - 1);
      scheduleCloudSummariesReconnect(baseUrl, csrfToken, CLOUD_SUMMARIES_BACKOFF_MS[backoffIdx]);
    }
  })();
}

export async function getLocalCloudSummariesSnapshot({
  forceRefresh = false,
  accountName = '',
  signedOut = false,
  waitInitialMs = null,
} = {}) {
  const baseUrl = String(lsRuntimeEndpoint?.baseUrl || '').trim().replace(/\/+$/, '');
  const csrfToken = String(lsRuntimeEndpoint?.csrfToken || '').trim();
  const isTestBlocked =
    String(lsRuntimeEndpoint?.addr || '').trim() === 'test.invalid' && !cloudSummariesCustomOpener;
  if (signedOut || !baseUrl || isTestBlocked) {
    if (signedOut) {
      resetLocalCloudSummariesState();
    } else {
      stopLocalCloudSummariesStream();
    }
    return CLOUD_SUMMARIES_EMPTY_OBJ;
  }

  const normAccount = String(accountName || '').trim().toLowerCase();
  const endpointChanged =
    Boolean(cloudSummariesState.baseUrl) &&
    (cloudSummariesState.baseUrl !== baseUrl || cloudSummariesState.csrfToken !== csrfToken);
  const accountChanged =
    Boolean(normAccount && cloudSummariesState.accountKey && cloudSummariesState.accountKey !== normAccount);

  if (endpointChanged || accountChanged) {
    stopLocalCloudSummariesStream();
    if (accountChanged) {
      cloudSummariesState.summariesByLower.clear();
      cloudSummariesState.summariesObj = CLOUD_SUMMARIES_EMPTY_OBJ;
      cloudSummariesState.summariesObjDirty = false;
      cloudSummariesState.hasInitialSnapshot = false;
    }
    if (endpointChanged) {
      cloudSummariesState.unsupportedBaseUrl = '';
      cloudSummariesState.consecutiveErrors = 0;
      cloudSummariesState.nextRetryAtMs = 0;
    }
  }
  if (normAccount) {
    cloudSummariesState.accountKey = normAccount;
  }

  if (cloudSummariesState.unsupportedBaseUrl === baseUrl) {
    return materializeCloudSummariesObj(cloudSummariesState);
  }

  const nowMs = Date.now();
  const inBackoff = !forceRefresh && cloudSummariesState.nextRetryAtMs > nowMs;
  if (!cloudSummariesState.abortController && !inBackoff) {
    if (forceRefresh) {
      cloudSummariesState.consecutiveErrors = 0;
      cloudSummariesState.nextRetryAtMs = 0;
    }
    startLocalCloudSummariesStream(baseUrl, csrfToken);
  }

  const shouldWait =
    !cloudSummariesState.hasInitialSnapshot && Boolean(cloudSummariesState.abortController);
  if (shouldWait) {
    const budgetMs =
      typeof waitInitialMs === 'number' && Number.isFinite(waitInitialMs)
        ? Math.max(0, waitInitialMs)
        : forceRefresh
          ? CLOUD_SUMMARIES_FORCE_WAIT_MS
          : CLOUD_SUMMARIES_INITIAL_WAIT_MS;
    if (budgetMs > 0) {
      await new Promise((resolve) => {
        let done = false;
        let timer = null;
        const finish = () => {
          if (done) return;
          done = true;
          if (timer) clearTimeout(timer);
          const idx = cloudSummariesState.initialWaitResolvers.indexOf(finish);
          if (idx >= 0) cloudSummariesState.initialWaitResolvers.splice(idx, 1);
          resolve();
        };
        cloudSummariesState.initialWaitResolvers.push(finish);
        timer = setTimeout(finish, budgetMs);
      });
    }
  }

  return materializeCloudSummariesObj(cloudSummariesState);
}
