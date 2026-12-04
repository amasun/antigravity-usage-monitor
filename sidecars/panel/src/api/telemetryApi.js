/**
 * @fileoverview telemetryApi business requests.
 */

import { callSidecarApi } from '../core/httpClient.js';

/** @param {URLSearchParams} params */
export function queryTelemetry(params, abortKey, context, { cdpTimeoutMs } = {}) {
  return callSidecarApi('/api/telemetry?' + params, {
    method: 'GET',
    abortKey,
    context,
    ...(cdpTimeoutMs !== undefined ? { cdpTimeoutMs } : {}),
  });
}

export async function requestTriggerCompact(payload) {
  try {
    return await callSidecarApi('/api/compact', {
      method: 'POST',
      body: payload,
    });
  } catch (err) {
    if (Number(err?.status) !== 404) {
      return err?.data && typeof err.data === 'object'
        ? err.data
        : { ok: false, reason: 'request_failed', error: String(err?.message || err) };
    }
    try {
      return await callSidecarApi('/api/settings', {
        method: 'POST',
        body: { __compactAction: 'trigger', payload },
      });
    } catch (fallbackErr) {
      return fallbackErr?.data && typeof fallbackErr.data === 'object'
        ? fallbackErr.data
        : { ok: false, reason: 'request_failed', error: String(fallbackErr?.message || fallbackErr) };
    }
  }
}
