import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import tls from 'node:tls';
import vm from 'node:vm';
import { createContextWindowSyncExpression, normalizeFullSettings } from '../backend/settings/schema.mjs';
import {
  applyActiveUploadsToRunningViews,
  buildUploadProgressLiveActivity,
  createCloudCodeProxyController,
  createCloudCodeUploadTracker,
  extractUpstreamCheckpointDefaults,
  isValidUpstreamCloudCodeUrl,
  rewriteFetchAvailableModelsPayload,
} from '../backend/bridge/cloudcode-proxy.mjs';
import { formatLiveActivityDetail, formatLiveActivityLabel } from '../src/domain/agentPresentation.js';
import { setI18nLanguage } from '../src/i18n/index.js';
import { detectSystemHttpsProxy, normalizeCcProxyCandidateUrl, openCcProxyTunnelSocket, shouldCcProxyBypassHost } from '../backend/upstream/proxy-transport.mjs';
import { createWindowBridgeController } from '../backend/bridge/controller.mjs';
import { BACKEND_MODULE_FILES, DEFAULT_METRICS_BINDINGS, backendHarness } from './backend-harness.mjs';
import { createMockDom } from './mock-dom.mjs';

const argon = 'MODEL_PLACEHOLDER_M430';
const flash = 'MODEL_PLACEHOLDER_M431';
const other = 'MODEL_PLACEHOLDER_M432';
const carbon = 'MODEL_PLACEHOLDER_M427';
const carbonLow = 'MODEL_PLACEHOLDER_M438';
const newCarbonLow = 'MODEL_PLACEHOLDER_M439';
const carbonGroup = 'model:gemini-4-carbon';
const availableModels = {
  'gemini-4-carbon-high': { model: carbon, maxTokens: 1048576, maxOutputTokens: 262144 },
  'gemini-4-carbon-low': { model: carbonLow, maxTokens: 700000, maxOutputTokens: 64000 },
  'gemini-other': { model: other, maxTokens: 250000, maxOutputTokens: 64000 },
};
const carbonModels = [
  { label: 'Gemini 4 Carbon (High)', modelId: 'gemini-4-carbon-high', modelOrAlias: { model: carbon } },
  { label: 'Gemini 4 Carbon (Low)', modelId: 'gemini-4-carbon-low', modelOrAlias: { model: carbonLow } },
];

test('saves and restores one model at a time using host presets or verified model capacity', async () => {
  const h = backendHarness({
    settings: {
      contextLimitOverrideTokens: 900000,
      developerModeEnabled: true,
      riskyFeaturesEnabled: true,
      contextWindowRiskAccepted: true,
    },
    availableModels,
    userStatus: {
      cascadeModelConfigData: {
        clientModelConfigs: [
          { label: 'Argon', modelOrAlias: { model: argon },
            contextWindowOptions: [{ name: '512K' }, { name: '900K', expensive: true }] },
          { label: 'Flash', modelOrAlias: { model: flash }, contextWindowOptions: [{ name: '256K' }] },
          { label: 'Other', modelOrAlias: { model: other } },
          ...carbonModels,
        ],
      },
    },
  });
  const update = h.executeModelContextWindowAction;
  const { contextWindowModels } = await h.buildTelemetryPayloadInternal('');
  const [argonModel, flashModel, otherModel, carbonModel] = JSON.parse(JSON.stringify(contextWindowModels));
  assert.deepEqual(argonModel.options, [{ name: '512K', expensive: false }, { name: '900K', expensive: true }]);
  assert.deepEqual(flashModel.options, [{ name: '256K', expensive: false }]);
  assert.deepEqual(otherModel.options.map(({ tokens }) => tokens), [128000, 186000]);
  assert.equal(carbonModel.id, carbonGroup);
  assert.equal(carbonModel.label, 'Gemini 4 Carbon');
  assert.deepEqual(carbonModel.members, [carbon, carbonLow]);
  assert.deepEqual(carbonModel.options.map(({ tokens }) => tokens), [128000, 256000, 384000, 512000, 636000]);
  assert.equal((await update({ modelId: carbonGroup, option: '768000' })).status, 400);
  h.state.settings.modelContextWindows = { [carbon]: '768000', [carbonLow]: '256000' };
  assert.equal((await update({ modelId: carbonGroup, option: '384000' })).status, 200);
  assert.deepEqual({ ...h.loadSettings().modelContextWindows }, { [carbonGroup]: '384000' });
  assert.equal((await update({ modelId: carbonGroup, option: '512000' })).status, 200);
  assert.deepEqual({ ...h.loadSettings().modelContextWindows }, { [carbonGroup]: '512000' });
  assert.equal((await update({ modelId: carbonGroup, option: null })).status, 200);
  assert.equal((await update({ modelId: flash, option: '900K' })).status, 400);
  assert.equal((await update({ modelId: other, option: '900K' })).status, 400);
  assert.equal((await update({ modelId: '__proto__', option: null })).status, 400);
  assert.deepEqual({ ...h.loadSettings().modelContextWindows }, {});

  const [a, b] = await Promise.all([
    update({ modelId: argon, option: '900K' }),
    update({ modelId: flash, option: '256K' }),
  ]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.deepEqual({ ...h.loadSettings().modelContextWindows }, { [argon]: '900K', [flash]: '256K' });
  assert.equal((await update({ modelId: argon, option: null })).status, 200);
  assert.deepEqual({ ...h.loadSettings().modelContextWindows }, { [flash]: '256K' });
  h.executeResetSettingsAction();
  assert.deepEqual({ ...h.loadSettings().modelContextWindows }, {});
});

test('reports the latest observed threshold separately from the saved group preference', async () => {
  const h = backendHarness({
    availableModels,
    settings: { modelContextWindows: { [carbonGroup]: '512000' } },
    userStatus: { cascadeModelConfigData: { clientModelConfigs: carbonModels } },
    summaries: { active: { stepCount: 1, lastModifiedTime: '2026-01-01T00:00:01Z', status: 'IDLE' } },
    trajectories: {
      active: { trajectory: {
        steps: [{ metadata: {
          createdAt: '2026-01-01T00:00:00Z',
          finishedGeneratingAt: '2026-01-01T00:00:01Z',
          modelUsage: { model: carbonLow, inputTokens: 20, outputTokens: 20 },
        }, plannerResponse: { response: 'ok' } }],
        generatorMetadata: [{ stepIndices: [0], chatModel: {
          chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 256000 } },
        } }],
      } },
    },
  });
  const result = await h.buildTelemetryPayloadInternal('active');
  assert.equal(result.contextWindowModels.find(({ id }) => id === carbonGroup).reportedLimitTokens, 256000);
  assert.equal(result.settings.modelContextWindows[carbonGroup], '512000');
  const previouslyCached = h.state.saves.find(({ data }) => data.active?.contextLimitTelemetry).data.active;
  const cached = structuredClone(previouslyCached);
  delete cached.contextLimitTelemetry;
  delete cached.steps[0].reportedContextLimitTokens;
  const upgraded = backendHarness({
    availableModels,
    userStatus: h.state.userStatus,
    cache: { active: cached },
    summaries: { active: { stepCount: 1, lastModifiedTime: '2026-01-01T00:00:01Z', status: 'IDLE' } },
    trajectories: h.state.trajectories,
  });
  const reloaded = await upgraded.buildTelemetryPayloadInternal('active');
  assert.equal(reloaded.contextWindowModels[0].reportedLimitTokens, 256000);
});

test('host requests apply a rule only to the exact model across App and IDE transports', async () => {
  const sendPath = '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage';
  const statusPath = sendPath.replace('SendUserCascadeMessage', 'GetUserStatus');
  const host = 'https://127.0.0.1:25190';
  let catalog = availableModels;
  let variants = carbonModels;
  const nativeFetch = async (url, init) => {
    if (url === host + statusPath.replace('GetUserStatus', 'GetAvailableModels')) {
      return { ok: true, json: async () => ({ response: { models: catalog } }) };
    }
    if (url !== host + statusPath || init.body !== '{}') return init;
    assert.equal(init.headers['x-codeium-csrf-token'], 'local-test');
    return { ok: true, json: async () => ({ userStatus: { cascadeModelConfigData: { clientModelConfigs: [
      { modelOrAlias: { model: argon }, contextWindowOptions: [{ name: '900K' }] },
      { modelOrAlias: { model: flash }, contextWindowOptions: [{ name: '256K' }] },
      ...variants,
      { modelOrAlias: { model: other } },
    ] } } }) };
  };
  class WebSocket {
    constructor(url) { this.url = url; }
    send(data) { return data; }
  }
  const nativeSend = WebSocket.prototype.send;
  const window = { location: new URL(host), fetch: nativeFetch, WebSocket, __APP_CONFIG__: { csrfToken: 'local-test' } };
  const context = vm.createContext({ window, URL, TextEncoder, TextDecoder, Headers, Uint8Array, AbortSignal, setTimeout, clearTimeout });
  const install = (rules, boot = 'first') => vm.runInContext(createContextWindowSyncExpression(rules, boot), context);
  const request = (model) => ({
    cascadeId: 'conversation-1',
    items: [{ text: 'Keep the request intact' }],
    cascadeConfig: {
      plannerConfig: { planModel: model },
      checkpointConfig: { maxTokenLimit: 128000, checkpointIntervalTokens: 20000 },
    },
  });
  const options = (body, type = 'application/json') => ({
    method: 'POST', headers: { 'Content-Type': type }, body,
  });
  const preferences = { [argon]: '900K', [flash]: '900K', [carbonGroup]: '512000', [other]: '512000' };
  await install(preferences);
  try {
    const payload = request(argon);
    const input = options(JSON.stringify(payload));
    const edited = JSON.parse((await window.fetch(host + sendPath, input)).body);
    assert.deepEqual(edited, {
      ...payload,
      cascadeConfig: {
        ...payload.cascadeConfig,
        checkpointConfig: { contextWindow: '900K', checkpointIntervalTokens: 20000 },
      },
    });
    const untouched = options(JSON.stringify(request(flash)));
    assert.equal(await window.fetch(host + sendPath, untouched), untouched);
    const lowCapacity = options(JSON.stringify(request(other)));
    assert.equal(await window.fetch(host + sendPath, lowCapacity), lowCapacity);
    const carbonPayload = request(carbon);
    carbonPayload.cascadeConfig.checkpointConfig.contextWindow = 'default';
    const carbonBody = (await window.fetch(host + sendPath, options(JSON.stringify(carbonPayload)))).body;
    assert.deepEqual(JSON.parse(carbonBody).cascadeConfig.checkpointConfig,
      { maxTokenLimit: 512000, checkpointIntervalTokens: 20000 });
    const lowPayload = options(JSON.stringify(request(carbonLow)));
    assert.equal(JSON.parse((await window.fetch(host + sendPath, lowPayload)).body).cascadeConfig.checkpointConfig.maxTokenLimit, 512000);
    assert.equal(await window.fetch('https://127.0.0.1:25191' + sendPath, input), input);
    assert.equal(await window.fetch(host + statusPath, input), input);

    const frame = Buffer.alloc(5 + Buffer.byteLength(input.body));
    frame.writeUInt32BE(frame.length - 5, 1);
    frame.write(input.body, 5);
    const framed = await window.fetch(host + sendPath, options(frame, 'application/grpc-web+json'));
    assert.equal(Buffer.from(framed.body).readUInt32BE(1), framed.body.length - 5);
    assert.deepEqual(JSON.parse(Buffer.from(framed.body.subarray(5)).toString()), edited);

    const socket = new WebSocket('wss://127.0.0.1:25190/connect-websocket');
    const msg = { type: 'start', stream: false, procedure: sendPath, streamId: 'request-1', payload };
    assert.deepEqual(JSON.parse(socket.send(JSON.stringify(msg))), { ...msg, payload: edited });
    const unrelated = JSON.stringify({ ...msg, payload: request(flash) });
    assert.equal(socket.send(unrelated), unrelated);
    const external = new WebSocket('wss://127.0.0.1:25191/connect-websocket');
    assert.equal(external.send(JSON.stringify(msg)), JSON.stringify(msg));

    const firstHook = window.fetch;
    variants = [carbonModels[0], { ...carbonModels[1], modelOrAlias: { model: newCarbonLow } }];
    catalog = { ...availableModels, 'gemini-4-carbon-low': { ...availableModels['gemini-4-carbon-low'], model: newCarbonLow } };
    await install(preferences, 'second');
    assert.notEqual(window.fetch, firstHook);
    assert.equal(await window.fetch(host + sendPath, lowPayload), lowPayload);
    window.fetch = nativeFetch;
    await install(preferences, 'second');
    const newLowPayload = options(JSON.stringify(request(newCarbonLow)));
    assert.equal(JSON.parse((await window.fetch(host + sendPath, newLowPayload)).body).cascadeConfig.checkpointConfig.maxTokenLimit, 512000);

    catalog['gemini-4-carbon-low'] = { model: newCarbonLow, maxTokens: 300000, maxOutputTokens: 64000 };
    await install(preferences, 'third');
    assert.equal(await window.fetch(host + sendPath, newLowPayload), newLowPayload);
    assert.equal(await window.fetch(host + sendPath, options(JSON.stringify(carbonPayload))).then(({ body }) => body), JSON.stringify(carbonPayload));
  } finally {
    await install({});
  }
  assert.equal(window.fetch, nativeFetch);
  assert.equal(WebSocket.prototype.send, nativeSend);
});

test('Issue #27: syncHostContextWindows falls back to backend pre-resolved rules without __APP_CONFIG__.csrfToken and intercepts StartCascade + Uint8Array / connect+json frames', async () => {
  const sendPath = '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage';
  const startPath = '/exa.language_server_pb.LanguageServerService/StartCascade';
  const host = 'https://127.0.0.1:26190';
  const nativeFetch = async (_url, init) => init;
  class WebSocket {
    constructor(url) {
      this.url = url;
    }
    send(data) {
      return data;
    }
  }
  const window = {
    location: new URL(host),
    fetch: nativeFetch,
    WebSocket,
    __APP_CONFIG__: {}, // Simulate 2.33.0+ environment without exposed csrfToken on window
  };
  const context = vm.createContext({
    window,
    URL,
    TextEncoder,
    TextDecoder,
    Headers,
    Uint8Array,
    AbortSignal,
    setTimeout,
    clearTimeout,
  });

  const prefs = { [carbonGroup]: '256000' };
  const fallbackRules = { [carbon]: 256000, [carbonLow]: 256000 };
  const syncResult = await vm.runInContext(
    createContextWindowSyncExpression(prefs, 'boot-233', fallbackRules),
    context
  );
  assert.deepEqual({ ...syncResult }, { attached: true, ruleCount: 2 });

  try {
    // 1. StartCascade on new conversation creation with Uint8Array JSON body
    const startPayload = {
      cascadeConfig: {
        plannerConfig: { planModel: carbon },
        checkpointConfig: { maxTokenLimit: 512000 },
      },
    };
    const uint8Body = new TextEncoder().encode(JSON.stringify(startPayload));
    const startOut = await window.fetch(new URL(host + startPath), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: uint8Body,
    });
    assert.equal(startOut.body instanceof Uint8Array, true);
    assert.equal(
      JSON.parse(new TextDecoder().decode(startOut.body)).cascadeConfig.checkpointConfig
        .maxTokenLimit,
      256000
    );

    // 2. application/connect+json 5-byte envelope on SendUserCascadeMessage
    const msgBytes = Buffer.from(JSON.stringify(startPayload), 'utf8');
    const connectFrame = new Uint8Array(5 + msgBytes.length);
    new DataView(connectFrame.buffer).setUint32(1, msgBytes.length);
    connectFrame.set(msgBytes, 5);
    const framedOut = await window.fetch(host + sendPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/connect+json' },
      body: connectFrame,
    });
    const decodedJson = JSON.parse(
      new TextDecoder().decode(framedOut.body.subarray(5))
    );
    assert.equal(decodedJson.cascadeConfig.checkpointConfig.maxTokenLimit, 256000);

    // 3. WebSocket StartCascade frame
    const ws = new WebSocket('wss://127.0.0.1:26190/connect-websocket');
    const wsFrame = JSON.parse(
      ws.send(
        JSON.stringify({
          type: 'start',
          stream: false,
          procedure: startPath,
          payload: startPayload,
        })
      )
    );
    assert.equal(wsFrame.payload.cascadeConfig.checkpointConfig.maxTokenLimit, 256000);
  } finally {
    await vm.runInContext(createContextWindowSyncExpression({}, 'boot-233', {}), context);
  }
  assert.equal(window.fetch, nativeFetch);
});

