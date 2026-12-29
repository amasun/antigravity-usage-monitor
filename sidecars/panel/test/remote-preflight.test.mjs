import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { inspectRemoteAuthorityPreflight } from '../bridge-daemon.mjs';

test('SSH preflight decodes the workspace path separately from the authority', async () => {
  const expected = {
    ok: true, kind: 'ssh', host: 'build-box', user: 'ops', port: 2222,
    stableHostKey: 'ops@build-box:2222', probeArgsValid: true,
  };
  assert.deepEqual(await inspectRemoteAuthorityPreflight('ssh-remote+ops@build-box:2222'), expected);
  const uri = 'vscode-remote://ssh-remote%2Bops%40build-box%3A2222/home/ops/My%20Repo?view=1#readme';
  assert.deepEqual(await inspectRemoteAuthorityPreflight(uri), { ...expected, workspacePath: '/home/ops/My Repo' });
  assert.deepEqual(await inspectRemoteAuthorityPreflight('vscode-remote://ssh%2Dremote%2Bops@build-box:2222/'), {
    ...expected, workspacePath: '/',
  });
});

test('SSH preflight preserves hex JSON fields and bracketed IPv6 hosts with canonical keys', async () => {
  const hex = Buffer.from(JSON.stringify({ hostName: 'Build-Box', user: 'Ops', port: 22 })).toString('hex');
  assert.deepEqual(await inspectRemoteAuthorityPreflight('ssh-remote+' + hex), {
    ok: true, kind: 'ssh', host: 'Build-Box', user: 'Ops', port: 22,
    stableHostKey: 'ops@build-box', probeArgsValid: true,
  });
  assert.deepEqual(await inspectRemoteAuthorityPreflight('ssh-remote+[::1]:2222'), {
    ok: true, kind: 'ssh', host: '[::1]', user: '', port: 2222,
    stableHostKey: '[::1]:2222', probeArgsValid: true,
  });
});

test('WSL preflight accepts a distro authority and an encoded workspace URI on any platform', async () => {
  const expected = {
    ok: true, kind: 'wsl', distro: 'Ubuntu-24.04', stableHostKey: 'wsl:ubuntu-24.04', probeArgsValid: true,
  };
  assert.deepEqual(await inspectRemoteAuthorityPreflight('wsl+Ubuntu-24.04'), expected);
  assert.deepEqual(await inspectRemoteAuthorityPreflight('vscode-remote://wsl%2BUbuntu-24.04/home/dev'), {
    ...expected, workspacePath: '/home/dev',
  });
});

test('preflight rejects unsupported schemes, malformed authorities, invalid ports and unsafe arguments', async () => {
  for (const input of [
    undefined, ' ', 'vscode-remote://dev-container+box/work', 'ssh://ops@build-box',
    'https://vscode-remote+ssh-002dremote+box.vscode-resource.vscode-cdn.net/app.js',
    'ssh-remote+-flag//vscode-remote+ssh-002dremote+box.vscode-resource.vscode-cdn.net/app.js',
    'ssh-remote+', 'ssh-remote+ops@', 'ssh-remote+host:65536', 'ssh-remote+host:abc',
    'ssh-remote+-oProxyCommand=bad', 'ssh-remote+-ops@host', 'ssh-remote+ops@-flag',
    'vscode-remote://ssh-remote%2Bhost%20-oProxyCommand%3Dbad/work', 'ssh-remote+host;echo',
    'wsl+--exec', 'wsl+Ubuntu%26bad',
  ]) {
    const result = await inspectRemoteAuthorityPreflight(input);
    assert.equal(result.ok, false, String(input));
    assert.ok(result.errorCode && result.error, String(input));
  }
});

async function runPreflightCli(argv) {
  const worker = new Worker(new URL('../bridge-daemon.mjs', import.meta.url), {
    argv, stdin: true, stdout: true, stderr: true,
    env: { ANTIGRAVITY_LS_ADDRESS: 'test.invalid' },
  });
  let stdout = '';
  let stderr = '';
  worker.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  worker.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  try {
    const [code] = await once(worker, 'exit', { signal: AbortSignal.timeout(5000) });
    assert.equal(worker.stdin.writableEnded, false, 'Preflight must exit without waiting for daemon stdin shutdown');
    assert.equal(stderr, '');
    return { code, result: JSON.parse(stdout) };
  } finally {
    await worker.terminate();
  }
}

test('--check-remote dispatches both forms before daemon or standalone startup', async () => {
  for (const [argv, kind] of [
    [['--check-remote', 'ssh-remote+build-box'], 'ssh'],
    [['--check-remote=wsl+Ubuntu-24.04', '--help'], 'wsl'],
  ]) {
    const { code, result } = await runPreflightCli(argv);
    assert.equal(code, 0);
    assert.equal(result.ok, true);
    assert.equal(result.kind, kind);
  }
});

test('--check-remote reports missing and unsafe arguments as JSON and exits with code 1', async () => {
  for (const [argv, errorCode] of [
    [['--check-remote'], 'missing_authority'],
    [['--check-remote='], 'missing_authority'],
    [['--check-remote', 'ssh-remote+-flag'], 'invalid_authority'],
  ]) {
    const { code, result } = await runPreflightCli(argv);
    assert.equal(code, 1);
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, errorCode);
    assert.ok(result.error);
  }
});
