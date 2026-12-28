import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { dispatchBridgeApiRequest } from '../backend/api/router.mjs';
import { createTriggerCompactExpression } from '../backend/bridge/controller.mjs';
import { createMockDom } from './mock-dom.mjs';

test('createTriggerCompactExpression injects /compact into empty composer, protects non-empty draft, and handles missing editor', async () => {
  const { document: doc } = createMockDom();
  const editor = doc.createElement('div');
  editor.setAttribute('contenteditable', 'true');
  editor.setAttribute('role', 'textbox');
  editor.getBoundingClientRect = () => ({ left: 20, top: 400, right: 520, bottom: 448, width: 500, height: 48 });

  const composerBox = doc.createElement('div');
  composerBox.getBoundingClientRect = () => ({ left: 10, top: 380, right: 540, bottom: 490, width: 530, height: 110 });
  const sendBtn = doc.createElement('button');
  sendBtn.setAttribute('type', 'submit');
  let sendClicks = 0;
  sendBtn.click = () => {
    sendClicks += 1;
  };
  composerBox.appendChild(editor);
  composerBox.appendChild(sendBtn);
  doc.body.appendChild(composerBox);

  const runExpr = async (cascadeId = 'conv-123') => {
    const expr = createTriggerCompactExpression({ cascadeId, command: '/compact' });
    const ctx = vm.createContext({
      document: doc,
      window: { getSelection: () => null },
      setTimeout,
      Event: globalThis.Event || class { constructor(type) { this.type = type; } },
      InputEvent: globalThis.InputEvent || class { constructor(type) { this.type = type; } },
      KeyboardEvent: globalThis.KeyboardEvent || class { constructor(type) { this.type = type; } },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    });
    return vm.runInContext(expr, ctx);
  };

  // 1. Empty composer -> inserts /compact & clicks submit button
  const okRes = await runExpr('conv-123');
  assert.equal(okRes.ok, true);
  assert.equal(okRes.method, 'cdp_composer');
  assert.equal(okRes.submitted, true);
  assert.equal(editor.textContent, '/compact');
  assert.equal(sendClicks, 1);

  // 2. Non-empty draft -> protects draft, does not overwrite
  editor.textContent = 'existing user draft';
  const draftRes = await runExpr('conv-123');
  assert.equal(draftRes.ok, false);
  assert.equal(draftRes.reason, 'composer_not_empty');
  assert.equal(editor.textContent, 'existing user draft');

  // 3. Missing editor -> composer_not_found
  composerBox.remove();
  const missingRes = await runExpr('conv-123');
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.reason, 'composer_not_found');
});

test('createTriggerCompactExpression avoids double /compact insertion on async contenteditable editors and when already present', async () => {
  const { document: doc } = createMockDom();
  const editor = doc.createElement('div');
  editor.setAttribute('contenteditable', 'true');
  editor.setAttribute('role', 'textbox');
  editor.getBoundingClientRect = () => ({ left: 20, top: 400, right: 520, bottom: 448, width: 500, height: 48 });

  const composerBox = doc.createElement('div');
  composerBox.getBoundingClientRect = () => ({ left: 10, top: 380, right: 540, bottom: 490, width: 530, height: 110 });
  const sendBtn = doc.createElement('button');
  sendBtn.setAttribute('type', 'submit');
  let sendClicks = 0;
  sendBtn.click = () => {
    sendClicks += 1;
  };
  composerBox.appendChild(editor);
  composerBox.appendChild(sendBtn);
  doc.body.appendChild(composerBox);

  let execCount = 0;
  doc.execCommand = (cmdName, _ui, text) => {
    if (cmdName !== 'insertText') return false;
    execCount += 1;
    setTimeout(() => {
      editor.textContent = (editor.textContent || '') + String(text || '');
    }, 15);
    return true;
  };

  const runExpr = async () => {
    const expr = createTriggerCompactExpression({ cascadeId: 'conv-async', command: '/compact' });
    const ctx = vm.createContext({
      document: doc,
      window: { getSelection: () => null },
      setTimeout,
      Event: globalThis.Event || class { constructor(type) { this.type = type; } },
      InputEvent: globalThis.InputEvent || class { constructor(type) { this.type = type; } },
      KeyboardEvent: globalThis.KeyboardEvent || class { constructor(type) { this.type = type; } },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    });
    return vm.runInContext(expr, ctx);
  };

  // 1. Async execCommand: must wait for flush and NOT double-insert /compact/compact
  const res1 = await runExpr();
  assert.equal(res1.ok, true);
  assert.equal(execCount, 1);
  assert.equal(editor.textContent, '/compact');
  assert.equal(sendClicks, 1);

  // 2. Editor already contains /compact: must skip insertion and still submit
  const res2 = await runExpr();
  assert.equal(res2.ok, true);
  assert.equal(execCount, 1);
  assert.equal(editor.textContent, '/compact');
  assert.equal(sendClicks, 2);
});