test('cloudcode-proxy validates upstream URLs and rewrites checkpointer experiments cleanly', () => {
  assert.equal(isValidUpstreamCloudCodeUrl('https://daily-cloudcode-pa.googleapis.com'), true);
  assert.equal(isValidUpstreamCloudCodeUrl('https://cloudcode-pa.googleapis.com'), true);
  assert.equal(isValidUpstreamCloudCodeUrl('http://127.0.0.1:18148'), false);
  assert.equal(isValidUpstreamCloudCodeUrl('https://127.0.0.1:18148'), false);
  assert.equal(isValidUpstreamCloudCodeUrl('https://localhost:443'), false);
  assert.equal(isValidUpstreamCloudCodeUrl('http://daily-cloudcode-pa.googleapis.com'), false);

  const payload = {
    models: {
      'gemini-4-carbon-high': {
        model: carbon,
        maxTokens: 1048576,
        maxOutputTokens: 32768,
        ignoreExperiments: ['CASCADE_USE_EXPERIMENT_CHECKPOINTER', 'checkpoint-variant', 'unrelated-flag'],
        modelExperiments: {
          experiments: {
            CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
              stringValue: JSON.stringify({
                strategy: 'CHECKPOINT_STRATEGY_SAME_MODEL',
                max_token_limit: '512000',
                max_output_tokens: '32768',
              }),
            },
            'CASCADE_USE_EXPERIMENT_CHECKPOINTER/claude-1m_840k': {
              stringValue: JSON.stringify({ max_token_limit: '840000' }),
            },
          },
        },
      },
      'argon-named': {
        model: argon,
        maxTokens: 1048576,
        maxOutputTokens: 32768,
        modelExperiments: {
          experiments: {
            CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
              stringValue: JSON.stringify({ max_token_limit: '256000' }),
            },
            'CASCADE_USE_EXPERIMENT_CHECKPOINTER/context-window_900K': {
              stringValue: JSON.stringify({ max_token_limit: '900000', enabled: true }),
            },
          },
        },
      },
      'untouched-flash': {
        model: flash,
        maxTokens: 1048576,
        modelExperiments: {
          experiments: {
            CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
              stringValue: JSON.stringify({ max_token_limit: '128000' }),
            },
          },
        },
      },
    },
  };

  const beforeDefaults = extractUpstreamCheckpointDefaults(payload.models);
  assert.deepEqual(beforeDefaults, { [carbon]: 512000, [argon]: 256000, [flash]: 128000 });

  const res = rewriteFetchAvailableModelsPayload(payload, { [carbon]: 300000, [argon]: '900K' });
  assert.equal(res.modified, true);
  assert.equal(res.applied.length, 2);
  assert.deepEqual(res.defaultsByModelId, { [carbon]: 512000, [argon]: 256000, [flash]: 128000 });

  const carbonMain = JSON.parse(
    payload.models['gemini-4-carbon-high'].modelExperiments.experiments.CASCADE_USE_EXPERIMENT_CHECKPOINTER
      .stringValue
  );
  const carbonVariant = JSON.parse(
    payload.models['gemini-4-carbon-high'].modelExperiments.experiments[
      'CASCADE_USE_EXPERIMENT_CHECKPOINTER/claude-1m_840k'
    ].stringValue
  );
  assert.equal(carbonMain.max_token_limit, '300000');
  assert.equal(carbonMain.strategy, 'CHECKPOINT_STRATEGY_SAME_MODEL');
  assert.equal(carbonVariant.max_token_limit, '300000');
  assert.equal(payload.models['gemini-4-carbon-high'].maxTokens, 1048576);
  assert.deepEqual(payload.models['gemini-4-carbon-high'].ignoreExperiments, ['unrelated-flag']);

  const argonMain = JSON.parse(
    payload.models['argon-named'].modelExperiments.experiments.CASCADE_USE_EXPERIMENT_CHECKPOINTER.stringValue
  );
  assert.equal(argonMain.max_token_limit, '900000');
  assert.equal(argonMain.enabled, true);

  const flashMain = JSON.parse(
    payload.models['untouched-flash'].modelExperiments.experiments.CASCADE_USE_EXPERIMENT_CHECKPOINTER.stringValue
  );
  assert.equal(flashMain.max_token_limit, '128000');
});

