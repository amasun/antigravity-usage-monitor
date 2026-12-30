import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { handleCliUsageHookPayload, runCliIntegrationDoctor } from '../cli-usage-hook.mjs';
import { buildCliStatusLineCommand, getCliStatusLineRuntimeStatus } from '../backend/cli/install.mjs';
import {
  buildCliUsageHookCommand,
  CLI_USAGE_HOOK_NAME,
  getCliUsageHookRuntimeStatus,
} from '../backend/cli/usage-hook-config.mjs';

const bothEnabled = { enableCliStatusLine: true, enableCliUsageHook: true };
const bothDisabled = { enableCliStatusLine: false, enableCliUsageHook: false };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'cli doctor '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ANTIGRAVITY_GEMINI_DIR: root, PATH: dirname(process.execPath), API_KEY: 'env-secret' };
  const cliDir = join(root, 'antigravity-cli');
  const settingsPath = join(cliDir, 'settings.json');
  const hooksPath = join(root, 'config', 'hooks.json');
  const panel = join(root, 'config', 'plugins', 'usage-monitor', 'sidecars', 'panel');
  const statusScript = join(panel, 'cli-statusline.mjs');
  const hookScript = join(panel, 'cli-usage-hook.mjs');

  function configure(statusLine, hook, prefix = '') {
    mkdirSync(cliDir, { recursive: true });
    mkdirSync(dirname(hooksPath), { recursive: true });
    writeFileSync(settingsPath, prefix + JSON.stringify({ statusLine, token: 'config-secret' }));
    writeFileSync(hooksPath, prefix + JSON.stringify({
      'other-hook': { PreInvocation: [{ command: 'other-secret' }] },
      [CLI_USAGE_HOOK_NAME]: hook,
    }));
  }

  function installScripts() {
    mkdirSync(panel, { recursive: true });
    const stub = `import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(join(root, 'executed'))}, 'unexpected');`;
    writeFileSync(statusScript, stub);
    writeFileSync(hookScript, stub);
  }

  function snapshot() {
    return readdirSync(root, { recursive: true }).sort().map((name) => {
      const path = join(root, name);
      const stat = statSync(path);
      return [name, stat.mtimeMs, stat.isFile() ? readFileSync(path) : null];
    });
  }

  async function diagnose(settings = bothEnabled) {
    const before = snapshot();
    const report = await runCliIntegrationDoctor({ env, settings });
    assert.deepEqual(snapshot(), before);
    assert.doesNotMatch(JSON.stringify(report), /secret|cli doctor|\.mjs|PreInvocation|file:\/\//);
    return report;
  }

  return { env, cliDir, settingsPath, hooksPath, statusScript, hookScript, configure, installScripts, diagnose };
}

test('doctor reports missing CLI directory and Node without creating configuration', async (t) => {
  const { env, diagnose } = fixture(t);
  env.PATH = '';
  const report = await diagnose({});
  assert.equal(report.ok, false);
  assert.equal(report.cliInstalled, false);
  assert.equal(report.nodeOnPath, false);
  assert.equal(report.statusLine.state, 'missing_cli_dir');
  assert.equal(report.usageHook.state, 'missing_cli_dir');
  assert.equal(report.statusLine.preferenceEnabled, true);
  assert.equal(report.usageHook.preferenceEnabled, false);
  assert.deepEqual(report.issues, ['cli_not_installed', 'node_not_on_path']);
});

test('doctor distinguishes missing files and absent plugin entries from disabled entries', async (t) => {
  const { cliDir, configure, diagnose } = fixture(t);
  mkdirSync(cliDir);
  const missing = await diagnose();
  assert.equal(missing.cliInstalled, true);
  assert.equal(missing.statusLine.state, 'missing');
  assert.equal(missing.usageHook.state, 'missing');
  assert.deepEqual(missing.issues, ['statusline_preference_mismatch', 'usage_hook_preference_mismatch']);
  configure(undefined, undefined);
  const absent = await diagnose(bothDisabled);
  assert.equal(absent.ok, true);
  assert.equal(absent.statusLine.state, 'missing');
  assert.equal(absent.usageHook.state, 'missing');
});

