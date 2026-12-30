/** @fileoverview 账号凭据动作、风险确认和 nonce 校验。 */

import { LOCAL_ENDPOINT_ID } from '../../shared/window-bridge-protocol.mjs';
import {
  buildEndpointErrorResponse,
  resolveActionEndpoint,
  stripEndpointField,
} from '../upstream/endpoints.mjs';
import { clearTelemetryBuilderMemo } from '../telemetry/service.mjs';
import {
  flushAccountQuotaHistoryNow,
  getAccountLatestQuotaSnapshots,
  getAccountQuotaHistoryPayload,
  getLatestRecordedHostEmail,
} from '../quota/account-history.mjs';
import { handleAccountCredentialAction, normalizeAccountEmail } from '../accounts/actions.mjs';
import { isAccountPlatformSupported } from '../accounts/keyring.mjs';
import {
  isAccountSwitchFeatureActive,
  normalizeAccountAutoSwitchThreshold,
} from '../settings/schema.mjs';
import { isPlainObject } from '../core/http-helpers.mjs';
import {
  issueAccountActionNonce,
  mergeAccountQuotaSnapshots,
  selectAutoSwitchCandidate,
  verifyAccountActionNonce,
} from '../accounts/credentials.mjs';
import { loadSettings } from '../settings/store.mjs';

const NONCE_PROTECTED_ACCOUNT_ACTIONS = new Set([
  'save',
  'capture',
  'switch',
  'remove',
  'loginStart',
  'setPassword',
  'unlockVault',
  'lockVault',
  'changePassword',
  'disablePassword',
  'resetVault',
]);

function mergeSafeHostQuotas(vaultQuotas, accounts) {
  const safeSnapshots = getAccountLatestQuotaSnapshots({
    allowedEmails: Array.isArray(accounts) ? accounts : [],
  });
  return mergeAccountQuotaSnapshots(vaultQuotas, safeSnapshots);
}

function accountJsonResponse(status, payload) {
  return {
    status,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(payload),
  };
}

async function previewAccountPool(data, settings) {
  const poolKey = typeof data.poolKey === 'string' ? data.poolKey.trim() : '';
  if (!poolKey) return accountJsonResponse(400, { ok: false, error: 'invalid_pool_key' });

  const rawThreshold =
    data.threshold === undefined ? settings?.accountAutoSwitchThreshold : data.threshold;
  const normalizedThreshold =
    typeof rawThreshold === 'number' || typeof rawThreshold === 'string'
      ? normalizeAccountAutoSwitchThreshold(rawThreshold)
      : 0;
  if (data.threshold !== undefined && !normalizedThreshold) {
    return accountJsonResponse(400, { ok: false, error: 'invalid_threshold' });
  }
  const threshold = normalizedThreshold || 95;

  const list = await handleAccountCredentialAction({ action: 'list', includeSecurity: true });
  if (list.error || list.supported !== true) {
    return accountJsonResponse(200, { ok: false, error: list.error || 'unsupported' });
  }
  if (list.security?.enabled && list.security.unlocked === false) {
    return accountJsonResponse(200, { ok: false, error: 'vaultLocked', reason: 'vault_locked' });
  }
  if (list.switchState?.state === 'starting' || list.switchState?.state === 'written') {
    return accountJsonResponse(200, { ok: false, error: 'busy', reason: 'switch_already_pending' });
  }

  const preview = { ok: true, snapshotOnly: true, poolKey, threshold };
  const excludedEmail = normalizeAccountEmail(getLatestRecordedHostEmail());
  if (!excludedEmail) {
    return accountJsonResponse(200, { ...preview, candidate: null, reason: 'host_account_unknown' });
  }
  const candidate = selectAutoSwitchCandidate({
    activeEmail: excludedEmail,
    targetPoolKey: poolKey,
    threshold,
    accounts: list.accounts,
    quotas: mergeSafeHostQuotas(list.quotas, list.accounts),
  });
  return accountJsonResponse(200, {
    ...preview,
    excludedEmail,
    candidate: candidate
      ? {
          email: candidate.email,
          usableRemainingPct: candidate.usableRemainingPct,
          effective5hRemainingPct: candidate.effective5hRemainingPct,
          effectiveWeeklyRemainingPct: candidate.effectiveWeeklyRemainingPct,
          inferredReset: candidate.inferredReset,
          fetchedAt: candidate.fetchedAt,
        }
      : null,
    ...(!candidate ? { reason: 'no_eligible_candidate' } : {}),
  });
}

