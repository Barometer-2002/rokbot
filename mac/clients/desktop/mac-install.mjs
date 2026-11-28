import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { readAsarHeaderInfo } from '../shared/delta.mjs';

const execFileAsync = promisify(execFile);

export const MAC_INSTALL_ERROR_FILENAME = 'install-error.json';

function inferAppBundleFromPaths({ resourcesDir, execPath } = {}) {
  if (typeof resourcesDir === 'string' && resourcesDir.trim()) {
    const trimmed = path.resolve(resourcesDir.trim());
    if (path.basename(trimmed) === 'Resources' && path.basename(path.dirname(trimmed)) === 'Contents') {
      return path.resolve(trimmed, '../..');
    }
  }
  if (typeof execPath === 'string' && execPath.trim()) {
    const trimmed = path.resolve(execPath.trim());
    if (path.basename(path.dirname(trimmed)) === 'MacOS' && path.basename(path.dirname(path.dirname(trimmed))) === 'Contents') {
      return path.resolve(trimmed, '../../..');
    }
  }
  return '';
}

function checkRestrictedMacPath(candidatePath) {
  if (!candidatePath) return null;
  if (candidatePath.startsWith('/Volumes/')) {
    return {
      ok: false,
      code: 'read_only_volume',
      message: `当前应用运行在只读磁盘映像中（${candidatePath}），请先将 RokBot 移至「应用程序」文件夹后再更新。`,
    };
  }
  if (candidatePath.includes('/AppTranslocation/')) {
    return {
      ok: false,
      code: 'app_translocated',
      message: `当前应用处于 macOS 安全隔离路径（App Translocation），请先将 RokBot 移至「应用程序」文件夹并重新打开后再更新。`,
    };
  }
  return null;
}

export async function resolveDarwinAppBundle({ resourcesDir, execPath } = {}) {
  const rawBundle = inferAppBundleFromPaths({ resourcesDir, execPath });
  const rawRestricted = checkRestrictedMacPath(rawBundle);
  if (rawRestricted) return rawRestricted;

  let candidateBundle = '';
  if (typeof resourcesDir === 'string' && resourcesDir.trim()) {
    try {
      const realResourcesDir = await realpath(resourcesDir.trim());
      if (path.basename(realResourcesDir) === 'Resources' && path.basename(path.dirname(realResourcesDir)) === 'Contents') {
        candidateBundle = path.resolve(realResourcesDir, '../..');
      }
    } catch {
      candidateBundle = '';
    }
  }
  if (!candidateBundle && typeof execPath === 'string' && execPath.trim()) {
    try {
      const realExecPath = await realpath(execPath.trim());
      if (path.basename(path.dirname(realExecPath)) === 'MacOS' && path.basename(path.dirname(path.dirname(realExecPath))) === 'Contents') {
        candidateBundle = path.resolve(realExecPath, '../../..');
      }
    } catch {
      candidateBundle = '';
    }
  }

  if (!candidateBundle) {
    return {
      ok: false,
      code: 'invalid_bundle',
      message: '无法定位当前运行的 .app 应用包路径，请从「应用程序」重新打开 RokBot 后再试。',
    };
  }

  const realRestricted = checkRestrictedMacPath(candidateBundle);
  if (realRestricted) return realRestricted;

  if (!candidateBundle.endsWith('.app')) {
    return {
      ok: false,
      code: 'invalid_bundle',
      message: `当前运行路径不是有效的 .app 应用包：${candidateBundle}`,
    };
  }

  try {
    const bundleStat = await stat(candidateBundle);
    if (!bundleStat.isDirectory()) {
      return {
        ok: false,
        code: 'invalid_bundle',
        message: `当前应用路径不是有效的目录：${candidateBundle}`,
      };
    }
  } catch {
    return {
      ok: false,
      code: 'invalid_bundle',
      message: `无法访问当前应用包：${candidateBundle}`,
    };
  }

  const parentDir = path.dirname(candidateBundle);
  try {
    await access(parentDir, constants.W_OK);
    await access(candidateBundle, constants.W_OK);
  } catch {
    return {
      ok: false,
      code: 'not_writable',
      message: `当前应用安装目录不可写（${parentDir}），请检查目录权限或系统设置中的「App 管理」权限后重试。`,
    };
  }

  return {
    ok: true,
    appBundle: candidateBundle,
    parentDir,
    bundleName: path.basename(candidateBundle),
  };
}

export async function stripQuarantineAttr(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return;
  try {
    await execFileAsync('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', targetPath], {
      timeout: 30000,
      encoding: 'utf8',
    });
  } catch {
    // Attribute may not exist or xattr may exit non-zero when absent; ignore.
  }
}

