/**
 * @fileoverview CloudCode proxy outbound upload progress tracker, bounded completion
 * history, conversation/subagent live overlay, and per-step request-size attribution.
 */

const CC_UPLOAD_MAX_ACTIVE = 16;
const CC_UPLOAD_MAX_RECENT = 200;
const CC_UPLOAD_SNIFF_LIMIT_BYTES = 16 * 1024;
const CC_UPLOAD_GZ_PREFIX_BYTES = 8 * 1024;
const CC_UPLOAD_HEAD_SNIPPET_CHARS = 8 * 1024;
const CC_UPLOAD_SPEED_WINDOW_MS = 1500;
const CC_UPLOAD_STALE_MS = 10 * 60_000;
const CC_UPLOAD_STEP_PRE_WINDOW_MS = 15_000;
const CC_UPLOAD_STEP_POST_WINDOW_MS = 15_000;
export const CC_UPLOAD_STEP_MAX_SPAN_MS = 180_000;

const CC_UPLOAD_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CC_UPLOAD_BODY_UUID_RE =
  /"(?:cascade_id|cascadeId|session_id|sessionId)"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i;
const CC_UPLOAD_BODY_MODEL_RE = /"model"\s*:\s*"(?:models\/)?([a-z0-9._:/-]+)"/i;
const CC_UPLOAD_AUX_MODEL_RE =
  /(?:^|[-_/])sonar(?:$|[-_/])|sir_flash_lite|agy_tool_safety|severe_internal_risks/i;
const CC_UPLOAD_FLASH_LITE_RE = /flash[-_]?lite/i;
const CC_UPLOAD_AUX_HINT_RE =
  /\b(?:severe_internal_risks_agy|sir_flash_lite|LLM Monitor|agy_tool_safety)\b/i;

function extractUploadSafetyMetadataSlice(headText) {
  if (!headText) return '';
  const contentsIdx = headText.indexOf('"contents"');
  const prefix = contentsIdx >= 0 ? headText.slice(0, contentsIdx) : '';
  const sysMatch = /"(?:systemInstruction|system_instruction)"/.exec(headText);
  const sysSlice = sysMatch ? headText.slice(sysMatch.index, sysMatch.index + 2048) : '';
  if (prefix || sysSlice) return `${prefix}\n${sysSlice}`;
  return headText;
}

export function isAuxiliarySafetyMonitorUpload({ model = '', headText = '', bytes = 0 } = {}) {
  const m = String(model || '').trim().toLowerCase();
  if (m) {
    if (CC_UPLOAD_AUX_MODEL_RE.test(m)) return true;
    if (!CC_UPLOAD_FLASH_LITE_RE.test(m)) return false;
  } else if (Number(bytes || 0) > 64 * 1024) {
    return false;
  }
  const metaSlice = extractUploadSafetyMetadataSlice(String(headText || ''));
  if (!metaSlice) return false;
  if (!m && String(headText || '').indexOf('"contents"') < 0 && !/"(?:systemInstruction|system_instruction)"/.test(metaSlice)) {
    return false;
  }
  return CC_UPLOAD_AUX_HINT_RE.test(metaSlice);
}

function ccUploadApplyHeadText(entry, text) {
  if (!entry || !text) return;
  if (!entry.headSnippet) {
    entry.headSnippet = text.slice(0, CC_UPLOAD_HEAD_SNIPPET_CHARS);
  } else if (entry.headSnippet.length < CC_UPLOAD_HEAD_SNIPPET_CHARS) {
    entry.headSnippet = text.slice(0, CC_UPLOAD_HEAD_SNIPPET_CHARS);
  }
  if (!entry.cascadeId) {
    const mCid = CC_UPLOAD_BODY_UUID_RE.exec(text);
    if (mCid && mCid[1]) {
      entry.cascadeId = mCid[1].toLowerCase();
      entry.cascadeIdExplicit = true;
    }
  }
  if (!entry.model) {
    const mMod = CC_UPLOAD_BODY_MODEL_RE.exec(text);
    if (mMod && mMod[1]) entry.model = mMod[1].trim().toLowerCase();
  }
}

function ccUploadReadHeaderCascadeId(headers) {
  if (!headers || typeof headers !== 'object') return '';
  const keys = ['x-cascade-id', 'x-session-id', 'x-goog-session-id', 'x-antigravity-cascade-id'];
  for (const key of keys) {
    const raw = String(headers[key] || '').trim();
    if (raw && CC_UPLOAD_UUID_RE.test(raw)) {
      return raw.toLowerCase();
    }
  }
  return '';
}