export async function executeAccountCredentialAction(data, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  if (epCtx.isTrueRemote) {
    return {
      status: 200,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({ supported: false, accounts: [], error: 'unsupported' }),
    };
  }
  const cleanData = stripEndpointField(data);
  const action = cleanData?.action || 'list';
  const loadSettingsImpl =
    typeof opts?.loadSettingsFn === 'function' ? opts.loadSettingsFn : loadSettings;
  const bypassRiskCheck = opts?.bypassRiskCheck === true;
  const settings = !bypassRiskCheck || action === 'preview_pool' ? loadSettingsImpl() : null;
  if (!bypassRiskCheck && !isAccountSwitchFeatureActive(settings)) {
    if (action !== 'list') {
      return {
        status: 200,
        contentType: 'application/json',
        headers: { 'Cache-Control': 'no-store' },
        body: JSON.stringify({
          error: 'riskNotAccepted',
          actionNonce: issueAccountActionNonce(),
        }),
      };
    }
    const hostEmail = getLatestRecordedHostEmail();
    return {
      status: 200,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({
        supported: isAccountPlatformSupported(process.platform),
        riskLocked: true,
        accounts: [],
        selectedEmail: '',
        quotas: {},
        quotaHistory: getAccountQuotaHistoryPayload({
          allowedEmails: hostEmail ? [hostEmail] : [],
        }),
        actionNonce: issueAccountActionNonce(),
      }),
    };
  }
  if (action === 'preview_pool') {
    return previewAccountPool(cleanData, settings);
  }
  if (NONCE_PROTECTED_ACCOUNT_ACTIONS.has(action) && !verifyAccountActionNonce(cleanData?.actionNonce)) {
    return {
      status: 200,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({
        error: 'invalidActionNonce',
        actionNonce: issueAccountActionNonce(),
      }),
    };
  }
  if (action === 'switch' || action === 'capture') {
    flushAccountQuotaHistoryNow();
  }
  const result = await handleAccountCredentialAction({
    ...(isPlainObject(cleanData) ? cleanData : {}),
    action,
    includeSecurity: true,
  });
  if (action === 'switch' && !result?.error) {
    flushAccountQuotaHistoryNow();
    clearTelemetryBuilderMemo(LOCAL_ENDPOINT_ID);
  }
  const hostEmail = getLatestRecordedHostEmail();
  const allowedHistoryEmails = Array.isArray(result?.accounts)
    ? [...new Set([...result.accounts, ...(hostEmail ? [hostEmail] : [])])]
    : hostEmail
      ? [hostEmail]
      : null;
  const mergedQuotas =
    result && typeof result === 'object' && Array.isArray(result.accounts)
      ? mergeSafeHostQuotas(result.quotas, result.accounts)
      : null;
  const enriched =
    result && typeof result === 'object'
      ? {
          ...result,
          ...(mergedQuotas ? { quotas: mergedQuotas } : {}),
          ...(action === 'list' || Array.isArray(result.accounts)
            ? {
                quotaHistory: getAccountQuotaHistoryPayload({
                  allowedEmails: allowedHistoryEmails,
                }),
              }
            : {}),
          actionNonce: issueAccountActionNonce(),
        }
      : result;
  return accountJsonResponse(200, enriched);
}