export async function readMacAppInfoPlist(appPath) {
  const infoPlistPath = path.join(appPath, 'Contents', 'Info.plist');
  const { stdout } = await execFileAsync(
    '/usr/bin/plutil',
    ['-convert', 'json', '-o', '-', infoPlistPath],
    { timeout: 15000, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
  );
  return JSON.parse(stdout);
}

export async function verifyMacAppBundle(appPath, { expectedBundleId, requireAsarIntegrity = false } = {}) {
  let info;
  try {
    info = await readMacAppInfoPlist(appPath);
  } catch (err) {
    throw Object.assign(new Error(`无法读取更新包的 Info.plist：${err?.message || err}`), {
      kind: 'installer_signature_invalid',
    });
  }

  const bundleId = typeof info?.CFBundleIdentifier === 'string' ? info.CFBundleIdentifier.trim() : '';
  if (!bundleId) {
    throw Object.assign(new Error('更新包缺少 CFBundleIdentifier'), { kind: 'installer_signature_invalid' });
  }
  if (expectedBundleId && bundleId !== expectedBundleId) {
    throw Object.assign(new Error(`更新包 Bundle ID 不匹配：期望 ${expectedBundleId}，实际为 ${bundleId}`), {
      kind: 'installer_signature_invalid',
    });
  }

  const executable = typeof info?.CFBundleExecutable === 'string' ? info.CFBundleExecutable.trim() : '';
  if (!executable || executable.includes('/') || executable.includes('\\') || executable === '.' || executable === '..') {
    throw Object.assign(new Error('更新包缺少有效的 CFBundleExecutable'), { kind: 'installer_signature_invalid' });
  }
  const macosDir = path.join(appPath, 'Contents', 'MacOS');
  const executablePath = path.join(macosDir, executable);
  try {
    const exeStat = await stat(executablePath);
    if (!exeStat.isFile()) {
      throw new Error('可执行文件不是常规文件');
    }
    await access(executablePath, constants.X_OK);
  } catch (err) {
    throw Object.assign(new Error(`更新包可执行文件无效或不可执行：${err?.message || err}`), {
      kind: 'installer_signature_invalid',
    });
  }

  const asarIntegrity = info?.ElectronAsarIntegrity?.['Resources/app.asar'];
  if (asarIntegrity !== undefined) {
    const expectedHash = typeof asarIntegrity?.hash === 'string' ? asarIntegrity.hash.trim().toLowerCase() : '';
    if (asarIntegrity?.algorithm !== 'SHA256' || !/^[a-f0-9]{64}$/.test(expectedHash)) {
      throw Object.assign(new Error('更新包 ElectronAsarIntegrity 格式无效'), {
        kind: 'installer_signature_invalid',
      });
    }
    const asarPath = path.join(appPath, 'Contents', 'Resources', 'app.asar');
    let hdr;
    try {
      hdr = await readAsarHeaderInfo(asarPath);
    } catch (err) {
      throw Object.assign(new Error(`更新包无法读取 app.asar 完整性头：${err?.message || err}`), {
        kind: 'installer_signature_invalid',
      });
    }
    if (hdr.headerSha256.toLowerCase() !== expectedHash) {
      throw Object.assign(new Error('更新包 ElectronAsarIntegrity 与 app.asar 校验值不匹配'), {
        kind: 'installer_signature_invalid',
      });
    }
  } else if (requireAsarIntegrity) {
    throw Object.assign(new Error('更新包缺少 ElectronAsarIntegrity 校验信息'), {
      kind: 'installer_signature_invalid',
    });
  }

  try {
    await execFileAsync('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath], {
      timeout: 60000,
      encoding: 'utf8',
    });
  } catch (err) {
    const detail = String(err?.stderr || err?.message || err).trim();
    throw Object.assign(new Error(`更新包代码签名校验失败：${detail}`), {
      kind: 'installer_signature_invalid',
    });
  }

  return {
    bundleId,
    version: String(info?.CFBundleShortVersionString || info?.CFBundleVersion || '').trim(),
    hasAsarIntegrity: Boolean(asarIntegrity),
  };
}

export async function findExtractedAppBundle(rootDir, { preferredName = '' } = {}) {
  const collectApps = async dir => {
    const entries = await readdir(dir);
    const apps = [];
    const subdirs = [];
    for (const name of entries) {
      if (!name || name.startsWith('.') || name === '__MACOSX') continue;
      const full = path.join(dir, name);
      const st = await lstat(full).catch(() => null);
      if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
      if (name.endsWith('.app')) {
        apps.push(full);
      } else {
        subdirs.push(full);
      }
    }
    return { apps, subdirs };
  };

  const top = await collectApps(rootDir);
  let candidates = top.apps;
  if (candidates.length === 0 && top.subdirs.length === 1) {
    const nested = await collectApps(top.subdirs[0]);
    candidates = nested.apps;
  }

  if (candidates.length === 0) {
    throw Object.assign(new Error('安装包中未找到有效的 .app 应用包'), { kind: 'update_failed' });
  }
  if (preferredName) {
    const exact = candidates.find(item => path.basename(item) === preferredName);
    if (exact) return exact;
  }
  const branded = candidates.find(item => /^(?:RokBot|Grok)/i.test(path.basename(item)));
  return branded ?? candidates[0];
}

