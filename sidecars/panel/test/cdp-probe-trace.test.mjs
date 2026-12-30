import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDevToolsPortProber,
  isCdpTraceEnvEnabled,
} from '../backend/host/devtools-port-probe.mjs';

function makeFsOps(filesMap) {
  return {
    existsSync: (p) => filesMap.has(p),
    statSync: (p) => {
      const item = filesMap.get(p);
      return { mtimeMs: item.mtimeMs, size: item.text.length };
    },
    readFileSync: (p) => filesMap.get(p).text,
  };
}

test('isCdpTraceEnvEnabled is opt-in and silent by default', () => {
  assert.equal(isCdpTraceEnvEnabled(undefined), false);
  assert.equal(isCdpTraceEnvEnabled(''), false);
  assert.equal(isCdpTraceEnvEnabled('0'), false);
  assert.equal(isCdpTraceEnvEnabled('false'), false);
  assert.equal(isCdpTraceEnvEnabled('1'), true);
  assert.equal(isCdpTraceEnvEnabled('true'), true);
  assert.equal(isCdpTraceEnvEnabled('YES'), true);
  assert.equal(isCdpTraceEnvEnabled('on'), true);
});

test('createDevToolsPortProber emits zero trace lines when disabled by default', async () => {
  const prevEnv = process.env.USAGE_MONITOR_CDP_TRACE;
  delete process.env.USAGE_MONITOR_CDP_TRACE;
  const lines = [];
  try {
    const filePath = 'C:/Users/secret-user/AppData/Roaming/Antigravity/DevToolsActivePort';
    const files = new Map([
      [filePath, { mtimeMs: 1000, text: '9222\n/devtools/browser/secret-ws-id-1234' }],
    ]);
    const prober = createDevToolsPortProber({
      fsOps: makeFsOps(files),
      traceSink: (line) => lines.push(line),
      fetchVersionFn: async () => ({
        Browser: 'Chrome/130',
        webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/secret-ws-id-1234',
      }),
    });
    const res = await prober.probeActiveDevToolsPorts({ candidateFiles: [filePath] });
    assert.deepEqual(res.livePorts, [9222]);
    assert.equal(lines.length, 0);
  } finally {
    if (prevEnv === undefined) delete process.env.USAGE_MONITOR_CDP_TRACE;
    else process.env.USAGE_MONITOR_CDP_TRACE = prevEnv;
  }
});

