'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const deps = require('./windows-deps.cjs');
const build = require('./build.cjs');
const cross = require('./cross-windows.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');
const BUILD_SCRIPT = path.join(REPO_ROOT, 'desktop', 'build.cjs');
const NSI_SCRIPT = path.join(REPO_ROOT, 'desktop', 'windows-installer.nsi');
const ICON_FILE = path.join(REPO_ROOT, 'desktop', 'windows-icon.ico');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createWindowsFixture(baseDir) {
  const fixture = path.join(baseDir, 'stage');
  fs.mkdirSync(path.join(fixture, 'resources', 'app', 'desktop'), { recursive: true });
  fs.mkdirSync(path.join(fixture, 'resources', 'bench', 'roms'), { recursive: true });
  fs.mkdirSync(path.join(fixture, 'resources', 'bench', 'web'), { recursive: true });
  fs.mkdirSync(path.join(fixture, 'resources', 'bench', 'arduino', 'libraries'), { recursive: true });
  fs.mkdirSync(path.join(fixture, 'resources', 'bench', 'examples'), { recursive: true });
  fs.writeFileSync(path.join(fixture, 'ESP32 Bench.exe'), 'fixture-exe');
  fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(fixture, 'resources', 'app', 'package.json'));
  fs.copyFileSync(path.join(REPO_ROOT, 'desktop', 'main.cjs'), path.join(fixture, 'resources', 'app', 'desktop', 'main.cjs'));
  fs.copyFileSync(path.join(REPO_ROOT, 'desktop', 'laptop-browser.cjs'), path.join(fixture, 'resources', 'app', 'desktop', 'laptop-browser.cjs'));
  fs.copyFileSync(path.join(REPO_ROOT, 'desktop', 'windows-deps.cjs'), path.join(fixture, 'resources', 'app', 'desktop', 'windows-deps.cjs'));
  fs.writeFileSync(path.join(fixture, 'resources', 'bench', 'lab.exe'), 'fixture-lab');
  fs.copyFileSync(ICON_FILE, path.join(fixture, 'resources', 'bench', 'windows-icon.ico'));
  fs.writeFileSync(path.join(fixture, 'resources', 'bench', 'roms', 'esp32_rev300_rom.elf'), 'rom');
  fs.writeFileSync(path.join(fixture, 'resources', 'bench', 'roms', 'esp32s3_rev0_rom.elf'), 'rom');
  fs.writeFileSync(path.join(fixture, 'resources', 'bench', 'roms', 'esp32c3_rev3_rom.elf'), 'rom');
  fs.writeFileSync(path.join(fixture, 'resources', 'bench', 'roms', 'micropython-1.29.0-esp32.bin'), 'mp');
  fs.writeFileSync(path.join(fixture, 'resources', 'bench', 'roms', 'micropython-1.29.0-esp32s3.bin'), 'mp');
  fs.writeFileSync(path.join(fixture, 'resources', 'bench', 'roms', 'micropython-1.29.0-esp32c3.bin'), 'mp');
  fs.writeFileSync(path.join(fixture, 'resources', 'bench', 'web', 'index.html'), '<!doctype html>');
  fs.writeFileSync(path.join(fixture, 'resources', 'bench', 'web', 'catalog.json'), '{}');
  fs.writeFileSync(path.join(fixture, 'resources', 'bench', 'web', 'file with spaces.txt'), 'ok');
  fs.writeFileSync(path.join(fixture, 'resources', 'bench', 'web', 'price_$100.txt'), 'ok');
  fs.writeFileSync(path.join(fixture, 'WINDOWS.md'), '# Fixture\n');
  build.writePackageMarker(fixture, { productName: 'ESP32 Bench', version: '1.0.0', platform: 'win32', arch: 'x64' });
  return fixture;
}