export function buildDarwinSwapScript({
  pid,
  appBundle,
  stagedApp,
  backupApp,
  stageRoot,
  errorFile = '',
  version = '',
  launchApp = true,
  waitForPidExit = true,
}) {
  const q = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const safeVersion = String(version ?? '').replace(/[^0-9A-Za-z._+-]/g, '');
  const numericPid = Number.isSafeInteger(Number(pid)) && Number(pid) > 0 ? Number(pid) : process.pid;

  return [
    '#!/bin/sh',
    `PID=${numericPid}`,
    `WAIT_PID=${waitForPidExit ? '1' : '0'}`,
    `LAUNCH_APP=${launchApp ? '1' : '0'}`,
    `APP=${q(appBundle)}`,
    `STAGED=${q(stagedApp)}`,
    `BACKUP=${q(backupApp)}`,
    `STAGE_ROOT=${q(stageRoot)}`,
    `ERROR_FILE=${q(errorFile)}`,
    `VERSION=${q(safeVersion)}`,
    'write_err() {',
    '  [ -z "$ERROR_FILE" ] && return 0',
    '  mkdir -p "$(dirname "$ERROR_FILE")" 2>/dev/null || return 0',
    '  ERR_TMP="${ERROR_FILE}.tmp-$$"',
    '  NOW_MS="$(($(date +%s) * 1000))"',
    '  printf \'{"version":"%s","code":"%s","message":"%s","at":%s}\\n\' "$VERSION" "$1" "$2" "$NOW_MS" > "$ERR_TMP" 2>/dev/null && mv -f "$ERR_TMP" "$ERROR_FILE" 2>/dev/null || rm -f "$ERR_TMP" 2>/dev/null',
    '}',
    'if [ "$WAIT_PID" = "1" ]; then',
    '  i=0',
    '  while [ "$i" -lt 300 ] && kill -0 "$PID" 2>/dev/null; do',
    '    sleep 0.1',
    '    i=$((i + 1))',
    '  done',
    '  if kill -0 "$PID" 2>/dev/null; then',
    '    write_err "quit_timeout" "旧版本应用退出超时，未能完成更新替换，请完全退出后重试。"',
    '    rm -rf "$STAGE_ROOT"',
    '    exit 1',
    '  fi',
    '  sleep 0.2',
    'fi',
    'rm -rf "$BACKUP"',
    'if mv "$APP" "$BACKUP"; then',
    '  if mv "$STAGED" "$APP"; then',
    '    /usr/bin/xattr -dr com.apple.quarantine "$APP" 2>/dev/null || true',
    '    /usr/bin/touch "$APP" 2>/dev/null || true',
    '    rm -rf "$BACKUP" "$STAGE_ROOT"',
    '    [ -n "$ERROR_FILE" ] && rm -f "$ERROR_FILE"',
    '    [ "$LAUNCH_APP" = "1" ] && open -n "$APP"',
    '    exit 0',
    '  else',
    '    if mv "$BACKUP" "$APP" 2>/dev/null; then',
    '      write_err "swap_rolled_back" "更新包替换失败，已自动回滚到原版本，请检查应用安装目录权限或手动重新安装。"',
    '    else',
    '      write_err "rollback_failed" "更新包替换失败且自动回滚失败，请从「应用程序」重新安装 RokBot。"',
    '    fi',
    '    rm -rf "$STAGE_ROOT"',
    '    [ "$LAUNCH_APP" = "1" ] && [ -d "$APP" ] && open -n "$APP"',
    '    exit 1',
    '  fi',
    'else',
    '  write_err "backup_move_failed" "无法移动原应用以进行更新替换，请检查安装目录权限或关闭占用进程后重试。"',
    '  rm -rf "$STAGE_ROOT"',
    '  [ "$LAUNCH_APP" = "1" ] && [ -d "$APP" ] && open -n "$APP"',
    '  exit 1',
    'fi',
  ].join('\n');
}