test('CDP trace logs structured state transitions, deduplicates steady polls and negative-cache hits, and redacts sensitive paths and ws IDs', async () => {
  let now = 10_000;
  const lines = [];
  const filePath = 'C:/Users/alice-private/AppData/Roaming/Antigravity/DevToolsActivePort';
  const wsPath = '/devtools/browser/super-secret-uuid-987654';
  const files = new Map([[filePath, { mtimeMs: 1000, text: `9222\n${wsPath}` }]]);

  let mode = 'live';
  const prober = createDevToolsPortProber({
    nowFn: () => now,
    refusedNegativeTtlMs: 60_000,
    traceEnabled: true,
    traceSink: (line) => lines.push(line),
    fsOps: makeFsOps(files),
    fetchVersionFn: async () => {
      if (mode === 'live') {
        return {
          Browser: 'Antigravity/2.40',
          webSocketDebuggerUrl: `ws://127.0.0.1:9222${wsPath}`,
        };
      }
      if (mode === 'timeout') {
        throw new Error('PROBE_TIMEOUT');
      }
      const err = new Error('connect ECONNREFUSED');
      err.code = 'ECONNREFUSED';
      throw err;
    },
  });

  // 1. Initial live probe emits once; repeated steady poll is deduplicated
  await prober.probeActiveDevToolsPorts({ candidateFiles: [filePath] });
  await prober.probeActiveDevToolsPorts({ candidateFiles: [filePath] });
  assert.equal(lines.length, 1);

  // 2. Transient timeout on a verified live port emits port_transient once, then recovers to port_live
  mode = 'timeout';
  await prober.probeActiveDevToolsPorts({ candidateFiles: [filePath] });
  await prober.probeActiveDevToolsPorts({ candidateFiles: [filePath] });
  assert.equal(lines.length, 2);

  mode = 'live';
  await prober.probeActiveDevToolsPorts({ candidateFiles: [filePath] });
  assert.equal(lines.length, 3);

  // 3. Hard failure (ECONNREFUSED) writes negative cache and emits port_stale once; cached hits stay silent
  mode = 'refused';
  await prober.probeActiveDevToolsPorts({ candidateFiles: [filePath] });
  now += 5_000;
  await prober.probeActiveDevToolsPorts({ candidateFiles: [filePath] });
  now += 5_000;
  await prober.probeActiveDevToolsPorts({ candidateFiles: [filePath] });
  assert.equal(lines.length, 4);

  // 4. After TTL expires, logs neg_cache_expired and fresh recovery outcome
  now += 60_000;
  mode = 'live';
  await prober.probeActiveDevToolsPorts({ candidateFiles: [filePath] });
  assert.equal(lines.length, 6);

  const parsed = lines.map((l) => JSON.parse(l));
  assert.deepEqual(
    parsed.map((e) => e.event),
    ['port_live', 'port_transient', 'port_live', 'port_stale', 'neg_cache_expired', 'port_live']
  );
  for (const raw of lines) {
    assert.equal(raw.includes('alice-private'), false, 'must not leak filePath');
    assert.equal(raw.includes('super-secret-uuid'), false, 'must not leak browserWsPath');
    assert.equal(raw.includes('DevToolsActivePort'), false, 'must not leak raw path filename');
  }
  assert.equal(parsed[0].tag, 'cdp_probe');
  assert.equal(parsed[0].product, 'desktop');
  assert.equal(parsed[0].port, 9222);
  assert.equal(parsed[0].mode, 'version');
  assert.equal(parsed[3].reason, 'ECONNREFUSED');
  assert.equal(parsed[4].reason, 'ECONNREFUSED');
});

test('CDP trace logs process_scan and port_recovered without leaking ws paths and honors USAGE_MONITOR_CDP_TRACE env', async () => {
  const prevEnv = process.env.USAGE_MONITOR_CDP_TRACE;
  process.env.USAGE_MONITOR_CDP_TRACE = '1';
  const lines = [];
  try {
    const filePath = 'C:/Users/bob/AppData/Roaming/Antigravity/DevToolsActivePort';
    const files = new Map([[filePath, { mtimeMs: 1000, text: '9222\n/devtools/browser/stale-id' }]]);
    const prober = createDevToolsPortProber({
      platform: 'win32',
      enableProcessFallback: true,
      traceSink: (line) => lines.push(line),
      fsOps: makeFsOps(files),
      discoverProcessPortsFn: async () => [{ product: 'desktop', port: 9333 }],
      fetchVersionFn: async (port) => {
        if (port === 9333) {
          return {
            Browser: 'Chrome/130',
            'User-Agent': 'Antigravity/2.40',
            webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/browser/recovered-secret-id',
          };
        }
        const err = new Error('connect ECONNREFUSED');
        err.code = 'ECONNREFUSED';
        throw err;
      },
    });
    const res = await prober.probeActiveDevToolsPorts({ candidateFiles: [filePath] });
    assert.deepEqual(res.livePorts, [9333]);
    const events = lines.map((l) => JSON.parse(l));
    assert.deepEqual(
      events.map((e) => e.event),
      ['port_stale', 'port_recovered', 'process_scan']
    );
    assert.deepEqual(events[1], {
      ts: events[1].ts,
      tag: 'cdp_probe',
      event: 'port_recovered',
      product: 'desktop',
      port: 9333,
      via: 'process_scan',
    });
    assert.deepEqual(events[2].recoveredPorts, [9333]);
    assert.equal(lines.some((l) => l.includes('recovered-secret-id') || l.includes('bob')), false);
  } finally {
    if (prevEnv === undefined) delete process.env.USAGE_MONITOR_CDP_TRACE;
    else process.env.USAGE_MONITOR_CDP_TRACE = prevEnv;
  }
});
