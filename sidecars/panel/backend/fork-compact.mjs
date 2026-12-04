/**
 * @fileoverview Fork-isolated `/compact` CDP composer injection & submission helpers.
 */

/**
 * 构造在宿主窗口（Antigravity Desktop 或 IDE Chat iframe）内注入 `/compact` 斜杠命令并提交的 CDP 脚本。
 * 包含草稿保护（输入框非空时不覆盖）与斜杠命令菜单兼容逻辑。
 *
 * @param {{ cascadeId?: string, command?: string }} [options]
 * @returns {string}
 */
export function createTriggerCompactExpression({ cascadeId = '', command = '/compact' } = {}) {
  const safeCascadeId = JSON.stringify(String(cascadeId || '').trim().toLowerCase());
  const safeCommand = JSON.stringify(String(command || '/compact'));
  return `(async function() {
    const lockKey = '__agUsageMonitorCompactLockUntil';
    const nowTs = Date.now();
    if (Number(globalThis[lockKey] || 0) > nowTs) {
      return { ok: false, reason: 'in_flight' };
    }
    globalThis[lockKey] = nowTs + 2500;
    try {
      const targetCascadeId = ${safeCascadeId};
      const cmd = ${safeCommand};
      const capEl = document.getElementById('ag-usage-monitor-capsule-host');
      const porEl = document.getElementById('ag-usage-monitor-portal-host');

      const selectors = [
        'textarea',
        '[contenteditable]',
        '[role="textbox"]',
        '[data-lexical-editor]',
        '.ProseMirror',
      ];
      const seen = new Set();
      const rawEditors = [];
      for (const sel of selectors) {
        let list = [];
        try { list = document.querySelectorAll(sel); } catch {}
        for (const el of list) {
          if (el && !seen.has(el)) {
            seen.add(el);
            rawEditors.push(el);
          }
        }
      }

      const isHidden = (el) => {
        try {
          const st = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
          if (st && (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0)) {
            return true;
          }
        } catch {}
        return false;
      };

      const scored = [];
      for (const ed of rawEditors) {
        if (capEl?.contains?.(ed) || porEl?.contains?.(ed)) continue;
        if (ed.hasAttribute?.('contenteditable')) {
          const ce = String(ed.getAttribute('contenteditable') || '').trim().toLowerCase();
          if (ce === 'false' && ed.getAttribute?.('role') !== 'textbox') continue;
        }
        if (isHidden(ed)) continue;
        const rect = ed.getBoundingClientRect?.();
        if (!rect || rect.width < 100 || rect.height < 12 || rect.height > 540) continue;

        let score = Math.min(1200, rect.width) + Math.max(0, rect.bottom || 0) * 0.2;
        if (targetCascadeId) {
          let anc = ed.parentElement || ed.parentNode;
          while (anc) {
            const cid = String(anc.getAttribute?.('data-cascade-id') || '').trim().toLowerCase();
            if (cid) {
              score += cid === targetCascadeId ? 4000 : -2000;
              break;
            }
            anc = anc.parentElement || anc.parentNode;
          }
        }
        if (document.activeElement && (ed === document.activeElement || ed.contains?.(document.activeElement))) {
          score += 1000;
        }
        scored.push({ ed, score });
      }

      if (scored.length === 0) {
        return { ok: false, reason: 'composer_not_found' };
      }
      scored.sort((a, b) => b.score - a.score);
      const ed = scored[0].ed;

      const readText = (node) => {
        const tag = String(node.tagName || '').toUpperCase();
        const raw = tag === 'TEXTAREA' || tag === 'INPUT'
          ? String(node.value || '')
          : String(node.innerText ?? node.textContent ?? '');
        return raw.replace(/[\\u200B-\\u200D\\uFEFF]/g, '').trim();
      };

      const existing = readText(ed);
      if (existing && existing !== cmd) {
        return { ok: false, reason: 'composer_not_empty', draftLength: existing.length };
      }

      try { ed.focus?.(); } catch {}

      if (existing !== cmd) {
        const tag = String(ed.tagName || '').toUpperCase();
        if (tag === 'TEXTAREA' || tag === 'INPUT') {
          const proto = tag === 'TEXTAREA' ? globalThis.HTMLTextAreaElement?.prototype : globalThis.HTMLInputElement?.prototype;
          const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
          if (desc?.set) {
            desc.set.call(ed, cmd);
          } else {
            ed.value = cmd;
          }
          try {
            ed.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: cmd, bubbles: true }));
          } catch {
            ed.dispatchEvent(new Event('input', { bubbles: true }));
          }
        } else {
          let execOk = false;
          try {
            const sel = window.getSelection?.();
            if (sel && typeof document.createRange === 'function') {
              const range = document.createRange();
              range.selectNodeContents(ed);
              sel.removeAllRanges();
              sel.addRange(range);
            }
            if (typeof document.execCommand === 'function') {
              execOk = Boolean(document.execCommand('insertText', false, cmd));
            }
          } catch {}
          await new Promise((r) => setTimeout(r, 50));

          if (!execOk && !readText(ed).includes(cmd)) {
            try {
              ed.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: cmd, bubbles: true, cancelable: true }));
            } catch {}
            await new Promise((r) => setTimeout(r, 40));
          }

          if (!readText(ed)) {
            ed.textContent = cmd;
            ed.dispatchEvent(new Event('input', { bubbles: true }));
          }
        }
      }

      await new Promise((r) => setTimeout(r, 160));

      let menuClicked = false;
      try {
        const items = document.querySelectorAll('[role="listbox"] [role="option"], [role="menu"] [role="menuitem"], [data-slash-command]');
        for (const item of items) {
          if (!item || capEl?.contains?.(item) || porEl?.contains?.(item) || isHidden(item)) continue;
          const label = String(item.getAttribute?.('data-slash-command') || item.textContent || '').trim();
          if (/^\\/?compact\\b/i.test(label)) {
            item.click?.();
            menuClicked = true;
            await new Promise((r) => setTimeout(r, 100));
            break;
          }
        }
      } catch {}

      let submitted = false;
      if (!menuClicked || readText(ed)) {
        let cur = ed.parentElement || ed.parentNode;
        for (let d = 0; d < 10 && cur && cur !== document.body; d += 1) {
          const cr = cur.getBoundingClientRect?.();
          if (cr && cr.height > 680) break;
          const btns = cur.querySelectorAll?.('button') || [];
          for (const btn of btns) {
            if (!btn || btn.disabled || btn.hasAttribute?.('disabled') || capEl?.contains?.(btn) || porEl?.contains?.(btn) || isHidden(btn)) continue;
            const hint = [
              btn.getAttribute?.('type') || '',
              btn.getAttribute?.('aria-label') || '',
              btn.getAttribute?.('title') || '',
              btn.textContent || '',
            ].join(' ').trim();
            if (btn.getAttribute?.('type') === 'submit' || /\\b(send|submit)\\b|发送|提交/i.test(hint)) {
              btn.click?.();
              submitted = true;
              break;
            }
          }
          if (submitted) break;
          cur = cur.parentElement || cur.parentNode;
        }

        if (!submitted) {
          ed.dispatchEvent(
            new KeyboardEvent('keydown', {
              key: 'Enter',
              code: 'Enter',
              keyCode: 13,
              which: 13,
              bubbles: true,
              cancelable: true,
            })
          );
          submitted = true;
        }
      } else {
        submitted = true;
      }

      await new Promise((r) => setTimeout(r, 120));
      return { ok: true, method: 'cdp_composer', submitted };
    } catch (err) {
      return { ok: false, reason: 'eval_error', error: String(err?.message || err) };
    } finally {
      globalThis[lockKey] = 0;
    }
  })()`;
}

