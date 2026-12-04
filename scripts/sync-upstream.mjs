#!/usr/bin/env node
/**
 * @fileoverview Unified upstream sync & verification script for local and CI use.
 *
 * Usage:
 *   node scripts/sync-upstream.mjs [options]
 *
 * Options:
 *   --remote <name>         Upstream git remote name (default: upstream)
 *   --branch <name>         Upstream branch name (default: main)
 *   --push                  Push origin main after verified merge commit
 *   --sync-plugin           Fast-forward ~/.gemini/config/plugins/usage-monitor if clean
 *   --keep-conflicts        Keep merge state on conflict/check failure for manual resolution
 *   --dry-run               Fetch upstream and show pending commits without merging
 *   --report-file <path>    Write structured JSON report for CI/local inspection
 *
 * Exit codes:
 *   0  Success (up_to_date, dry_run, or merged)
 *   1  Precondition or unexpected error (dirty worktree, push failure, etc.)
 *   2  Git merge conflicts in non-generated files
 *   3  Build or verification gate failed after merge
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const DEFAULT_UPSTREAM_URL = 'https://github.com/yuhuan-dev/antigravity-usage-monitor.git';
const GENERATED_BUNDLE_FILES = new Set([
  'sidecars/panel/app.js',
  'sidecars/panel/styles.css',
  'sidecars/panel/index.html',
]);

function parseArgs(argv) {
  const opts = {
    remote: 'upstream',
    branch: 'main',
    push: false,
    syncPlugin: false,
    keepConflicts: false,
    dryRun: false,
    reportFile: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--remote' && argv[i + 1]) {
      opts.remote = argv[++i];
    } else if (arg === '--branch' && argv[i + 1]) {
      opts.branch = argv[++i];
    } else if (arg === '--push') {
      opts.push = true;
    } else if (arg === '--sync-plugin') {
      opts.syncPlugin = true;
    } else if (arg === '--keep-conflicts') {
      opts.keepConflicts = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--report-file' && argv[i + 1]) {
      opts.reportFile = argv[++i];
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: node scripts/sync-upstream.mjs [options]',
          '  --remote <name>       Upstream remote (default: upstream)',
          '  --branch <name>       Upstream branch (default: main)',
          '  --push                Push origin main after verified merge',
          '  --sync-plugin         Fast-forward ~/.gemini/config/plugins/usage-monitor if clean',
          '  --keep-conflicts      Do not abort merge on conflict or check failure',
          '  --dry-run             Fetch and print pending upstream commits without merging',
          '  --report-file <path>  Write JSON summary report',
        ].join('\n')
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function runCmd(cmd, args, { cwd = REPO_ROOT, env = process.env, allowFail = false, inherit = false } = {}) {
  const res = spawnSync(cmd, args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: inherit ? 'inherit' : 'pipe',
    maxBuffer: 20 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  if (!allowFail && res.status !== 0) {
    const out = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
    const err = new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}${out ? `\n${out}` : ''}`);
    err.status = res.status;
    err.output = out;
    throw err;
  }
  return res;
}

function git(args, opts = {}) {
  return runCmd('git', args, opts);
}

function gitIdentityArgs() {
  if (process.env.CI === 'true') return [];
  return ['-c', 'user.name=amasun', '-c', 'user.email=amasun@163.com'];
}

function tailLines(text, maxLines = 60) {
  const lines = String(text || '').trim().split('\n');
  if (lines.length <= maxLines) return lines.join('\n');
  return lines.slice(-maxLines).join('\n');
}

function readPluginVersion() {
  try {
    const raw = readFileSync(join(REPO_ROOT, 'plugin.json'), 'utf8');
    return String(JSON.parse(raw)?.version || '').trim() || 'unknown';
  } catch {
    return 'unknown';
  }
}

function writeReport(reportFile, report) {
  if (!reportFile) return;
  const abs = resolve(process.cwd(), reportFile);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, JSON.stringify(report, null, 2) + '\n', 'utf8');
}

function ensureUpstreamRemote(remote) {
  const res = git(['remote', 'get-url', remote], { allowFail: true });
  if (res.status !== 0) {
    console.log(`Adding remote '${remote}' -> ${DEFAULT_UPSTREAM_URL}`);
    git(['remote', 'add', remote, DEFAULT_UPSTREAM_URL]);
  }
}

function abortMergeIfActive() {
  const mergeHead = git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { allowFail: true });
  if (mergeHead.status === 0) {
    git(['merge', '--abort'], { allowFail: true });
  }
}

function syncLocalPluginDir() {
  const pluginDir = join(homedir(), '.gemini', 'config', 'plugins', 'usage-monitor');
  if (!existsSync(join(pluginDir, '.git'))) {
    return { synced: false, reason: 'not_installed_git_dir' };
  }
  const status = git(['-C', pluginDir, 'status', '--porcelain']);
  if (status.stdout.trim()) {
    console.warn(`Skipping local plugin sync: ${pluginDir} has uncommitted changes.`);
    return { synced: false, reason: 'dirty_plugin_dir' };
  }
  git(['-C', pluginDir, 'pull', '--ff-only', 'origin', 'main'], { inherit: true });
  return { synced: true, path: pluginDir };
}

function buildMarkdownSummary(report) {
  if (report.status === 'up_to_date') {
    return [
      '### Upstream Sync: Already Up to Date',
      `- Upstream \`${report.remote}/${report.branch}\`: \`${report.upstreamSha}\``,
      `- Plugin version: \`${report.pluginVersion}\``,
    ].join('\n');
  }
  if (report.status === 'dry_run') {
    return [
      '### Upstream Sync: Dry Run',
      `- Pending upstream \`${report.remote}/${report.branch}\`: \`${report.upstreamSha}\` (${report.commits.length} commits)`,
      ...report.commits.slice(0, 20).map((c) => `  - ${c}`),
    ].join('\n');
  }
  if (report.status === 'merged') {
    return [
      '### Upstream Sync Succeeded',
      `- Merged \`${report.remote}/${report.branch}\` at \`${report.upstreamSha}\` (${report.commits.length} commits)`,
      `- Plugin version: \`${report.pluginVersion}\``,
      `- Pushed: \`${report.pushed ? 'yes' : 'no'}\``,
    ].join('\n');
  }
  if (report.status === 'conflict') {
    return [
      '### Upstream Sync Aborted: Merge Conflicts Detected',
      `- Upstream \`${report.remote}/${report.branch}\`: \`${report.upstreamSha}\``,
      '- Conflicting non-bundle files:',
      '```',
      ...report.conflicts,
      '```',
      '- To resolve locally:',
      '```bash',
      'node scripts/sync-upstream.mjs --keep-conflicts',
      '# resolve conflicts, then:',
      'npm --prefix sidecars/panel run build && npm --prefix sidecars/panel run check:frontend',
      'git -c user.name="amasun" -c user.email="amasun@163.com" commit --no-edit',
      '```',
    ].join('\n');
  }
  if (report.status === 'check_failed') {
    return [
      '### Upstream Sync Aborted: Verification Failed',
      `- Upstream \`${report.remote}/${report.branch}\`: \`${report.upstreamSha}\``,
      `- Failed step: \`${report.failedStep}\``,
      '```',
      report.errorTail || '(no output)',
      '```',
      '- To debug locally:',
      '```bash',
      'node scripts/sync-upstream.mjs --keep-conflicts',
      '```',
    ].join('\n');
  }
  return `### Upstream Sync Error\n- ${report.error || 'Unknown error'}`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const report = {
    status: 'error',
    remote: opts.remote,
    branch: opts.branch,
    upstreamSha: '',
    pluginVersion: readPluginVersion(),
    commits: [],
    conflicts: [],
    failedStep: '',
    errorTail: '',
    pushed: false,
    pluginSynced: false,
    markdownSummary: '',
  };

  const finish = (code) => {
    report.markdownSummary = buildMarkdownSummary(report);
    writeReport(opts.reportFile, report);
    process.exit(code);
  };

  try {
    const dirty = git(['status', '--porcelain']).stdout.trim();
    if (dirty) {
      throw new Error(`Working tree is not clean:\n${dirty}`);
    }

    ensureUpstreamRemote(opts.remote);
    console.log(`Fetching ${opts.remote}/${opts.branch} --tags...`);
    git(['fetch', opts.remote, opts.branch, '--tags']);

    const targetRef = `${opts.remote}/${opts.branch}`;
    const upstreamSha = git(['rev-parse', '--short', targetRef]).stdout.trim();
    report.upstreamSha = upstreamSha;

    const isAncestor = git(['merge-base', '--is-ancestor', targetRef, 'HEAD'], { allowFail: true });
    if (isAncestor.status === 0) {
      console.log(`Already up to date with ${targetRef} (${upstreamSha}).`);
      report.status = 'up_to_date';
      finish(0);
    }

    const logOut = git(['log', '--oneline', `HEAD..${targetRef}`]).stdout.trim();
    report.commits = logOut ? logOut.split('\n') : [];
    console.log(`Found ${report.commits.length} pending upstream commit(s) at ${upstreamSha}.`);

    if (opts.dryRun) {
      for (const line of report.commits) console.log(`  ${line}`);
      report.status = 'dry_run';
      finish(0);
    }

    console.log(`Merging ${targetRef} (--no-commit --no-ff)...`);
    git(['merge', '--no-commit', '--no-ff', targetRef], { allowFail: true });

    const unmergedOut = git(['diff', '--name-only', '--diff-filter=U']).stdout.trim();
    const unmergedFiles = unmergedOut ? unmergedOut.split('\n').filter(Boolean) : [];
    const nonBundleConflicts = unmergedFiles.filter((file) => !GENERATED_BUNDLE_FILES.has(file));

    if (nonBundleConflicts.length > 0) {
      report.status = 'conflict';
      report.conflicts = nonBundleConflicts;
      console.error('Merge conflicts in non-generated files:');
      for (const file of nonBundleConflicts) console.error(`  - ${file}`);
      if (!opts.keepConflicts) {
        abortMergeIfActive();
        console.error('Merge aborted. Re-run with --keep-conflicts to resolve manually.');
      }
      finish(2);
    }

    if (unmergedFiles.includes('sidecars/panel/index.html')) {
      git(['checkout', '--theirs', 'sidecars/panel/index.html']);
    }
    for (const gen of ['sidecars/panel/app.js', 'sidecars/panel/styles.css']) {
      if (unmergedFiles.includes(gen)) {
        git(['checkout', '--ours', gen]);
      }
    }

    const tempGeminiDir = mkdtempSync(join(tmpdir(), 'ag-um-sync-'));
    const checkEnv = {
      ...process.env,
      LANG: 'zh_CN.UTF-8',
      ANTIGRAVITY_GEMINI_DIR: tempGeminiDir,
    };

    try {
      const gates = [
        { name: 'build', cmd: 'npm', args: ['--prefix', 'sidecars/panel', 'run', 'build'], stage: true },
        { name: 'check:frontend', cmd: 'npm', args: ['--prefix', 'sidecars/panel', 'run', 'check:frontend'] },
        { name: 'check:bundle', cmd: 'npm', args: ['--prefix', 'sidecars/panel', 'run', 'check:bundle'] },
        { name: 'host-i18n', cmd: 'node', args: ['host-i18n/scripts/build-packs.mjs', '--check'] },
        {
          name: 'panel-tests',
          cmd: 'node',
          args: ['--test', '--test-concurrency=1', ...['sidecars/panel/test/*.test.mjs']],
          shell: true,
        },
      ];

      for (const gate of gates) {
        console.log(`Running gate: ${gate.name}...`);
        const res = gate.shell
          ? spawnSync(`${gate.cmd} ${gate.args.join(' ')}`, {
              cwd: REPO_ROOT,
              env: checkEnv,
              encoding: 'utf8',
              shell: true,
              maxBuffer: 20 * 1024 * 1024,
            })
          : runCmd(gate.cmd, gate.args, { cwd: REPO_ROOT, env: checkEnv, allowFail: true });

        if (res.status !== 0) {
          const combined = [res.stdout, res.stderr].filter(Boolean).join('\n');
          report.status = 'check_failed';
          report.failedStep = gate.name;
          report.errorTail = tailLines(combined, 60);
          console.error(`Gate '${gate.name}' failed:\n${report.errorTail}`);
          if (!opts.keepConflicts) {
            abortMergeIfActive();
            console.error('Merge aborted. Re-run with --keep-conflicts to debug.');
          }
          finish(3);
        }

        if (gate.stage) {
          git(['add', 'sidecars/panel/app.js', 'sidecars/panel/styles.css', 'sidecars/panel/index.html']);
        }
      }
    } finally {
      try {
        rmSync(tempGeminiDir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup errors
      }
    }

    report.pluginVersion = readPluginVersion();
    const commitMsg = `chore(sync): merge upstream v${report.pluginVersion} (${upstreamSha})`;
    git([...gitIdentityArgs(), 'commit', '-m', commitMsg], { inherit: true });

    if (opts.push) {
      console.log('Pushing to origin main...');
      git(['push', 'origin', 'main'], { inherit: true });
      report.pushed = true;
    }

    if (opts.syncPlugin) {
      const pluginRes = syncLocalPluginDir();
      report.pluginSynced = Boolean(pluginRes.synced);
    }

    report.status = 'merged';
    console.log(`Sync succeeded: ${commitMsg}`);
    finish(0);
  } catch (err) {
    report.status = 'error';
    report.error = String(err?.message || err);
    console.error(report.error);
    if (!opts.keepConflicts) {
      abortMergeIfActive();
    }
    finish(1);
  }
}

main();