test('createCloudCodeProxyController proxies fetchAvailableModels, streams passthrough, and restores SetCloudCodeURL cleanly', async () => {
  const upstreamHits = [];
  const upstreamServer = http.createServer((req, res) => {
    upstreamHits.push(req.url);
    if (req.url?.includes('fetchAvailableModels')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          models: {
            'gemini-4-carbon-high': {
              model: carbon,
              maxTokens: 1048576,
              modelExperiments: {
                experiments: {
                  CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
                    stringValue: JSON.stringify({ max_token_limit: '512000' }),
                  },
                },
              },
            },
          },
        })
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.write('chunk-1:');
    res.end('chunk-2');
  });
  await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstreamServer.address().port;
  const upstreamUrl = `http://127.0.0.1:${upstreamPort}`;

  const rpcCalls = [];
  let failSetUrl = false;
  const proxy = createCloudCodeProxyController({
    allowHttpUpstream: true,
    allowTestEndpoint: true,
    retryCooldownMs: 5000,
    detectUpstreamFn: () => upstreamUrl,
    detectProxyFn: async () => '',
    getEndpointFn: () => ({ addr: '127.0.0.1:44444', baseUrl: 'http://127.0.0.1:44444', csrfToken: 'tok-1' }),
    callRpcFn: async (method, body) => {
      rpcCalls.push({ method, body });
      if (failSetUrl && method === 'SetCloudCodeURL') {
        throw new Error('enterprise gateway pinned');
      }
      return {};
    },
  });

  try {
    // 1. Enable with rule -> starts proxy & calls SetCloudCodeURL
    const st1 = await proxy.reconcile({ enabled: true, rulesByModelId: { [carbon]: 300000 } });
    assert.equal(st1.state, 'active');
    assert.equal(st1.active, true);
    assert.equal(st1.ruleCount, 1);
    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0].method, 'SetCloudCodeURL');
    assert.equal(rpcCalls[0].body.url, st1.localUrl);

    // 2. Fetch through proxy: /v1internal:fetchAvailableModels rewritten + upstream default captured
    const modelsRes = await fetch(`${st1.localUrl}/v1internal:fetchAvailableModels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(modelsRes.status, 200);
    const modelsJson = await modelsRes.json();
    const rewrittenLimit = JSON.parse(
      modelsJson.models['gemini-4-carbon-high'].modelExperiments.experiments.CASCADE_USE_EXPERIMENT_CHECKPOINTER
        .stringValue
    ).max_token_limit;
    assert.equal(rewrittenLimit, '300000');
    assert.deepEqual(proxy.getUpstreamDefaults(), { [carbon]: 512000 });

    // 3. Non-intercepted path passes through verbatim
    const streamRes = await fetch(`${st1.localUrl}/v1internal:streamGenerateContent`, {
      method: 'POST',
      body: '{}',
    });
    assert.equal(await streamRes.text(), 'chunk-1:chunk-2');

    // 4. Same reconcile is idempotent (no redundant SetCloudCodeURL)
    await proxy.reconcile({ enabled: true, rulesByModelId: { [carbon]: 300000 } });
    assert.equal(rpcCalls.length, 1);

    // 5. Rule change re-triggers SetCloudCodeURL to flush LS cache
    await proxy.reconcile({ enabled: true, rulesByModelId: { [carbon]: 256000 } });
    assert.equal(rpcCalls.length, 2);
    assert.equal(rpcCalls[1].body.url, st1.localUrl);

    // 6. Disabling restores upstream URL and closes proxy
    const stOff = await proxy.reconcile({ enabled: false, rulesByModelId: { [carbon]: 256000 } });
    assert.equal(stOff.state, 'disabled');
    assert.equal(stOff.active, false);
    assert.equal(rpcCalls.length, 3);
    assert.equal(rpcCalls[2].body.url, upstreamUrl);

    // 7. Error handling & cooldown
    failSetUrl = true;
    const stErr = await proxy.reconcile({ enabled: true, rulesByModelId: { [carbon]: 256000 } });
    assert.equal(stErr.state, 'error');
    assert.match(stErr.error, /enterprise gateway pinned/);
    assert.equal(rpcCalls.length, 4);
    await proxy.reconcile({ enabled: true, rulesByModelId: { [carbon]: 256000 } });
    assert.equal(rpcCalls.length, 4, 'cooldown skips immediate retry');
  } finally {
    failSetUrl = false;
    await proxy.stop();
    await new Promise((resolve) => upstreamServer.close(() => resolve()));
  }
  assert.ok(upstreamHits.some((u) => u.includes('fetchAvailableModels')));
  assert.ok(upstreamHits.some((u) => u.includes('streamGenerateContent')));
});

test('independent Main Agent & Subagents/Swarm switches persist, pin back main defaults, and reconcile across all 4 combos', async () => {
  // 1. Settings defaults, persistence, telemetry exposure, and factory reset
  const h = backendHarness({
    availableModels,
    userStatus: { cascadeModelConfigData: { clientModelConfigs: carbonModels } },
  });
  const initSettings = h.loadSettings();
  assert.equal(initSettings.developerModeEnabled, false);
  assert.equal(initSettings.riskyFeaturesEnabled, false);
  assert.equal(initSettings.contextWindowMainEnabled, true);
  assert.equal(initSettings.contextWindowSwarmEnabled, false);

  // Blocked while Developer Mode / High-Risk gate is closed
  const lockedCtxRes = await h.executeModelContextWindowAction({
    modelId: carbonGroup,
    option: '300000',
  });
  assert.equal(lockedCtxRes.status, 403);
  assert.equal(JSON.parse(lockedCtxRes.body).error, 'riskNotAccepted');

  const patchRes = h.executeSettingsAction({
    developerModeEnabled: true,
    riskyFeaturesEnabled: true,
    contextWindowRiskAccepted: true,
    contextWindowMainEnabled: false,
    contextWindowSwarmEnabled: true,
  });
  assert.equal(patchRes.status, 200);
  assert.equal(h.loadSettings().contextWindowMainEnabled, false);
  assert.equal(h.loadSettings().contextWindowSwarmEnabled, true);

  const tele = await h.buildTelemetryPayloadInternal('');
  assert.equal(tele.settings.contextWindowMainEnabled, false);
  assert.equal(tele.settings.contextWindowSwarmEnabled, true);
  assert.equal(tele.cloudCodeProxy.state, 'disabled');

  // Closing riskyFeaturesEnabled immediately re-locks riskAccepted & Swarm proxy
  const relockRes = h.executeSettingsAction({ riskyFeaturesEnabled: false });
  assert.equal(relockRes.status, 200);
  assert.equal(h.loadSettings().contextWindowRiskAccepted, false);
  assert.equal(h.loadSettings().contextWindowSwarmEnabled, false);

  h.executeResetSettingsAction();
  assert.equal(h.loadSettings().developerModeEnabled, false);
  assert.equal(h.loadSettings().riskyFeaturesEnabled, false);
  assert.equal(h.loadSettings().contextWindowMainEnabled, true);
  assert.equal(h.loadSettings().contextWindowSwarmEnabled, false);

  // 2. syncHostContextWindows pin-back mode overrides preferences with upstream default even when csrfToken exists
  const sendPath = '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage';
  const host = 'https://127.0.0.1:26195';
  const nativeFetch = async (_url, init) => init;
  class WebSocket {
    constructor(url) {
      this.url = url;
    }
    send(data) {
      return data;
    }
  }
  const win = {
    location: new URL(host),
    fetch: nativeFetch,
    WebSocket,
    __APP_CONFIG__: { csrfToken: 'pin-test-token' },
  };
  const ctx = vm.createContext({
    window: win,
    URL,
    TextEncoder,
    TextDecoder,
    Headers,
    Uint8Array,
    AbortSignal,
    setTimeout,
    clearTimeout,
  });
  try {
    const syncOut = await vm.runInContext(
      createContextWindowSyncExpression(
        { [carbonGroup]: '300000' },
        'pin-boot',
        { [carbon]: 512000 },
        true,
        { [carbon]: 512000 }
      ),
      ctx
    );
    assert.deepEqual({ ...syncOut }, { attached: true, ruleCount: 1 });
    const reqPayload = {
      cascadeConfig: {
        plannerConfig: { planModel: carbon },
        checkpointConfig: {},
      },
    };
    const out = await win.fetch(host + sendPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(reqPayload),
    });
    assert.equal(
      JSON.parse(out.body).cascadeConfig.checkpointConfig.maxTokenLimit,
      512000,
      'pin-back mode forces main agent back to upstream default limit'
    );
  } finally {
    await vm.runInContext(createContextWindowSyncExpression({}, 'pin-boot', {}, true, null), ctx);
  }
  assert.equal(win.fetch, nativeFetch);

  // 3. Window bridge reconciles CloudCode proxy only when Developer + High-Risk + RiskAccepted + Swarm are all enabled
  const proxyLog = [];
  let proxyStopped = false;
  let currentSettings = {
    enableWindowOverlay: false,
    windowMountMode: 'sidebar',
    developerModeEnabled: false,
    riskyFeaturesEnabled: false,
    contextWindowRiskAccepted: false,
    modelContextWindows: { [carbonGroup]: '300000' },
    contextWindowMainEnabled: false,
    contextWindowSwarmEnabled: true,
  };
  const mockCloudCodeProxy = {
    async reconcile(opts) {
      proxyLog.push(opts);
      return { state: opts.enabled ? 'active' : 'disabled', active: Boolean(opts.enabled) };
    },
    getUpstreamDefaults: () => ({ [carbon]: 512000 }),
    async stop() {
      proxyStopped = true;
    },
  };
  const bridgeCtrl = createWindowBridgeController({
    handleApiRequest: async () => ({ status: 200, body: '{}' }),
    readAssetFn: async () => '',
    getSettingsFn: () => currentSettings,
    env: {},
    homeDir: '/nonexistent-home-for-test',
    autoConfigureIdeArgv: false,
    cloudCodeProxy: mockCloudCodeProxy,
    resolveLocalContextRulesFn: async () => ({
      verified: true,
      rules: { [carbon]: 300000 },
      catalog: availableModels,
    }),
  });
  await bridgeCtrl.syncAllWindows();
  assert.equal(proxyLog.length, 1);
  assert.equal(proxyLog[0].enabled, false, 'Proxy stays disabled when developer/risk gate is closed');

  currentSettings = {
    ...currentSettings,
    developerModeEnabled: true,
    riskyFeaturesEnabled: true,
    contextWindowRiskAccepted: true,
  };
  await bridgeCtrl.syncAllWindows();
  assert.equal(proxyLog.length, 2);
  assert.equal(proxyLog[1].enabled, true);
  assert.deepEqual(proxyLog[1].rulesByModelId, { [carbon]: 300000 });

  // Turning off Developer Mode immediately disables CloudCode proxy even if stale fields existed
  currentSettings = { ...currentSettings, developerModeEnabled: false };
  await bridgeCtrl.syncAllWindows();
  assert.equal(proxyLog.length, 3);
  assert.equal(proxyLog[2].enabled, false);

  await bridgeCtrl.stop();
  assert.equal(proxyStopped, true);
});

test('SettingsOtherTab renders independent Main Agent and Subagents/Swarm switches with live sync feedback', async () => {
  const { document } = createMockDom();
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  const origFetch = globalThis.fetch;
  const savedPatches = [];

  globalThis.document = document;
  globalThis.window = {
    location: { origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/' },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('/api/settings') && init.method === 'POST') {
      const patch = JSON.parse(init.body || '{}');
      savedPatches.push(patch);
      return { ok: true, json: async () => ({ ...patch }) };
    }
    return { ok: true, json: async () => ({}) };
  };

  try {
    const [{ setI18nLanguage }, { SettingsOtherTab }, { telemetryStore }] = await Promise.all([
      import('../src/i18n/index.js'),
      import('../src/views/settings/SettingsOtherTab.js'),
      import('../src/store/telemetryState.js'),
    ]);
    const prevTelemetryState = telemetryStore.getState();
    telemetryStore.setState({
      telemetry: {
        settings: {
          developerModeEnabled: true,
          riskyFeaturesEnabled: true,
        },
      },
    });
    setI18nLanguage('zh-CN');
    const tab = SettingsOtherTab({ onLayoutChange: () => {} });
    const mockModels = [
      {
        id: carbonGroup,
        label: 'Gemini 4 Carbon',
        members: [carbon],
        capacity: 786432,
        options: [{ name: '300000', tokens: 300000 }],
      },
    ];
    tab.refs.renderSettings(
      {
        developerModeEnabled: true,
        riskyFeaturesEnabled: true,
        contextWindowRiskAccepted: true,
        contextWindowMainEnabled: true,
        contextWindowSwarmEnabled: true,
        modelContextWindows: { [carbonGroup]: '300000' },
      },
      mockModels,
      { state: 'active' },
      'win32',
      { state: 'active', active: true, ruleCount: 1, error: '' }
    );

    const statusEl = tab.el.querySelector('.ctx-sync-status');
    assert.ok(statusEl);
    assert.equal(statusEl.hasAttribute('hidden'), true, 'no extra status clutter when active');

    // Toggle Main Agent off -> persists patch
    const mainOffBtn = tab.refs.ctxMainToggle.el.querySelectorAll('button')[1];
    mainOffBtn.dispatchEvent({
      type: 'click',
      target: mainOffBtn,
      currentTarget: mainOffBtn,
      stopPropagation() {},
      preventDefault() {},
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(savedPatches[0], { contextWindowMainEnabled: false });

    // Toggle Subagents & Swarm off -> persists patch
    const swarmOffBtn = tab.refs.ctxSwarmToggle.el.querySelectorAll('button')[1];
    swarmOffBtn.dispatchEvent({
      type: 'click',
      target: swarmOffBtn,
      currentTarget: swarmOffBtn,
      stopPropagation() {},
      preventDefault() {},
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(savedPatches[1], { contextWindowSwarmEnabled: false });

    // Error state surfaces cleanly
    tab.refs.renderSettings(
      {
        developerModeEnabled: true,
        riskyFeaturesEnabled: true,
        contextWindowRiskAccepted: true,
        contextWindowMainEnabled: false,
        contextWindowSwarmEnabled: true,
        modelContextWindows: { [carbonGroup]: '300000' },
      },
      mockModels,
      { state: 'no_devtools_port' },
      'win32',
      { state: 'error', active: false, ruleCount: 1, error: 'gateway pinned' }
    );
    assert.equal(statusEl.hasAttribute('hidden'), false);
    assert.match(statusEl.textContent, /gateway pinned/);

    // English labels refresh cleanly
    setI18nLanguage('en-US');
    tab.refs.refreshLabels();
    assert.match(statusEl.textContent, /Local sync failed: gateway pinned/);

    // Both off -> stays clean without extra small-text clutter
    tab.refs.renderSettings(
      {
        developerModeEnabled: true,
        riskyFeaturesEnabled: true,
        contextWindowRiskAccepted: true,
        contextWindowMainEnabled: false,
        contextWindowSwarmEnabled: false,
        modelContextWindows: { [carbonGroup]: '300000' },
      },
      mockModels,
      { state: 'active' },
      'win32',
      { state: 'disabled', active: false, ruleCount: 0, error: '' }
    );
    assert.equal(statusEl.hasAttribute('hidden'), true);

    // Upload progress toggle is mounted strictly inside the High-Risk sub-features container
    const uploadRow = tab.refs.riskySubFeaturesBox.querySelector('.settings-risky-upload-row');
    assert.ok(uploadRow, 'trackUploadProgress row lives inside riskySubFeaturesBox');
    assert.equal(tab.refs.riskySubFeaturesBox.hasAttribute('hidden'), false);
    telemetryStore.setState({
      telemetry: {
        settings: {
          developerModeEnabled: true,
          riskyFeaturesEnabled: true,
        },
      },
    });
    const uploadOnBtn = tab.refs.trackUploadProgressToggle.el.querySelectorAll('button')[0];
    uploadOnBtn.dispatchEvent({
      type: 'click',
      target: uploadOnBtn,
      currentTarget: uploadOnBtn,
      stopPropagation() {},
      preventDefault() {},
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(savedPatches[savedPatches.length - 1], { trackUploadProgress: true });

    // Turning High-Risk off hides the sub-features box (including upload progress)
    tab.refs.renderSettings(
      {
        developerModeEnabled: true,
        riskyFeaturesEnabled: false,
        trackUploadProgress: false,
      },
      mockModels,
      { state: 'active' },
      'win32',
      { state: 'disabled', active: false, ruleCount: 0, error: '' }
    );
    assert.equal(tab.refs.riskySubFeaturesBox.hasAttribute('hidden'), true);

    telemetryStore.setState(prevTelemetryState);
    tab.destroy();
  } finally {
    globalThis.document = origDocument;
    globalThis.window = origWindow;
    globalThis.fetch = origFetch;
  }
});

function createSelfSignedTlsFixture() {
  const derLen = (len) => {
    if (len < 0x80) return Buffer.from([len]);
    const hex = len.toString(16).padStart(len > 0xff ? 4 : 2, '0');
    const bytes = Buffer.from(hex, 'hex');
    return Buffer.concat([Buffer.from([0x80 | bytes.length]), bytes]);
  };
  const asn1 = (tag, body) => Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
  const seq = (...items) => asn1(0x30, Buffer.concat(items));
  const set = (...items) => asn1(0x31, Buffer.concat(items));

  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  // ecdsa-with-SHA256 (1.2.840.10045.4.3.2)
  const sigAlg = seq(Buffer.from([0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
  const cnAttr = seq(
    Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]),
    asn1(0x0c, Buffer.from('localhost', 'utf8'))
  );
  const name = seq(set(cnAttr));
  const validity = seq(
    asn1(0x17, Buffer.from('250101000000Z', 'ascii')),
    asn1(0x17, Buffer.from('350101000000Z', 'ascii'))
  );
  const tbs = seq(
    asn1(0xa0, Buffer.from([0x02, 0x01, 0x02])),
    asn1(0x02, Buffer.from([0x01])),
    sigAlg,
    name,
    validity,
    name,
    spkiDer
  );
  const sig = crypto.sign('sha256', tbs, privateKey);
  const certDer = seq(tbs, sigAlg, asn1(0x03, Buffer.concat([Buffer.from([0x00]), sig])));
  const certPem = `-----BEGIN CERTIFICATE-----\n${certDer.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  return { key: keyPem, cert: certPem };
}

test('cloudcode-proxy handles socks5:// and authenticated HTTP/HTTPS proxies, enforces tunnel timeouts, and destroys upstream requests on client abort', async () => {
  // 1. Proxy URL normalization & environment detection (no http://socks5://... mangling!)
  assert.equal(normalizeCcProxyCandidateUrl('socks5://127.0.0.1:1080'), 'socks5://127.0.0.1:1080');
  assert.equal(
    normalizeCcProxyCandidateUrl('socks5h://dev:p%40ss@127.0.0.1:1080'),
    'socks5h://dev:p%40ss@127.0.0.1:1080'
  );
  assert.equal(normalizeCcProxyCandidateUrl('socks://127.0.0.1:1080'), 'socks5://127.0.0.1:1080');
  assert.equal(normalizeCcProxyCandidateUrl('127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(normalizeCcProxyCandidateUrl('https://proxy.example:8443'), 'https://proxy.example:8443');
  assert.equal(normalizeCcProxyCandidateUrl('socks4://127.0.0.1:1080'), '');
  assert.equal(normalizeCcProxyCandidateUrl('pac+http://127.0.0.1/proxy.pac'), '');

  assert.equal(
    await detectSystemHttpsProxy('daily-cloudcode-pa.googleapis.com', {
      env: { ALL_PROXY: 'socks5://127.0.0.1:1080' },
      platform: 'linux',
    }),
    'socks5://127.0.0.1:1080'
  );
  assert.equal(
    await detectSystemHttpsProxy('daily-cloudcode-pa.googleapis.com', {
      env: { ALL_PROXY: 'socks4://127.0.0.1:1080' },
      platform: 'linux',
    }),
    ''
  );
  assert.equal(shouldCcProxyBypassHost('intranet-host', 'localhost;127.*;<local>'), true);
  assert.equal(shouldCcProxyBypassHost('127.0.0.1', 'localhost;127.*;<local>'), true);
  assert.equal(shouldCcProxyBypassHost('daily-cloudcode-pa.googleapis.com', 'localhost;127.*;<local>'), false);
  assert.equal(shouldCcProxyBypassHost('daily-cloudcode-pa.googleapis.com', '*.googleapis.com'), true);
  assert.equal(shouldCcProxyBypassHost('[::1]', '[::1]:8080'), true);

  // 2. Real HTTPS upstream + pooled SOCKS5 proxy + mid-stream upstream reset + HTTP CONNECT auth + hung timeout + crash recovery
  const tlsCreds = createSelfSignedTlsFixture();
  let resolveUpstreamAborted;
  const upstreamAbortedPromise = new Promise((r) => {
    resolveUpstreamAborted = r;
  });

  const httpsUpstream = https.createServer(tlsCreds, (req, res) => {
    if (req.url?.includes('fetchAvailableModels')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          models: {
            'gemini-4-carbon-high': {
              model: carbon,
              maxTokens: 1048576,
              modelExperiments: {
                experiments: {
                  CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
                    stringValue: JSON.stringify({ max_token_limit: '512000' }),
                  },
                },
              },
            },
          },
        })
      );
      return;
    }
    if (req.url?.includes('slowStream')) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('first-chunk\n');
      res.on('close', () => {
        resolveUpstreamAborted(true);
      });
      return;
    }
    if (req.url?.includes('upstreamMidStreamReset')) {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Transfer-Encoding': 'chunked' });
      res.write('partial-token-chunk\n', () => {
        setTimeout(() => {
          const rawTcp = res.socket?._parent || null;
          if (rawTcp && typeof rawTcp.resetAndDestroy === 'function') {
            rawTcp.resetAndDestroy();
          } else {
            res.socket?.destroy();
          }
        }, 15).unref();
      });
      return;
    }
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise((r) => httpsUpstream.listen(0, '127.0.0.1', r));
  const upstreamPort = httpsUpstream.address().port;
  const upstreamHttpsUrl = `https://127.0.0.1:${upstreamPort}`;

  // Minimal RFC 1928 + RFC 1929 SOCKS5 test server requiring dev:s3cr3t (supports IPv4 0x01, domain 0x03, IPv6 0x04)
  let socksConnectCount = 0;
  let lastSocksAtyp = 0;
  let lastSocksIpv6Hex = '';
  const testServerSockets = new Set();
  const trackSock = (s) => {
    testServerSockets.add(s);
    s.on('close', () => testServerSockets.delete(s));
  };
  httpsUpstream.on('connection', trackSock);
  const socksServer = net.createServer((clientSock) => {
    trackSock(clientSock);
    let stage = 0;
    clientSock.on('data', (buf) => {
      if (stage === 0) {
        assert.equal(buf[0], 0x05);
        assert.ok(buf.subarray(2, 2 + buf[1]).includes(0x02), 'client offers RFC1929 user/pass');
        stage = 1;
        clientSock.write(Buffer.from([0x05, 0x02]));
        return;
      }
      if (stage === 1) {
        const uLen = buf[1];
        const user = buf.subarray(2, 2 + uLen).toString('utf8');
        const pLen = buf[2 + uLen];
        const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8');
        if (user !== 'dev' || pass !== 's3cr3t') {
          clientSock.end(Buffer.from([0x01, 0x01]));
          return;
        }
        stage = 2;
        clientSock.write(Buffer.from([0x01, 0x00]));
        return;
      }
      if (stage === 2) {
        stage = 3;
        socksConnectCount += 1;
        lastSocksAtyp = buf[3];
        let portOffset = 4;
        if (buf[3] === 0x01) portOffset = 8;
        else if (buf[3] === 0x03) portOffset = 5 + buf[4];
        else if (buf[3] === 0x04) {
          lastSocksIpv6Hex = buf.subarray(4, 20).toString('hex');
          portOffset = 20;
        }
        const dstPort = buf.readUInt16BE(portOffset);
        const upstreamSock = net.connect({ host: '127.0.0.1', port: dstPort }, () => {
          clientSock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          clientSock.pipe(upstreamSock);
          upstreamSock.pipe(clientSock);
        });
        trackSock(upstreamSock);
        upstreamSock.on('error', () => clientSock.destroy());
        clientSock.on('error', () => upstreamSock.destroy());
      }
    });
  });
  await new Promise((r) => socksServer.listen(0, '127.0.0.1', r));
  const socksPort = socksServer.address().port;

  // HTTP CONNECT proxy requiring Basic alice:p@ss
  let seenProxyAuth = '';
  const httpProxyServer = http.createServer();
  httpProxyServer.on('connection', trackSock);
  httpProxyServer.on('connect', (req, clientSock, head) => {
    trackSock(clientSock);
    seenProxyAuth = String(req.headers['proxy-authorization'] || '');
    const expected = `Basic ${Buffer.from('alice:p@ss', 'utf8').toString('base64')}`;
    if (seenProxyAuth !== expected) {
      clientSock.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
      clientSock.destroy();
      return;
    }
    const [, rawPort] = String(req.url || '').split(':');
    const upSock = net.connect({ host: '127.0.0.1', port: Number(rawPort) }, () => {
      clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) upSock.write(head);
      clientSock.pipe(upSock);
      upSock.pipe(clientSock);
    });
    trackSock(upSock);
    upSock.on('error', () => clientSock.destroy());
    clientSock.on('error', () => upSock.destroy());
  });
  await new Promise((r) => httpProxyServer.listen(0, '127.0.0.1', r));
  const httpProxyPort = httpProxyServer.address().port;

  // Hung proxy server that accepts TCP and never responds
  const hungSockets = new Set();
  const hungProxyServer = net.createServer((s) => {
    hungSockets.add(s);
    s.on('close', () => hungSockets.delete(s));
  });
  await new Promise((r) => hungProxyServer.listen(0, '127.0.0.1', r));
  const hungPort = hungProxyServer.address().port;

  let activeProxyUrl = `socks5://dev:s3cr3t@127.0.0.1:${socksPort}`;
  const makeProxyCtrl = (extraOpts = {}) =>
    createCloudCodeProxyController({
      allowHttpUpstream: true,
      allowTestEndpoint: true,
      tunnelTimeoutMs: 3000,
      upstreamTlsOptions: { rejectUnauthorized: false },
      detectUpstreamFn: () => upstreamHttpsUrl,
      detectProxyFn: async () => activeProxyUrl,
      getEndpointFn: () => ({ addr: '127.0.0.1:44444', baseUrl: 'http://127.0.0.1:44444', csrfToken: 'tok' }),
      callRpcFn: async () => ({}),
      ...extraOpts,
    });

  const ctrlSocks = makeProxyCtrl();
  const ctrlHttpAuth = makeProxyCtrl();
  const ctrlHung = makeProxyCtrl({ tunnelTimeoutMs: 120 });

  try {
    // A. SOCKS5 tunnel rewrites fetchAvailableModels over real TLS and POOLS Keep-Alive tunnel across consecutive requests
    const stSocks = await ctrlSocks.reconcile({ enabled: true, rulesByModelId: { [carbon]: 400000 } });
    const resSocks = await fetch(`${stSocks.localUrl}/v1internal:fetchAvailableModels`, {
      method: 'POST',
      body: '{}',
    });
    const rawSocksBody = await resSocks.text();
    assert.equal(resSocks.status, 200, rawSocksBody);
    assert.equal(socksConnectCount, 1);
    const jsonSocks = JSON.parse(rawSocksBody);
    assert.equal(
      JSON.parse(
        jsonSocks.models['gemini-4-carbon-high'].modelExperiments.experiments.CASCADE_USE_EXPERIMENT_CHECKPOINTER
          .stringValue
      ).max_token_limit,
      '400000'
    );

    const resPassReuse = await fetch(`${stSocks.localUrl}/v1internal:countTokens`, {
      method: 'POST',
      body: '{}',
    });
    assert.equal(await resPassReuse.text(), 'ok');
    assert.equal(socksConnectCount, 1, 'Keep-Alive reuses warm SOCKS5 TLS tunnel without re-handshaking');

    // B. Client mid-stream abort immediately closes upstream request/socket over SOCKS5 tunnel
    await new Promise((resolve, reject) => {
      const clientReq = http.request(`${stSocks.localUrl}/v1internal:slowStream`, { method: 'POST' }, (res) => {
        res.once('data', () => {
          clientReq.destroy();
          resolve();
        });
      });
      clientReq.on('error', () => {});
      clientReq.end('{}');
      setTimeout(() => reject(new Error('Did not receive first chunk')), 2000).unref();
    });
    const abortedCleanly = await Promise.race([
      upstreamAbortedPromise,
      new Promise((_, rej) => setTimeout(() => rej(new Error('Upstream stream leaked after client abort')), 1500)),
    ]);
    assert.equal(abortedCleanly, true);

    // B2. Upstream mid-stream TCP reset in streaming passthrough terminates client response cleanly without unhandled error
    const resetHandled = await new Promise((resolve, reject) => {
      let seenChunk = '';
      const clientReq = http.request(
        `${stSocks.localUrl}/v1internal:upstreamMidStreamReset`,
        { method: 'POST' },
        (res) => {
          res.on('data', (c) => {
            seenChunk += c.toString('utf8');
          });
          res.on('error', () => resolve(seenChunk));
          res.on('aborted', () => resolve(seenChunk));
          res.on('close', () => resolve(seenChunk));
        }
      );
      clientReq.on('error', () => resolve(seenChunk));
      clientReq.end('{}');
      setTimeout(() => reject(new Error('Mid-stream upstream reset hung client response')), 2000).unref();
    });
    assert.match(resetHandled, /partial-token-chunk/);

    // B3. SOCKS5 IPv6 target ([::1]) encodes ATYP = 0x04 16-byte binary address
    const ipv6TlsSock = await openCcProxyTunnelSocket(
      { http, https, net, tls },
      '[::1]',
      upstreamPort,
      `socks5://dev:s3cr3t@127.0.0.1:${socksPort}`,
      { timeoutMs: 2000, tlsOptions: { rejectUnauthorized: false } }
    );
    assert.equal(lastSocksAtyp, 0x04);
    assert.equal(lastSocksIpv6Hex, '00000000000000000000000000000001');
    ipv6TlsSock.destroy();

    // C. Authenticated HTTP CONNECT proxy sends Proxy-Authorization: Basic
    activeProxyUrl = `http://alice:p%40ss@127.0.0.1:${httpProxyPort}`;
    const stHttp = await ctrlHttpAuth.reconcile({ enabled: true, rulesByModelId: { [carbon]: 320000 } });
    const resHttp = await fetch(`${stHttp.localUrl}/v1internal:fetchAvailableModels`, {
      method: 'POST',
      body: '{}',
    });
    assert.equal(resHttp.status, 200);
    assert.ok(seenProxyAuth.startsWith('Basic '), 'Proxy-Authorization header sent');

    // D. Hung proxy times out cleanly with 502 instead of hanging forever
    activeProxyUrl = `http://127.0.0.1:${hungPort}`;
    const stHung = await ctrlHung.reconcile({ enabled: true, rulesByModelId: { [carbon]: 320000 } });
    const resHung = await fetch(`${stHung.localUrl}/v1internal:fetchAvailableModels`, {
      method: 'POST',
      body: '{}',
    });
    assert.equal(resHung.status, 502);
    assert.match(await resHung.text(), /timed out/i);

    // E. Sticky localPort across reloads and automatic SetCloudCodeURL crash healing on next startup
    activeProxyUrl = '';
    let diskState = null;
    const crashRpcLog = [];
    const ctrlBeforeReload = makeProxyCtrl({
      stateFilePath: '/virtual/cloudcode-proxy-state.json',
      loadJsonFn: () => diskState,
      saveJsonFn: (_p, data) => {
        diskState = data;
      },
      callRpcFn: async (method, body) => {
        crashRpcLog.push({ method, body });
        return {};
      },
    });
    const stBefore = await ctrlBeforeReload.reconcile({ enabled: true, rulesByModelId: { [carbon]: 300000 } });
    const stickyPort = Number(new URL(stBefore.localUrl).port);
    assert.equal(diskState?.switched, true);
    assert.equal(diskState?.localPort, stickyPort);
    await ctrlBeforeReload.stop();
    assert.equal(diskState?.switched, false);
    assert.equal(diskState?.localPort, stickyPort);

    // Re-enabling in a new controller re-binds the exact same sticky port
    const ctrlAfterReload = makeProxyCtrl({
      stateFilePath: '/virtual/cloudcode-proxy-state.json',
      loadJsonFn: () => diskState,
      saveJsonFn: (_p, data) => {
        diskState = data;
      },
      callRpcFn: async (method, body) => {
        crashRpcLog.push({ method, body });
        return {};
      },
    });
    const stAfter = await ctrlAfterReload.reconcile({ enabled: true, rulesByModelId: { [carbon]: 300000 } });
    assert.equal(stAfter.localUrl, stBefore.localUrl, 'reuses sticky local port across worker reloads');
    await ctrlAfterReload.stop();

    // Simulate hard crash where previous worker left switched=true on disk, then new worker boots with Swarm disabled
    diskState = { switched: true, localPort: stickyPort, upstreamUrl: upstreamHttpsUrl, updatedAtMs: Date.now() };
    crashRpcLog.length = 0;
    const ctrlHealer = makeProxyCtrl({
      stateFilePath: '/virtual/cloudcode-proxy-state.json',
      loadJsonFn: () => diskState,
      saveJsonFn: (_p, data) => {
        diskState = data;
      },
      callRpcFn: async (method, body) => {
        crashRpcLog.push({ method, body });
        return {};
      },
    });
    await ctrlHealer.reconcile({ enabled: false, rulesByModelId: {} });
    assert.equal(crashRpcLog.length, 1);
    assert.equal(crashRpcLog[0].method, 'SetCloudCodeURL');
    assert.equal(crashRpcLog[0].body.url, upstreamHttpsUrl, 'heals orphaned Language Server CloudCode URL');
    assert.equal(diskState?.switched, false);
    await ctrlHealer.stop();
  } finally {
    await ctrlSocks.stop();
    await ctrlHttpAuth.stop();
    await ctrlHung.stop();
    httpsUpstream.closeAllConnections?.();
    httpProxyServer.closeAllConnections?.();
    for (const s of hungSockets) s.destroy();
    for (const s of testServerSockets) s.destroy();
    await Promise.all([
      new Promise((r) => httpsUpstream.close(() => r())),
      new Promise((r) => socksServer.close(() => r())),
      new Promise((r) => httpProxyServer.close(() => r())),
      new Promise((r) => hungProxyServer.close(() => r())),
    ]);
  }
});

