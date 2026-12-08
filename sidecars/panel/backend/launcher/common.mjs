/** @fileoverview 启动器产品、参数、环境与可执行文件/进程探测的共用叶实现。 */

import { existsSync, readFileSync, readdirSync, readlinkSync, statSync } from 'node:fs';
import { basename, dirname, join, win32 as pathWin32 } from 'node:path';
import { homedir } from 'node:os';
import { writeTextFileAtomicSync } from '../core/fs-atomic.mjs';
import { lsRuntimeEndpoint } from '../core/environment.mjs';

export const REMOTE_DEBUG_LAUNCH_FLAG = '--remote-debugging-port=0';
export const REMOTE_DEBUG_ANY_RE = /(?:^|\s)--remote-debugging-port(?:=|\s|$)/i;
const REMOTE_DEBUG_MANAGED_ZERO_RE = /(?:^|\s+)--remote-debugging-port=(?:"0"|'0'|0)(?=\s|$)/gi;

export function normalizeLauncherProduct(rawProduct, fallback = 'desktop') {
  const clean = String(rawProduct || '').trim().toLowerCase();
  if (clean === 'ide' || clean === 'desktop' || clean === 'both') return clean;
  return fallback;
}

/**
 * 解析 Windows PowerShell 5.1 可执行文件绝对路径（防止用户精简系统或异常 `PATH` 丢失裸 `powershell.exe`）。
 *
 * @param {Record<string, string|undefined>} [env=process.env]
 * @param {(p: string) => boolean} [existsFn=existsSync]
 * @returns {string}
 */
export function resolveWindowsPowerShellExecutable(env = process.env, existsFn = existsSync) {
  const sysRoot = String(env?.SystemRoot || env?.WINDIR || 'C:\\Windows').trim();
  if (sysRoot) {
    const candidate = pathWin32.join(
      sysRoot,
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe'
    );
    try {
      if (existsFn(candidate)) return candidate;
    } catch {
      // 忽略文件系统探测异常，回退命令名
    }
  }
  return 'powershell.exe';
}

/**
 * 在命令行参数字符串中幂等补齐或移除托管的 `--remote-debugging-port=0`，保留用户自定义的其它参数或自定义端口。
 *
 * @param {unknown} rawArgs
 * @param {{ enabled?: boolean }} [options]
 * @returns {{ changed: boolean, configured: boolean, alreadyConfigured?: boolean, removed?: boolean, args: string }}
 */
export function ensureRemoteDebugFlagInArgs(rawArgs, { enabled = true } = {}) {
  const current = String(rawArgs ?? '').trim();
  if (enabled) {
    if (REMOTE_DEBUG_ANY_RE.test(current)) {
      return {
        changed: false,
        configured: true,
        alreadyConfigured: true,
        args: current,
      };
    }
    const nextArgs = current
      ? `${current} ${REMOTE_DEBUG_LAUNCH_FLAG}`
      : REMOTE_DEBUG_LAUNCH_FLAG;
    return {
      changed: true,
      configured: true,
      args: nextArgs,
    };
  }

  if (!REMOTE_DEBUG_MANAGED_ZERO_RE.test(current)) {
    REMOTE_DEBUG_MANAGED_ZERO_RE.lastIndex = 0;
    return {
      changed: false,
      configured: REMOTE_DEBUG_ANY_RE.test(current),
      args: current,
    };
  }
  REMOTE_DEBUG_MANAGED_ZERO_RE.lastIndex = 0;
  const stripped = current.replace(REMOTE_DEBUG_MANAGED_ZERO_RE, ' ').replace(/\s{2,}/g, ' ').trim();
  return {
    changed: stripped !== current,
    configured: REMOTE_DEBUG_ANY_RE.test(stripped),
    removed: stripped !== current,
    args: stripped,
  };
}

function isLinuxAntigravityDesktopLeaf(leaf) {
  const lower = String(leaf || '').trim().toLowerCase();
  if (!lower || lower.includes('ide')) return false;
  return /^(?:google[-_])?antigravity(?:$|[-_.\d]|(?:\.appimage$))/i.test(lower);
}

function isLinuxAntigravityIdeLeaf(leaf) {
  const lower = String(leaf || '').trim().toLowerCase();
  if (!lower) return false;
  return /^(?:google[-_])?antigravity[-_.\s]*ide(?:$|[-_.\d]|(?:\.appimage$))/i.test(lower);
}

export function matchesLinuxExeLeafForProduct(leaf, product = 'desktop') {
  const normProd = normalizeLauncherProduct(product, 'desktop');
  if (normProd === 'ide') return isLinuxAntigravityIdeLeaf(leaf);
  if (normProd === 'both') {
    return isLinuxAntigravityDesktopLeaf(leaf) || isLinuxAntigravityIdeLeaf(leaf);
  }
  return isLinuxAntigravityDesktopLeaf(leaf);
}

function stripAppImageMountPathEntries(rawVal, { omitIfEmpty = false } = {}) {
  const str = String(rawVal ?? '');
  if (!str || !str.includes('/.mount_')) {
    return str;
  }
  const parts = str.split(':').filter((entry) => {
    const trimmed = entry.trim();
    return trimmed && !trimmed.startsWith('/tmp/.mount_') && !trimmed.includes('/.mount_');
  });
  if (parts.length === 0 && omitIfEmpty) {
    return null;
  }
  return parts.join(':');
}

/**
 * 清理 Sidecar / MCP 子进程继承的宿主会话私有环境变量，确保重拉后的客户端运行于纯净桌面上下文。
 * 同时剔除 Linux AppImage 挂载期注入的临时变量与 `/tmp/.mount_*` 路径，防止旧挂载卸载后新进程加载失败。
 *
 * @param {Record<string, string|undefined>} [baseEnv=process.env]
 * @returns {Record<string, string>}
 */