test('createTriggerCompactExpression selects async slash-command menu item via mousedown and skips redundant submit when auto-executed', async () => {
  const { document: doc } = createMockDom();
  const editor = doc.createElement('div');
  editor.setAttribute('contenteditable', 'true');
  editor.setAttribute('role', 'textbox');
  editor.getBoundingClientRect = () => ({ left: 20, top: 400, right: 520, bottom: 448, width: 500, height: 48 });

  const composerBox = doc.createElement('div');
  composerBox.getBoundingClientRect = () => ({ left: 10, top: 380, right: 540, bottom: 490, width: 530, height: 110 });
  const sendBtn = doc.createElement('button');
  sendBtn.setAttribute('type', 'submit');
  let sendClicks = 0;
  sendBtn.click = () => {
    sendClicks += 1;
  };
  composerBox.appendChild(editor);
  composerBox.appendChild(sendBtn);
  doc.body.appendChild(composerBox);

  const listbox = doc.createElement('div');
  listbox.setAttribute('role', 'listbox');
  const option = doc.createElement('div');
  option.setAttribute('role', 'option');
  option.textContent = '/compact\nCompact conversation context';
  let mousedownCount = 0;
  option.addEventListener('mousedown', () => {
    mousedownCount += 1;
    editor.textContent = '';
  });
  listbox.appendChild(option);

  doc.execCommand = (cmdName, _ui, text) => {
    if (cmdName !== 'insertText') return false;
    editor.textContent = String(text || '');
    setTimeout(() => {
      doc.body.appendChild(listbox);
    }, 100);
    return true;
  };

  const expr = createTriggerCompactExpression({ cascadeId: 'conv-menu', command: '/compact' });
  const ctx = vm.createContext({
    document: doc,
    window: { getSelection: () => null },
    setTimeout,
    Event: globalThis.Event || class { constructor(type) { this.type = type; } },
    MouseEvent: globalThis.MouseEvent || class { constructor(type) { this.type = type; } },
    PointerEvent: globalThis.PointerEvent || class { constructor(type) { this.type = type; } },
    InputEvent: globalThis.InputEvent || class { constructor(type) { this.type = type; } },
    KeyboardEvent: globalThis.KeyboardEvent || class { constructor(type) { this.type = type; } },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  });

  const res = await vm.runInContext(expr, ctx);
  assert.equal(res.ok, true);
  assert.equal(res.menuClicked, true);
  assert.equal(res.submitted, true);
  assert.equal(mousedownCount, 1);
  assert.equal(sendClicks, 0);
});

test('dispatchBridgeApiRequest routes /api/compact and /api/settings __compactAction fallback', async () => {
  const calls = [];
  const opts = {
    triggerCompactOverride: async ({ cascadeId }) => {
      calls.push(cascadeId);
      return { ok: true, method: 'cdp_composer', submitted: true };
    },
  };

  const direct = await dispatchBridgeApiRequest('/api/compact', 'POST', { cascadeId: 'cid-a' }, opts);
  assert.equal(direct.status, 200);
  const directBody = JSON.parse(direct.body);
  assert.equal(directBody.ok, true);
  assert.equal(directBody.fallbackCommand, '/compact');

  const fallback = await dispatchBridgeApiRequest(
    '/api/settings',
    'POST',
    { __compactAction: 'trigger', payload: { cascadeId: 'cid-b' } },
    opts
  );
  assert.equal(fallback.status, 200);
  assert.deepEqual(calls, ['cid-a', 'cid-b']);
});