export async function installMacAppUpdateAndRestart(opts = {}) {
  if (!opts || typeof opts !== 'object') {
    throw new Error('Invalid macOS update options');
  }
  const {
    installerFile,
    version = '',
    resourcesDir,
    execPath,
    errorFile = '',
    beforeQuit = null,
    quitApp,
    platform = process.platform,
    pid = process.pid,
    launchApp = true,
    waitForPidExit = true,
    expectedBundleId,
  } = opts;

  if (platform !== 'darwin') {
    throw new Error(`macOS installer replacement is unsupported on ${platform}`);
  }
  if (typeof installerFile !== 'string' || !installerFile.trim()) {
    throw new Error('Missing installerFile for macOS update');
  }
  const trimmedInstallerFile = installerFile.trim();
  const installerStat = await stat(trimmedInstallerFile).catch(() => null);
  if (!installerStat?.isFile()) {
    throw Object.assign(new Error(`更新安装包不存在或无效：${trimmedInstallerFile}`), { kind: 'update_failed' });
  }
  const ext = path.extname(trimmedInstallerFile).toLowerCase();
  if (ext !== '.dmg' && ext !== '.zip') {
    throw Object.assign(new Error(`不支持的 macOS 更新包格式：${ext || '(无扩展名)'}`), { kind: 'update_failed' });
  }

  const resolved = await resolveDarwinAppBundle({ resourcesDir, execPath });
  if (!resolved.ok) {
    throw Object.assign(new Error(resolved.message), { kind: resolved.code });
  }

  let currentBundleId = expectedBundleId;
  let requireAsarIntegrity = false;
  try {
    const currentInfo = await readMacAppInfoPlist(resolved.appBundle);
    if (!currentBundleId && typeof currentInfo?.CFBundleIdentifier === 'string') {
      currentBundleId = currentInfo.CFBundleIdentifier.trim() || undefined;
    }
    requireAsarIntegrity = Boolean(currentInfo?.ElectronAsarIntegrity?.['Resources/app.asar']?.hash);
  } catch {
    // Current bundle plist may be unreadable in synthetic contexts; proceed with provided options.
  }

  const stageRoot = path.join(resolved.parentDir, `.rokbot-update-${pid}-${Date.now()}`);
  const extractRoot = await mkdtemp(path.join(os.tmpdir(), 'rokbot-mac-extract-'));
  const stagedApp = path.join(stageRoot, resolved.bundleName);
  const backupApp = path.join(resolved.parentDir, `.${resolved.bundleName}.backup-${pid}`);
  const swapScript = path.join(stageRoot, 'apply-update.sh');

  let mountDir = '';
  let mounted = false;

  try {
    await mkdir(stageRoot, { recursive: true });

    try {
      let extractedApp = '';
      if (ext === '.dmg') {
        mountDir = path.join(extractRoot, 'mnt');
        await mkdir(mountDir, { recursive: true });
        await execFileAsync(
          '/usr/bin/hdiutil',
          ['attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mountDir, trimmedInstallerFile],
          { timeout: 120000, encoding: 'utf8' },
        );
        mounted = true;
        extractedApp = await findExtractedAppBundle(mountDir, { preferredName: resolved.bundleName });
      } else {
        const unzipDir = path.join(extractRoot, 'unzip');
        await mkdir(unzipDir, { recursive: true });
        await execFileAsync(
          '/usr/bin/ditto',
          ['-xk', trimmedInstallerFile, unzipDir],
          { timeout: 180000, encoding: 'utf8' },
        );
        extractedApp = await findExtractedAppBundle(unzipDir, { preferredName: resolved.bundleName });
      }

      await execFileAsync('/usr/bin/ditto', [extractedApp, stagedApp], { timeout: 180000, encoding: 'utf8' });
    } finally {
      if (mounted && mountDir) {
        try {
          await execFileAsync('/usr/bin/hdiutil', ['detach', mountDir, '-quiet'], { timeout: 30000 });
        } catch {
          await execFileAsync('/usr/bin/hdiutil', ['detach', mountDir, '-force', '-quiet'], { timeout: 30000 }).catch(() => {});
        }
      }
      await rm(extractRoot, { recursive: true, force: true }).catch(() => {});
    }

    await stripQuarantineAttr(stagedApp);
    await verifyMacAppBundle(stagedApp, { expectedBundleId: currentBundleId, requireAsarIntegrity });

    const sh = buildDarwinSwapScript({
      pid,
      appBundle: resolved.appBundle,
      stagedApp,
      backupApp,
      stageRoot,
      errorFile,
      version,
      launchApp,
      waitForPidExit,
    });
    await writeFile(swapScript, sh, { mode: 0o755 });
  } catch (err) {
    await rm(stageRoot, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  if (typeof beforeQuit === 'function') {
    await beforeQuit();
  }
  const child = spawn('/bin/sh', [swapScript], { detached: true, stdio: 'ignore' });
  child.unref();
  if (typeof quitApp === 'function') {
    quitApp();
  }

  return {
    appBundle: resolved.appBundle,
    backupApp,
    stageRoot,
    swapScript,
  };
}