test('windows-deps resolves Windows paths, overrides, runtime DLLs, and NSIS without hardcoded paths', () => {
  const tmp = makeTempDir('eb-deps-test-');
  try {
    const fakeLocal = path.join(tmp, 'LocalAppData');
    const fakePf = path.join(tmp, 'ProgramFiles');
    const fakePf86 = path.join(tmp, 'ProgramFilesX86');
    const fakePathDir = path.join(tmp, 'bin');
    const fakeWin = path.join(tmp, 'WindowsDir');
    const sys32 = path.join(fakeWin, 'System32');
    fs.mkdirSync(fakePathDir, { recursive: true });
    fs.mkdirSync(sys32, { recursive: true });

    const cliInPath = path.join(fakePathDir, 'arduino-cli.exe');
    fs.writeFileSync(cliInPath, 'x');
    assert.equal(deps.findArduinoCli({ PATH: fakePathDir }, 'win32'), cliInPath);
    assert.equal(deps.findArduinoCli({ Path: fakePathDir }, 'win32'), cliInPath);

    const cliOverride = path.join(tmp, 'custom-cli.exe');
    fs.writeFileSync(cliOverride, 'x');
    assert.equal(deps.findArduinoCli({ ARDUINO_CLI: cliOverride, PATH: fakePathDir }, 'win32'), cliOverride);

    const staleOverride = path.join(tmp, 'does-not-exist.exe');
    assert.equal(deps.findArduinoCli({ ARDUINO_CLI: staleOverride, PATH: fakePathDir }, 'win32'), cliInPath);

    const ideCli = path.join(fakeLocal, 'Programs', 'Arduino IDE', 'resources', 'app', 'lib', 'backend', 'resources', 'arduino-cli.exe');
    fs.mkdirSync(path.dirname(ideCli), { recursive: true });
    fs.writeFileSync(ideCli, 'x');
    assert.equal(deps.findArduinoCli({ LOCALAPPDATA: fakeLocal }, 'win32'), ideCli);

    const pfCli = path.join(fakePf, 'Arduino IDE', 'resources', 'app', 'lib', 'backend', 'resources', 'arduino-cli.exe');
    fs.mkdirSync(path.dirname(pfCli), { recursive: true });
    fs.writeFileSync(pfCli, 'x');
    assert.equal(deps.findArduinoCli({ ProgramFiles: fakePf }, 'win32'), pfCli);

    const pf86Cli = path.join(fakePf86, 'Arduino IDE', 'resources', 'app', 'lib', 'backend', 'resources', 'arduino-cli.exe');
    fs.mkdirSync(path.dirname(pf86Cli), { recursive: true });
    fs.writeFileSync(pf86Cli, 'x');
    assert.equal(deps.findArduinoCli({ 'ProgramFiles(x86)': fakePf86 }, 'win32'), pf86Cli);

    assert.equal(deps.findArduinoCli({}, 'win32'), null);

    let vc = deps.checkWindowsRuntime({ SystemRoot: fakeWin }, 'win32');
    assert.equal(vc.ok, false);
    assert.match(vc.detail, /vcruntime140\.dll/);
    assert.match(vc.detail, /vcruntime140_1\.dll/);
    assert.match(vc.detail, /ucrtbase\.dll/);
    for (const dll of ['vcruntime140.dll', 'vcruntime140_1.dll', 'ucrtbase.dll']) {
      fs.writeFileSync(path.join(sys32, dll), 'x');
    }
    vc = deps.checkWindowsRuntime({ SystemRoot: fakeWin }, 'win32');
    assert.equal(vc.ok, true);
    assert.equal(deps.checkWindowsRuntime({}, 'win32').ok, false);
    assert.equal(deps.checkWindowsRuntime({}, 'linux'), null);

    const fakeNsis = path.join(tmp, 'makensis.exe');
    fs.writeFileSync(fakeNsis, 'x');
    assert.equal(deps.findNsis({ MAKENSIS: fakeNsis }, 'win32'), fakeNsis);
    assert.equal(deps.findNsis({}, 'win32'), null);

    // Mock arduino-cli core list --format json (object and bare-array shapes).
    const mockCli = path.join(tmp, 'mock-cli.sh');
    fs.writeFileSync(mockCli, '#!/bin/sh\nprintf \'%s\\n\' "$MOCK_CORES"\n', { mode: 0o755 });
    const installed = deps.checkEsp32Core(mockCli, {
      ...process.env,
      MOCK_CORES: JSON.stringify({ platforms: [{ id: 'esp32:esp32', installed_version: '3.3.5' }] })
    });
    assert.equal(installed.ok, true);
    assert.equal(installed.version, '3.3.5');

    const bareArray = deps.checkEsp32Core(mockCli, {
      ...process.env,
      MOCK_CORES: JSON.stringify([{ ID: 'esp32:esp32', installed: '3.3.5' }])
    });
    assert.equal(bareArray.ok, true);
    assert.equal(bareArray.version, '3.3.5');

    const missingCore = deps.checkEsp32Core(mockCli, {
      ...process.env,
      MOCK_CORES: JSON.stringify({ platforms: [] })
    });
    assert.equal(missingCore.ok, false);
    assert.match(missingCore.setup, /esp32:esp32/);

    const [, lx106, avr] = deps.checkBoardCores(mockCli, {
      ...process.env,
      MOCK_CORES: JSON.stringify({ platforms: [
        {id:'esp8266:esp8266', installed_version:'3.1.2'}, {id:'arduino:avr', installed_version:'1.8.8'}
      ] })
    });
    assert.equal(lx106.version, '3.1.2');
    assert.match(lx106.setup, /esp8266:esp8266@3\.1\.2 --additional-urls/);
    assert.equal(avr.ok, true);
    assert.equal(avr.version,'1.8.8');
    assert.ok(deps.checkBoardCores(null).every(c => !c.required && !c.ok));
    assert.ok(deps.checkBoardCores(mockCli,{...process.env,MOCK_CORES:'bad json'}).every(c => !c.ok && c.detail.includes('core list')));
    assert.equal(deps.checkNode().ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('windows-deps formatExitCodeHint handles both unsigned 3221225781 and signed -1073741515', () => {
  assert.equal((-1073741515) >>> 0, 0xC0000135);
  assert.equal(3221225781 >>> 0, 0xC0000135);
  for (const code of [3221225781, -1073741515, 0xC0000135]) {
    const hint = deps.formatExitCodeHint(code, null, 'win32');
    assert.match(hint, /0xC0000135/);
    assert.match(hint, /-1073741515/);
    assert.match(hint, /vcruntime140\.dll/i);
    assert.match(hint, /vcruntime140_1\.dll/i);
    assert.match(hint, /Microsoft\.VCRedist\.2015\+\.x64/);
  }
  assert.equal(deps.formatExitCodeHint(-1073741515, null, 'linux'), 'Process exited with code -1073741515.');
  assert.equal(deps.formatExitCodeHint(null, 'SIGTERM', 'win32'), 'Process terminated by signal SIGTERM.');
  assert.equal(deps.formatExitCodeHint(42, null, 'win32'), 'Process exited with code 42.');
});

test('build.cjs assertSafeOutputDir rejects unsafe paths and preserves sentinels', () => {
  const tmp = makeTempDir('eb-safe-out-');
  try {
    const fakeHome = path.join(tmp, 'home');
    const fakeRepo = path.join(fakeHome, 'Code', 'simulation');
    const fakeProjects = path.join(fakeRepo, 'projects', 'personal');
    const fakeDist = path.join(fakeRepo, 'dist');
    fs.mkdirSync(fakeProjects, { recursive: true });
    fs.mkdirSync(fakeDist, { recursive: true });
    const ctx = { repoRoot: fakeRepo, homeDirs: [fakeHome], env: { HOME: fakeHome } };

    // Sentinel in unrelated non-empty directory.
    const unrelated = path.join(tmp, 'unrelated');
    fs.mkdirSync(unrelated, { recursive: true });
    const unrelatedSentinel = path.join(unrelated, 'keep-me.txt');
    fs.writeFileSync(unrelatedSentinel, 'DO_NOT_DELETE');

    // Sentinel in fake personal project.
    const projSentinel = path.join(fakeProjects, 'project.json');
    fs.writeFileSync(projSentinel, '{"keep":true}');

    // Symlink targets.
    const emptyTarget = path.join(tmp, 'empty-target');
    fs.mkdirSync(emptyTarget, { recursive: true });
    const symlinkDir = path.join(tmp, 'link-to-empty');
    fs.symlinkSync(emptyTarget, symlinkDir);
    const symlinkChild = path.join(symlinkDir, 'nested');
    const symlinkToProjects = path.join(tmp, 'link-to-projects');
    fs.symlinkSync(fakeProjects, symlinkToProjects);

    // Regular file instead of directory.
    const regularFile = path.join(tmp, 'file.txt');
    fs.writeFileSync(regularFile, 'not-a-dir');

    const refused = [
      path.parse(tmp).root,
      fakeHome,
      path.join(fakeHome, 'Code'),
      path.dirname(fakeHome),
      fakeRepo,
      path.join(fakeRepo, 'projects'),
      fakeProjects,
      path.join(fakeRepo, 'web'),
      fakeDist,
      path.join(fakeDist, 'pkg', 'nested'),
      unrelated,
      symlinkDir,
      symlinkChild,
      symlinkToProjects,
      regularFile
    ];
    for (const bad of refused) {
      assert.throws(() => build.assertSafeOutputDir(bad, ctx), `Expected refusal for ${bad}`);
    }

    // Forged marker containing path traversal.
    const traversalDir = path.join(tmp, 'forged-traversal');
    fs.mkdirSync(traversalDir, { recursive: true });
    fs.writeFileSync(path.join(traversalDir, 'keep.txt'), 'SAFE');
    fs.writeFileSync(path.join(traversalDir, build.PACKAGE_MARKER), JSON.stringify({
      generator: build.PACKAGE_GENERATOR,
      schemaVersion: build.PACKAGE_SCHEMA_VERSION,
      dirs: [],
      files: ['../escape.txt'],
      symlinks: []
    }));
    assert.throws(() => build.assertSafeOutputDir(traversalDir, ctx), /unsafe entry/);

    // Forged marker missing an unrelated sentinel file.
    const extraDir = path.join(tmp, 'generated-with-extra');
    fs.mkdirSync(path.join(extraDir, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(extraDir, 'resources', 'app.txt'), 'app');
    build.writePackageMarker(extraDir, { platform: 'linux', arch: 'x64' });
    // Untouched generated tree is accepted.
    assert.equal(build.assertSafeOutputDir(extraDir, ctx), fs.realpathSync(extraDir));
    // Dropping a sentinel inside the generated tree triggers refusal.
    const insideSentinel = path.join(extraDir, 'notes.txt');
    fs.writeFileSync(insideSentinel, 'USER_NOTE');
    assert.throws(() => build.assertSafeOutputDir(extraDir, ctx), /unrelated or untracked file/);

    // New and empty dirs outside checkout are allowed.
    assert.ok(build.assertSafeOutputDir(path.join(tmp, 'fresh-out'), ctx));
    assert.ok(build.assertSafeOutputDir(emptyTarget, ctx));
    assert.ok(build.assertSafeOutputDir(path.join(fakeDist, 'esp32-bench-win32-x64'), ctx));

    // Verify CLI refuses non-empty unrelated dir and preserves sentinel byte-for-byte.
    const fakeLab = path.join(tmp, 'fake-lab');
    fs.writeFileSync(fakeLab, 'bin');
    const cliResult = spawnSync(
      process.execPath,
      [BUILD_SCRIPT, '--package', '--skip-cargo', '--lab-bin', fakeLab, '--out', unrelated],
      { encoding: 'utf8' }
    );
    assert.notEqual(cliResult.status, 0);
    assert.match(cliResult.stderr, /Refusing to overwrite non-empty directory/);
    assert.equal(fs.readFileSync(unrelatedSentinel, 'utf8'), 'DO_NOT_DELETE');
    assert.equal(fs.readFileSync(projSentinel, 'utf8'), '{"keep":true}');
    assert.equal(fs.readFileSync(insideSentinel, 'utf8'), 'USER_NOTE');

    // Also test real CLI refusal on repo projects dir and symlink.
    const projCli = spawnSync(
      process.execPath,
      [BUILD_SCRIPT, '--package', '--skip-cargo', '--lab-bin', fakeLab, '--out', path.join(REPO_ROOT, 'projects')],
      { encoding: 'utf8' }
    );
    assert.notEqual(projCli.status, 0);
    assert.match(projCli.stderr, /Refusing/);

    const symCli = spawnSync(
      process.execPath,
      [BUILD_SCRIPT, '--package', '--skip-cargo', '--lab-bin', fakeLab, '--out', symlinkDir],
      { encoding: 'utf8' }
    );
    assert.notEqual(symCli.status, 0);
    assert.match(symCli.stderr, /symlink/i);

    // Installer output path checks.
    const installerSym = path.join(tmp, 'inst-link.exe');
    fs.symlinkSync(path.join(tmp, 'target.exe'), installerSym);
    assert.throws(() => build.assertSafeInstallerOut(installerSym, ctx), /symlink/i);
    assert.throws(() => build.assertSafeInstallerOut(unrelated, ctx), /directory/i);
    assert.throws(() => build.assertSafeInstallerOut(path.join(fakeProjects, 'setup.exe'), ctx), /projects/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('windows-installer.nsi has no recursive/wildcard deletions and compiles strictly with manifests', () => {
  const nsiText = fs.readFileSync(NSI_SCRIPT, 'utf8');
  assert.doesNotMatch(nsiText, /^\s*RMDir\s+\/r\b/im, 'NSIS script must not contain RMDir /r');
  assert.doesNotMatch(nsiText, /^\s*File\s+\/r\b/im, 'NSIS script must not contain File /r fallback');
  assert.doesNotMatch(nsiText, /^\s*Delete\s+"[^"]*\*[^"]*"/im, 'NSIS script must not contain wildcard Delete');
  assert.doesNotMatch(nsiText, /overwriting application files/i, 'NSIS script must not ignore failed upgrade uninstaller');
  assert.doesNotMatch(nsiText, /^\s*StrCpy\s+\$INSTDIR\s+"\$PrevDir"/im, 'NSIS .onInit must not overwrite /D= with $PrevDir (use InstallDirRegKey)');

  const nsis = deps.checkNsis();
  assert.equal(nsis.ok, true, `NSIS must be installed for compile tests: ${nsis.detail}`);

  const tmp = makeTempDir('eb-nsis-test-');
  try {
    const fixture = createWindowsFixture(tmp);
    const outExe = path.join(tmp, 'ESP32-Bench-Setup-test.exe');
    execFileSync(
      process.execPath,
      [BUILD_SCRIPT, '--installer-only', '--stage-dir', fixture, '--installer-out', outExe, '--compressor', 'lzma'],
      { stdio: 'pipe' }
    );
    assert.ok(fs.statSync(outExe).size > 0);

    // Check generated manifests directly for safety.
    const manifestDir = path.join(tmp, 'manifests');
    fs.mkdirSync(manifestDir, { recursive: true });
    const manifest = build.buildNsisManifests(fixture, manifestDir);
    const installNsh = fs.readFileSync(manifest.installNsh, 'utf8');
    const uninstallNsh = fs.readFileSync(manifest.uninstallNsh, 'utf8');
    assert.doesNotMatch(uninstallNsh, /RMDir\s+\/r/i);
    assert.doesNotMatch(uninstallNsh, /\*/);
    assert.match(installNsh, /file with spaces\.txt/);
    assert.match(installNsh, /File "\/oname=price_\$\$100\.txt" ".*\/price_\$100\.txt"/);
    assert.match(uninstallNsh, /Delete "\$INSTDIR\\resources\\bench\\web\\price_\$\$100\.txt"/);
    assert.match(uninstallNsh, /Delete "\$INSTDIR\\\.esp32-bench-package\.json"/);

    // Negative: missing INSTALL_FILES_NSH.
    const noInstallManifest = spawnSync(
      nsis.path,
      ['-V3', '-WX', `-DSTAGE_DIR=${fixture}`, `-DOUT_FILE=${path.join(tmp, 'a.exe')}`, `-DUNINSTALL_FILES_NSH=${manifest.uninstallNsh}`, NSI_SCRIPT],
      { encoding: 'utf8' }
    );
    assert.notEqual(noInstallManifest.status, 0);
    assert.match(noInstallManifest.stdout + noInstallManifest.stderr, /INSTALL_FILES_NSH is required/);

    // Negative: missing UNINSTALL_FILES_NSH.
    const noUninstallManifest = spawnSync(
      nsis.path,
      ['-V3', '-WX', `-DSTAGE_DIR=${fixture}`, `-DOUT_FILE=${path.join(tmp, 'b.exe')}`, `-DINSTALL_FILES_NSH=${manifest.installNsh}`, NSI_SCRIPT],
      { encoding: 'utf8' }
    );
    assert.notEqual(noUninstallManifest.status, 0);
    assert.match(noUninstallManifest.stdout + noUninstallManifest.stderr, /UNINSTALL_FILES_NSH is required/);

    // Negative: non-existent manifest path.
    const missingManifestFile = spawnSync(
      nsis.path,
      [
        '-V3', '-WX',
        `-DSTAGE_DIR=${fixture}`,
        `-DOUT_FILE=${path.join(tmp, 'c.exe')}`,
        `-DINSTALL_FILES_NSH=${path.join(tmp, 'nope-in.nsh')}`,
        `-DUNINSTALL_FILES_NSH=${manifest.uninstallNsh}`,
        NSI_SCRIPT
      ],
      { encoding: 'utf8' }
    );
    assert.notEqual(missingManifestFile.status, 0);
    assert.match(missingManifestFile.stdout + missingManifestFile.stderr, /Missing INSTALL_FILES_NSH/);

    // Negative: missing required staged files.
    for (const rel of ['resources/bench/lab.exe', 'ESP32 Bench.exe', 'resources/app/desktop/windows-deps.cjs']) {
      const badFixture = createWindowsFixture(path.join(tmp, 'bad-' + path.basename(rel)));
      fs.rmSync(path.join(badFixture, rel));
      const res = spawnSync(
        process.execPath,
        [BUILD_SCRIPT, '--installer-only', '--stage-dir', badFixture, '--installer-out', path.join(tmp, 'bad.exe'), '--compressor', 'zlib'],
        { encoding: 'utf8' }
      );
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, new RegExp(rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }

    // Negative: --installer-only without --stage-dir.
    const noStage = spawnSync(process.execPath, [BUILD_SCRIPT, '--installer-only'], { encoding: 'utf8' });
    assert.notEqual(noStage.status, 0);
    assert.match(noStage.stderr, /requires --stage-dir/);

    // Negative: symlink inside staging directory rejected before NSIS runs.
    const symFixture = createWindowsFixture(path.join(tmp, 'sym-stage'));
    fs.symlinkSync(path.join(symFixture, 'WINDOWS.md'), path.join(symFixture, 'link.md'));
    const symRes = spawnSync(
      process.execPath,
      [BUILD_SCRIPT, '--installer-only', '--stage-dir', symFixture, '--installer-out', path.join(tmp, 'sym.exe'), '--compressor', 'zlib'],
      { encoding: 'utf8' }
    );
    assert.notEqual(symRes.status, 0);
    assert.match(symRes.stderr, /symlinks/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('cross-windows.cjs validates scratch paths, resource limits, MCP/AVR assets, and PE headers', () => {
  const tmp = makeTempDir('eb-cross-test-');
  try {
    // Reject unsafe scratch locations.
    for (const bad of [
      REPO_ROOT,
      path.join(REPO_ROOT, 'dist'),
      path.join(REPO_ROOT, 'dist', 'esp32-bench-win32-x64'),
      path.join(REPO_ROOT, 'projects'),
      path.join(REPO_ROOT, 'web'),
      os.homedir(),
      path.parse(REPO_ROOT).root
    ]) {
      assert.throws(() => cross.assertSafeScratchPath(bad, 'scratch path'), `Expected refusal for ${bad}`);
    }
    const sym = path.join(tmp, 'sym-work');
    fs.symlinkSync(tmp, sym);
    assert.throws(() => cross.assertSafeScratchPath(sym, 'scratch path'), /symlink/i);
    assert.ok(cross.assertSafeScratchPath(path.join(REPO_ROOT, '.cache', 'winverify'), 'scratch path'));
    assert.ok(cross.assertSafeScratchPath(path.join(tmp, 'custom-scratch'), 'scratch path'));

    // Resource cap on cargo jobs and compressor validation.
    assert.equal(cross.parseArgs([]).jobs, 2);
    assert.equal(cross.parseArgs(['--jobs', '1']).jobs, 1);
    assert.throws(() => cross.parseArgs(['--jobs', '3']), /Invalid --jobs/);
    assert.throws(() => cross.parseArgs(['--compressor', 'bzip2']), /Unsupported --compressor/);
    assert.throws(() => cross.parseArgs(['--max-scratch-gb', '0']), /Invalid --max-scratch-gb/);

    // Ensure MCP runtime assets are explicitly tracked.
    for (const rel of [
      'desktop/mcp-preload.cjs',
      'desktop/mcp-host.cjs',
      'desktop/mcp-client.cjs',
      'desktop/mcp-server.cjs'
    ]) {
      assert.ok(cross.REQUIRED_APP_FILES.includes(rel), `Missing MCP app file requirement: ${rel}`);
    }
    for (const rel of [
      'resources/app/MCP_README.md',
      'resources/app/desktop/mcp-server.cjs'
    ]) {
      assert.ok(cross.REQUIRED_EXTRA_STAGE_FILES.includes(rel), `Missing extra stage check: ${rel}`);
    }

    // Minimal synthetic PE32 and PE32+ headers.
    const makePe = (machine, optMagic) => {
      const buf = Buffer.alloc(256);
      buf[0] = 0x4d; buf[1] = 0x5a;
      buf.writeUInt32LE(0x80, 0x3c);
      buf.write('PE\0\0', 0x80, 'ascii');
      buf.writeUInt16LE(machine, 0x84);
      buf.writeUInt16LE(optMagic, 0x98);
      return buf;
    };
    const pe64 = path.join(tmp, 'sample64.exe');
    const pe32 = path.join(tmp, 'sample32.exe');
    fs.writeFileSync(pe64, makePe(0x8664, 0x20b));
    fs.writeFileSync(pe32, makePe(0x014c, 0x10b));
    assert.deepEqual(cross.parsePeHeader(pe64), { machineHex: '0x8664', peFormat: 'PE32+' });
    assert.deepEqual(cross.parsePeHeader(pe32), { machineHex: '0x014c', peFormat: 'PE32' });
    const notPe = path.join(tmp, 'notpe.bin');
    fs.writeFileSync(notPe, 'hello');
    assert.throws(() => cross.parsePeHeader(notPe), /not a valid PE file/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
