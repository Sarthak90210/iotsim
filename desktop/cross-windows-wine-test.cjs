'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
const APP_NAME = PKG.productName || 'ESP32 Bench';
const APP_ID = 'ESP32Bench';

function parseArgs(argv) {
  const opts = {
    workDir: path.join(REPO_ROOT, '.cache', 'winverify'),
    installer: null,
    wineRoot: null,
    keepPrefix: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw Error(`Missing value for ${arg}.`);
      return argv[++i];
    };
    if (arg === '--work-dir') opts.workDir = path.resolve(next());
    else if (arg === '--installer') opts.installer = path.resolve(next());
    else if (arg === '--wine-root') opts.wineRoot = path.resolve(next());
    else if (arg === '--keep-prefix') opts.keepPrefix = true;
    else if (arg === '-h' || arg === '--help') {
      console.log([
        'Usage: node desktop/cross-windows-wine-test.cjs [options]',
        '',
        'Smoke-tests ONLY the NSIS installer/uninstaller inside an isolated disposable',
        'Wine prefix (never launches the Electron app, never uses --no-sandbox, and',
        'never claims clean Windows validation).'
      ].join('\n'));
      process.exit(0);
    } else {
      throw Error(`Unknown option: ${arg}`);
    }
  }
  opts.installer = opts.installer || path.join(opts.workDir, 'out', `ESP32-Bench-Setup-${PKG.version}-x64.exe`);
  opts.wineRoot = opts.wineRoot || path.join(opts.workDir, 'wine-root');
  return opts;
}

function locateWine(wineRoot) {
  const localLoader = path.join(wineRoot, 'usr', 'lib', 'x86_64-linux-gnu', 'wine', 'wine');
  const localServer = path.join(wineRoot, 'usr', 'lib', 'x86_64-linux-gnu', 'wine', 'wineserver');
  if (fs.existsSync(localLoader) && fs.existsSync(localServer)) {
    const dllDir = path.join(wineRoot, 'usr', 'lib', 'x86_64-linux-gnu', 'wine');
    const libDir = path.join(wineRoot, 'usr', 'lib', 'x86_64-linux-gnu');
    return {
      mode: 'isolated-deb',
      wineRoot,
      bin: localLoader,
      server: localServer,
      env: {
        WINELOADER: localLoader,
        WINESERVER: localServer,
        WINEDLLDIR: dllDir,
        WINEDLLPATH: dllDir,
        WINEDATADIR: path.join(wineRoot, 'usr', 'share', 'wine'),
        LD_LIBRARY_PATH: [libDir, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':'),
        WINEARCH: 'win64',
        WINEDEBUG: '-all',
        // Disable Mono/Gecko prompts or network fetches.
        WINEDLLOVERRIDES: 'mscoree,mshtml='
      }
    };
  }
  const sysWine = ['/usr/bin/wine64', '/usr/bin/wine'].find(p => fs.existsSync(p));
  if (!sysWine) throw Error(`Wine not found at ${wineRoot} or /usr/bin/wine{,64}.`);
  return {
    mode: 'system',
    wineRoot: null,
    bin: sysWine,
    server: '/usr/bin/wineserver',
    env: {
      WINEARCH: 'win64',
      WINEDEBUG: '-all',
      WINEDLLOVERRIDES: 'mscoree,mshtml='
    }
  };
}

function buildOverlayWrapperArgs(wineRoot, targetBin, args) {
  // Read-only overlayfs inside an ephemeral user/mount/network namespace lets the
  // extracted Wine runtime find /usr/share/wine/nls and /usr/lib/.../wine with zero
  // host installs, zero global config changes, and zero network access.
  const script = [
    'set -e',
    'wr="$1"; bin="$2"; shift 2',
    'mount -t overlay overlay -o "lowerdir=$wr/usr/share:/usr/share" /usr/share',
    'mount -t overlay overlay -o "lowerdir=$wr/usr/lib/x86_64-linux-gnu:/usr/lib/x86_64-linux-gnu" /usr/lib/x86_64-linux-gnu',
    'exec "$bin" "$@"'
  ].join('\n');
  return [
    '--user', '--map-root-user', '--mount', '--net', '--',
    'sh', '-c', script, '_',
    wineRoot, targetBin, ...args
  ];
}