test('createCloudCodeUploadTracker measures true outbound flushed socket bytes, computes rolling speed, transitions to ttft, and cleans up timers/listeners', () => {
  let fakeNow = 10_000;
  let activeIntervals = 0;
  let lastIntervalId = 0;
  const tracker = createCloudCodeUploadTracker({
    sampleIntervalMs: 250,
    nowFn: () => fakeNow,
    setIntervalFn: (fn) => {
      activeIntervals += 1;
      lastIntervalId += 1;
      return { id: lastIntervalId, fn, unref() {} };
    },
    clearIntervalFn: () => {
      activeIntervals = Math.max(0, activeIntervals - 1);
    },
  });

  const drainListeners = new Set();
  const mockSock = {
    bytesWritten: 50_000, // reused keep-alive socket baseline
    writableLength: 400_000, // queued in TLS/TCP buffer, NOT flushed yet
    _parent: { writableLength: 100_000 },
    on(ev, fn) {
      if (ev === 'drain') drainListeners.add(fn);
    },
    off(ev, fn) {
      if (ev === 'drain') drainListeners.delete(fn);
    },
  };
  const mockUpReq = {
    _header: 'POST /v1internal:streamGenerateContent HTTP/1.1\r\nHost: example.com\r\n\r\n',
    writableLength: 0,
  };
  const headerLen = Buffer.byteLength(mockUpReq._header, 'utf8');
  const totalBytes = 1024 * 1024; // 1 MiB

  const handle = tracker.startUpload({
    endpointName: 'streamGenerateContent',
    contentLength: String(totalBytes),
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(activeIntervals, 1);

  // Even if loopback inbound receives the entire 1 MiB instantly, outbound bytes must NOT fake 100%
  handle.onInboundChunk(
    Buffer.from('{"request":{"session_id":"11111111-2222-4333-8444-555555555555","contents":[]}}')
  );
  handle.onInboundChunk(Buffer.alloc(totalBytes - 79, 0x61));
  handle.onInboundEnd();
  handle.attachUpstreamSocket(mockSock, mockUpReq);
  assert.equal(drainListeners.size, 1);

  // Advance 500ms: socket wrote 900_000 bytes + headers, still 500_000 queued -> flushed = 400_000
  fakeNow += 500;
  mockSock.bytesWritten = 50_000 + headerLen + 900_000;
  const snap1 = tracker.getSnapshot(fakeNow);
  assert.equal(snap1.length, 1);
  assert.equal(snap1[0].phase, 'uploading');
  assert.equal(snap1[0].cascadeId, '11111111-2222-4333-8444-555555555555');
  assert.equal(snap1[0].uploadedBytes, 400_000);
  assert.equal(snap1[0].totalBytes, totalBytes);
  assert.equal(snap1[0].percent, 38);
  assert.equal(snap1[0].speedBytesPerSec, 800_000);

  // Advance another 500ms: upReq emits finish while socket STILL has pending queue -> remains uploading
  fakeNow += 500;
  mockSock.bytesWritten = 50_000 + headerLen + totalBytes;
  mockSock.writableLength = 48_576;
  mockSock._parent.writableLength = 0;
  handle.onUpstreamFinish();
  const snap2 = tracker.getSnapshot(fakeNow);
  assert.equal(snap2[0].phase, 'uploading');
  assert.equal(snap2[0].uploadedBytes, totalBytes - 48_576);
  assert.ok(snap2[0].percent <= 99);

  // Socket drains completely -> transitions cleanly to ttft
  fakeNow += 250;
  mockSock.writableLength = 0;
  for (const fn of drainListeners) fn();
  const snap3 = tracker.getSnapshot(fakeNow);
  assert.equal(snap3[0].phase, 'ttft');
  assert.equal(snap3[0].uploadedBytes, totalBytes);
  assert.equal(snap3[0].percent, 100);
  assert.equal(snap3[0].speedBytesPerSec, 0);

  // First response chunk clears upload, removes drain listener, and stops shared interval
  handle.onFirstResponseChunk();
  assert.deepEqual(tracker.getSnapshot(fakeNow), []);
  assert.equal(drainListeners.size, 0);
  assert.equal(activeIntervals, 0);
});

test('applyActiveUploadsToRunningViews overlays upload & ttft onto eligible running sessions, preserves taskSteps, and formats i18n cleanly', () => {
  const taskSteps = {
    done: 2,
    total: 4,
    inProgress: 1,
    failed: 0,
    skipped: 0,
    currentTitle: 'Upload payload',
    items: [],
  };
  const running = [
    {
      cascadeId: '11111111-2222-4333-8444-555555555555',
      isCurrentSelected: true,
      isMainRunning: true,
      lastModifiedMs: 2000,
      mainActivity: {
        phase: 'thinking',
        actionKey: 'thinking',
        label: '推理中',
        detail: '',
        signature: 'waiting-ttft:12',
        taskSteps,
      },
      subagents: [
        {
          cascadeId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
          isRunning: true,
          lastModifiedMs: 2100,
          liveActivity: {
            phase: 'tool',
            actionKey: 'run_command',
            label: '执行命令',
            detail: 'npm test',
            signature: 'step-run:5',
          },
        },
      ],
    },
  ];
  const activeConv = {
    cascadeId: '11111111-2222-4333-8444-555555555555',
    liveActivity: running[0].mainActivity,
  };
  const uploads = [
    {
      id: 'up_1',
      endpoint: 'streamGenerateContent',
      phase: 'uploading',
      uploadedBytes: 1500 * 1024,
      totalBytes: 4 * 1024 * 1024,
      percent: 36,
      speedBytesPerSec: 300 * 1024,
      startedAtMs: 1000,
      uploadDoneAtMs: 0,
      cascadeId: '11111111-2222-4333-8444-555555555555',
    },
    {
      id: 'up_2',
      endpoint: 'streamGenerateContent',
      phase: 'ttft',
      uploadedBytes: 2 * 1024 * 1024,
      totalBytes: 2 * 1024 * 1024,
      percent: 100,
      speedBytesPerSec: 0,
      startedAtMs: 1100,
      uploadDoneAtMs: 1500,
      cascadeId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    },
  ];

  const nextActiveConv = applyActiveUploadsToRunningViews(running, uploads, activeConv);
  assert.equal(running[0].mainActivity.actionKey, 'uploading');
  assert.equal(running[0].mainActivity.stepProgress, '36%');
  assert.equal(running[0].mainActivity.taskSteps?.total, 4);
  assert.notEqual(nextActiveConv, activeConv, 'must clone activeConversation instead of mutating cached ref');
  assert.equal(nextActiveConv.liveActivity.actionKey, 'uploading');
  assert.equal(activeConv.liveActivity.actionKey, 'thinking', 'input activeConversation remains pristine');
  // Subagent currently executing local tool must NOT be overwritten by upload overlay
  assert.equal(running[0].subagents[0].liveActivity.actionKey, 'run_command');

  // Verify frontend presentation formatting in zh-CN and en-US
  setI18nLanguage('zh-CN');
  assert.equal(formatLiveActivityLabel(running[0].mainActivity), '上传中');
  assert.equal(formatLiveActivityDetail(running[0].mainActivity), '1.46 MB / 4.00 MB · 300 KB/s');
  const ttftAct = buildUploadProgressLiveActivity(uploads[1], null);
  assert.equal(formatLiveActivityLabel(ttftAct), '等待响应');
  assert.equal(formatLiveActivityDetail(ttftAct), '已传 2.00 MB');

  setI18nLanguage('en-US');
  assert.equal(formatLiveActivityLabel(running[0].mainActivity), 'Uploading');
  assert.equal(formatLiveActivityLabel(ttftAct), 'Waiting for response');
  assert.equal(formatLiveActivityDetail(ttftAct), 'Uploaded 2.00 MB');
  setI18nLanguage('zh-CN');

  // Verify setting normalization requires developerModeEnabled + riskyFeaturesEnabled gate and cascades off cleanly
  assert.equal(normalizeFullSettings({}).trackUploadProgress, false);
  assert.equal(normalizeFullSettings({ trackUploadProgress: true }).trackUploadProgress, false);
  assert.equal(
    normalizeFullSettings({ developerModeEnabled: true, trackUploadProgress: true }).trackUploadProgress,
    false
  );
  assert.equal(
    normalizeFullSettings({
      developerModeEnabled: true,
      riskyFeaturesEnabled: true,
      trackUploadProgress: true,
    }).trackUploadProgress,
    true
  );
  assert.equal(
    normalizeFullSettings({
      developerModeEnabled: true,
      riskyFeaturesEnabled: false,
      trackUploadProgress: true,
    }).trackUploadProgress,
    false
  );
  assert.equal(
    normalizeFullSettings({
      developerModeEnabled: true,
      riskyFeaturesEnabled: true,
      trackUploadProgress: 'yes',
    }).trackUploadProgress,
    false
  );
});

test('createCloudCodeProxyController activates standalone for trackUploadProgress, exposes active ttft upload until first chunk, and shuts down cleanly', async () => {
  let releaseFirstChunk = null;
  const upstreamReqReceived = new Promise((resolve) => {
    releaseFirstChunk = resolve;
  });
  let sendSseChunk = null;
  const upstreamServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.flushHeaders?.();
      releaseFirstChunk();
      sendSseChunk = () => {
        res.write('data: {"candidates":[]}\n\n');
        res.end();
      };
    });
  });
  await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
  const upstreamUrl = `http://127.0.0.1:${upstreamServer.address().port}`;
  const rpcCalls = [];
  const proxy = createCloudCodeProxyController({
    allowHttpUpstream: true,
    allowTestEndpoint: true,
    detectUpstreamFn: () => upstreamUrl,
    detectProxyFn: async () => '',
    getEndpointFn: () => ({ addr: '127.0.0.1:45555', baseUrl: 'http://127.0.0.1:45555', csrfToken: 'tok-up' }),
    callRpcFn: async (method, body) => {
      rpcCalls.push({ method, body });
      return {};
    },
  });

  try {
    const st = await proxy.reconcile({
      enabled: true,
      rulesByModelId: {},
      developerOverrides: {},
      trackUploadProgress: true,
    });
    assert.equal(st.state, 'active');
    assert.equal(st.trackUploadProgress, true);
    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0].method, 'SetCloudCodeURL');

    const bodyText = JSON.stringify({
      request: {
        cascade_id: '22222222-3333-4444-8555-666666666666',
        contents: [{ text: 'x'.repeat(32768) }],
      },
    });
    const reqPromise = fetch(`${st.localUrl}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: bodyText,
    });

    await upstreamReqReceived;
    // Wait a tick for proxy response headers callback
    await new Promise((r) => setTimeout(r, 40));
    const activeMid = proxy.getActiveUploads();
    assert.equal(activeMid.length, 1);
    assert.equal(activeMid[0].phase, 'ttft');
    assert.equal(activeMid[0].totalBytes, Buffer.byteLength(bodyText, 'utf8'));
    assert.equal(activeMid[0].percent, 100);
    assert.equal(activeMid[0].cascadeId, '22222222-3333-4444-8555-666666666666');

    // First SSE response chunk arrives -> activeUploads clears immediately
    sendSseChunk();
    const res = await reqPromise;
    assert.equal(res.status, 200);
    const respBody = await res.text();
    assert.match(respBody, /candidates/);
    assert.deepEqual(proxy.getActiveUploads(), []);

    // Disabling trackUploadProgress restores upstream SetCloudCodeURL & stops proxy
    const stOff = await proxy.reconcile({
      enabled: false,
      rulesByModelId: {},
      developerOverrides: {},
      trackUploadProgress: false,
    });
    assert.equal(stOff.state, 'disabled');
    assert.equal(stOff.trackUploadProgress, false);
    assert.equal(rpcCalls.length, 2);
    assert.equal(rpcCalls[1].body.url, upstreamUrl);
  } finally {
    await proxy.stop();
    upstreamServer.closeAllConnections?.();
    await new Promise((r) => upstreamServer.close(() => r()));
  }
});

test('PR #236 audit regressions: Dev Radar preserves trackUploadProgress, non-mutating activeConversation clone, targeted upload isolation, user_prompt_id sniff, reset/watcher sync, POST-only proxy tracking, and standalone error UI', async () => {
  const deepFreeze = (obj) => {
    if (!obj || typeof obj !== 'object' || Object.isFrozen(obj)) return obj;
    Object.freeze(obj);
    for (const val of Object.values(obj)) deepFreeze(val);
    return obj;
  };

  // 1. [P1] Developer Radar proxy sync preserves trackUploadProgress across set_experiment and clear_overrides
  const hRadar = backendHarness({
    availableModels,
    userStatus: { cascadeModelConfigData: { clientModelConfigs: carbonModels } },
    settings: {
      developerModeEnabled: true,
      riskyFeaturesEnabled: true,
      developerExperimentRiskAccepted: true,
      trackUploadProgress: true,
    },
  });
  const setExpRes = await hRadar.executeDeveloperRadarPostAction({
    action: 'set_experiment',
    modelKey: 'gemini-4-carbon-high',
    expKey: 'CASCADE_USE_EXPERIMENT_CHECKPOINTER',
    valueType: 'json',
    value: '{"max_token_limit":"880000"}',
  });
  assert.equal(setExpRes.status, 200);
  assert.equal(
    hRadar.getDefaultCloudCodeProxyStatus().trackUploadProgress,
    true,
    'set_experiment must preserve trackUploadProgress on CloudCode proxy'
  );
  const clearExpRes = await hRadar.executeDeveloperRadarPostAction({ action: 'clear_overrides' });
  assert.equal(clearExpRes.status, 200);
  assert.equal(
    hRadar.getDefaultCloudCodeProxyStatus().trackUploadProgress,
    true,
    'clear_overrides must NOT tear down proxy while trackUploadProgress is active'
  );
  hRadar.executeSettingsAction({ trackUploadProgress: false });
  const clearOffRes = await hRadar.executeDeveloperRadarPostAction({ action: 'clear_overrides' });
  assert.equal(clearOffRes.status, 200);
  assert.equal(
    hRadar.getDefaultCloudCodeProxyStatus().trackUploadProgress,
    false,
    'clear_overrides disables trackUploadProgress once feature is turned off'
  );

  // 2. [P1] applyActiveUploadsToRunningViews never mutates frozen activeConversation / agents / aggregated
  const baseMainAct = {
    phase: 'thinking',
    actionKey: 'thinking',
    label: '推理中',
    detail: '',
    signature: 'waiting-ttft:1',
  };
  const baseSubAct = {
    phase: 'thinking',
    actionKey: 'thinking',
    label: '推理中',
    detail: '',
    signature: 'waiting-ttft:2',
  };
  // 2a. Single-agent where aggregated === agents[0] (matches agents.mjs)
  const singleMainAgent = {
    agentId: 'main',
    cascadeId: '11111111-2222-4333-8444-555555555555',
    isMain: true,
    isRunning: true,
    liveActivity: baseMainAct,
  };
  const frozenSingleActive = deepFreeze({
    cascadeId: '11111111-2222-4333-8444-555555555555',
    liveActivity: baseMainAct,
    hasSubagents: false,
    agents: [singleMainAgent],
    aggregated: singleMainAgent,
  });
  const singleRunning = [
    {
      cascadeId: '11111111-2222-4333-8444-555555555555',
      isCurrentSelected: true,
      isMainRunning: true,
      lastModifiedMs: 3000,
      mainActivity: baseMainAct,
      subagents: [],
    },
  ];
  const singleOverlay = applyActiveUploadsToRunningViews(
    singleRunning,
    [
      {
        id: 'up_single',
        endpoint: 'streamGenerateContent',
        phase: 'uploading',
        uploadedBytes: 512 * 1024,
        totalBytes: 1024 * 1024,
        percent: 50,
        speedBytesPerSec: 256 * 1024,
        startedAtMs: 1000,
        uploadDoneAtMs: 0,
        cascadeId: '11111111-2222-4333-8444-555555555555',
      },
    ],
    frozenSingleActive
  );
  assert.notEqual(singleOverlay, frozenSingleActive);
  assert.equal(singleOverlay.liveActivity.actionKey, 'uploading');
  assert.equal(singleOverlay.agents[0].liveActivity.actionKey, 'uploading');
  assert.equal(singleOverlay.aggregated.liveActivity.actionKey, 'uploading');
  assert.equal(frozenSingleActive.liveActivity.actionKey, 'thinking');
  assert.equal(frozenSingleActive.agents[0].liveActivity.actionKey, 'thinking');
  assert.equal(frozenSingleActive.aggregated.liveActivity.actionKey, 'thinking');

  // 2b. Multi-agent where subagent upload projects onto agents[] and aggregated.liveActivity without mutation
  const subCid = 'bbbbbbbb-2222-4333-8444-555555555555';
  const frozenMultiActive = deepFreeze({
    cascadeId: '11111111-2222-4333-8444-555555555555',
    liveActivity: baseMainAct,
    hasSubagents: true,
    agents: [
      {
        agentId: 'main',
        cascadeId: '11111111-2222-4333-8444-555555555555',
        isMain: true,
        isRunning: true,
        liveActivity: baseMainAct,
      },
      {
        agentId: subCid,
        cascadeId: subCid,
        isMain: false,
        isRunning: true,
        liveActivity: baseSubAct,
      },
    ],
    aggregated: {
      agentId: 'all',
      isMain: false,
      liveActivity: {
        ...baseSubAct,
        agentId: subCid,
        agentKind: 'subagent',
        agentOrdinal: 1,
        agentBadge: '子1',
        agentShortLabel: '子代理 #1',
        agentRole: 'Researcher',
        agentIndex: 1,
        isMain: false,
        parallelCount: 2,
      },
    },
  });
  const multiRunning = [
    {
      cascadeId: '11111111-2222-4333-8444-555555555555',
      isCurrentSelected: true,
      isMainRunning: true,
      lastModifiedMs: 3000,
      mainActivity: baseMainAct,
      subagents: [
        {
          cascadeId: subCid,
          isRunning: true,
          lastModifiedMs: 3100,
          liveActivity: baseSubAct,
        },
      ],
    },
  ];
  const multiOverlay = applyActiveUploadsToRunningViews(
    multiRunning,
    [
      {
        id: 'up_sub',
        endpoint: 'streamGenerateContent',
        phase: 'ttft',
        uploadedBytes: 2 * 1024 * 1024,
        totalBytes: 2 * 1024 * 1024,
        percent: 100,
        speedBytesPerSec: 0,
        startedAtMs: 1100,
        uploadDoneAtMs: 1500,
        cascadeId: subCid,
      },
    ],
    frozenMultiActive
  );
  assert.notEqual(multiOverlay, frozenMultiActive);
  assert.equal(multiOverlay.agents[0], frozenMultiActive.agents[0], 'untouched main agent keeps ref');
  assert.equal(multiOverlay.agents[1].liveActivity.actionKey, 'waiting_response');
  assert.equal(multiOverlay.aggregated.liveActivity.actionKey, 'waiting_response');
  assert.equal(multiOverlay.aggregated.liveActivity.agentId, subCid);
  assert.equal(multiOverlay.aggregated.liveActivity.agentBadge, '子1');
  assert.equal(multiOverlay.aggregated.liveActivity.parallelCount, 2);
  assert.equal(frozenMultiActive.agents[1].liveActivity.actionKey, 'thinking');
  assert.equal(frozenMultiActive.aggregated.liveActivity.actionKey, 'thinking');

  // Once upload completes (empty activeUploads), cached activeConversation returns cleanly without stale upload
  const afterClear = applyActiveUploadsToRunningViews(multiRunning, [], frozenMultiActive);
  assert.equal(afterClear, frozenMultiActive);
  assert.equal(afterClear.aggregated.liveActivity.actionKey, 'thinking');

  // 3. [P1] Targeted uploads matching ineligible / already-matched / known-idle sessions never hijack unrelated sessions
  const convToolId = '11111111-aaaa-4333-8444-555555555555';
  const convMatchedId = '22222222-aaaa-4333-8444-555555555555';
  const convUnrelatedId = '33333333-aaaa-4333-8444-555555555555';
  const idleKnownSubId = '44444444-aaaa-4333-8444-555555555555';
  const hijackRunning = [
    {
      cascadeId: convToolId,
      isCurrentSelected: false,
      isMainRunning: true,
      lastModifiedMs: 5000,
      mainActivity: {
        phase: 'tool',
        actionKey: 'run_command',
        label: '执行命令',
        detail: 'npm test',
        signature: 'tool:1',
      },
      subagents: [
        {
          cascadeId: idleKnownSubId,
          isRunning: false,
          lastModifiedMs: 4900,
          liveActivity: { phase: 'done', actionKey: 'done', signature: 'done:1' },
        },
      ],
    },
    {
      cascadeId: convMatchedId,
      isCurrentSelected: false,
      isMainRunning: true,
      lastModifiedMs: 4800,
      mainActivity: { ...baseMainAct, signature: 'waiting-ttft:20' },
      subagents: [],
    },
    {
      cascadeId: convUnrelatedId,
      isCurrentSelected: true,
      isMainRunning: true,
      lastModifiedMs: 4700,
      mainActivity: { ...baseMainAct, signature: 'waiting-ttft:30' },
      subagents: [],
    },
  ];
  applyActiveUploadsToRunningViews(hijackRunning, [
    {
      id: 'up_ineligible',
      phase: 'uploading',
      uploadedBytes: 1000,
      totalBytes: 2000,
      percent: 50,
      speedBytesPerSec: 100,
      startedAtMs: 100,
      cascadeId: convToolId,
    },
    {
      id: 'up_first',
      phase: 'uploading',
      uploadedBytes: 1000,
      totalBytes: 2000,
      percent: 50,
      speedBytesPerSec: 100,
      startedAtMs: 110,
      cascadeId: convMatchedId,
    },
    {
      id: 'up_dup_matched',
      phase: 'ttft',
      uploadedBytes: 2000,
      totalBytes: 2000,
      percent: 100,
      speedBytesPerSec: 0,
      startedAtMs: 120,
      cascadeId: convMatchedId,
    },
    {
      id: 'up_known_idle',
      phase: 'uploading',
      uploadedBytes: 500,
      totalBytes: 1000,
      percent: 50,
      speedBytesPerSec: 100,
      startedAtMs: 130,
      cascadeId: idleKnownSubId,
    },
  ]);
  assert.equal(hijackRunning[0].mainActivity.actionKey, 'run_command');
  assert.equal(hijackRunning[1].mainActivity.actionKey, 'uploading');
  assert.equal(
    hijackRunning[2].mainActivity.actionKey,
    'thinking',
    'unrelated session must NOT be hijacked by targeted uploads that were skipped'
  );

  // 3b. [P1] user_prompt_id must NOT false-capture as cascadeId before real cascade_id; large chunk slices cleanly
  const tracker = createCloudCodeUploadTracker({ sampleIntervalMs: 0 });
  const hSniff = tracker.startUpload({
    endpointName: 'streamGenerateContent',
    contentLength: '65536',
    headers: { 'content-type': 'application/json' },
  });
  hSniff.onInboundChunk(
    Buffer.from(
      '{"user_prompt_id":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","meta":{"note":"prompt"},"request":{"cascade_id":"99999999-8888-4777-8666-555555555555"}}'
    )
  );
  assert.equal(
    tracker.getSnapshot()[0].cascadeId,
    '99999999-8888-4777-8666-555555555555',
    'must ignore user_prompt_id and capture real cascade_id'
  );
  hSniff.finish();

  const hPromptOnly = tracker.startUpload({
    endpointName: 'streamGenerateContent',
    contentLength: '65536',
    headers: { 'content-type': 'application/json' },
  });
  hPromptOnly.onInboundChunk(
    Buffer.concat([
      Buffer.from('{"user_prompt_id":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","pad":"'),
      Buffer.alloc(32768, 0x78),
      Buffer.from('","cascade_id":"77777777-6666-4555-8444-333333333333"}'),
    ])
  );
  assert.equal(
    tracker.getSnapshot()[0].cascadeId,
    undefined,
    'must neither false-capture user_prompt_id nor decode past the 16KB sniff limit'
  );
  hPromptOnly.finish();

  // 4a. [P1] executeResetSettingsAction immediately notifies bridge (notifyModelContextWindowsChanged) to tear down upload proxy
  const resetNotifyLog = [];
  const resetSource =
    BACKEND_MODULE_FILES.map((rel) =>
      fs.readFileSync(new URL(rel, import.meta.url), 'utf8')
    ).join('\n') +
    `\ndefaultBridgeController = {
      notifySettingsChanged: async () => ({ ok: true, pushed: 0 }),
      notifySettingChanged: async () => { __onBridgeNotify('overlay'); return { ok: true }; },
      notifyContextWindowsChanged: async () => { __onBridgeNotify('context'); return { ok: true }; },
    };\n`;
  const hReset = backendHarness({
    sourceText: resetSource,
    metricsImplementation: {
      ...DEFAULT_METRICS_BINDINGS,
      __onBridgeNotify: (kind) => resetNotifyLog.push(kind),
    },
    settings: {
      enableWindowOverlay: true,
      windowMountMode: 'dual',
      developerModeEnabled: true,
      riskyFeaturesEnabled: true,
      trackUploadProgress: true,
    },
  });
  const resetRes = hReset.executeResetSettingsAction();
  assert.equal(resetRes.status, 200);
  assert.equal(hReset.loadSettings().trackUploadProgress, false);
  assert.deepEqual(
    resetNotifyLog,
    ['context'],
    'executeResetSettingsAction must call notifyModelContextWindowsChanged when trackUploadProgress was active'
  );
  // A second reset when everything is already default must NOT fire extra proxy teardown
  resetNotifyLog.length = 0;
  assert.equal(hReset.executeResetSettingsAction().status, 200);
  assert.deepEqual(resetNotifyLog, []);

  // 4b. [P1] External settings.json watcher detects trackUploadProgress changes via computeBridgeSettingsSig
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-upload-watch-'));
  const settingsFile = path.join(tmpDir, 'settings.json');
  const writeAtomicSettings = (obj) => {
    const tmpFile = `${settingsFile}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(obj), 'utf8');
    fs.renameSync(tmpFile, settingsFile);
  };
  writeAtomicSettings({
    enableWindowOverlay: false,
    windowMountMode: 'sidebar',
    developerModeEnabled: true,
    riskyFeaturesEnabled: true,
    trackUploadProgress: false,
  });
  const watchProxyLog = [];
  const watchCtrl = createWindowBridgeController({
    handleApiRequest: async () => ({ status: 200, body: '{}' }),
    readAssetFn: async () => '',
    getSettingsFn: () => JSON.parse(fs.readFileSync(settingsFile, 'utf8')),
    settingsFilePath: settingsFile,
    settingsWatchDebounceMs: 20,
    pollIntervalMs: 60_000,
    env: {},
    homeDir: '/nonexistent-home-for-test',
    autoConfigureIdeArgv: false,
    cloudCodeProxy: {
      async reconcile(opts) {
        watchProxyLog.push(opts);
        return { state: opts.enabled ? 'active' : 'disabled', active: Boolean(opts.enabled) };
      },
      getUpstreamDefaults: () => ({}),
      async stop() {},
    },
  });
  try {
    watchCtrl.start();
    await watchCtrl.syncAllWindows();
    const countAfterBoot = watchProxyLog.length;
    assert.equal(watchProxyLog.at(-1)?.enabled, false);

    writeAtomicSettings({
      enableWindowOverlay: false,
      windowMountMode: 'sidebar',
      developerModeEnabled: true,
      riskyFeaturesEnabled: true,
      trackUploadProgress: true,
    });
    let deadline = Date.now() + 2000;
    while (
      Date.now() < deadline &&
      !(watchProxyLog.length > countAfterBoot && watchProxyLog.at(-1)?.trackUploadProgress === true)
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(
      watchProxyLog.at(-1)?.enabled,
      true,
      'external settings.json toggle ON must wake bridge & enable upload proxy'
    );
    assert.equal(watchProxyLog.at(-1)?.trackUploadProgress, true);

    const countAfterEnable = watchProxyLog.length;
    writeAtomicSettings({
      enableWindowOverlay: false,
      windowMountMode: 'sidebar',
      developerModeEnabled: true,
      riskyFeaturesEnabled: true,
      trackUploadProgress: false,
    });
    deadline = Date.now() + 2000;
    while (
      Date.now() < deadline &&
      !(watchProxyLog.length > countAfterEnable && watchProxyLog.at(-1)?.enabled === false)
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(
      watchProxyLog.at(-1)?.enabled,
      false,
      'external settings.json toggle OFF must wake bridge & disable upload proxy'
    );
  } finally {
    await watchCtrl.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 5a. [P2] Proxy only tracks POST requests on generate endpoints (GET/OPTIONS are ignored)
  let releaseGet = null;
  const getReceived = new Promise((resolve) => {
    releaseGet = resolve;
  });
  let finishGet = null;
  const methodUpstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.flushHeaders?.();
      releaseGet();
      finishGet = () => res.end('ok');
    });
  });
  await new Promise((resolve) => methodUpstream.listen(0, '127.0.0.1', resolve));
  const methodUpstreamUrl = `http://127.0.0.1:${methodUpstream.address().port}`;
  const methodProxy = createCloudCodeProxyController({
    allowHttpUpstream: true,
    allowTestEndpoint: true,
    detectUpstreamFn: () => methodUpstreamUrl,
    detectProxyFn: async () => '',
    getEndpointFn: () => ({ addr: '127.0.0.1:45556', baseUrl: 'http://127.0.0.1:45556', csrfToken: 'tok-m' }),
    callRpcFn: async () => ({}),
  });
  try {
    const st = await methodProxy.reconcile({
      enabled: true,
      rulesByModelId: {},
      developerOverrides: {},
      trackUploadProgress: true,
    });
    const getPromise = fetch(`${st.localUrl}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'GET',
    });
    await getReceived;
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(
      methodProxy.getActiveUploads(),
      [],
      'non-POST request to generate endpoint must not be tracked as upload'
    );
    finishGet();
    const res = await getPromise;
    assert.equal(res.status, 200);
  } finally {
    await methodProxy.stop();
    methodUpstream.closeAllConnections?.();
    await new Promise((r) => methodUpstream.close(() => r()));
  }

  // 5b. [P2] SettingsOtherTab surfaces cloudCodeProxy error hint when trackUploadProgress is enabled standalone
  const { document } = createMockDom();
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  globalThis.document = document;
  globalThis.window = {
    location: { origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/' },
    addEventListener() {},
    removeEventListener() {},
  };
  try {
    const { SettingsOtherTab } = await import('../src/views/settings/SettingsOtherTab.js');
    setI18nLanguage('zh-CN');
    const tab = SettingsOtherTab({ onLayoutChange: () => {} });
    tab.refs.renderSettings(
      {
        developerModeEnabled: true,
        riskyFeaturesEnabled: true,
        riskyContextWindowEnabled: false,
        trackUploadProgress: true,
      },
      [],
      { state: 'active' },
      'win32',
      { state: 'error', active: false, error: 'SetCloudCodeURL failed' }
    );
    const uploadErrEl = tab.el.querySelector('.upload-proxy-status');
    assert.ok(uploadErrEl, 'upload proxy status hint element should exist');
    assert.equal(uploadErrEl.hasAttribute('hidden'), false, 'shows proxy error when trackUploadProgress is active');
    assert.match(uploadErrEl.textContent, /SetCloudCodeURL failed/);

    tab.refs.renderSettings(
      {
        developerModeEnabled: true,
        riskyFeaturesEnabled: true,
        riskyContextWindowEnabled: false,
        trackUploadProgress: true,
      },
      [],
      { state: 'active' },
      'win32',
      { state: 'active', active: true, error: '' }
    );
    assert.equal(uploadErrEl.hasAttribute('hidden'), true, 'hides proxy error when proxy becomes active');
  } finally {
    globalThis.document = origDocument;
    globalThis.window = origWindow;
    setI18nLanguage('zh-CN');
  }
});

test('Persistent upload request size: bounded history, step attribution, LiveActivity badge, Capsule/Metric gating & Step column', async () => {
  const deepFreeze = (obj) => {
    if (!obj || typeof obj !== 'object' || Object.isFrozen(obj)) return obj;
    Object.freeze(obj);
    for (const v of Object.values(obj)) deepFreeze(v);
    return obj;
  };
  const {
    applyActiveUploadsToRunningViews,
    createCloudCodeUploadTracker,
  } = await import('../backend/bridge/cloudcode-proxy.mjs');
  const { areExactDisplayStepsEqual, projectDisplayStep } = await import(
    '../backend/telemetry/steps.mjs'
  );
  const { isEquivalentTelemetry } = await import('../src/store/telemetryReconcile.js');
  const {
    extractOverviewMetricSeries,
    getCapsuleMetricOptions,
    getOverviewMetricOptions,
    resolveCapsuleMetricPresentation,
    resolveOverviewMetricCell,
  } = await import('../src/registries/metricRegistry.js');
  const {
    STEP_COLUMN_REGISTRY,
    getStepColumnOptions,
    sortStepsByColumn,
  } = await import('../src/registries/stepColumnRegistry.js');

  // 1. Tracker archives completed 2xx uploads, skips 4xx/5xx errors, enforces maxRecent, and supports bindCascadeId
  let now = 1_700_000_000_000;
  const tracker = createCloudCodeUploadTracker({
    sampleIntervalMs: 0,
    maxRecent: 2,
    nowFn: () => now,
  });

  const cidMain = '11111111-2222-4333-8444-555555555555';
  const cidSub = '22222222-3333-4444-8555-666666666666';

  // Upload 1: unbound gzipped request -> bound via bindCascadeId -> completes on first response chunk
  const h1 = tracker.startUpload({
    contentLength: 2_540_000,
    headers: { 'content-encoding': 'gzip' },
  });
  assert.equal(tracker.bindCascadeId(h1.id, cidMain), true);
  now += 1300;
  h1.onUpstreamResponseHeaders(200);
  now += 200;
  h1.onFirstResponseChunk();
  assert.equal(tracker.getSnapshot().length, 0);
  const rec1 = tracker.getRecentCompleted();
  assert.equal(rec1.length, 1);
  assert.equal(rec1[0].cascadeId, cidMain);
  assert.equal(rec1[0].totalBytes, 2_540_000);
  assert.equal(rec1[0].durationMs, 1300);
  assert.ok(rec1[0].speedBytesPerSec > 1_900_000);

  // Upload 2: HTTP 429 error must NOT be archived into recentCompleted
  const hErr = tracker.startUpload({
    contentLength: 500_000,
    headers: { 'x-cascade-id': cidMain },
  });
  now += 300;
  hErr.onUpstreamResponseHeaders(429);
  assert.equal(tracker.getRecentCompleted().length, 1);

  // Upload 3: subagent upload completes cleanly; Upload 4 evicts Upload 1 due to maxRecent=2
  now += 10_000;
  const hSub = tracker.startUpload({
    contentLength: 640_000,
    headers: { 'x-cascade-id': cidSub },
  });
  now += 400;
  hSub.onUpstreamResponseHeaders(200);
  hSub.finish();
  assert.equal(tracker.getRecentCompleted().length, 2);

  // 2. applyActiveUploadsToRunningViews keeps latestUpload during tool/responding phases & correlates to recentSteps
  const toolAct = {
    phase: 'tool',
    actionKey: 'run_command',
    label: '执行命令',
    detail: 'npm test',
    signature: 'tool:run_command',
  };
  const running = [
    {
      cascadeId: cidMain,
      title: 'Upload Persistence Session',
      isCurrentSelected: true,
      isMainRunning: true,
      subagentCount: 1,
      runningSubagentCount: 1,
      lastModifiedMs: now,
      mainActivity: toolAct,
      subagents: [
        {
          cascadeId: cidSub,
          index: 1,
          agentKind: 'subagent',
          role: 'Sub Researcher',
          isRunning: true,
          stepCount: 2,
          lastModifiedMs: now,
          liveActivity: {
            phase: 'thinking',
            actionKey: 'thinking',
            label: '思考中',
            detail: 'Reading files',
            signature: 'thinking:reading',
          },
        },
      ],
    },
  ];
  const stepMatchedMain = {
    stepIndex: 12,
    createdAtMs: 1_700_000_000_500,
    totalDurationSec: 5.2,
    agentCascadeId: cidMain,
  };
  const stepOldHistorical = {
    stepIndex: 11,
    createdAtMs: 1_699_990_000_000,
    totalDurationSec: 3.0,
    agentCascadeId: cidMain,
  };
  const stepMatchedSub = {
    stepIndex: 3,
    createdAtMs: 1_700_000_012_000,
    totalDurationSec: 2.1,
    agentCascadeId: cidSub,
  };
  const frozenActive = deepFreeze({
    cascadeId: cidMain,
    isRunning: true,
    liveActivity: toolAct,
    recentSteps: [stepMatchedMain, stepOldHistorical],
    agents: [
      {
        agentId: 'main',
        cascadeId: cidMain,
        isMain: true,
        isRunning: true,
        liveActivity: toolAct,
        recentSteps: [stepMatchedMain, stepOldHistorical],
      },
      {
        agentId: cidSub,
        cascadeId: cidSub,
        isMain: false,
        isRunning: true,
        liveActivity: running[0].subagents[0].liveActivity,
        recentSteps: [stepMatchedSub],
      },
    ],
    aggregated: {
      agentId: 'all',
      isMain: false,
      liveActivity: toolAct,
    },
  });

  const overlaid = applyActiveUploadsToRunningViews(running, tracker.getHistory(), frozenActive);
  assert.equal(running[0].mainActivity.actionKey, 'run_command', 'tool activity is NOT overwritten');
  assert.equal(running[0].latestUpload.totalBytes, 2_540_000, 'running main keeps persistent latestUpload');
  assert.equal(running[0].subagents[0].latestUpload.totalBytes, 640_000, 'running subagent keeps persistent latestUpload');
  assert.equal(overlaid.latestUpload.totalBytes, 2_540_000);
  assert.equal(overlaid.aggregated.latestUpload.totalBytes, 2_540_000);
  assert.equal(overlaid.recentSteps[0].uploadBytes, 2_540_000, 'recent step correlated to upload');
  assert.equal(overlaid.recentSteps[0].uploadDurationMs, 1300);
  assert.equal(overlaid.recentSteps[1].uploadBytes, undefined, 'old historical step stays unattributed');
  assert.equal(overlaid.agents[1].recentSteps[0].uploadBytes, 640_000, 'subagent step correlated to subagent upload');
  assert.equal(frozenActive.recentSteps[0].uploadBytes, undefined, 'frozen source steps never mutated');

  // Step projection & equality detect uploadBytes
  const projectedWithUpload = projectDisplayStep(overlaid.recentSteps[0]);
  const projectedWithoutUpload = projectDisplayStep(stepMatchedMain);
  assert.equal(projectedWithUpload.uploadBytes, 2_540_000);
  assert.equal(projectedWithoutUpload.uploadBytes, undefined);
  assert.equal(areExactDisplayStepsEqual(projectedWithoutUpload, projectedWithUpload), false);
  assert.equal(areExactDisplayStepsEqual(projectedWithUpload, overlaid.recentSteps[0]), true);

  // telemetryReconcile detects latestUpload and uploadBytes changes
  const telBase = { activeConversation: frozenActive, runningConversations: [] };
  const telUpdated = { activeConversation: overlaid, runningConversations: running };
  assert.equal(isEquivalentTelemetry(telBase, telUpdated), false);

  // 3. Option gating & Capsule / Overview Metric / Step Column presentation
  const settingsOff = {
    developerModeEnabled: true,
    riskyFeaturesEnabled: true,
    trackUploadProgress: false,
  };
  const settingsOn = {
    developerModeEnabled: true,
    riskyFeaturesEnabled: true,
    trackUploadProgress: true,
  };
  assert.equal(
    getCapsuleMetricOptions({ settings: settingsOff, includeUploadBytes: true }).some(
      (o) => o.value === 'upload_bytes' || o.value === 'upload_speed'
    ),
    false,
    'upload_bytes and upload_speed hidden in capsule picker when trackUploadProgress is OFF'
  );
  assert.equal(
    getCapsuleMetricOptions({ settings: settingsOn, includeUploadBytes: true }).some(
      (o) => o.value === 'upload_bytes'
    ),
    true,
    'upload_bytes unlocked in capsule picker when trackUploadProgress is ON'
  );
  assert.equal(
    getCapsuleMetricOptions({ settings: settingsOn, includeUploadBytes: true }).some(
      (o) => o.value === 'upload_speed'
    ),
    true,
    'upload_speed unlocked in capsule picker when trackUploadProgress is ON'
  );
  assert.equal(
    getOverviewMetricOptions({ settings: settingsOff }).some(
      (o) => o.value === 'upload_bytes' || o.value === 'upload_speed'
    ),
    false
  );
  assert.equal(
    getOverviewMetricOptions({ settings: settingsOn }).some((o) => o.value === 'upload_bytes'),
    true
  );
  assert.equal(
    getOverviewMetricOptions({ settings: settingsOn }).some((o) => o.value === 'upload_speed'),
    true
  );
  assert.equal(
    getStepColumnOptions('context:in:cache', { settings: settingsOff }).some(
      (o) => o.value === 'upload_bytes' || o.value === 'upload_speed'
    ),
    false
  );
  assert.equal(
    getStepColumnOptions('context:in:cache', { settings: settingsOn }).some(
      (o) => o.value === 'upload_bytes'
    ),
    true
  );
  assert.equal(
    getStepColumnOptions('context:in:cache', { settings: settingsOn }).some(
      (o) => o.value === 'upload_speed'
    ),
    true
  );

  // Capsule live presentation (size & speed strictly decoupled)
  const capOff = resolveCapsuleMetricPresentation(
    'upload_bytes',
    { hasTelemetry: true, latestUpload: overlaid.latestUpload, settings: settingsOff },
    50
  );
  assert.equal(capOff.hidden, true, 'live capsule hides upload_bytes when feature disabled');
  const capSpeedOff = resolveCapsuleMetricPresentation(
    'upload_speed',
    { hasTelemetry: true, latestUpload: overlaid.latestUpload, settings: settingsOff },
    50
  );
  assert.equal(capSpeedOff.hidden, true, 'live capsule hides upload_speed when feature disabled');
  const capOn = resolveCapsuleMetricPresentation(
    'upload_bytes',
    { hasTelemetry: true, latestUpload: overlaid.latestUpload, settings: settingsOn },
    50
  );
  assert.equal(capOn.hidden, false);
  assert.match(capOn.text, /^↑\s*2\.42 MB$/);
  const capSpeedOn = resolveCapsuleMetricPresentation(
    'upload_speed',
    { hasTelemetry: true, latestUpload: overlaid.latestUpload, settings: settingsOn },
    50
  );
  assert.equal(capSpeedOn.hidden, false);
  assert.match(capSpeedOn.text, /^↑\s*1\.\d+ MB\/s$/);

  // Overview metric cards & sparkline series (size & speed independent)
  const ovCell = resolveOverviewMetricCell('upload_bytes', {
    active: overlaid,
    settings: settingsOn,
  });
  assert.equal(ovCell.valueText, '2.42 MB');
  assert.equal(ovCell.subText, '1.3s');
  assert.deepEqual(extractOverviewMetricSeries('upload_bytes', overlaid.recentSteps), [2_540_000]);

  const ovSpeedCell = resolveOverviewMetricCell('upload_speed', {
    active: overlaid,
    settings: settingsOn,
  });
  assert.match(ovSpeedCell.valueText, /^1\.\d+ MB\/s$/);
  assert.equal(ovSpeedCell.subText, '1.3s');
  assert.deepEqual(extractOverviewMetricSeries('upload_speed', overlaid.recentSteps), [
    overlaid.recentSteps[0].uploadSpeedBps,
  ]);

  // Step column rendering & sorting (upload_bytes & upload_speed decoupled)
  const sortedDesc = sortStepsByColumn(
    [stepOldHistorical, overlaid.recentSteps[0], overlaid.agents[1].recentSteps[0]],
    'upload_bytes',
    'desc'
  );
  assert.equal(sortedDesc[0].uploadBytes, 2_540_000);
  assert.equal(sortedDesc[1].uploadBytes, 640_000);
  assert.equal(sortedDesc[2].uploadBytes, undefined, 'steps without uploadBytes sort last');
  const sortedSpeedDesc = sortStepsByColumn(
    [stepOldHistorical, overlaid.agents[1].recentSteps[0], overlaid.recentSteps[0]],
    'upload_speed',
    'desc'
  );
  assert.equal(sortedSpeedDesc[0].uploadSpeedBps, overlaid.recentSteps[0].uploadSpeedBps);
  assert.equal(sortedSpeedDesc[1].uploadSpeedBps, overlaid.agents[1].recentSteps[0].uploadSpeedBps);
  assert.equal(sortedSpeedDesc[2].uploadSpeedBps, undefined, 'steps without uploadSpeedBps sort last');

  // 4. LiveActivityWidget renders persistent main & subagent upload badges during non-upload phases
  const { document } = createMockDom();
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  globalThis.document = document;
  globalThis.window = {
    location: { origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/' },
    addEventListener() {},
    removeEventListener() {},
  };
  try {
    const { LiveActivityWidget } = await import('../src/components/widgets/LiveActivityWidget.js');
    setI18nLanguage('zh-CN');
    const widget = LiveActivityWidget({
      mode: 'overview',
      defaultExpandRunningSubs: true,
    });
    widget.refs.update({
      data: {
        settings: settingsOn,
        runningConversations: running,
        activeConversation: overlaid,
      },
    });
    const mainBadge = widget.el.querySelector('.live-upload-badge');
    assert.ok(mainBadge && !mainBadge.hasAttribute('hidden'), 'main running card keeps upload badge visible during tool execution');
    assert.match(mainBadge.textContent, /↑\s*2\.42 MB\s*·\s*1\.\d+ MB\/s/);
    assert.equal(mainBadge.classList.contains('is-uploading'), false);

    const subBadge = widget.el.querySelector('.live-sub-upload');
    assert.ok(subBadge && !subBadge.hasAttribute('hidden'), 'running subagent keeps upload badge visible during thinking');
    assert.match(subBadge.textContent, /↑\s*625 KB/);

    // Step column DOM rendering strictly decouples upload_bytes (size only) and upload_speed (speed only)
    const cell1 = STEP_COLUMN_REGISTRY.upload_bytes.createCell();
    STEP_COLUMN_REGISTRY.upload_bytes.updateCell(cell1.refs, overlaid.recentSteps[0], {});
    assert.equal(cell1.refs.valEl.textContent, '2.42 MB');
    assert.equal(cell1.refs.valEl.classList.contains('tone-muted'), false);
    const cellOld = STEP_COLUMN_REGISTRY.upload_bytes.createCell();
    STEP_COLUMN_REGISTRY.upload_bytes.updateCell(cellOld.refs, stepOldHistorical, {});
    assert.equal(cellOld.refs.valEl.textContent, '—');
    assert.equal(cellOld.refs.valEl.classList.contains('tone-muted'), true);

    const speedCell1 = STEP_COLUMN_REGISTRY.upload_speed.createCell();
    STEP_COLUMN_REGISTRY.upload_speed.updateCell(speedCell1.refs, overlaid.recentSteps[0], {});
    assert.match(speedCell1.refs.valEl.textContent, /^1\.\d+ MB\/s$/);
    assert.equal(speedCell1.refs.valEl.classList.contains('tone-muted'), false);
    const speedCellOld = STEP_COLUMN_REGISTRY.upload_speed.createCell();
    STEP_COLUMN_REGISTRY.upload_speed.updateCell(speedCellOld.refs, stepOldHistorical, {});
    assert.equal(speedCellOld.refs.valEl.textContent, '—');
    assert.equal(speedCellOld.refs.valEl.classList.contains('tone-muted'), true);

    widget.destroy();
  } finally {
    tracker.clear();
    assert.equal(tracker.getRecentCompleted().length, 0, 'tracker.clear resets recent history');
    globalThis.document = origDocument;
    globalThis.window = origWindow;
    setI18nLanguage('zh-CN');
  }

  // 5. Subsequent unbound compressed uploads refresh existing running target AND pair across parallel tasks
  let tNow = Date.now() - 20_000;
  const multiTracker = createCloudCodeUploadTracker({
    sampleIntervalMs: 0,
    maxRecent: 10,
    nowFn: () => tNow,
  });
  const cidA = 'aaaaaaaa-1111-4222-8333-444444444444';
  const cidB = 'bbbbbbbb-1111-4222-8333-444444444444';
  const uA1 = multiTracker.startUpload({ contentLength: 1_000_000, headers: { 'content-encoding': 'gzip' } });
  tNow += 500;
  uA1.onUpstreamResponseHeaders(200);
  uA1.onFirstResponseChunk();
  const runA = [
    {
      cascadeId: cidA,
      isCurrentSelected: true,
      isMainRunning: true,
      lastModifiedMs: tNow,
      mainActivity: toolAct,
      subagents: [],
    },
  ];
  applyActiveUploadsToRunningViews(runA, multiTracker.getHistory(), null);
  assert.equal(runA[0].latestUpload.totalBytes, 1_000_000, 'Turn 1 unbound upload binds to running task A');

  // Turn 2 on task A completes quickly (unbound, strictly newer) -> must replace Turn 1's stale 1MB value!
  tNow += 4000;
  const uA2 = multiTracker.startUpload({ contentLength: 3_200_000, headers: { 'content-encoding': 'gzip' } });
  tNow += 600;
  uA2.onUpstreamResponseHeaders(200);
  uA2.onFirstResponseChunk();
  runA[0].lastModifiedMs = tNow;
  applyActiveUploadsToRunningViews(runA, multiTracker.getHistory(), null);
  assert.equal(runA[0].latestUpload.totalBytes, 3_200_000, 'Turn 2 newer unbound upload refreshes running task A instead of freezing on Turn 1');

  // Two parallel running tasks with two fresh unbound completed uploads both receive their badges in one pass
  tNow += 3000;
  const uPar1 = multiTracker.startUpload({ contentLength: 1_500_000, headers: { 'content-encoding': 'gzip' } });
  tNow += 200;
  uPar1.onUpstreamResponseHeaders(200);
  uPar1.onFirstResponseChunk();
  tNow += 400;
  const uPar2 = multiTracker.startUpload({ contentLength: 2_800_000, headers: { 'content-encoding': 'gzip' } });
  tNow += 200;
  uPar2.onUpstreamResponseHeaders(200);
  uPar2.onFirstResponseChunk();
  const runPair = [
    {
      cascadeId: cidA,
      isCurrentSelected: true,
      isMainRunning: true,
      lastModifiedMs: tNow - 600,
      mainActivity: toolAct,
      subagents: [],
    },
    {
      cascadeId: cidB,
      isCurrentSelected: false,
      isMainRunning: true,
      lastModifiedMs: tNow,
      mainActivity: toolAct,
      subagents: [],
    },
  ];
  applyActiveUploadsToRunningViews(runPair, multiTracker.getHistory(), null);
  assert.equal(runPair[0].latestUpload.totalBytes, 1_500_000, 'first parallel task refreshed with its matching upload');
  assert.equal(runPair[1].latestUpload.totalBytes, 2_800_000, 'second parallel task bound in the same poll pass');

  // Unbound upload consumed by a running task must not leak onto an unrelated idle activeConversation,
  // and a stale running task without upload history must not steal a closer active task's Turn 3 upload
  tNow += 3000;
  const cidIdle = 'cccccccc-1111-4222-8333-444444444444';
  const cidStale = 'dddddddd-1111-4222-8333-444444444444';
  const uA3 = multiTracker.startUpload({ contentLength: 4_100_000, headers: { 'content-encoding': 'gzip' } });
  tNow += 300;
  uA3.onUpstreamResponseHeaders(200);
  uA3.onFirstResponseChunk();
  const runWithStale = [
    {
      cascadeId: cidA,
      isCurrentSelected: false,
      isMainRunning: true,
      lastModifiedMs: tNow,
      mainActivity: toolAct,
      subagents: [],
    },
    {
      cascadeId: cidStale,
      isCurrentSelected: false,
      isMainRunning: true,
      lastModifiedMs: tNow - 45_000,
      mainActivity: toolAct,
      subagents: [],
    },
  ];
  const idleActive = deepFreeze({
    cascadeId: cidIdle,
    isRunning: false,
    lastModifiedMs: tNow - 5000,
    recentSteps: [],
    agents: [],
  });
  const idleAfter = applyActiveUploadsToRunningViews(runWithStale, multiTracker.getHistory(), idleActive);
  assert.equal(runWithStale[0].latestUpload.totalBytes, 4_100_000, 'closer active task gets Turn 3 upload instead of stale task stealing it');
  assert.equal(runWithStale[1].latestUpload, undefined, 'stale background task does not steal closer active task upload');
  assert.equal(idleAfter.latestUpload, undefined, 'consumed unbound upload does not leak to unrelated idle activeConversation');
  multiTracker.clear();

  // 6. Gzip head sniffer extracts cascade_id & model, filters hidden safety monitor, ignores non-streaming generateContent, and self-heals SetCloudCodeURL drift
  const zlibMod = await import('node:zlib');
  const { shouldReassertCloudCodeProxyLease } = await import('../backend/bridge/cloudcode-rewrites.mjs');
  const { createCloudCodeProxyController } = await import('../backend/bridge/cloudcode-proxy.mjs');
  let gzNow = 1_700_000_500_000;
  const gzTracker = createCloudCodeUploadTracker({
    sampleIntervalMs: 0,
    maxRecent: 10,
    nowFn: () => gzNow,
  });
  const cidGz = 'eeeeeeee-1111-4222-8333-444444444444';
  const gzMainBuf = zlibMod.gzipSync(
    Buffer.from(
      JSON.stringify({
        model: 'models/gemini-4-neon',
        request: {
          session_id: cidGz,
          contents: [{ role: 'user', parts: [{ text: 'hello '.repeat(500) }] }],
        },
      }),
      'utf8'
    )
  );
  const hGzMain = gzTracker.startUpload({
    endpointName: 'streamGenerateContent',
    contentLength: String(gzMainBuf.length),
    headers: { 'content-encoding': 'gzip' },
    zlib: zlibMod,
  });
  hGzMain.onInboundChunk(gzMainBuf);
  hGzMain.onInboundEnd();
  gzNow += 120;
  hGzMain.onUpstreamFinish();
  gzNow += 5000; // 5s model TTFT must NOT pollute upload duration!
  hGzMain.onUpstreamResponseHeaders(200);
  hGzMain.onFirstResponseChunk();
  const gzDone = gzTracker.getRecentCompleted();
  assert.equal(gzDone.length, 1);
  assert.equal(gzDone[0].cascadeId, cidGz, 'gzip head sniff extracts session_id');
  assert.equal(gzDone[0].model, 'gemini-4-neon', 'gzip head sniff extracts model');
  assert.equal(gzDone[0].durationMs, 120, 'upload duration uses upReqFinishedAtMs instead of model TTFT');
  assert.ok(gzDone[0].speedBytesPerSec > 0, 'fast upload computes non-zero avg speed');

  // Hidden safety monitor streamGenerateContent must be excluded from upload history
  const gzAuxBuf = zlibMod.gzipSync(
    Buffer.from(
      JSON.stringify({
        model: 'models/gemini-4-hydrogen-sonar',
        request: {
          contents: [{ role: 'user', parts: [{ text: 'LLM Monitor severe_internal_risks_agy check' }] }],
        },
      }),
      'utf8'
    )
  );
  const hGzAux = gzTracker.startUpload({
    endpointName: 'streamGenerateContent',
    contentLength: String(gzAuxBuf.length),
    headers: { 'content-encoding': 'gzip' },
    zlib: zlibMod,
  });
  hGzAux.onInboundChunk(gzAuxBuf);
  hGzAux.onInboundEnd();
  hGzAux.onUpstreamResponseHeaders(200);
  hGzAux.onFirstResponseChunk();
  assert.equal(gzTracker.getRecentCompleted().length, 1, 'hidden safety monitor upload is not archived');
  gzTracker.clear();

  // Proxy ignores non-streaming /v1internal:generateContent micro-helpers (e.g. 684B title/summary calls)
  const upstreamSrv = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"candidates":[]}');
  });
  await new Promise((r) => upstreamSrv.listen(0, '127.0.0.1', r));
  const upPort = upstreamSrv.address().port;
  const rpcLog = [];
  const proxyCtrl = createCloudCodeProxyController({
    allowHttpUpstream: true,
    allowTestEndpoint: true,
    detectUpstreamFn: () => `http://127.0.0.1:${upPort}`,
    detectProxyFn: async () => '',
    getEndpointFn: () => ({ baseUrl: 'http://127.0.0.1:9999', addr: '127.0.0.1:9999', csrfToken: 'tok' }),
    callRpcFn: async (method, payload) => {
      rpcLog.push({ method, payload });
      return {};
    },
    stateFilePath: '',
  });
  try {
    const stP = await proxyCtrl.reconcile({ enabled: true, trackUploadProgress: true });
    assert.equal(stP.active, true);
    const rAux = await fetch(`${stP.localUrl}/v1internal:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-2.5-flash-lite', prompt: 'short title' }),
    });
    assert.equal(rAux.status, 200);
    await rAux.text();
    assert.equal(
      proxyCtrl.getUploadHistory().recent.length,
      0,
      'non-streaming /v1internal:generateContent helper must not pollute upload history'
    );
    const rStream = await fetch(`${stP.localUrl}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-4-neon', contents: [{ text: 'real turn'.repeat(100) }] }),
    });
    assert.equal(rStream.status, 200);
    await rStream.text();
    assert.equal(
      proxyCtrl.getUploadHistory().recent.length,
      1,
      '/v1internal:streamGenerateContent turn is recorded cleanly'
    );
  } finally {
    await proxyCtrl.stop();
    await new Promise((r) => upstreamSrv.close(r));
  }

  // Self-healing SetCloudCodeURL lease detection
  const leaseNow = 1_700_001_000_000;
  assert.equal(
    shouldReassertCloudCodeProxyLease({
      lsSwitched: true,
      hasServer: true,
      lastSetUrlAtMs: leaseNow - 60_000,
      lastProxyTrafficAtMs: leaseNow - 30_000,
      lastProxyGenerateAtMs: leaseNow - 30_000,
      runningConversations: [{ isMainRunning: true, lastModifiedMs: leaseNow - 5_000 }],
      nowMs: leaseNow,
    }),
    true,
    'reasserts SetCloudCodeURL when running steps advance without hitting local proxy'
  );
  assert.equal(
    shouldReassertCloudCodeProxyLease({
      lsSwitched: true,
      hasServer: true,
      lastSetUrlAtMs: leaseNow - 60_000,
      lastProxyTrafficAtMs: leaseNow - 2_000,
      lastProxyGenerateAtMs: leaseNow - 4_000,
      runningConversations: [{ isMainRunning: true, lastModifiedMs: leaseNow - 5_000 }],
      nowMs: leaseNow,
    }),
    false,
    'stays quiet when streamGenerateContent traffic is actively hitting proxy'
  );
  assert.equal(
    shouldReassertCloudCodeProxyLease({
      lsSwitched: true,
      hasServer: true,
      lastSetUrlAtMs: leaseNow - 200_000,
      lastProxyTrafficAtMs: leaseNow - 90_000,
      lastProxyGenerateAtMs: leaseNow - 200_000,
      runningConversations: [],
      nowMs: leaseNow,
    }),
    true,
    'reasserts SetCloudCodeURL after prolonged traffic silence past LS 3-min window'
  );
});