export function buildSanitizedDesktopRelaunchEnv(baseEnv = process.env) {
  const clean = {};
  for (const [key, val] of Object.entries(baseEnv || {})) {
    if (val === undefined || val === null) continue;
    if (
      /^(?:ANTIGRAVITY_|CHROME_DEVTOOLS_MCP_|USAGE_MONITOR_|ELECTRON_RUN_AS_NODE$|NODE_OPTIONS$|APPIMAGE$|APPDIR$|OWD$|ARGV0$|APPIMAGE_EXTRACT_AND_RUN$)/i.test(
        key
      )
    ) {
      continue;
    }
    if (key === 'LD_LIBRARY_PATH') {
      const cleanedLib = stripAppImageMountPathEntries(val, { omitIfEmpty: true });
      if (cleanedLib !== null) {
        clean[key] = cleanedLib;
      }
      continue;
    }
    if (key === 'PATH' && String(val).includes('/.mount_')) {
      const cleanedPath = stripAppImageMountPathEntries(val, { omitIfEmpty: false });
      if (cleanedPath) {
        clean[key] = cleanedPath;
      }
      continue;
    }
    clean[key] = String(val);
  }
  return clean;
}

/**
 * 自动定位本机 Antigravity Desktop（或 IDE）主程序路径（优先从 `USAGE_MONITOR_HOST_EXE` / `APPIMAGE` / `ANTIGRAVITY_AGENTAPI_EXE` 反推，回退标准安装目录）。
 *
 * @param {{
 *   env?: Record<string, string|undefined>,
 *   platform?: string,
 *   homeDir?: string,
 *   existsFn?: (p: string) => boolean,
 * }} [options]
 * @returns {{ found: boolean, kind: 'desktop'|'ide'|'', executablePath: string, appBundlePath: string }}
 */
function extractLauncherPathLeaf(rawPath) {
  const clean = String(rawPath || '')
    .trim()
    .replace(/[\\/]+$/, '');
  if (!clean) return '';
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || '';
}

function extractMacAppBundlePath(rawPath) {
  const clean = String(rawPath || '').trim();
  if (!clean) return '';
  const match = /\.app(?:[\\/]|$)/i.exec(clean);
  return match ? clean.slice(0, match.index + 4) : '';
}

function isMacAntigravityIdeBundlePath(bundlePath) {
  const leaf = extractLauncherPathLeaf(bundlePath);
  if (!leaf || /\(monitor\)\.app$/i.test(leaf)) return false;
  return /(?:^|[\s_-])antigravity[\s_-]*ide(?:[\s._-].*)?\.app$/i.test(leaf);
}

function isMacAntigravityBundlePath(bundlePath) {
  const leaf = extractLauncherPathLeaf(bundlePath);
  if (!leaf || !/\.app$/i.test(leaf)) return false;
  if (/\(monitor\)\.app$/i.test(leaf) || /helper(?:\s*\([^)]*\))?\.app$/i.test(leaf)) {
    return false;
  }
  return /antigravity/i.test(leaf);
}

function joinMacBundlePath(basePath, ...segments) {
  if (String(basePath || '').startsWith('/')) {
    return `${String(basePath).replace(/\/+$/, '')}/${segments.join('/')}`;
  }
  return join(basePath, ...segments);
}

function resolveMacBundleExecutablePath(bundlePath, kind, safeExists) {
  const defaultBin = kind === 'ide' ? 'Antigravity IDE' : 'Antigravity';
  const bundleBase = extractLauncherPathLeaf(bundlePath).replace(/\.app$/i, '').trim();
  const binNames = [defaultBin];
  if (bundleBase && bundleBase.toLowerCase() !== defaultBin.toLowerCase()) {
    binNames.push(bundleBase);
  }
  binNames.push('Electron');
  for (const binName of binNames) {
    const candidate = joinMacBundlePath(bundlePath, 'Contents', 'MacOS', binName);
    if (safeExists(candidate)) return candidate;
  }
  return bundlePath;
}

function resolveProcessExecPathHostHint(platform, env) {
  if (env !== process.env || typeof process === 'undefined') return '';
  const execPath = String(process.execPath || '').trim();
  if (!execPath) return '';
  if (platform === 'win32') {
    const leaf = pathWin32.basename(execPath).toLowerCase();
    return leaf === 'antigravity.exe' || leaf === 'antigravity ide.exe' ? execPath : '';
  }
  if (platform === 'darwin') {
    const bundleCand = extractMacAppBundlePath(execPath);
    return bundleCand && isMacAntigravityBundlePath(bundleCand) ? execPath : '';
  }
  if (platform === 'linux') {
    return matchesLinuxExeLeafForProduct(basename(execPath), 'both') ? execPath : '';
  }
  return '';
}