test('ContextWindowWidget renders compact button in interactive mode with warn/danger/running states and omits it in Hover HUD', async () => {
  const prevDoc = globalThis.document;
  const { document: doc } = createMockDom();
  globalThis.document = doc;
  try {
    const { ContextWindowWidget } = await import('../src/components/widgets/ContextWindowWidget.js');

    const interactive = ContextWindowWidget({ interactiveInspector: true });
    const btn = interactive.el.querySelector('.ctx-compact-btn');
    assert.ok(btn, 'Interactive ContextWindowWidget must render .ctx-compact-btn');

    interactive.refs.update({
      data: {
        activeConversation: {
          cascadeId: 'cid-1',
          isRunning: false,
          context: { totalTokens: 80_000, limitTokens: 100_000, compactionLimitTokens: 100_000 },
        },
      },
    });
    assert.equal(btn.classList.contains('is-warn'), true);
    assert.equal(btn.classList.contains('is-danger'), false);
    assert.equal(btn.hasAttribute('disabled'), false);
    const idleTitle = btn.getAttribute('title');

    interactive.refs.update({
      data: {
        activeConversation: {
          cascadeId: 'cid-1',
          isRunning: true,
          context: { totalTokens: 92_000, limitTokens: 100_000, compactionLimitTokens: 100_000 },
        },
      },
    });
    assert.equal(btn.classList.contains('is-danger'), true);
    assert.equal(btn.hasAttribute('disabled'), false, 'Compact button must stay clickable while running so it can queue');
    assert.notEqual(btn.getAttribute('title'), idleTitle, 'Running state should update title to queue hint');
    interactive.destroy();

    const hoverHud = ContextWindowWidget({ interactiveInspector: false });
    assert.equal(hoverHud.el.querySelector('.ctx-compact-btn'), null, 'Hover HUD must stay non-interactive');
    hoverHud.destroy();
  } finally {
    globalThis.document = prevDoc;
  }
});

test('createTriggerCompactExpression skips Stop/Cancel buttons and clicks Queue or falls back to Enter when running', async () => {
  const runWithButtons = async (setupButtons) => {
    const { document: doc } = createMockDom();
    const editor = doc.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    editor.setAttribute('role', 'textbox');
    editor.getBoundingClientRect = () => ({ left: 20, top: 400, right: 520, bottom: 448, width: 500, height: 48 });

    const composerBox = doc.createElement('div');
    composerBox.getBoundingClientRect = () => ({ left: 10, top: 380, right: 540, bottom: 490, width: 530, height: 110 });
    composerBox.appendChild(editor);
    const state = setupButtons(doc, composerBox, editor);
    doc.body.appendChild(composerBox);

    const expr = createTriggerCompactExpression({ cascadeId: 'conv-run', command: '/compact' });
    const ctx = vm.createContext({
      document: doc,
      window: { getSelection: () => null },
      setTimeout,
      Event: globalThis.Event || class { constructor(type) { this.type = type; } },
      InputEvent: globalThis.InputEvent || class { constructor(type) { this.type = type; } },
      KeyboardEvent: globalThis.KeyboardEvent || class { constructor(type, init = {}) { this.type = type; this.key = init.key; } },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    });
    const res = await vm.runInContext(expr, ctx);
    return { res, state, editor };
  };

  // 1. Stop button (even with type="submit") + Queue button -> never clicks Stop, clicks Queue
  const queueCase = await runWithButtons((doc, box) => {
    const state = { stopClicks: 0, queueClicks: 0 };
    const stopBtn = doc.createElement('button');
    stopBtn.setAttribute('type', 'submit');
    stopBtn.setAttribute('aria-label', 'Stop generation');
    stopBtn.click = () => { state.stopClicks += 1; };

    const queueBtn = doc.createElement('button');
    queueBtn.setAttribute('type', 'button');
    queueBtn.setAttribute('aria-label', 'Queue message');
    queueBtn.click = () => { state.queueClicks += 1; };

    box.appendChild(stopBtn);
    box.appendChild(queueBtn);
    return state;
  });
  assert.equal(queueCase.res.ok, true);
  assert.equal(queueCase.res.submitted, true);
  assert.equal(queueCase.state.stopClicks, 0);
  assert.equal(queueCase.state.queueClicks, 1);

  // 2. Only Stop button exists -> never clicks Stop, falls back to Enter keydown on editor
  const enterCase = await runWithButtons((doc, box, editor) => {
    const state = { stopClicks: 0, enterKeys: 0 };
    const stopBtn = doc.createElement('button');
    stopBtn.setAttribute('type', 'submit');
    stopBtn.setAttribute('title', '停止生成');
    stopBtn.click = () => { state.stopClicks += 1; };
    box.appendChild(stopBtn);

    editor.addEventListener('keydown', (ev) => {
      if (ev?.key === 'Enter') state.enterKeys += 1;
    });
    return state;
  });
  assert.equal(enterCase.res.ok, true);
  assert.equal(enterCase.res.submitted, true);
  assert.equal(enterCase.state.stopClicks, 0);
  assert.equal(enterCase.state.enterKeys, 1);
});