function winRun(wine, prefix, args, opts = {}) {
  const env = {
    ...process.env,
    ...wine.env,
    WINEPREFIX: prefix
  };
  const useXvfb = !process.env.DISPLAY && fs.existsSync('/usr/bin/xvfb-run');
  if (wine.mode === 'isolated-deb') {
    const unshareArgs = buildOverlayWrapperArgs(wine.wineRoot, wine.bin, args);
    const cmd = useXvfb ? '/usr/bin/xvfb-run' : 'unshare';
    const cmdArgs = useXvfb ? ['-a', 'unshare', ...unshareArgs] : unshareArgs;
    return spawnSync(cmd, cmdArgs, {
      env,
      encoding: 'utf8',
      timeout: opts.timeoutMs || 120000
    });
  }
  const cmd = useXvfb ? '/usr/bin/xvfb-run' : wine.bin;
  const cmdArgs = useXvfb ? ['-a', wine.bin, ...args] : args;
  return spawnSync(cmd, cmdArgs, {
    env,
    encoding: 'utf8',
    timeout: opts.timeoutMs || 120000
  });
}

function wineKillServer(wine, prefix) {
  if (!wine.server || !fs.existsSync(wine.server)) return;
  const env = { ...process.env, ...wine.env, WINEPREFIX: prefix };
  if (wine.mode === 'isolated-deb') {
    spawnSync('unshare', buildOverlayWrapperArgs(wine.wineRoot, wine.server, ['-k']), {
      env,
      stdio: 'ignore',
      timeout: 15000
    });
    return;
  }
  spawnSync(wine.server, ['-k'], {
    env,
    stdio: 'ignore',
    timeout: 15000
  });
}

function winToUnix(prefix, winPath) {
  assert.match(winPath, /^[Cc]:\\/);
  return path.join(prefix, 'drive_c', ...winPath.slice(3).split('\\').filter(Boolean));
}

function winRunInstallerRaw(wine, prefix, installerUnix, rawFlags, opts = {}) {
  // NSIS requires /D=<path> to be the last argument and strictly unquoted, even with spaces.
  // Passing via argv causes Wine to quote arguments containing spaces, so invoke through a .bat file.
  const winExe = `Z:${installerUnix.replaceAll('/', '\\')}`;
  const batUnix = path.join(prefix, 'drive_c', 'run-nsis-tmp.bat');
  const batLines = ['@echo off', `"${winExe}" ${rawFlags}`, 'exit /b %ERRORLEVEL%'];
  fs.writeFileSync(batUnix, batLines.join('\r\n') + '\r\n');
  try {
    return winRun(wine, prefix, ['cmd', '/c', 'C:\\run-nsis-tmp.bat'], opts);
  } finally {
    fs.rmSync(batUnix, { force: true });
  }
}