export function resolveDesktopHostExecutable({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  existsFn = existsSync,
  preferredProduct = 'auto',
  envHintsOnly = false,
} = {}) {
  const pref = String(preferredProduct || 'auto').trim().toLowerCase();
  const allowsKind = (kind) => pref === 'auto' || pref === kind;
  const safeExists = (p) => {
    try {
      return Boolean(p && existsFn(p));
    } catch {
      return false;
    }
  };

  if (platform === 'linux') {
    const appImagePath = String(env?.APPIMAGE || '').trim();
    if (appImagePath && safeExists(appImagePath)) {
      const leaf = basename(appImagePath);
      if (allowsKind('desktop') && isLinuxAntigravityDesktopLeaf(leaf)) {
        return { found: true, kind: 'desktop', executablePath: appImagePath, appBundlePath: '' };
      }
      if (allowsKind('ide') && isLinuxAntigravityIdeLeaf(leaf)) {
        return { found: true, kind: 'ide', executablePath: appImagePath, appBundlePath: '' };
      }
    }
  }

  const procExecHint = resolveProcessExecPathHostHint(platform, env);
  const hintPaths = [
    String(env?.USAGE_MONITOR_HOST_EXE || '').trim(),
    String(env?.ANTIGRAVITY_AGENTAPI_EXE || '').trim(),
    String(env?.CHROME_DEVTOOLS_MCP_JS || '').trim(),
    procExecHint,
  ].filter(Boolean);

  for (const rawHint of hintPaths) {
    if (platform === 'darwin') {
      const bundleCand = extractMacAppBundlePath(rawHint);
      if (bundleCand && isMacAntigravityBundlePath(bundleCand) && safeExists(bundleCand)) {
        const isIde = isMacAntigravityIdeBundlePath(bundleCand);
        const kind = isIde ? 'ide' : 'desktop';
        if (allowsKind(kind)) {
          return {
            found: true,
            kind,
            executablePath: resolveMacBundleExecutablePath(bundleCand, kind, safeExists),
            appBundlePath: bundleCand,
          };
        }
      }
    }

    if (platform === 'win32' && /\.exe$/i.test(rawHint) && !/language_server/i.test(rawHint)) {
      if (safeExists(rawHint)) {
        const isIde = /antigravity\s*ide\.exe$/i.test(rawHint);
        const kind = isIde ? 'ide' : 'desktop';
        if (allowsKind(kind)) {
          return {
            found: true,
            kind,
            executablePath: rawHint,
            appBundlePath: '',
          };
        }
      }
    }

    let cur = rawHint;
    for (let depth = 0; depth < 8 && cur && dirname(cur) !== cur; depth += 1) {
      const base = basename(cur).toLowerCase();
      if (base === 'resources') {
        const installRoot = dirname(cur);
        if (platform === 'win32') {
          if (allowsKind('desktop')) {
            const desktopExe = join(installRoot, 'Antigravity.exe');
            if (safeExists(desktopExe)) {
              return { found: true, kind: 'desktop', executablePath: desktopExe, appBundlePath: '' };
            }
          }
          if (allowsKind('ide')) {
            const ideExe = join(installRoot, 'Antigravity IDE.exe');
            if (safeExists(ideExe)) {
              return { found: true, kind: 'ide', executablePath: ideExe, appBundlePath: '' };
            }
          }
        } else if (platform === 'linux') {
          if (allowsKind('desktop')) {
            for (const binName of ['antigravity', 'Antigravity']) {
              const linuxExe = join(installRoot, binName);
              if (safeExists(linuxExe) && !installRoot.startsWith('/tmp/.mount_')) {
                return { found: true, kind: 'desktop', executablePath: linuxExe, appBundlePath: '' };
              }
            }
          }
          if (allowsKind('ide')) {
            for (const binName of ['antigravity-ide', 'Antigravity IDE']) {
              const linuxIdeExe = join(installRoot, binName);
              if (safeExists(linuxIdeExe) && !installRoot.startsWith('/tmp/.mount_')) {
                return { found: true, kind: 'ide', executablePath: linuxIdeExe, appBundlePath: '' };
              }
            }
          }
        }
      }
      cur = dirname(cur);
    }
  }

  if (envHintsOnly) {
    return { found: false, kind: '', executablePath: '', appBundlePath: '' };
  }

  if (platform === 'win32') {
    const localAppData = env?.LOCALAPPDATA || join(homeDir, 'AppData', 'Local');
    const programFiles = env?.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = String(env?.['ProgramFiles(x86)'] || '').trim();
    const winDesktopCandidates = [
      join(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'),
      join(programFiles, 'Antigravity', 'Antigravity.exe'),
      ...(programFilesX86 ? [join(programFilesX86, 'Antigravity', 'Antigravity.exe')] : []),
      join(localAppData, 'Antigravity', 'Antigravity.exe'),
    ];
    const winIdeCandidates = [
      join(localAppData, 'Programs', 'Antigravity IDE', 'Antigravity IDE.exe'),
      join(programFiles, 'Antigravity IDE', 'Antigravity IDE.exe'),
      ...(programFilesX86
        ? [join(programFilesX86, 'Antigravity IDE', 'Antigravity IDE.exe')]
        : []),
      join(localAppData, 'Antigravity IDE', 'Antigravity IDE.exe'),
    ];
    const orderedGroups =
      pref === 'ide'
        ? [{ kind: 'ide', list: winIdeCandidates }]
        : pref === 'desktop'
          ? [{ kind: 'desktop', list: winDesktopCandidates }]
          : [
              { kind: 'desktop', list: winDesktopCandidates },
              { kind: 'ide', list: winIdeCandidates },
            ];
    for (const group of orderedGroups) {
      for (const cand of group.list) {
        if (safeExists(cand)) {
          return { found: true, kind: group.kind, executablePath: cand, appBundlePath: '' };
        }
      }
    }
  } else if (platform === 'darwin') {
    const macDesktopBundles = [
      ...(homeDir ? [joinMacBundlePath(homeDir, 'Applications', 'Antigravity.app')] : []),
      '/Applications/Antigravity.app',
      ...(homeDir ? [joinMacBundlePath(homeDir, 'Applications', 'Antigravity Desktop.app')] : []),
      '/Applications/Antigravity Desktop.app',
    ];
    const macIdeBundles = [
      ...(homeDir ? [joinMacBundlePath(homeDir, 'Applications', 'Antigravity IDE.app')] : []),
      '/Applications/Antigravity IDE.app',
    ];
    const orderedMacGroups =
      pref === 'ide'
        ? [{ kind: 'ide', list: macIdeBundles }]
        : pref === 'desktop'
          ? [{ kind: 'desktop', list: macDesktopBundles }]
          : [
              { kind: 'desktop', list: macDesktopBundles },
              { kind: 'ide', list: macIdeBundles },
            ];
    for (const group of orderedMacGroups) {
      for (const bundlePath of group.list) {
        if (safeExists(bundlePath)) {
          return {
            found: true,
            kind: group.kind,
            executablePath: resolveMacBundleExecutablePath(bundlePath, group.kind, safeExists),
            appBundlePath: bundlePath,
          };
        }
      }
    }
  } else {
    const linuxDesktopCandidates = [
      '/opt/Antigravity/antigravity',
      '/opt/Antigravity/Antigravity',
      '/opt/antigravity/antigravity',
      '/usr/share/antigravity/antigravity',
      '/usr/bin/antigravity',
      '/usr/bin/google-antigravity',
      '/usr/local/bin/antigravity',
      join(homeDir, '.local', 'bin', 'antigravity'),
    ];
    const linuxIdeCandidates = [
      '/opt/Antigravity IDE/antigravity-ide',
      '/opt/antigravity-ide/antigravity-ide',
      '/usr/share/antigravity-ide/antigravity-ide',
      '/usr/bin/antigravity-ide',
      '/usr/local/bin/antigravity-ide',
      join(homeDir, '.local', 'bin', 'antigravity-ide'),
    ];
    const orderedLinuxGroups =
      pref === 'ide'
        ? [{ kind: 'ide', list: linuxIdeCandidates }]
        : pref === 'desktop'
          ? [{ kind: 'desktop', list: linuxDesktopCandidates }]
          : [
              { kind: 'desktop', list: linuxDesktopCandidates },
              { kind: 'ide', list: linuxIdeCandidates },
            ];
    for (const group of orderedLinuxGroups) {
      for (const cand of group.list) {
        if (safeExists(cand)) {
          return { found: true, kind: group.kind, executablePath: cand, appBundlePath: '' };
        }
      }
    }
  }

  return { found: false, kind: '', executablePath: '', appBundlePath: '' };
}

function classifyHostProductFromHintPath(rawPath, platform) {
  const clean = String(rawPath || '').trim();
  if (!clean) return '';
  if (platform === 'darwin') {
    const bundleCand = extractMacAppBundlePath(clean);
    if (bundleCand) {
      return isMacAntigravityBundlePath(bundleCand)
        ? isMacAntigravityIdeBundlePath(bundleCand)
          ? 'ide'
          : 'desktop'
        : '';
    }
  }
  const norm = clean.replace(/\\/g, '/');
  if (/(?:^|\/)antigravity[\s_-]*ide(?:\.exe|\.appimage)?(?:\/|$)/i.test(norm)) {
    return 'ide';
  }
  if (platform === 'linux') {
    const leaf = extractLauncherPathLeaf(norm);
    if (isLinuxAntigravityIdeLeaf(leaf)) return 'ide';
    if (isLinuxAntigravityDesktopLeaf(leaf)) return 'desktop';
  }
  if (platform === 'win32') {
    const leaf = extractLauncherPathLeaf(norm).toLowerCase();
    if (leaf === 'antigravity ide.exe') return 'ide';
    if (leaf === 'antigravity.exe') return 'desktop';
  }
  if (/(?:^|\/)antigravity(?:[\s_-]+desktop)?(?:\/|$)/i.test(norm)) {
    return 'desktop';
  }
  return '';
}

function classifyHostProductFromDataDir(rawDir) {
  const clean = String(rawDir || '').trim();
  if (!clean) return '';
  const norm = clean.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm) return '';
  if (/(?:^|\/)(?:antigravity[\s_-]*ide|\.antigravity-ide)(?:\/|$)/i.test(norm)) {
    return 'ide';
  }
  if (/(?:^|\/)antigravity(?:[\s_-]+desktop)?(?:\/|$)/i.test(norm)) {
    return 'desktop';
  }
  return '';
}