/**
 * Find matching CDP target and execute `/compact` injection.
 *
 * @param {{
 *   cascadeId?: string,
 *   findActiveDevToolsPorts: () => number[],
 *   collectAllMainWindowTargets: (ports: number[]) => Promise<{ targets?: any[] }>,
 *   evaluateOnTarget: (wsUrl: string, expr: string, timeoutMs?: number) => Promise<any>,
 * }} options
 * @returns {Promise<{ ok: boolean, reason?: string, method?: string, submitted?: boolean, draftLength?: number, error?: string }>}
 */
export async function triggerCompactOnCdpTargets({
  cascadeId = '',
  findActiveDevToolsPorts,
  collectAllMainWindowTargets,
  evaluateOnTarget,
}) {
  const cdpPorts = findActiveDevToolsPorts();
  if (!cdpPorts.length) {
    return { ok: false, reason: 'no_cdp_target' };
  }
  const { targets } = await collectAllMainWindowTargets(cdpPorts).catch(() => ({ targets: [] }));
  if (!Array.isArray(targets) || targets.length === 0) {
    return { ok: false, reason: 'no_cdp_target' };
  }

  const wantedCid = String(cascadeId || '').trim().toLowerCase();
  const prioritizedWs = [];
  const fallbackWs = [];
  const seen = new Set();
  const pushUrl = (bucket, url) => {
    const ws = String(url || '').trim();
    if (!ws || seen.has(ws)) return;
    seen.add(ws);
    bucket.push(ws);
  };

  for (const target of targets) {
    const targetRoute = String(target.routeCascadeId || '').trim().toLowerCase();
    const isMatch = Boolean(wantedCid && targetRoute && targetRoute === wantedCid);
    const bucket = isMatch ? prioritizedWs : fallbackWs;
    if (Array.isArray(target.ideChatTargets)) {
      for (const ct of target.ideChatTargets) {
        pushUrl(bucket, ct?.webSocketDebuggerUrl);
      }
    }
    pushUrl(bucket, target.webSocketDebuggerUrl);
  }

  const orderedWs = [...prioritizedWs, ...fallbackWs];
  if (orderedWs.length === 0) {
    return { ok: false, reason: 'no_cdp_target' };
  }

  const expr = createTriggerCompactExpression({ cascadeId });
  let lastReason = 'composer_not_found';
  for (const wsUrl of orderedWs) {
    try {
      const res = await evaluateOnTarget(wsUrl, expr, 4500);
      const val = res?.result?.result?.value;
      if (val?.ok) return val;
      if (val?.reason === 'composer_not_empty') return val;
      if (val?.reason) lastReason = val.reason;
    } catch {
      // 忽略单个已关闭或不可达 target
    }
  }
  return { ok: false, reason: lastReason };
}