test('doctor reads BOM JSON, Windows autorun and relative hooks without executing scripts or exposing flags', async (t) => {
  const { env, hooksPath, statusScript, hookScript, configure, installScripts, diagnose } = fixture(t);
  installScripts();
  const command = buildCliStatusLineCommand(statusScript, { platform: 'win32', extraFlags: '--slots secret' });
  const relative = buildCliUsageHookCommand(hookScript, { hooksPath, platform: 'win32' });
  assert.match(command, /#autorun/);
  assert.match(relative, /^node plugins\//);
  configure({ command }, { PreInvocation: [{ command: relative }] }, '\uFEFF');
  const managed = { state: 'managed', enabled: true, scriptExists: true, preferenceEnabled: true, mismatch: false };
  assert.deepEqual(await diagnose(), {
    ok: true, cliInstalled: true, nodeOnPath: true, statusLine: managed, usageHook: managed, issues: [],
  });
  assert.deepEqual(getCliStatusLineRuntimeStatus({ env }), {
    installed: true, configured: true, preservedCustom: false, managedFlags: '--slots secret',
  });
  assert.deepEqual(getCliUsageHookRuntimeStatus({ env }), {
    cliInstalled: true, configured: true, preservedCustom: false,
  });
  const mismatch = await diagnose(bothDisabled);
  assert.equal(mismatch.statusLine.mismatch, true);
  assert.equal(mismatch.usageHook.mismatch, true);
  assert.deepEqual(mismatch.issues, ['statusline_preference_mismatch', 'usage_hook_preference_mismatch']);
});

test('doctor resolves quoted and unquoted Windows paths with spaces and a quoted Node executable', async (t) => {
  const { statusScript, hookScript, configure, installScripts, diagnose } = fixture(t);
  installScripts();
  const windowsPath = (path) => path.replace(/\//g, '\\');
  for (const quote of ['"', "'", '']) {
    const command = (path) => `"C:\\Program Files\\nodejs\\node.exe" ${quote}${windowsPath(path)}${quote}`;
    configure({ command: command(statusScript) + ' --preset full' }, {
      PreInvocation: [{ command: command(hookScript) }],
    });
    assert.equal((await diagnose()).ok, true);
  }
});

test('doctor checks configured targets even when a replacement plugin is installed', async (t) => {
  const { statusScript, hookScript, configure, installScripts, diagnose } = fixture(t);
  installScripts();
  configure({ command: `node "${join(dirname(statusScript), 'old', 'cli-statusline.mjs')}"` }, {
    PreInvocation: [
      { command: buildCliUsageHookCommand(hookScript, { platform: 'win32' }) },
      { command: 'node plugins/old/cli-usage-hook.mjs' },
    ],
  });
  const report = await diagnose();
  for (const entry of [report.statusLine, report.usageHook]) {
    assert.equal(entry.state, 'managed_missing_script');
    assert.equal(entry.enabled, true);
    assert.equal(entry.scriptExists, false);
  }
  assert.deepEqual(report.issues, ['statusline_script_missing', 'usage_hook_script_missing']);
});

test('doctor distinguishes explicitly disabled managed entries and preference mismatches', async (t) => {
  const { statusScript, hookScript, configure, installScripts, diagnose } = fixture(t);
  installScripts();
  configure({ enabled: false, command: `node "${statusScript}"` }, {
    enabled: false, PreInvocation: [{ command: `node "${hookScript}"` }],
  });
  const report = await diagnose();
  for (const entry of [report.statusLine, report.usageHook]) {
    assert.deepEqual(entry, {
      state: 'disabled', enabled: false, scriptExists: true, preferenceEnabled: true, mismatch: true,
    });
  }
  assert.deepEqual(report.issues, ['statusline_preference_mismatch', 'usage_hook_preference_mismatch']);
  assert.equal((await diagnose(bothDisabled)).ok, true);
});

test('doctor preserves and redacts custom status lines and mixed-ownership hooks', async (t) => {
  const { configure, diagnose } = fixture(t);
  configure({ command: 'custom-secret --key=secret' }, {
    PreInvocation: [{ command: 'node cli-usage-hook.mjs' }, { command: 'foreign-secret' }],
  });
  const report = await diagnose();
  assert.equal(report.statusLine.state, 'third_party');
  assert.equal(report.usageHook.state, 'third_party');
  assert.equal(report.statusLine.enabled, false);
  assert.equal(report.usageHook.enabled, false);
  assert.equal((await diagnose(bothDisabled)).ok, true);
});

test('doctor reports invalid JSON without printing parser errors or assuming preference mismatches', async (t) => {
  const { configure, settingsPath, hooksPath, diagnose } = fixture(t);
  configure();
  writeFileSync(settingsPath, '{"secret":}');
  writeFileSync(hooksPath, '\uFEFFsecret');
  const report = await diagnose();
  assert.equal(report.statusLine.state, 'invalid_json');
  assert.equal(report.usageHook.state, 'invalid_json');
  assert.deepEqual(report.issues, ['settings_json_invalid', 'hooks_json_invalid']);
});

test('doctor distinguishes unreadable configuration paths from missing files', async (t) => {
  const { settingsPath, hooksPath, diagnose } = fixture(t);
  mkdirSync(settingsPath, { recursive: true });
  mkdirSync(hooksPath, { recursive: true });
  const report = await diagnose();
  assert.equal(report.statusLine.state, 'unreadable');
  assert.equal(report.usageHook.state, 'unreadable');
  assert.deepEqual(report.issues, ['settings_json_unreadable', 'hooks_json_unreadable']);
});

test('ordinary PreInvocation prompts, including mentions of --doctor, still pass through', async () => {
  const payload = { invocationNum: 0, transcriptPath: '/home/dev/.gemini/antigravity-cli/brain/abc/transcript.jsonl' };
  for (const lastUserInput of ['fix the failing test', '--doctor', 'explain --doctor']) {
    assert.deepEqual(await handleCliUsageHookPayload({ ...payload, lastUserInput }), {});
  }
});