test('Upload attribution hardening: flagship safety-keyword non-drop, forward step span, parallel rescue, disk persistence, fast-scope overlay & speed reconcile', async () => {
  const zlibMod = await import('node:zlib');
  const { isAuxiliarySafetyMonitorUpload } = await import('../backend/bridge/cloudcode-upload-tracker.mjs');
  const { isEquivalentTelemetry } = await import('../src/store/telemetryReconcile.js');

  // 1. Flagship model & body-only mentions of safety monitor keywords must NEVER be dropped as auxiliary
  assert.equal(
    isAuxiliarySafetyMonitorUpload({
      model: 'gemini-4-neon',
      headText: '{"model":"gemini-4-neon","request":{"contents":[{"parts":[{"text":"severe_internal_risks_agy sir_flash_lite LLM Monitor agy_tool_safety"}]}]}}',
      bytes: 180_000,
    }),
    false,
    'flagship gemini-4-neon discussing safety monitor terms is never dropped'
  );
  assert.equal(
    isAuxiliarySafetyMonitorUpload({
      model: '',
      headText: '{"request":{"contents":[{"parts":[{"text":"severe_internal_risks_agy sir_flash_lite LLM Monitor"}]}]}}',
      bytes: 12_000,
    }),
    false,
    'unknown model with safety keywords only inside contents is not dropped'
  );
  assert.equal(
    isAuxiliarySafetyMonitorUpload({
      model: 'gemini-2.5-flash-lite',
      headText: '{"model":"gemini-2.5-flash-lite","request":{"contents":[{"parts":[{"text":"checking sir_flash_lite logs"}]}]}}',
      bytes: 18_000,
    }),
    false,
    'user flash-lite subagent mentioning sir_flash_lite in contents is not dropped'
  );
  assert.equal(
    isAuxiliarySafetyMonitorUpload({
      model: 'gemini-4-hydrogen-sonar',
      headText: '{"model":"models/gemini-4-hydrogen-sonar","request":{"contents":[]}}',
      bytes: 90_000,
    }),
    true,
    'heavy sonar safety monitor is filtered out'
  );
  assert.equal(
    isAuxiliarySafetyMonitorUpload({
      model: 'gemini-2.5-flash-lite',
      headText: '{"model":"gemini-2.5-flash-lite","request":{"systemInstruction":{"parts":[{"text":"LLM Monitor severe_internal_risks_agy"}]},"contents":[]}}',
      bytes: 14_000,
    }),
    true,
    'flash-lite safety monitor with safety systemInstruction is filtered out'
  );

  // Real gzipped streamGenerateContent from flagship model containing safety keywords in contents archives cleanly
  let now = 1_700_010_000_000;
  const cidFlag = '4fc427c3-0fee-47dd-ac52-e0cd74fd1051';
  const cidPeer = 'c415b274-fe2d-4e14-8c32-8f34030db37f';
  const tracker = createCloudCodeUploadTracker({ sampleIntervalMs: 0, maxRecent: 20, nowFn: () => now });
  const flagshipGz = zlibMod.gzipSync(
    Buffer.from(
      JSON.stringify({
        model: 'models/gemini-4-neon',
        request: {
          contents: [
            {
              role: 'user',
              parts: [{ text: 'Bug report: severe_internal_risks_agy sir_flash_lite LLM Monitor agy_tool_safety '.repeat(60) }],
            },
          ],
        },
      }),
      'utf8'
    )
  );
  const hFlag = tracker.startUpload({
    endpointName: 'streamGenerateContent',
    contentLength: String(flagshipGz.length),
    headers: { 'content-encoding': 'gzip' },
    zlib: zlibMod,
  });
  hFlag.onInboundChunk(flagshipGz);
  hFlag.onInboundEnd();
  now += 220;
  hFlag.onUpstreamFinish();
  now += 32_000;
  hFlag.onUpstreamResponseHeaders(200);
  hFlag.onFirstResponseChunk();
  assert.equal(tracker.getRecentCompleted().length, 1, 'flagship gzipped upload with safety keywords in contents is retained');
  assert.equal(tracker.getRecentCompleted()[0].totalBytes, flagshipGz.length);

  // 2. Forward step span [createdAtMs, createdAtMs + durMs] correlates consecutive 30-50s TTFT steps & retried steps (>20s after createdAtMs)
  const baseTs = 1_700_020_000_000;
  let seqNow = baseTs;
  const spanTracker = createCloudCodeUploadTracker({ sampleIntervalMs: 0, maxRecent: 20, nowFn: () => seqNow });
  const recordOne = (startAtMs, bytes, cidHeader = '') => {
    seqNow = startAtMs;
    const h = spanTracker.startUpload({
      contentLength: bytes,
      headers: {
        'content-encoding': 'gzip',
        ...(cidHeader ? { 'x-cascade-id': cidHeader } : {}),
      },
    });
    seqNow += 300;
    h.onUpstreamFinish();
    h.onUpstreamResponseHeaders(200);
    h.onFirstResponseChunk();
    return h.id;
  };
  recordOne(baseTs + 300, 1_111_000, cidFlag); // Step 1 start
  recordOne(baseTs + 45_200, 2_222_000, cidFlag); // Step 2 start
  recordOne(baseTs + 112_000, 3_333_000, cidFlag); // Step 3 retry 27s after createdAtMs (inside 65s forward span!)

  const s3 = { stepIndex: 27458, createdAtMs: baseTs + 85_000, totalDurationSec: 65.0, modelUpstream: 'gemini-4-neon', agentCascadeId: cidFlag };
  const s2 = { stepIndex: 27456, createdAtMs: baseTs + 45_000, totalDurationSec: 35.0, modelUpstream: 'gemini-4-neon', agentCascadeId: cidFlag };
  const s1 = { stepIndex: 27452, createdAtMs: baseTs, totalDurationSec: 42.3, modelUpstream: 'gemini-4-neon', agentCascadeId: cidFlag };
  const activeForward = {
    cascadeId: cidFlag,
    isRunning: true,
    recentSteps: [s3, s2, s1],
    agents: [{ agentId: 'main', cascadeId: cidFlag, isMain: true, recentSteps: [s3, s2, s1] }],
    aggregated: { agentId: 'all', isMain: false, recentSteps: [s3, s2, s1] },
  };
  const overlaidForward = applyActiveUploadsToRunningViews([], spanTracker.getHistory(), activeForward);
  assert.equal(overlaidForward.recentSteps[2].uploadBytes, 1_111_000, 'Step 1 gets upload 1 without backward stealing');
  assert.equal(overlaidForward.recentSteps[1].uploadBytes, 2_222_000, 'Step 2 gets upload 2 cleanly');
  assert.equal(overlaidForward.recentSteps[0].uploadBytes, 3_333_000, 'Step 3 retry +27s after createdAtMs matches inside forward span');
  assert.equal(overlaidForward.aggregated.recentSteps[0].uploadBytes, 3_333_000, 'aggregated.recentSteps also receives uploadBytes');

  // 3. Parallel conversation heuristic theft rescue (non-explicit binding reassigned on exact step timestamp match; explicit header binding never stolen)
  const parTs = Date.now() - 10_000;
  let parNow = parTs;
  const parTracker = createCloudCodeUploadTracker({ sampleIntervalMs: 0, maxRecent: 10, nowFn: () => parNow });
  // Unbound upload actually belonging to cidFlag
  parNow = parTs;
  const hStolen = parTracker.startUpload({ contentLength: 4_444_000, headers: { 'content-encoding': 'gzip' } });
  parNow += 200;
  hStolen.onUpstreamFinish();
  hStolen.onUpstreamResponseHeaders(200);
  hStolen.onFirstResponseChunk();
  // Explicitly bound upload belonging to cidPeer
  parNow = parTs + 30_000;
  const hExplicitPeer = parTracker.startUpload({
    contentLength: 5_555_000,
    headers: { 'x-cascade-id': cidPeer },
  });
  parNow += 200;
  hExplicitPeer.onUpstreamFinish();
  hExplicitPeer.onUpstreamResponseHeaders(200);
  hExplicitPeer.onFirstResponseChunk();
  // Simulate wrong heuristic bind to cidPeer during long TTFT
  assert.equal(parTracker.bindCascadeId(hStolen.id, cidPeer), true);
  assert.equal(parTracker.getRecentCompleted()[0].cascadeId, cidPeer);
  assert.equal(parTracker.getRecentCompleted()[0].cascadeIdExplicit, false);

  const stepTrueOwner = { stepIndex: 100, createdAtMs: parTs + 500, totalDurationSec: 20, modelUpstream: 'gemini-4-neon', agentCascadeId: cidFlag };
  const stepNearPeer = { stepIndex: 101, createdAtMs: parTs + 30_200, totalDurationSec: 15, modelUpstream: 'gemini-4-neon', agentCascadeId: cidFlag };
  const rescued = applyActiveUploadsToRunningViews([], parTracker.getHistory(), {
    cascadeId: cidFlag,
    isRunning: false,
    recentSteps: [stepNearPeer, stepTrueOwner],
    agents: [],
  });
  assert.equal(rescued.recentSteps[1].uploadBytes, 4_444_000, 'heuristically misbound upload rescued by exact step timestamp');
  assert.equal(rescued.recentSteps[0].uploadBytes, undefined, 'explicit header-bound upload for peer conversation is never stolen');
  assert.equal(parTracker.getRecentCompleted()[0].cascadeId, cidFlag, 'step-confirmed match rebinds record to true conversation');

  // 4. Disk persistence survives proxy stop() & fresh controller restart (Worker hot reload)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-upload-persist-'));
  const tmpStatePath = path.join(tmpDir, 'cloudcode-proxy-state.json');
  const tmpHistoryPath = path.join(tmpDir, 'cloudcode-upload-history.json');
  const upstreamSrv = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"candidates":[]}');
  });
  await new Promise((r) => upstreamSrv.listen(0, '127.0.0.1', r));
  const upPort = upstreamSrv.address().port;
  const makeCtrl = () =>
    createCloudCodeProxyController({
      allowHttpUpstream: true,
      allowTestEndpoint: true,
      detectUpstreamFn: () => `http://127.0.0.1:${upPort}`,
      detectProxyFn: async () => '',
      getEndpointFn: () => ({ baseUrl: 'http://127.0.0.1:9999', addr: '127.0.0.1:9999', csrfToken: 'tok' }),
      callRpcFn: async () => ({}),
      stateFilePath: tmpStatePath,
    });
  const ctrl1 = makeCtrl();
  let ctrl2 = null;
  try {
    const st1 = await ctrl1.reconcile({ enabled: true, trackUploadProgress: true });
    assert.equal(st1.active, true);
    const bodyStr = JSON.stringify({ model: 'gemini-4-neon', request: { session_id: cidFlag, contents: [{ text: 'persist me '.repeat(120) }] } });
    const r1 = await fetch(`${st1.localUrl}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: bodyStr,
    });
    assert.equal(r1.status, 200);
    await r1.text();
    const recBefore = ctrl1.getUploadHistory().recent;
    assert.equal(recBefore.length, 1);
    await ctrl1.stop();
    assert.equal(fs.existsSync(tmpHistoryPath), true, 'upload history flushed to disk on stop()');

    ctrl2 = makeCtrl();
    const st2 = await ctrl2.reconcile({ enabled: true, trackUploadProgress: true });
    assert.equal(st2.active, true);
    const recAfter = ctrl2.getUploadHistory().recent;
    assert.equal(recAfter.length, 1, 'fresh proxy controller hydrates persisted upload history');
    assert.equal(recAfter[0].totalBytes, recBefore[0].totalBytes);
    assert.equal(recAfter[0].cascadeId, cidFlag);
    assert.equal(recAfter[0].cascadeIdExplicit, true);

    // Second request after restart gets a distinct non-colliding ID
    const r2 = await fetch(`${st2.localUrl}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: bodyStr,
    });
    assert.equal(r2.status, 200);
    await r2.text();
    const recTwo = ctrl2.getUploadHistory().recent;
    assert.equal(recTwo.length, 2);
    assert.notEqual(recTwo[0].id, recTwo[1].id, 'post-restart upload ID never collides with hydrated record');
  } finally {
    await ctrl1.stop().catch(() => {});
    if (ctrl2) await ctrl2.stop().catch(() => {});
    await new Promise((r) => upstreamSrv.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 5. telemetryReconcile detects uploadSpeedBps-only changes on both recentSteps and agents[].recentSteps
  const baseStep = { stepIndex: 1, createdAtMs: 1_700_000_000_000, uploadBytes: 500_000, uploadDurationMs: 250, uploadSpeedBps: 2_000_000 };
  const fasterStep = { ...baseStep, uploadSpeedBps: 2_500_000 };
  assert.equal(
    isEquivalentTelemetry(
      { activeConversation: { cascadeId: cidFlag, recentSteps: [baseStep], agents: [] } },
      { activeConversation: { cascadeId: cidFlag, recentSteps: [fasterStep], agents: [] } }
    ),
    false,
    'recentSteps uploadSpeedBps delta triggers UI reconcile'
  );
  assert.equal(
    isEquivalentTelemetry(
      {
        activeConversation: {
          cascadeId: cidFlag,
          recentSteps: [],
          agents: [{ agentId: 'sub1', cascadeId: cidPeer, isMain: false, recentSteps: [baseStep] }],
        },
      },
      {
        activeConversation: {
          cascadeId: cidFlag,
          recentSteps: [],
          agents: [{ agentId: 'sub1', cascadeId: cidPeer, isMain: false, recentSteps: [fasterStep] }],
        },
      }
    ),
    false,
    'subagent recentSteps uploadSpeedBps delta triggers UI reconcile'
  );

  // 6. Fast scope=conversation switch (tryBuildFastConversationPayload) preserves upload attribution
  const fastNow = Date.parse('2026-12-27T16:00:00Z');
  const fastStepMs = fastNow - 12_000;
  const hFast = backendHarness({
    clock: () => fastNow,
    trajectories: {
      [cidFlag]: {
        trajectory: {
          steps: [
            {
              type: 'CORTEX_STEP_TYPE_USER_INPUT',
              status: 'CORTEX_STEP_STATUS_DONE',
              userInput: { userResponse: 'Check fast scope upload overlay' },
              metadata: { createdAt: new Date(fastStepMs - 1000).toISOString() },
            },
            {
              type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              status: 'CORTEX_STEP_STATUS_DONE',
              plannerResponse: { response: 'Done.' },
              metadata: {
                createdAt: new Date(fastStepMs).toISOString(),
                completedAt: new Date(fastStepMs + 6000).toISOString(),
                generatorModel: 'MODEL_PLACEHOLDER_M430',
                modelUsage: {
                  model: 'MODEL_PLACEHOLDER_M430',
                  apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
                  inputTokens: '12000',
                  outputTokens: '150',
                  cacheReadTokens: '10000',
                  responseModel: 'gemini-4-neon',
                },
              },
            },
          ],
        },
      },
    },
    summaries: {
      [cidFlag]: {
        summary: 'Fast Scope Upload Overlay Session',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 2,
        createdTime: new Date(fastStepMs - 1000).toISOString(),
        lastModifiedTime: new Date(fastStepMs + 6000).toISOString(),
      },
    },
  });
  hFast.executeSettingsAction({
    developerModeEnabled: true,
    riskyFeaturesEnabled: true,
    trackUploadProgress: true,
  });
  await hFast.buildTelemetryPayloadInternal(cidFlag, false, { range: '24h' });
  const fastConvRes = hFast.tryBuildFastConversationPayload(cidFlag, {
    range: '24h',
    getUploadHistoryFn: () => ({
      active: [],
      recent: [
        {
          id: 'up_fast_1',
          endpoint: 'streamGenerateContent',
          phase: 'done',
          uploadedBytes: 987_654,
          totalBytes: 987_654,
          percent: 100,
          speedBytesPerSec: 2_351_557,
          durationMs: 420,
          startedAtMs: fastStepMs + 200,
          uploadDoneAtMs: fastStepMs + 620,
          completedAtMs: fastStepMs + 2200,
          model: 'gemini-4-neon',
          cascadeId: cidFlag,
          cascadeIdExplicit: true,
        },
      ],
      bindCascadeId: null,
    }),
  });
  assert.equal(fastConvRes?.scope, 'conversation', 'fast scope=conversation hits cached snapshot');
  assert.equal(
    fastConvRes.activeConversation?.recentSteps?.[0]?.uploadBytes,
    987_654,
    'fast scope=conversation preserves step uploadBytes'
  );
  assert.equal(
    fastConvRes.activeConversation?.recentSteps?.[0]?.uploadSpeedBps,
    2_351_557,
    'fast scope=conversation preserves step uploadSpeedBps'
  );
  assert.equal(
    fastConvRes.activeConversation?.latestUpload?.totalBytes,
    987_654,
    'fast scope=conversation preserves latestUpload'
  );
});