export function formatCloudCodeUploadBytes(rawBytes) {
  const bytes = Math.max(0, Number(rawBytes || 0));
  if (!Number.isFinite(bytes) || bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    const mb = bytes / (1024 * 1024);
    return `${mb >= 100 ? Math.round(mb) : mb.toFixed(mb >= 10 ? 1 : 2)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function toLatestUploadView(upload, nowMs = Date.now()) {
  if (!upload || typeof upload !== 'object') return null;
  const phase =
    upload.phase === 'uploading'
      ? 'uploading'
      : upload.phase === 'ttft'
        ? 'ttft'
        : 'done';
  const uploadedBytes = Math.max(0, Math.floor(Number(upload.uploadedBytes || 0)));
  const rawTotal =
    upload.totalBytes != null && Number.isFinite(Number(upload.totalBytes)) && Number(upload.totalBytes) > 0
      ? Math.floor(Number(upload.totalBytes))
      : phase === 'done'
        ? uploadedBytes
        : null;
  if (!(uploadedBytes > 0) && !(rawTotal > 0)) return null;
  const startedAtMs = Math.max(0, Math.floor(Number(upload.startedAtMs || 0)));
  const uploadDoneAtMs = Math.max(0, Math.floor(Number(upload.uploadDoneAtMs || 0)));
  const completedAtMs = Math.max(0, Math.floor(Number(upload.completedAtMs || uploadDoneAtMs || 0)));
  const durationMs =
    upload.durationMs != null && Number.isFinite(Number(upload.durationMs))
      ? Math.max(0, Math.floor(Number(upload.durationMs)))
      : phase === 'uploading'
        ? startedAtMs > 0
          ? Math.max(0, nowMs - startedAtMs)
          : 0
        : startedAtMs > 0 && uploadDoneAtMs >= startedAtMs
          ? uploadDoneAtMs - startedAtMs
          : 0;
  const percent =
    phase === 'done' || phase === 'ttft'
      ? 100
      : rawTotal != null && rawTotal > 0
        ? Math.min(99, Math.max(0, Math.floor((uploadedBytes / rawTotal) * 100)))
        : null;
  const speedBytesPerSec = Math.max(0, Math.round(Number(upload.speedBytesPerSec || 0)));
  return {
    id: String(upload.id || ''),
    phase,
    uploadedBytes: phase === 'done' ? rawTotal || uploadedBytes : uploadedBytes,
    totalBytes: rawTotal,
    percent,
    speedBytesPerSec,
    durationMs,
    startedAtMs,
    completedAtMs,
  };
}

export function createCloudCodeUploadTracker({
  sampleIntervalMs = 250,
  staleTimeoutMs = CC_UPLOAD_STALE_MS,
  maxRecent = CC_UPLOAD_MAX_RECENT,
  initialRecent = null,
  onHistoryChange = null,
  nowFn = () => Date.now(),
  setIntervalFn = typeof setInterval === 'function' ? setInterval : null,
  clearIntervalFn = typeof clearInterval === 'function' ? clearInterval : null,
} = {}) {
  const activeMap = new Map();
  const recentLimit = Math.max(1, Math.floor(Number(maxRecent || CC_UPLOAD_MAX_RECENT)));
  const recentCompleted = Array.isArray(initialRecent)
    ? initialRecent
        .filter((r) => r && Number(r.totalBytes || r.uploadedBytes || 0) > 0 && Number(r.startedAtMs || 0) > 0)
        .slice(-recentLimit)
        .map((r) => ({ ...r }))
    : [];
  let seq = 0;
  let sampleTimer = null;

  function notifyHistoryChanged() {
    if (typeof onHistoryChange === 'function') {
      try {
        onHistoryChange(recentCompleted);
      } catch {
        // 忽略持久化回调异常
      }
    }
  }

  function stopTimerIfIdle() {
    if (activeMap.size === 0 && sampleTimer) {
      if (typeof clearIntervalFn === 'function') {
        clearIntervalFn(sampleTimer);
      }
      sampleTimer = null;
    }
  }

  function isEntryAuxiliary(entry, bytesHint = 0) {
    if (!entry) return true;
    return isAuxiliarySafetyMonitorUpload({
      model: entry.model,
      headText: entry.headSnippet,
      bytes: bytesHint || entry.totalBytes || entry.inboundBytes || entry.uploadedBytes || 0,
    });
  }

  function recordCompletedEntry(entry, now) {
    if (!entry) return;
    const finalBytes = Math.max(
      0,
      Math.floor(Number(entry.totalBytes || entry.inboundBytes || entry.uploadedBytes || 0))
    );
    if (!(finalBytes > 0) || isEntryAuxiliary(entry, finalBytes)) return;
    const doneAtMs = entry.uploadDoneAtMs || entry.upReqFinishedAtMs || now;
    const durationMs = Math.max(0, doneAtMs - entry.startedAtMs);
    const avgSpeedBytesPerSec =
      durationMs >= 10
        ? Math.max(0, Math.round((finalBytes * 1000) / durationMs))
        : Math.max(0, Math.round(Number(entry.peakSpeedBytesPerSec || 0)));
    const cid = String(entry.cascadeId || entry.boundCascadeId || '').trim().toLowerCase();
    const record = {
      id: entry.id,
      endpoint: entry.endpoint,
      phase: 'done',
      uploadedBytes: finalBytes,
      totalBytes: finalBytes,
      percent: 100,
      speedBytesPerSec: avgSpeedBytesPerSec,
      durationMs,
      startedAtMs: entry.startedAtMs,
      uploadDoneAtMs: doneAtMs,
      completedAtMs: now,
      ...(entry.model ? { model: entry.model } : {}),
      ...(cid ? { cascadeId: cid, cascadeIdExplicit: Boolean(entry.cascadeIdExplicit && entry.cascadeId) } : {}),
    };
    recentCompleted.push(record);
    while (recentCompleted.length > recentLimit) {
      recentCompleted.shift();
    }
    notifyHistoryChanged();
  }

  function sampleEntry(entry, now) {
    if (!entry || entry.finished) return;
    if (entry.phase !== 'uploading') return;
    const sock = entry.socket;
    if (!sock) return;

    if (!entry.headerBytes && typeof entry.upReq?._header === 'string' && entry.upReq._header) {
      entry.headerBytes = Buffer.byteLength(entry.upReq._header, 'utf8');
    }
    const rawWritten = Math.max(
      0,
      Number(sock.bytesWritten || 0) - entry.socketStartBytesWritten
    );
    const parentQueued =
      sock._parent && sock._parent !== sock
        ? Math.max(0, Number(sock._parent.writableLength || 0))
        : 0;
    const pendingQueue =
      Math.max(0, Number(sock.writableLength || 0)) +
      parentQueued +
      Math.max(0, Number(entry.upReq?.writableLength || 0));
    const flushed = Math.max(0, rawWritten - entry.headerBytes - pendingQueue);
    const capped = entry.totalBytes != null ? Math.min(entry.totalBytes, flushed) : flushed;
    entry.uploadedBytes = Math.max(entry.uploadedBytes, capped);

    const lastSample = entry.samples[entry.samples.length - 1];
    if (!lastSample || now > lastSample.ts) {
      entry.samples.push({ ts: now, bytes: entry.uploadedBytes });
    } else {
      lastSample.bytes = entry.uploadedBytes;
    }
    const cutoff = now - CC_UPLOAD_SPEED_WINDOW_MS;
    while (entry.samples.length > 2 && entry.samples[1].ts <= cutoff) {
      entry.samples.shift();
    }
    const anchor = entry.samples[0];
    const dtSec = anchor ? (now - anchor.ts) / 1000 : 0;
    if (dtSec >= 0.15) {
      entry.speedBytesPerSec = Math.max(
        0,
        Math.round((entry.uploadedBytes - anchor.bytes) / dtSec)
      );
      if (entry.speedBytesPerSec > entry.peakSpeedBytesPerSec) {
        entry.peakSpeedBytesPerSec = entry.speedBytesPerSec;
      }
    }

    if (entry.upReqFinished && pendingQueue === 0 && (entry.inboundEnded || entry.totalBytes != null)) {
      if (entry.totalBytes != null) {
        entry.uploadedBytes = entry.totalBytes;
      } else if (entry.inboundBytes > 0) {
        entry.totalBytes = entry.inboundBytes;
        entry.uploadedBytes = entry.inboundBytes;
      }
      entry.phase = 'ttft';
      entry.uploadDoneAtMs = now;
      entry.speedBytesPerSec = 0;
    }
  }

  function cleanupEntry(entry, { recordCompleted = false, completedAtMs = null } = {}) {
    if (!entry || entry.finished) return;
    entry.finished = true;
    const shouldArchive =
      recordCompleted && !entry.responseError;
    if (shouldArchive) {
      recordCompletedEntry(entry, completedAtMs ?? nowFn());
    }
    if (entry.socket && entry.onSocketDrain) {
      try {
        entry.socket.off?.('drain', entry.onSocketDrain);
      } catch {}
    }
    entry.onSocketDrain = null;
    entry.socket = null;
    entry.upReq = null;
    entry.sniffedHead = '';
    entry.headSnippet = '';
    entry.gzChunks = null;
    activeMap.delete(entry.id);
    stopTimerIfIdle();
  }

  function sampleAll(now = nowFn()) {
    for (const entry of Array.from(activeMap.values())) {
      if (now - entry.startedAtMs > staleTimeoutMs) {
        cleanupEntry(entry, { recordCompleted: false });
        continue;
      }
      sampleEntry(entry, now);
    }
  }

  function ensureTimerStarted() {
    if (
      sampleTimer ||
      activeMap.size === 0 ||
      !(sampleIntervalMs > 0) ||
      typeof setIntervalFn !== 'function'
    ) {
      return;
    }
    sampleTimer = setIntervalFn(() => {
      sampleAll(nowFn());
    }, sampleIntervalMs);
    sampleTimer?.unref?.();
  }

  function bindCascadeId(uploadId, cascadeId, { force = false } = {}) {
    const id = String(uploadId || '').trim();
    const cid = String(cascadeId || '').trim().toLowerCase();
    if (!id || !cid) return false;
    const active = activeMap.get(id);
    if (active) {
      if (active.cascadeId && active.cascadeIdExplicit) return false;
      if (!active.boundCascadeId || (force && active.boundCascadeId !== cid)) {
        active.boundCascadeId = cid;
        return true;
      }
      return false;
    }
    for (let i = recentCompleted.length - 1; i >= 0; i -= 1) {
      const rec = recentCompleted[i];
      if (rec.id === id) {
        if (rec.cascadeId && rec.cascadeIdExplicit) return false;
        if (!rec.cascadeId || (force && rec.cascadeId !== cid)) {
          rec.cascadeId = cid;
          rec.cascadeIdExplicit = false;
          notifyHistoryChanged();
          return true;
        }
        return false;
      }
    }
    return false;
  }

  function startUpload({
    endpointName = 'streamGenerateContent',
    contentLength = null,
    headers = null,
    zlib = null,
  } = {}) {
    const startMs = nowFn();
    while (activeMap.size >= CC_UPLOAD_MAX_ACTIVE) {
      const oldest = activeMap.values().next().value;
      if (!oldest) break;
      cleanupEntry(oldest, { recordCompleted: false });
    }
    const parsedTotal = Number(contentLength);
    const totalBytes = Number.isFinite(parsedTotal) && parsedTotal > 0 ? Math.floor(parsedTotal) : null;
    const reqEncoding = String(headers?.['content-encoding'] || '').trim().toLowerCase();
    const isGz = reqEncoding.includes('gzip') || reqEncoding.includes('deflate');
    const canGzSniff = isGz && Boolean(zlib && (zlib.gunzipSync || zlib.inflateSync));
    const initialCid = ccUploadReadHeaderCascadeId(headers);
    const id = `up_${startMs}_${++seq}`;
    const entry = {
      id,
      endpoint: String(endpointName || 'streamGenerateContent'),
      phase: 'uploading',
      startedAtMs: startMs,
      uploadDoneAtMs: 0,
      upReqFinishedAtMs: 0,
      totalBytes,
      inboundBytes: 0,
      inboundEnded: false,
      uploadedBytes: 0,
      speedBytesPerSec: 0,
      peakSpeedBytesPerSec: 0,
      cascadeId: initialCid,
      cascadeIdExplicit: Boolean(initialCid),
      boundCascadeId: '',
      model: '',
      headSnippet: '',
      sniffedHead: '',
      sniffDone: !canGzSniff && Boolean(reqEncoding && reqEncoding !== 'identity'),
      gzSniffing: canGzSniff,
      gzChunks: canGzSniff ? [] : null,
      gzBytes: 0,
      socket: null,
      upReq: null,
      onSocketDrain: null,
      socketStartBytesWritten: 0,
      headerBytes: 0,
      upReqFinished: false,
      responseOk: false,
      responseError: false,
      samples: [{ ts: startMs, bytes: 0 }],
      finished: false,
    };
    activeMap.set(id, entry);
    ensureTimerStarted();

    function runCompressedHeadSniff() {
      if (!entry.gzSniffing || entry.sniffDone || !entry.gzChunks?.length) return;
      entry.sniffDone = true;
      const raw = Buffer.concat(entry.gzChunks);
      entry.gzChunks = null;
      const prefix = raw.length > CC_UPLOAD_GZ_PREFIX_BYTES ? raw.subarray(0, CC_UPLOAD_GZ_PREFIX_BYTES) : raw;
      try {
        const fn = reqEncoding.includes('deflate') ? zlib.inflateSync : zlib.gunzipSync;
        if (typeof fn !== 'function') return;
        const decoded = fn(prefix, {
          finishFlush: zlib.constants?.Z_SYNC_FLUSH,
          maxOutputLength: 512 * 1024,
        });
        ccUploadApplyHeadText(entry, decoded.toString('utf8', 0, Math.min(decoded.length, CC_UPLOAD_SNIFF_LIMIT_BYTES)));
      } catch {
        // 忽略截断流或极端压缩比解码异常，不影响主转发链路
      }
    }

    return {
      id,
      onInboundChunk(chunk) {
        if (entry.finished || !chunk) return;
        const len = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk), 'utf8');
        entry.inboundBytes += len;
        if (entry.sniffDone) return;
        if (entry.gzSniffing && entry.gzChunks) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
          const room = CC_UPLOAD_SNIFF_LIMIT_BYTES - entry.gzBytes;
          if (room > 0) {
            entry.gzChunks.push(buf.length > room ? buf.subarray(0, room) : buf);
            entry.gzBytes += Math.min(buf.length, room);
          }
          if (entry.gzBytes >= CC_UPLOAD_GZ_PREFIX_BYTES) runCompressedHeadSniff();
          return;
        }
        const remaining = CC_UPLOAD_SNIFF_LIMIT_BYTES - entry.sniffedHead.length;
        if (remaining > 0) {
          const text = Buffer.isBuffer(chunk)
            ? chunk.subarray(0, remaining).toString('utf8')
            : String(chunk).slice(0, remaining);
          entry.sniffedHead += text;
        }
        ccUploadApplyHeadText(entry, entry.sniffedHead);
        if (
          (entry.cascadeId && entry.model) ||
          entry.sniffedHead.length >= CC_UPLOAD_SNIFF_LIMIT_BYTES ||
          entry.inboundBytes >= CC_UPLOAD_SNIFF_LIMIT_BYTES
        ) {
          entry.sniffDone = true;
          entry.sniffedHead = '';
        }
      },
      onInboundEnd() {
        if (entry.finished) return;
        entry.inboundEnded = true;
        if (entry.gzSniffing && !entry.sniffDone) runCompressedHeadSniff();
        entry.sniffDone = true;
        entry.sniffedHead = '';
        if (entry.totalBytes == null && entry.inboundBytes > 0) {
          entry.totalBytes = entry.inboundBytes;
        }
        sampleEntry(entry, nowFn());
      },
      attachUpstreamSocket(sock, upReq) {
        if (entry.finished || !sock) return;
        if (entry.socket && entry.onSocketDrain) {
          try {
            entry.socket.off?.('drain', entry.onSocketDrain);
          } catch {}
        }
        entry.socket = sock;
        entry.upReq = upReq || entry.upReq;
        entry.socketStartBytesWritten = Math.max(0, Number(sock.bytesWritten || 0));
        entry.onSocketDrain = () => sampleEntry(entry, nowFn());
        sock.on?.('drain', entry.onSocketDrain);
        sampleEntry(entry, nowFn());
      },
      onUpstreamFinish() {
        if (entry.finished) return;
        entry.upReqFinished = true;
        if (!entry.upReqFinishedAtMs) entry.upReqFinishedAtMs = nowFn();
        sampleEntry(entry, nowFn());
      },
      onUpstreamResponseHeaders(statusCode = 200) {
        if (entry.finished) return;
        if (Number(statusCode || 0) >= 400) {
          entry.responseError = true;
          cleanupEntry(entry, { recordCompleted: false });
          return;
        }
        entry.responseOk = true;
        entry.upReqFinished = true;
        if (entry.totalBytes != null) {
          entry.uploadedBytes = entry.totalBytes;
        } else if (entry.inboundBytes > 0) {
          entry.totalBytes = entry.inboundBytes;
          entry.uploadedBytes = entry.inboundBytes;
        }
        entry.phase = 'ttft';
        if (!entry.uploadDoneAtMs) entry.uploadDoneAtMs = entry.upReqFinishedAtMs || nowFn();
        entry.speedBytesPerSec = 0;
      },
      onFirstResponseChunk() {
        cleanupEntry(entry, { recordCompleted: true });
      },
      finish() {
        const completed =
          !entry.responseError &&
          (entry.responseOk ||
            entry.phase === 'ttft' ||
            (entry.upReqFinished && entry.inboundEnded));
        cleanupEntry(entry, { recordCompleted: completed });
      },
    };
  }

  function getSnapshot(now = nowFn()) {
    sampleAll(now);
    const list = [];
    for (const entry of activeMap.values()) {
      if (isEntryAuxiliary(entry)) continue;
      const percent =
        entry.phase === 'ttft'
          ? 100
          : entry.totalBytes != null && entry.totalBytes > 0
            ? Math.min(99, Math.max(0, Math.floor((entry.uploadedBytes / entry.totalBytes) * 100)))
            : null;
      const cid = entry.cascadeId || entry.boundCascadeId || '';
      const doneMs = entry.uploadDoneAtMs || 0;
      const durationMs =
        entry.phase === 'ttft' && doneMs >= entry.startedAtMs
          ? doneMs - entry.startedAtMs
          : Math.max(0, now - entry.startedAtMs);
      list.push({
        id: entry.id,
        endpoint: entry.endpoint,
        phase: entry.phase,
        uploadedBytes: entry.uploadedBytes,
        totalBytes: entry.totalBytes,
        percent,
        speedBytesPerSec: entry.phase === 'uploading' ? entry.speedBytesPerSec : 0,
        durationMs,
        startedAtMs: entry.startedAtMs,
        uploadDoneAtMs: doneMs,
        ...(entry.model ? { model: entry.model } : {}),
        ...(cid ? { cascadeId: cid, cascadeIdExplicit: Boolean(entry.cascadeIdExplicit && entry.cascadeId) } : {}),
      });
    }
    list.sort((a, b) => a.startedAtMs - b.startedAtMs);
    return list;
  }

  function getRecentCompleted() {
    return recentCompleted.map((rec) => ({ ...rec }));
  }

  function getHistory(now = nowFn()) {
    return {
      active: getSnapshot(now),
      recent: getRecentCompleted(),
      bindCascadeId,
    };
  }

  function clear({ keepRecent = false } = {}) {
    for (const entry of Array.from(activeMap.values())) {
      cleanupEntry(entry, { recordCompleted: false });
    }
    if (!keepRecent) recentCompleted.length = 0;
    stopTimerIfIdle();
  }

  return {
    startUpload,
    sampleAll,
    bindCascadeId,
    getSnapshot,
    getRecentCompleted,
    getHistory,
    clear,
  };
}

export function ccUploadCanOverlayActivity(act) {
  if (!act || typeof act !== 'object') return true;
  if (act.phase === 'tool' || act.phase === 'waiting' || act.phase === 'compacting') {
    return false;
  }
  const sig = String(act.signature || '');
  if (sig.startsWith('responding:')) return false;
  if (sig.startsWith('thinking:') && String(act.detail || '').trim().length > 0) {
    return false;
  }
  return true;
}

export function buildUploadProgressLiveActivity(upload, prevActivity = null) {
  if (!upload || typeof upload !== 'object') return prevActivity;
  const taskSteps =
    prevActivity?.taskSteps && Number(prevActivity.taskSteps.total) > 0
      ? prevActivity.taskSteps
      : null;
  const uploadedBytes = Math.max(0, Number(upload.uploadedBytes || 0));
  const totalBytes =
    upload.totalBytes != null && Number.isFinite(Number(upload.totalBytes)) && Number(upload.totalBytes) > 0
      ? Math.floor(Number(upload.totalBytes))
      : null;
  const speedBps = Math.max(0, Number(upload.speedBytesPerSec || 0));
  const percent =
    upload.phase === 'ttft'
      ? 100
      : totalBytes != null
        ? Math.min(99, Math.max(0, Math.floor((uploadedBytes / totalBytes) * 100)))
        : null;
  const uploadProgress = {
    phase: upload.phase === 'ttft' ? 'ttft' : 'uploading',
    uploadedBytes,
    totalBytes,
    percent,
    speedBytesPerSec: upload.phase === 'ttft' ? 0 : speedBps,
  };
  const startedAtMs = Math.floor(Number(upload.startedAtMs || prevActivity?.startedAtMs || 0));

  if (upload.phase === 'ttft') {
    const doneBytes = totalBytes || uploadedBytes;
    const base = {
      phase: 'thinking',
      actionKey: 'waiting_response',
      waitingApproval: false,
      detailKey: doneBytes > 0 ? 'upload_completed' : '',
      label: '等待响应',
      detail: doneBytes > 0 ? `已传 ${formatCloudCodeUploadBytes(doneBytes)}` : '',
      stepProgress: '',
      startedAtMs,
      uploadProgress,
      signature: `upload-ttft:${upload.id}:${doneBytes}`,
    };
    return taskSteps ? { ...base, taskSteps } : base;
  }

  const sizePart =
    totalBytes != null
      ? `${formatCloudCodeUploadBytes(uploadedBytes)} / ${formatCloudCodeUploadBytes(totalBytes)}`
      : formatCloudCodeUploadBytes(uploadedBytes);
  const speedPart = speedBps > 0 ? ` · ${formatCloudCodeUploadBytes(speedBps)}/s` : '';
  const bytesBucket = Math.floor(uploadedBytes / 16384);
  const speedBucket = Math.floor(speedBps / 4096);
  const base = {
    phase: 'thinking',
    actionKey: 'uploading',
    waitingApproval: false,
    detailKey: '',
    label: '上传中',
    detail: `${sizePart}${speedPart}`,
    stepProgress: percent != null ? `${percent}%` : '',
    startedAtMs,
    uploadProgress,
    signature: `uploading:${upload.id}:${percent ?? 'u'}:${bytesBucket}:${speedBucket}`,
  };
  return taskSteps ? { ...base, taskSteps } : base;
}

const CC_UPLOAD_AGG_META_KEYS = [
  'agentId', 'agentKind', 'agentOrdinal', 'agentBadge', 'agentShortLabel',
  'agentRole', 'agentIndex', 'isMain', 'isSideQuestion', 'sideIndex', 'parallelCount',
];

function ccUploadModelsCompatible(uploadModel, step) {
  const um = String(uploadModel || '').trim().toLowerCase().replace(/_/g, '-');
  if (!um || !step) return true;
  const candidates = [step.modelUpstream, step.modelKey, step.modelShort, step.responseModel]
    .map((v) => String(v || '').trim().toLowerCase().replace(/_/g, '-'))
    .filter(Boolean);
  if (candidates.length === 0) return true;
  return candidates.some((cm) => cm === um || cm.includes(um) || um.includes(cm));
}

function firstUploadAtOrAfter(uploads, startMs) {
  let lo = 0;
  let hi = uploads.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (uploads[mid].uStart < startMs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function correlateUploadsToSteps(activeConversation, uploadRecords, bindCascadeId = null) {
  if (!activeConversation || !Array.isArray(uploadRecords) || uploadRecords.length === 0) return null;
  const usableUploads = uploadRecords.filter(
    (u) => u && Number(u.totalBytes || u.uploadedBytes || 0) > 0 && Number(u.startedAtMs || 0) > 0
  );
  if (usableUploads.length === 0) return null;

  const mainCidLower = String(activeConversation.cascadeId || '').trim().toLowerCase();
  const stepEntries = [];
  const seenStepRefs = new Set();
  const collectList = (list, fallbackCidLower) => {
    if (!Array.isArray(list) || list.length === 0) return;
    for (let i = 0; i < list.length; i += 1) {
      const st = list[i];
      if (!st || typeof st !== 'object' || seenStepRefs.has(st)) continue;
      const createdAtMs = Number(st.createdAtMs || 0);
      if (!(createdAtMs > 0)) continue;
      seenStepRefs.add(st);
      const cidLower = String(st.agentCascadeId || fallbackCidLower || '').trim().toLowerCase();
      const durMs = Math.min(
        CC_UPLOAD_STEP_MAX_SPAN_MS,
        Math.max(0, Number(st.totalDurationSec || st.streamDurationSec || 0) * 1000)
      );
      stepEntries.push({ step: st, cidLower, createdAtMs, spanEndMs: createdAtMs + durMs });
    }
  };
  collectList(activeConversation.recentSteps, mainCidLower);
  const agents = Array.isArray(activeConversation.agents) ? activeConversation.agents : [];
  for (let i = 0; i < agents.length; i += 1) {
    const ag = agents[i];
    if (!ag || !Array.isArray(ag.recentSteps)) continue;
    collectList(ag.recentSteps, String(ag.cascadeId || (ag.isMain ? mainCidLower : '')).trim().toLowerCase());
  }
  if (Array.isArray(activeConversation.aggregated?.recentSteps)) {
    collectList(activeConversation.aggregated.recentSteps, mainCidLower);
  }
  if (stepEntries.length === 0) return null;

  const matchedByStep = new Map();
  const usedUploadIdx = new Set();
  const byTime = usableUploads.map((u, uIdx) => ({
    uIdx, uStart: Number(u.startedAtMs), uCid: String(u.cascadeId || '').trim().toLowerCase(),
  })).sort((a, b) => a.uStart - b.uStart);
  const matchPass = (mode) => {
    const byCid = new Map();
    for (const upload of byTime) {
      const { uIdx, uCid } = upload;
      if (usedUploadIdx.has(uIdx)) continue;
      const isExplicit = Boolean(uCid && usableUploads[uIdx].cascadeIdExplicit === true);
      if (mode === 'explicit' && !isExplicit) continue;
      if (mode === 'inferred' && (isExplicit || !uCid)) continue;
      if (mode === 'unbound' && isExplicit) continue;
      const key = mode === 'unbound' ? '' : uCid;
      if (!byCid.has(key)) byCid.set(key, []);
      byCid.get(key).push(upload);
    }
    if (!byCid.size) return;
    const candidates = [];
    for (let sIdx = 0; sIdx < stepEntries.length; sIdx += 1) {
      const entry = stepEntries[sIdx];
      const uploads = byCid.get(mode === 'unbound' ? '' : entry.cidLower);
      if (!uploads || matchedByStep.has(entry.step)) continue;
      const start = entry.createdAtMs - CC_UPLOAD_STEP_PRE_WINDOW_MS;
      const end = entry.spanEndMs + CC_UPLOAD_STEP_POST_WINDOW_MS;
      for (let i = firstUploadAtOrAfter(uploads, start); i < uploads.length; i += 1) {
        const { uStart, uIdx, uCid } = uploads[i];
        if (uStart > end) break;
        const modelOk = ccUploadModelsCompatible(usableUploads[uIdx].model, entry.step);
        const startDist = Math.abs(uStart - entry.createdAtMs);
        if (mode === 'unbound' && uCid && uCid !== entry.cidLower) {
          if (!modelOk) continue;
          const insideForwardSpan = uStart >= entry.createdAtMs && uStart <= entry.spanEndMs;
          if (startDist > CC_UPLOAD_STEP_PRE_WINDOW_MS && !insideForwardSpan) continue;
        }
        const dist = startDist + (modelOk ? 0 : 60_000);
        candidates.push({ uIdx, sIdx, dist });
      }
    }
    candidates.sort((a, b) => a.dist - b.dist || a.uIdx - b.uIdx || a.sIdx - b.sIdx);
    for (let i = 0; i < candidates.length; i += 1) {
      const { uIdx, sIdx } = candidates[i];
      if (usedUploadIdx.has(uIdx)) continue;
      const entry = stepEntries[sIdx];
      if (matchedByStep.has(entry.step)) continue;
      const u = usableUploads[uIdx];
      usedUploadIdx.add(uIdx);
      matchedByStep.set(entry.step, u);
      if (mode === 'unbound' && entry.cidLower && u.id) {
        bindCascadeId?.(u.id, entry.cidLower, { force: true });
      }
    }
  };

  matchPass('explicit');
  matchPass('inferred');
  matchPass('unbound');
  return matchedByStep.size > 0 ? matchedByStep : null;
}

export function ccUploadCloneActiveConversationWithOverlays(
  activeConversation,
  overlaidByCidLower,
  latestUploadByCidLower,
  matchedStepsMap,
  fallbackActiveUpload = null
) {
  if (!activeConversation || typeof activeConversation !== 'object') {
    return activeConversation;
  }
  const activeMainCidLower = String(activeConversation.cascadeId || '').trim().toLowerCase();
  const nextMainAct = activeMainCidLower ? overlaidByCidLower.get(activeMainCidLower) : undefined;
  let activeChanged = nextMainAct !== undefined;
  const nextTopLiveActivity = nextMainAct !== undefined ? nextMainAct : activeConversation.liveActivity;

  const mapStepList = (list) => {
    if (!matchedStepsMap || !Array.isArray(list) || list.length === 0) return list;
    let changed = false;
    const next = list.map((st) => {
      const hit = matchedStepsMap.get(st);
      if (!hit) return st;
      const uploadBytes = Math.max(0, Math.floor(Number(hit.totalBytes || hit.uploadedBytes || 0)));
      if (!(uploadBytes > 0)) return st;
      changed = true;
      const durationMs = Math.max(0, Math.floor(Number(hit.durationMs || 0)));
      const speedBps = Math.max(0, Math.round(Number(hit.speedBytesPerSec || 0)));
      return {
        ...st,
        uploadBytes,
        ...(durationMs > 0 ? { uploadDurationMs: durationMs } : {}),
        ...(speedBps > 0 ? { uploadSpeedBps: speedBps } : {}),
      };
    });
    return changed ? next : list;
  };

  const origMainSteps = activeConversation.recentSteps;
  const nextMainSteps = mapStepList(origMainSteps);
  if (nextMainSteps !== origMainSteps) activeChanged = true;

  let agentsChanged = false;
  let nextMainAgent = null;
  let newestMatchedUpload = null;
  const pickNewer = (cur, cand) => {
    if (!cand) return cur;
    if (!cur) return cand;
    return Number(cand.startedAtMs || 0) >= Number(cur.startedAtMs || 0) ? cand : cur;
  };

  const origAgents = Array.isArray(activeConversation.agents) ? activeConversation.agents : null;
  let nextAgents = origAgents;
  if (origAgents && origAgents.length > 0) {
    nextAgents = origAgents.map((ag) => {
      if (!ag || typeof ag !== 'object') return ag;
      const agCidLower = String(ag.cascadeId || (ag.isMain ? activeMainCidLower : '')).trim().toLowerCase();
      const overlayAct = agCidLower ? overlaidByCidLower.get(agCidLower) : undefined;
      const agUpload = agCidLower ? latestUploadByCidLower.get(agCidLower) : null;
      const agSteps =
        ag.recentSteps === origMainSteps ? nextMainSteps : mapStepList(ag.recentSteps);
      if (agUpload) newestMatchedUpload = pickNewer(newestMatchedUpload, agUpload);
      if (overlayAct === undefined && !agUpload && agSteps === ag.recentSteps) return ag;
      agentsChanged = true;
      const cloned = {
        ...ag,
        ...(overlayAct !== undefined ? { liveActivity: overlayAct } : {}),
        ...(agUpload ? { latestUpload: agUpload } : {}),
        ...(agSteps !== ag.recentSteps ? { recentSteps: agSteps } : {}),
      };
      if (ag.isMain) nextMainAgent = cloned;
      return cloned;
    });
    if (agentsChanged) activeChanged = true;
    else nextAgents = origAgents;
  }

  let topLatestUpload =
    (activeMainCidLower ? latestUploadByCidLower.get(activeMainCidLower) : null) ||
    newestMatchedUpload ||
    fallbackActiveUpload ||
    null;
  if (matchedStepsMap && Array.isArray(origMainSteps) && origMainSteps.length > 0) {
    const newestStepHit = matchedStepsMap.get(origMainSteps[0]);
    const stepView = newestStepHit ? toLatestUploadView(newestStepHit) : null;
    if (
      stepView &&
      (!topLatestUpload ||
        (topLatestUpload.phase === 'done' && stepView.startedAtMs > Number(topLatestUpload.startedAtMs || 0)))
    ) {
      topLatestUpload = stepView;
    }
  }
  if (topLatestUpload) activeChanged = true;

  let nextAggregated = activeConversation.aggregated;
  const agg = activeConversation.aggregated;
  if (agg && typeof agg === 'object') {
    const origMainAgent = origAgents ? origAgents.find((ag) => ag?.isMain) : null;
    const aggSteps = Array.isArray(agg.recentSteps)
      ? agg.recentSteps === origMainSteps
        ? nextMainSteps
        : mapStepList(agg.recentSteps)
      : agg.recentSteps;
    if (origMainAgent && agg === origMainAgent) {
      if (nextMainAgent) {
        nextAggregated = nextMainAgent;
        activeChanged = true;
      }
    } else if (agg.isMain === true || agg.agentId === 'main') {
      if (nextMainAct !== undefined || topLatestUpload || aggSteps !== agg.recentSteps) {
        nextAggregated = {
          ...agg,
          ...(nextMainAct !== undefined ? { liveActivity: nextMainAct } : {}),
          ...(topLatestUpload ? { latestUpload: topLatestUpload } : {}),
          ...(aggSteps !== agg.recentSteps ? { recentSteps: aggSteps } : {}),
        };
        activeChanged = true;
      }
    } else {
      const aggAct = agg.liveActivity && typeof agg.liveActivity === 'object' ? agg.liveActivity : null;
      let aggTargetCidLower = activeMainCidLower;
      if (aggAct?.agentId) {
        const aggAgentId = String(aggAct.agentId);
        if (aggAgentId !== 'main' && aggAct.isMain !== true) {
          const matchedAg = origAgents?.find(
            (ag) =>
              ag &&
              (String(ag.agentId || '') === aggAgentId ||
                String(ag.cascadeId || '').toLowerCase() === aggAgentId.toLowerCase())
          );
          aggTargetCidLower = String(matchedAg?.cascadeId || aggAgentId).trim().toLowerCase();
        }
      }
      const aggOverlayAct = aggTargetCidLower ? overlaidByCidLower.get(aggTargetCidLower) : undefined;
      const aggUpload =
        (aggTargetCidLower ? latestUploadByCidLower.get(aggTargetCidLower) : null) ||
        topLatestUpload;
      if (aggOverlayAct !== undefined || aggUpload || aggSteps !== agg.recentSteps) {
        let wrappedAggAct = aggAct;
        if (aggOverlayAct !== undefined) {
          wrappedAggAct = { ...aggOverlayAct };
          if (aggAct) {
            for (const key of CC_UPLOAD_AGG_META_KEYS) {
              if (aggAct[key] !== undefined) wrappedAggAct[key] = aggAct[key];
            }
          }
        }
        nextAggregated = {
          ...agg,
          ...(aggOverlayAct !== undefined ? { liveActivity: wrappedAggAct } : {}),
          ...(aggUpload ? { latestUpload: aggUpload } : {}),
          ...(aggSteps !== agg.recentSteps ? { recentSteps: aggSteps } : {}),
        };
        activeChanged = true;
      }
    }
  }

  if (!activeChanged) return activeConversation;
  return {
    ...activeConversation,
    liveActivity: nextTopLiveActivity,
    ...(topLatestUpload ? { latestUpload: topLatestUpload } : {}),
    ...(nextMainSteps !== origMainSteps ? { recentSteps: nextMainSteps } : {}),
    ...(origAgents ? { agents: nextAgents } : {}),
    ...(agg !== undefined ? { aggregated: nextAggregated } : {}),
  };
}