function extractCommandExecutableToken(cmdLine) {
  const trimmed = String(cmdLine || '').trim();
  if (!trimmed) return '';
  const firstCh = trimmed[0];
  if (firstCh === '"' || firstCh === "'") {
    const endIdx = trimmed.indexOf(firstCh, 1);
    return endIdx > 1 ? trimmed.slice(1, endIdx).trim() : trimmed.slice(1).trim();
  }
  const macAppMatch = /^(\/[^\r\n]*?\.app(?:\/[^\s"']+)?)(?=\s|$)/i.exec(trimmed);
  if (macAppMatch) return macAppMatch[1].trim();
  const winExeMatch = /^([A-Za-z]:\\[^\r\n]*?\.exe)(?=\s|$)/i.exec(trimmed);
  if (winExeMatch) return winExeMatch[1].trim();
  const appImageMatch = /^(\/[^\r\n]*?\.appimage)(?=\s|$)/i.exec(trimmed);
  if (appImageMatch) return appImageMatch[1].trim();
  const spaceIdx = trimmed.search(/\s/);
  return spaceIdx >= 0 ? trimmed.slice(0, spaceIdx).trim() : trimmed;
}

/**
 * 从祖先进程命令行或可执行路径中识别 Antigravity Desktop / IDE 宿主身份，
 * 严格排除 `(Monitor).app` 启动器、非 Antigravity 进程与普通插件目录参数。
 *
 * @param {string} rawCommand
 * @param {string} [platform=process.platform]
 * @returns {'desktop'|'ide'|''}
 */
export function classifyHostProductFromCommandLine(rawCommand, platform = process.platform) {
  const cmd = String(rawCommand || '').trim();
  if (!cmd) return '';

  if (platform === 'darwin') {
    const appLeafRe = /(?:^|\/)([^/]*antigravity[^/]*\.app)(?=\/|[\s"']|$)/gi;
    let m;
    while ((m = appLeafRe.exec(cmd)) !== null) {
      const appLeaf = String(m[1] || '').trim();
      if (!appLeaf || !isMacAntigravityBundlePath(appLeaf)) continue;
      return isMacAntigravityIdeBundlePath(appLeaf) ? 'ide' : 'desktop';
    }
  }

  const exeToken = extractCommandExecutableToken(cmd);
  if (exeToken) {
    const byExe = classifyHostProductFromHintPath(exeToken, platform);
    if (byExe) return byExe;
  }

  const appDataDirMatch = /(?:^|\s)--app[_-]data[_-]dir(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"']+))/i.exec(
    cmd
  );
  if (appDataDirMatch) {
    const rawDir = String(appDataDirMatch[1] || appDataDirMatch[2] || appDataDirMatch[3] || '').trim();
    const byFlag = classifyHostProductFromDataDir(rawDir);
    if (byFlag) return byFlag;
  }

  return '';
}

function parseLinuxProcParentPid(statText) {
  const s = String(statText || '');
  const rp = s.lastIndexOf(')');
  if (rp < 0) return 0;
  const fields = s
    .slice(rp + 1)
    .trim()
    .split(/\s+/);
  const ppid = Number(fields[1]);
  return Number.isInteger(ppid) && ppid > 1 ? ppid : 0;
}

function resolveInitialAncestorPid(ppid, env) {
  const explicit = Number(ppid);
  if (Number.isInteger(explicit) && explicit > 1) return explicit;
  const hostPpidRaw = String(env?.USAGE_MONITOR_HOST_PPID || '').trim();
  if (hostPpidRaw) {
    for (const part of hostPpidRaw.split(',')) {
      const parsed = Number(part.trim());
      if (Number.isInteger(parsed) && parsed > 1) return parsed;
    }
  }
  const procPpid = typeof process !== 'undefined' ? Number(process.ppid) : 0;
  return Number.isInteger(procPpid) && procPpid > 1 ? procPpid : 0;
}

/**
 * 在环境变量与 `process.execPath` 均缺失宿主线索时（例如 macOS `sidecar.json` 经由系统/Homebrew `node` 启动），
 * 异步向上遍历最多 `maxDepth` 层父/祖先进程路径与命令行，反查承载当前进程的宿主产品。
 *
 * @param {{
 *   env?: Record<string, string|undefined>,
 *   platform?: string,
 *   ppid?: number,
 *   maxDepth?: number,
 *   execFileFn?: ((file: string, args: string[], opts?: object) => Promise<string>)|null,
 *   readFileSyncFn?: typeof readFileSync,
 *   existsSyncFn?: typeof existsSync,
 *   readlinkSyncFn?: typeof readlinkSync,
 * }} [options]
 * @returns {Promise<'desktop'|'ide'|''>}
 */
export async function detectCurrentHostProductFromAncestors({
  env = process.env,
  platform = process.platform,
  ppid = 0,
  maxDepth = 4,
  execFileFn = null,
  readFileSyncFn = null,
  existsSyncFn = null,
  readlinkSyncFn = null,
} = {}) {
  const hasExplicitPpid = Number.isInteger(Number(ppid)) && Number(ppid) > 1;
  const hasMockFs = typeof readFileSyncFn === 'function' || typeof readlinkSyncFn === 'function';
  if (!hasExplicitPpid && !hasMockFs && (env !== process.env || isBlockedInTestSandbox())) {
    return '';
  }

  let curPid = resolveInitialAncestorPid(ppid, env);
  if (curPid <= 1) return '';
  const limit = Math.max(1, Math.min(8, Number(maxDepth) || 4));
  const seen = new Set();

  if (platform === 'linux' && !execFileFn) {
    const safeExists = existsSyncFn || existsSync;
    const safeRead = readFileSyncFn || readFileSync;
    const safeReadlink = readlinkSyncFn || readlinkSync;
    try {
      if (safeExists('/proc')) {
        for (let depth = 0; depth < limit && curPid > 1 && !seen.has(curPid); depth += 1) {
          seen.add(curPid);
          try {
            const exeTarget = String(safeReadlink(`/proc/${curPid}/exe`) || '')
              .trim()
              .replace(/\s+\(deleted\)$/, '');
            const byExe = classifyHostProductFromHintPath(exeTarget, 'linux');
            if (byExe) return byExe;
          } catch {
            // 忽略单个进程 exe 不可读
          }
          try {
            const rawCmd = String(safeRead(`/proc/${curPid}/cmdline`, 'utf8') || '')
              .replace(/\0+/g, ' ')
              .trim();
            const byCmd = classifyHostProductFromCommandLine(rawCmd, 'linux');
            if (byCmd) return byCmd;
          } catch {
            // 忽略单个进程 cmdline 不可读
          }
          try {
            const statRaw = String(safeRead(`/proc/${curPid}/stat`, 'utf8') || '');
            curPid = parseLinuxProcParentPid(statRaw);
          } catch {
            break;
          }
        }
        return '';
      }
    } catch {
      return '';
    }
  }

  const runner = execFileFn || runLauncherExecFile;
  if (platform === 'win32') {
    try {
      const psExe = execFileFn ? 'powershell.exe' : resolveWindowsPowerShellExecutable(env);
      const psScript =
        `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ` +
        `$pidCur = ${curPid}; $out = @(); ` +
        `for ($i = 0; $i -lt ${limit} -and $pidCur -gt 1; $i++) { ` +
        `$p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $pidCur) -ErrorAction SilentlyContinue; ` +
        `if (-not $p) { break }; ` +
        `$out += [pscustomobject]@{ exe = [string]$p.ExecutablePath; cmd = [string]$p.CommandLine }; ` +
        `$nextPid = [int]$p.ParentProcessId; if ($nextPid -eq $pidCur) { break }; $pidCur = $nextPid }; ` +
        `if ($out.Count -gt 0) { ConvertTo-Json -InputObject $out -Compress }`;
      const raw = String(
        (await runner(
          psExe,
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
          { timeoutMs: 1500 }
        )) || ''
      ).trim();
      if (!raw) return '';
      const parsed = JSON.parse(raw);
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      for (const row of rows) {
        const byExe = classifyHostProductFromHintPath(row?.exe, 'win32');
        if (byExe) return byExe;
        const byCmd = classifyHostProductFromCommandLine(row?.cmd, 'win32');
        if (byCmd) return byCmd;
      }
    } catch {
      // 忽略祖先进程探测异常
    }
    return '';
  }

  for (let depth = 0; depth < limit && curPid > 1 && !seen.has(curPid); depth += 1) {
    seen.add(curPid);
    let out = '';
    try {
      out = String(
        (await runner('ps', ['-o', 'ppid=,command=', '-p', String(curPid)], { timeoutMs: 800 })) ||
          ''
      ).trim();
    } catch {
      break;
    }
    if (!out) break;
    const firstLine = out.split(/\r?\n/)[0]?.trim() || '';
    const match = firstLine.match(/^(\d+)\s+(.+)$/);
    if (!match) {
      const fallbackKind = classifyHostProductFromCommandLine(firstLine, platform);
      if (fallbackKind) return fallbackKind;
      break;
    }
    const nextPid = Number(match[1]);
    const cmdLine = match[2].trim();
    const kind = classifyHostProductFromCommandLine(cmdLine, platform);
    if (kind) return kind;
    curPid = Number.isInteger(nextPid) && nextPid > 1 ? nextPid : 0;
  }

  return '';
}

/**
 * 仅依据当前进程的宿主环境线索（可执行路径提示、`process.execPath` 与宿主注入的数据目录环境变量）
 * 识别当前承载本插件的宿主产品（`'desktop'`、`'ide'`，独立/无提示模式返回 `''`）。
 *
 * @param {{
 *   env?: Record<string, string|undefined>,
 *   platform?: string,
 *   homeDir?: string,
 *   existsFn?: (p: string) => boolean,
 * }} [options]
 * @returns {'desktop'|'ide'|''}
 */
export function detectCurrentHostProduct({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  existsFn = existsSync,
} = {}) {
  const execHint = resolveDesktopHostExecutable({
    env,
    platform,
    homeDir,
    existsFn,
    preferredProduct: 'auto',
    envHintsOnly: true,
  });
  if (execHint?.found && (execHint.kind === 'desktop' || execHint.kind === 'ide')) {
    return execHint.kind;
  }

  const procExecHint = resolveProcessExecPathHostHint(platform, env);
  const pathHints = [
    ...(platform === 'linux' ? [String(env?.APPIMAGE || '').trim()] : []),
    String(env?.USAGE_MONITOR_HOST_EXE || '').trim(),
    String(env?.ANTIGRAVITY_AGENTAPI_EXE || '').trim(),
    String(env?.CHROME_DEVTOOLS_MCP_JS || '').trim(),
    procExecHint,
  ].filter(Boolean);
  for (const hint of pathHints) {
    const kind = classifyHostProductFromHintPath(hint, platform);
    if (kind) return kind;
  }

  const pluginEnvDataDir =
    env?.USAGE_MONITOR_PLUGIN_DATA && !String(env.USAGE_MONITOR_PLUGIN_DATA).includes('${')
      ? String(env.USAGE_MONITOR_PLUGIN_DATA).trim()
      : '';
  const dataDirHints = [
    String(env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR || '').trim(),
    String(env?.ANTIGRAVITY_USER_DATA_DIR || '').trim(),
    String(env?.ANTIGRAVITY_APP_DATA_DIR || '').trim(),
    pluginEnvDataDir,
  ].filter(Boolean);
  for (const dirHint of dataDirHints) {
    const kind = classifyHostProductFromDataDir(dirHint);
    if (kind) return kind;
  }

  return '';
}

export function createCurrentHostProductResolver({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  existsFn = existsSync,
  allowDynamicRelaunchFallback = false,
  execFileFn = null,
  probeFn = null,
  onResolved = null,
} = {}) {
  const probeCtx = { env, platform, homeDir, existsFn };
  const desktopExecInfo = resolveDesktopHostExecutable({ ...probeCtx, preferredProduct: 'desktop' });
  const ideExecInfo = resolveDesktopHostExecutable({ ...probeCtx, preferredProduct: 'ide' });
  const supportsDynamicRelaunch =
    allowDynamicRelaunchFallback && (platform === 'win32' || platform === 'darwin' || platform === 'linux');
  const computeCanRelaunch = (prod) => {
    const active = prod === 'ide' ? (ideExecInfo.found ? ideExecInfo : desktopExecInfo) : (desktopExecInfo.found ? desktopExecInfo : ideExecInfo);
    return Boolean(active.found || supportsDynamicRelaunch);
  };
  let current = detectCurrentHostProduct(probeCtx);
  let canRelaunch = computeCanRelaunch(current);
  let done = Boolean(current);
  let inflight = null;
  return {
    desktopExecInfo,
    ideExecInfo,
    get: () => current,
    getCanRelaunch: () => canRelaunch,
    initialTargetProduct: () => current || (!desktopExecInfo.found && ideExecInfo.found ? 'ide' : 'auto'),
    ensure: async () => {
      if (current || done) return current;
      if (!inflight) {
        inflight = Promise.resolve()
          .then(() =>
            typeof probeFn === 'function'
              ? probeFn({ env, platform, homeDir })
              : detectCurrentHostProductFromAncestors({ env, platform, execFileFn })
          )
          .then((detected) => {
            const clean = detected === 'desktop' || detected === 'ide' ? detected : '';
            if (clean) {
              current = clean;
              canRelaunch = computeCanRelaunch(clean);
              onResolved?.(clean);
            }
            done = true;
            return current;
          })
          .catch(() => {
            done = true;
            return current;
          })
          .finally(() => {
            inflight = null;
          });
      }
      return inflight;
    },
  };
}

/**
 * 结合当前宿主身份与 DevToolsActivePort 探活结果，决定桥接状态与一键重启锁定的宿主产品。
 * 当进程已明确运行在 Antigravity Desktop / IDE 宿主内时优先锁定当前宿主，
 * 避免双装 Desktop + IDE 时被另一端残留的陈旧端口或 `argv.json` 劫持重启目标。
 *
 * @param {{
 *   currentHostProduct?: 'desktop'|'ide'|'',
 *   probeReport?: { staleProducts?: string[], liveProducts?: string[] }|null,
 *   desktopFound?: boolean,
 *   ideFound?: boolean,
 *   argvConfigured?: boolean,
 * }} [options]
 * @returns {'desktop'|'ide'|'auto'}
 */
export function resolvePreferredBridgeTargetProduct({
  currentHostProduct = '',
  probeReport = null,
  desktopFound = false,
  ideFound = false,
  argvConfigured = false,
} = {}) {
  if (currentHostProduct === 'desktop' || currentHostProduct === 'ide') {
    return currentHostProduct;
  }
  const staleList = (Array.isArray(probeReport?.staleProducts) ? probeReport.staleProducts : []).filter(
    (p) => p !== 'vscode'
  );
  const liveList = (Array.isArray(probeReport?.liveProducts) ? probeReport.liveProducts : []).filter(
    (p) => p !== 'vscode'
  );
  if (staleList.includes('ide') && !staleList.includes('desktop')) return 'ide';
  if (staleList.includes('desktop') && !staleList.includes('ide')) return 'desktop';
  if (liveList.includes('desktop') && !liveList.includes('ide') && (ideFound || argvConfigured)) {
    return 'ide';
  }
  if (liveList.includes('ide') && !liveList.includes('desktop') && desktopFound) {
    return 'desktop';
  }
  if (!desktopFound && (ideFound || argvConfigured)) return 'ide';
  if (desktopFound && !ideFound && !argvConfigured) return 'desktop';
  return 'auto';
}

export function resolveEffectiveBridgeLauncherFlags(launcherState, targetProd = 'auto') {
  const isDesktopTarget = targetProd === 'desktop';
  const configured = isDesktopTarget
    ? Boolean(launcherState?.launcherConfigured)
    : Boolean(launcherState?.launcherConfigured || launcherState?.argvConfigured);
  let hasReadOnlyShortcuts = false;
  if (launcherState?.hasReadOnlyShortcuts) {
    if (launcherState.hasReadOnlySplit) {
      hasReadOnlyShortcuts =
        targetProd === 'ide'
          ? Boolean(launcherState.hasReadOnlyIde)
          : targetProd === 'desktop'
            ? Boolean(launcherState.hasReadOnlyDesktop)
            : Boolean(launcherState.hasReadOnlyShortcuts);
    } else {
      hasReadOnlyShortcuts = true;
    }
  }
  return {
    argvUpdatedThisBoot: isDesktopTarget
      ? Boolean(launcherState?.desktopLauncherUpdatedThisBoot)
      : Boolean(launcherState?.argvUpdatedThisBoot),
    argvConfigured: configured,
    launcherConfigured: configured,
    hasReadOnlyShortcuts,
  };
}

export async function runLauncherExecFile(file, args, options = {}) {
  const cpMod = await import('node:child_process');
  const execFileFn = cpMod.execFile || cpMod.default?.execFile;
  if (typeof execFileFn !== 'function') {
    throw new Error('child_process.execFile unavailable');
  }
  return new Promise((resolve, reject) => {
    execFileFn(
      file,
      args,
      {
        windowsHide: true,
        timeout: options.timeoutMs || 9000,
        maxBuffer: 1024 * 1024,
        env: options.env || process.env,
      },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(String(stdout || ''));
      }
    );
  });
}

export async function spawnDetachedProcess(file, args, options = {}) {
  const cpMod = await import('node:child_process');
  const spawnFn = cpMod.spawn || cpMod.default?.spawn;
  if (typeof spawnFn !== 'function') {
    throw new Error('child_process.spawn unavailable');
  }
  const child = spawnFn(file, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: options.cwd || undefined,
    env: options.env || process.env,
  });
  child.unref?.();
  return { pid: Number(child?.pid || 0) };
}

export function writeTextFileAtomically(filePath, content, fsOps) {
  writeTextFileAtomicSync(filePath, content, fsOps);
}

export function isBlockedInTestSandbox(allowInTest = false) {
  if (allowInTest) return false;
  if (lsRuntimeEndpoint.addr === 'test.invalid') return true;
  return Boolean(typeof process !== 'undefined' && process?.env?.NODE_TEST_CONTEXT);
}

/**
 * 当静态环境变量与默认安装目录均未命中（如用户自定义安装至 D:/E: 盘、Linux 自定义目录或 AppImage）时，
 * 直接从当前正在运行的宿主进程动态反查主程序绝对路径。
 */
export async function discoverRunningHostExecutable({
  platform = process.platform,
  env = process.env,
  execFileFn = null,
  preferredProduct = 'auto',
} = {}) {
  const pref = String(preferredProduct || 'auto').trim().toLowerCase();
  const allowsKind = (kind) => pref === 'auto' || pref === kind;
  const runner = execFileFn || runLauncherExecFile;
  if (platform === 'win32') {
    try {
      const psExe = execFileFn ? 'powershell.exe' : resolveWindowsPowerShellExecutable(env);
      const winProcNames =
        pref === 'ide'
          ? "'Antigravity IDE'"
          : pref === 'desktop'
            ? "'Antigravity'"
            : "'Antigravity','Antigravity IDE'";
      const ps = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; @(Get-Process -Name ${winProcNames} -ErrorAction SilentlyContinue | Where-Object { $_.Path } | Select-Object -First 1) | ForEach-Object { [pscustomobject]@{ path = [string]$_.Path; name = [string]$_.ProcessName } } | ConvertTo-Json -Compress`;
      const out = await runner(
        psExe,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps],
        { timeoutMs: 4000 }
      );
      const trimmed = String(out || '').trim();
      if (trimmed && trimmed.startsWith('{')) {
        const parsed = JSON.parse(trimmed);
        const exePath = String(parsed?.path || '').trim();
        if (exePath) {
          const isIde = /ide/i.test(String(parsed?.name || '')) || /antigravity\s*ide\.exe$/i.test(exePath);
          const kind = isIde ? 'ide' : 'desktop';
          if (allowsKind(kind)) {
            return {
              found: true,
              kind,
              executablePath: exePath,
              appBundlePath: '',
            };
          }
        }
      }
    } catch {
      // 忽略动态进程探测异常
    }
  } else if (platform === 'darwin') {
    try {
      const psOut = await runner('ps', ['-axo', 'comm='], { timeoutMs: 3000 });
      for (const rawLine of String(psOut || '').split(/\r?\n/)) {
        const line = rawLine.trim();
        const m = line.match(/^(\/.+?\.app)\/Contents\/MacOS\/([^/]+)$/i);
        if (!m) continue;
        const bundlePath = m[1];
        const binLeaf = m[2];
        if (!/antigravity/i.test(bundlePath) && !/antigravity/i.test(binLeaf)) continue;
        if (/helper/i.test(binLeaf) || /\(monitor\)\.app$/i.test(bundlePath)) continue;
        const kind = isMacAntigravityIdeBundlePath(bundlePath) ? 'ide' : 'desktop';
        if (!allowsKind(kind)) continue;
        return {
          found: true,
          kind,
          executablePath: line,
          appBundlePath: bundlePath,
        };
      }
    } catch {
      // 忽略 ps 探测异常，继续回退 AppleScript 路径解析
    }
    const osaNames =
      pref === 'ide'
        ? ['Antigravity IDE']
        : pref === 'desktop'
          ? ['Antigravity', 'Antigravity Desktop']
          : ['Antigravity', 'Antigravity Desktop', 'Antigravity IDE'];
    for (const appQueryName of osaNames) {
      try {
        const out = await runner(
          'osascript',
          ['-e', `POSIX path of (path to application "${appQueryName}")`],
          { timeoutMs: 3000 }
        );
        const bundlePath = String(out || '').trim().replace(/\/+$/, '');
        if (bundlePath && /\.app$/i.test(bundlePath)) {
          const kind = isMacAntigravityIdeBundlePath(bundlePath) ? 'ide' : 'desktop';
          if (allowsKind(kind)) {
            return {
              found: true,
              kind,
              executablePath: bundlePath,
              appBundlePath: bundlePath,
            };
          }
        }
      } catch {
        // 忽略 AppleScript 探测异常
      }
    }
  } else if (platform === 'linux') {
    const linuxProd = pref === 'ide' ? 'ide' : pref === 'desktop' ? 'desktop' : 'both';
    if (!execFileFn && typeof process.getuid === 'function') {
      try {
        const myUid = process.getuid();
        for (const name of readdirSync('/proc')) {
          if (!/^\d+$/.test(name)) continue;
          const procDir = `/proc/${name}`;
          try {
            const st = statSync(procDir);
            if (st.uid !== myUid) continue;
            const exeTarget = String(readlinkSync(`${procDir}/exe`) || '')
              .trim()
              .replace(/\s+\(deleted\)$/, '');
            if (!exeTarget) continue;
            const leaf = basename(exeTarget);
            if (!matchesLinuxExeLeafForProduct(leaf, linuxProd)) continue;
            const kind = isLinuxAntigravityIdeLeaf(leaf) ? 'ide' : 'desktop';
            try {
              const envRaw = readFileSync(`${procDir}/environ`, 'utf8');
              for (const entry of envRaw.split('\0')) {
                if (entry.startsWith('APPIMAGE=')) {
                  const appImg = entry.slice('APPIMAGE='.length).trim();
                  if (appImg && existsSync(appImg)) {
                    return { found: true, kind, executablePath: appImg, appBundlePath: '' };
                  }
                }
              }
            } catch {
              // 忽略 environ 读取异常
            }
            if (exeTarget.startsWith('/tmp/.mount_')) continue;
            return { found: true, kind, executablePath: exeTarget, appBundlePath: '' };
          } catch {
            // 忽略单个瞬态退出的进程目录
          }
        }
      } catch {
        // 忽略 /proc 原生扫描异常，回退外部命令探测
      }
    }
    if (execFileFn) {
      try {
        const out = await runner('/bin/sh', ['-c', 'true'], { timeoutMs: 2000 });
        const foundLinuxExe = String(out || '').trim().split(/\r?\n/)[0]?.trim() || '';
        if (foundLinuxExe) {
          const kind = isLinuxAntigravityIdeLeaf(basename(foundLinuxExe)) ? 'ide' : 'desktop';
          if (allowsKind(kind)) {
            return {
              found: true,
              kind,
              executablePath: foundLinuxExe,
              appBundlePath: '',
            };
          }
        }
      } catch {
        // 忽略模拟探测异常
      }
    }
  }
  return { found: false, kind: '', executablePath: '', appBundlePath: '' };
}