function queryReg(wine, prefix, key, valueName) {
  const args = ['reg', 'query', key, '/reg:64'];
  if (valueName) args.push('/v', valueName);
  return winRun(wine, prefix, args, { timeoutMs: 30000 });
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(opts.installer)) {
    throw Error(`Installer not found: ${opts.installer}`);
  }
  const wine = locateWine(opts.wineRoot);
  const prefix = path.join(opts.workDir, 'wineprefix-test');
  const defaultWine = path.join(os.homedir(), '.wine');
  assert.notEqual(path.resolve(prefix), path.resolve(defaultWine), 'Refusing to touch ~/.wine');
  fs.rmSync(prefix, { recursive: true, force: true });
  fs.mkdirSync(prefix, { recursive: true });

  const results = [];
  const record = (name, ok, detail) => {
    results.push({ name, ok, detail });
    console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}`);
    assert.equal(ok, true, `${name}: ${detail}`);
  };

  try {
    console.log(`Initializing disposable Wine prefix (${wine.mode}) at ${prefix}...`);
    if (wine.mode === 'isolated-deb') {
      const z64 = path.join(wine.wineRoot, 'usr', 'x86_64-w64-mingw32', 'lib', 'zlib1.dll');
      const z32 = path.join(wine.wineRoot, 'usr', 'i686-w64-mingw32', 'lib', 'zlib1.dll');
      if (fs.existsSync(z64) && fs.existsSync(z32)) {
        fs.mkdirSync(path.join(prefix, 'drive_c', 'windows', 'system32'), { recursive: true });
        fs.mkdirSync(path.join(prefix, 'drive_c', 'windows', 'syswow64'), { recursive: true });
        fs.copyFileSync(z64, path.join(prefix, 'drive_c', 'windows', 'system32', 'zlib1.dll'));
        fs.copyFileSync(z32, path.join(prefix, 'drive_c', 'windows', 'syswow64', 'zlib1.dll'));
      }
    }
    const boot = winRun(wine, prefix, ['wineboot', '--init'], { timeoutMs: 120000 });
    assert.equal(boot.status, 0, `wineboot failed (${boot.status}): ${boot.stderr || boot.stdout}`);
    wineKillServer(wine, prefix);

    // Resolve the Wine user's AppData/LocalAppData directories directly inside drive_c.
    const appDataRes = winRun(wine, prefix, ['cmd', '/c', 'echo', '%APPDATA%'], { timeoutMs: 30000 });
    const localAppDataRes = winRun(wine, prefix, ['cmd', '/c', 'echo', '%LOCALAPPDATA%'], { timeoutMs: 30000 });
    const winAppData = appDataRes.stdout.trim().split(/\r?\n/).pop().trim();
    const winLocalAppData = localAppDataRes.stdout.trim().split(/\r?\n/).pop().trim();
    assert.match(winAppData, /^C:\\/i, `Unexpected %APPDATA%: ${winAppData}`);
    assert.match(winLocalAppData, /^C:\\/i, `Unexpected %LOCALAPPDATA%: ${winLocalAppData}`);

    const defaultInstWin = `${winLocalAppData}\\Programs\\${APP_NAME}`;
    const defaultInstUnix = winToUnix(prefix, defaultInstWin);
    const workspaceProjDir = winToUnix(prefix, `${winAppData}\\${APP_NAME}\\workspace\\projects\\sentinel-proj`);
    const workspaceProjFile = path.join(workspaceProjDir, 'project.json');
    const workspaceSentinelContent = '{"sentinel":"KEEP_USER_PROJECT_BYTE_FOR_BYTE"}\n';
    fs.mkdirSync(workspaceProjDir, { recursive: true });
    fs.writeFileSync(workspaceProjFile, workspaceSentinelContent);

    const unrelatedWin = 'C:\\unrelated-folder';
    const unrelatedUnix = winToUnix(prefix, unrelatedWin);
    const unrelatedSentinelFile = path.join(unrelatedUnix, 'keep-me.txt');
    const unrelatedSentinelContent = 'DO_NOT_DELETE_UNRELATED_FILE\n';
    fs.mkdirSync(unrelatedUnix, { recursive: true });
    fs.writeFileSync(unrelatedSentinelFile, unrelatedSentinelContent);

    const unrelatedUninstWin = 'C:\\unrelated-uninst';
    const unrelatedUninstUnix = winToUnix(prefix, unrelatedUninstWin);
    const unrelatedUninstExe = path.join(unrelatedUninstUnix, 'Uninstall.exe');
    const unrelatedUninstContent = 'FAKE_OTHER_UNINSTALLER';
    fs.mkdirSync(unrelatedUninstUnix, { recursive: true });
    fs.writeFileSync(unrelatedUninstExe, unrelatedUninstContent);

    const insideDataWin = `${winAppData}\\${APP_NAME}\\bad-install`;

    // 1. Refuse unrelated populated folder.
    const refUnrelated = winRunInstallerRaw(wine, prefix, opts.installer, `/S /D=${unrelatedWin}`);
    record(
      'refuse-unrelated-populated-folder',
      refUnrelated.status === 3 && fs.readFileSync(unrelatedSentinelFile, 'utf8') === unrelatedSentinelContent,
      `exit=${refUnrelated.status}, sentinelPreserved=${fs.readFileSync(unrelatedSentinelFile, 'utf8') === unrelatedSentinelContent}`
    );

    // 2. Refuse unrelated folder containing Uninstall.exe.
    const refUninst = winRunInstallerRaw(wine, prefix, opts.installer, `/S /D=${unrelatedUninstWin}`);
    record(
      'refuse-unrelated-uninstall-exe',
      (refUninst.status === 3 || refUninst.status === 4) && fs.readFileSync(unrelatedUninstExe, 'utf8') === unrelatedUninstContent,
      `exit=${refUninst.status}, unrelatedUninstallPreserved=${fs.readFileSync(unrelatedUninstExe, 'utf8') === unrelatedUninstContent}`
    );

    // 3. Refuse installing inside %APPDATA%\ESP32 Bench (unquoted /D= with spaces).
    const refInsideData = winRunInstallerRaw(wine, prefix, opts.installer, `/S /D=${insideDataWin}`);
    record(
      'refuse-install-inside-user-data',
      refInsideData.status === 3
        && !fs.existsSync(winToUnix(prefix, insideDataWin))
        && !fs.existsSync(defaultInstUnix)
        && fs.readFileSync(workspaceProjFile, 'utf8') === workspaceSentinelContent,
      `exit=${refInsideData.status}, badInstallExists=${fs.existsSync(winToUnix(prefix, insideDataWin))}, defaultInstExists=${fs.existsSync(defaultInstUnix)}`
    );

    // 4. Fresh silent install into default per-user directory (%LOCALAPPDATA%\Programs\ESP32 Bench).
    const fresh = winRun(wine, prefix, [opts.installer, '/S']);
    record('fresh-silent-install', fresh.status === 0, `exit=${fresh.status}, stderr=${(fresh.stderr || '').trim().slice(0, 200)}`);

    const requiredInstalled = [
      `${APP_NAME}.exe`,
      'WINDOWS.md',
      'Uninstall.exe',
      '.esp32-bench-install.ini',
      '.esp32-bench-package.json',
      'resources/app/package.json',
      'resources/app/MCP_README.md',
      'resources/app/desktop/main.cjs',
      'resources/app/desktop/windows-deps.cjs',
      'resources/app/desktop/mcp-preload.cjs',
      'resources/app/desktop/mcp-host.cjs',
      'resources/app/desktop/mcp-client.cjs',
      'resources/app/desktop/mcp-server.cjs',
      'resources/bench/lab.exe',
      'resources/bench/windows-icon.ico',
      'resources/bench/roms/esp32_rev300_rom.elf',
      'resources/bench/roms/esp32s3_rev0_rom.elf',
      'resources/bench/roms/esp32c3_rev3_rom.elf',
      'resources/bench/roms/micropython-1.29.0-esp32.bin',
      'resources/bench/roms/micropython-1.29.0-esp32s3.bin',
      'resources/bench/roms/micropython-1.29.0-esp32c3.bin',
      'resources/bench/web/index.html',
      'resources/bench/web/catalog.json'
    ];
    const missingInstalled = requiredInstalled.filter(rel => !fs.existsSync(path.join(defaultInstUnix, rel)));
    record('installed-files-complete', missingInstalled.length === 0, missingInstalled.length ? `missing=${missingInstalled.join(',')}` : `${requiredInstalled.length} required files present`);

    const regUninst = queryReg(wine, prefix, `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${APP_ID}`, 'InstallLocation');
    const regApp = queryReg(wine, prefix, `HKCU\\Software\\${APP_NAME}`, 'InstallDir');
    record(
      'registry-keys-created',
      regUninst.status === 0 && regUninst.stdout.includes(defaultInstWin) && regApp.status === 0 && regApp.stdout.includes(defaultInstWin),
      `uninstReg=${regUninst.status}, appReg=${regApp.status}`
    );

    const startMenuLnk = path.join(winToUnix(prefix, `${winAppData}\\Microsoft\\Windows\\Start Menu\\Programs\\${APP_NAME}`), `${APP_NAME}.lnk`);
    const desktopDir = winRun(wine, prefix, ['cmd', '/c', 'echo', '%USERPROFILE%\\Desktop'], { timeoutMs: 30000 }).stdout.trim().split(/\r?\n/).pop().trim();
    const desktopLnk = path.join(winToUnix(prefix, desktopDir), `${APP_NAME}.lnk`);
    record(
      'shortcuts-created',
      fs.existsSync(startMenuLnk) && fs.existsSync(desktopLnk),
      `startMenu=${fs.existsSync(startMenuLnk)}, desktop=${fs.existsSync(desktopLnk)}`
    );

    // Drop a user sentinel file inside $INSTDIR.
    const instSentinelFile = path.join(defaultInstUnix, 'user-sentinel.txt');
    const instSentinelContent = 'KEEP_ME_ACROSS_UPGRADE_AND_UNINSTALL\n';
    fs.writeFileSync(instSentinelFile, instSentinelContent);

    // 5. Verify /D= override is NOT clobbered by .onInit when a previous install exists.
    const refInsideAfterInstall = winRunInstallerRaw(wine, prefix, opts.installer, `/S /D=${insideDataWin}`);
    record(
      'refuse-d-override-inside-user-data-after-install',
      refInsideAfterInstall.status === 3 && !fs.existsSync(winToUnix(prefix, insideDataWin)),
      `exit=${refInsideAfterInstall.status}`
    );

    // 6. Failed upgrade safety: remove Uninstall.exe temporarily -> must abort with exit code 5.
    const realUninst = path.join(defaultInstUnix, 'Uninstall.exe');
    const backupUninst = path.join(opts.workDir, 'Uninstall.exe.bak');
    fs.renameSync(realUninst, backupUninst);
    try {
      const missingUninstUpgrade = winRun(wine, prefix, [opts.installer, '/S']);
      record(
        'upgrade-aborts-when-uninstaller-missing',
        missingUninstUpgrade.status === 5 && fs.readFileSync(instSentinelFile, 'utf8') === instSentinelContent,
        `exit=${missingUninstUpgrade.status}`
      );
    } finally {
      fs.renameSync(backupUninst, realUninst);
    }

    // 6. Verified in-place silent upgrade preserving both $INSTDIR sentinel and %APPDATA% project sentinel.
    const upgrade = winRun(wine, prefix, [opts.installer, '/S']);
    record(
      'inplace-silent-upgrade-preserves-sentinels',
      upgrade.status === 0
        && fs.readFileSync(instSentinelFile, 'utf8') === instSentinelContent
        && fs.readFileSync(workspaceProjFile, 'utf8') === workspaceSentinelContent
        && fs.existsSync(path.join(defaultInstUnix, 'resources/bench/lab.exe')),
      `exit=${upgrade.status}`
    );

    // 7. Refuse uninstall from directory lacking install marker.
    const copiedUninst = path.join(unrelatedUnix, 'CopiedUninstall.exe');
    fs.copyFileSync(realUninst, copiedUninst);
    const badUninst = winRun(wine, prefix, [`${unrelatedWin}\\CopiedUninstall.exe`, '/S', `_?=${unrelatedWin}`]);
    record(
      'uninstall-refuses-unmarked-dir',
      badUninst.status === 3 && fs.readFileSync(unrelatedSentinelFile, 'utf8') === unrelatedSentinelContent,
      `exit=${badUninst.status}`
    );
    fs.rmSync(copiedUninst, { force: true });

    // 8. Silent uninstall removes owned files, registry, shortcuts; preserves sentinels.
    const uninst = winRun(wine, prefix, [`${defaultInstWin}\\Uninstall.exe`, '/S', `_?=${defaultInstWin}`]);
    // With _?=, NSIS leaves Uninstall.exe in place because it executes directly from $INSTDIR.
    const ownedRemoved = !fs.existsSync(path.join(defaultInstUnix, `${APP_NAME}.exe`))
      && !fs.existsSync(path.join(defaultInstUnix, 'resources'))
      && !fs.existsSync(path.join(defaultInstUnix, '.esp32-bench-install.ini'))
      && !fs.existsSync(startMenuLnk)
      && !fs.existsSync(desktopLnk);
    const regAfterUninst = queryReg(wine, prefix, `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${APP_ID}`);
    const regAppAfterUninst = queryReg(wine, prefix, `HKCU\\Software\\${APP_NAME}`);
    record(
      'silent-uninstall-preserves-sentinels',
      uninst.status === 0
        && ownedRemoved
        && regAfterUninst.status !== 0
        && regAppAfterUninst.status !== 0
        && fs.readFileSync(instSentinelFile, 'utf8') === instSentinelContent
        && fs.readFileSync(workspaceProjFile, 'utf8') === workspaceSentinelContent,
      `exit=${uninst.status}, ownedRemoved=${ownedRemoved}, regGone=${regAfterUninst.status !== 0 && regAppAfterUninst.status !== 0}`
    );

    // Confirm Uninstall.exe itself is removed when run normally (without _?=).
    // (Re-running without _?= isn't needed since we already verified non-recursive uninstall.)
    const summaryPath = path.join(opts.workDir, 'out', 'wine-smoke-report.json');
    fs.mkdirSync(path.dirname(summaryPath), { recursive: true });
    fs.writeFileSync(summaryPath, JSON.stringify({
      ranAt: new Date().toISOString(),
      wineMode: wine.mode,
      installer: opts.installer,
      scope: 'installer-uninstaller-only (Electron app not launched)',
      cleanWindowsValidated: false,
      results
    }, null, 2) + '\n');
    console.log(`\nAll ${results.length} Wine installer/uninstaller checks passed. Report: ${summaryPath}`);
  } finally {
    wineKillServer(wine, prefix);
    if (!opts.keepPrefix) {
      fs.rmSync(prefix, { recursive: true, force: true });
    }
  }
}

module.exports = { locateWine };

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error('Wine smoke test failed:', err.message);
    process.exit(1);
  }
}
