'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const build = require('./build.cjs');
const deps = require('./windows-deps.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
const ELECTRON_PKG = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'node_modules', 'electron', 'package.json'), 'utf8'));
const ELECTRON_CHECKSUMS = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'node_modules', 'electron', 'checksums.json'), 'utf8'));

const APP_NAME = PKG.productName || 'ESP32 Bench';
const TARGET_TRIPLE = 'x86_64-pc-windows-gnu';
const REQUIRED_APP_FILES = [
  'package.json',
  'MCP_README.md',
  'desktop/main.cjs',
  'desktop/windows-deps.cjs',
  'desktop/mcp-preload.cjs',
  'desktop/mcp-host.cjs',
  'desktop/mcp-client.cjs',
  'desktop/mcp-server.cjs',
  'desktop/laptop-browser.cjs',
  'desktop/laptop-browser-preload.cjs',
  'desktop/laptop-browser.html',
  'desktop/laptop-browser-page.js'
];
const REQUIRED_BENCH_DIRS = ['web', 'arduino', 'roms', 'examples'];
const REQUIRED_EXTRA_STAGE_FILES = [
  'resources/app/MCP_README.md',
  'resources/app/desktop/mcp-preload.cjs',
  'resources/app/desktop/mcp-host.cjs',
  'resources/app/desktop/mcp-client.cjs',
  'resources/app/desktop/mcp-server.cjs',
  'resources/app/desktop/laptop-browser.cjs',
  'resources/app/desktop/laptop-browser-preload.cjs',
  'resources/app/desktop/laptop-browser.html',
  'resources/app/desktop/laptop-browser-page.js'
];
const MINGW_DEBS = [
  'binutils-mingw-w64-base',
  'binutils-mingw-w64-x86-64',
  'mingw-w64-common',
  'mingw-w64-x86-64-dev',
  'gcc-mingw-w64-base',
  'gcc-mingw-w64-x86-64-win32-runtime',
  'gcc-mingw-w64-x86-64-win32'
];
const DISALLOWED_LAB_DLL_PATTERNS = [
  /^libgcc/i,
  /^libwinpthread/i,
  /^libstdc\+\+/i,
  /^vcruntime/i,
  /^msvcp/i
];

function parseArgs(argv) {
  const opts = {
    workDir: path.join(REPO_ROOT, '.cache', 'winverify'),
    stageDir: null,
    installerOut: null,
    jobs: 2,
    compressor: 'lzma',
    bundle: false,
    skipCargo: false,
    skipInstaller: false,
    maxScratchGb: 7
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw Error(`Missing value for ${arg}.`);
      return argv[++i];
    };
    if (arg === '--work-dir') opts.workDir = path.resolve(next());
    else if (arg === '--stage-dir') opts.stageDir = path.resolve(next());
    else if (arg === '--installer-out') opts.installerOut = path.resolve(next());
    else if (arg === '--jobs') opts.jobs = Number(next());
    else if (arg === '--compressor') opts.compressor = next();
    else if (arg === '--bundle') opts.bundle = true;
    else if (arg === '--skip-cargo') opts.skipCargo = true;
    else if (arg === '--skip-installer') opts.skipInstaller = true;
    else if (arg === '--max-scratch-gb') opts.maxScratchGb = Number(next());
    else if (arg === '-h' || arg === '--help') {
      console.log([
        'Usage: node desktop/cross-windows.cjs [options]',
        '',
        'Builds an unsigned Windows x64 package and NSIS installer from Linux using',
        'isolated scratch storage (default: .cache/winverify). Never touches dist/,',
        'projects/, or global toolchain configuration.',
        '',
        'Options:',
        '  --work-dir <dir>        Scratch directory (default: .cache/winverify)',
        '  --stage-dir <dir>       Staging directory (default: <work-dir>/stage)',
        '  --installer-out <file>  Installer path (default: <work-dir>/out/ESP32-Bench-Setup-<ver>-x64.exe)',
        '  --jobs <1|2>            Cargo compile jobs, capped at 2 (default: 2)',
        '  --compressor <lzma|zlib> NSIS compression method (default: lzma)',
        '  --bundle                Run desktop/bundle-mcp.cjs before staging (default: false)',
        '  --skip-cargo            Reuse existing cross-compiled lab.exe in <work-dir>/target',
        '  --skip-installer        Stage and inspect PE binaries without compiling NSIS',
        '  --max-scratch-gb <num>  Fail if scratch exceeds limit in GiB (default: 7)'
      ].join('\n'));
      process.exit(0);
    } else {
      throw Error(`Unknown option: ${arg}`);
    }
  }
  if (!Number.isInteger(opts.jobs) || opts.jobs < 1 || opts.jobs > 2) {
    throw Error(`Invalid --jobs ${opts.jobs}: expected 1 or 2.`);
  }
  if (!['lzma', 'zlib'].includes(opts.compressor)) {
    throw Error(`Unsupported --compressor ${opts.compressor}: expected lzma or zlib.`);
  }
  if (!Number.isFinite(opts.maxScratchGb) || opts.maxScratchGb <= 0) {
    throw Error(`Invalid --max-scratch-gb ${opts.maxScratchGb}.`);
  }
  opts.stageDir = opts.stageDir || path.join(opts.workDir, 'stage');
  opts.installerOut = opts.installerOut || path.join(opts.workDir, 'out', `ESP32-Bench-Setup-${PKG.version}-x64.exe`);
  return opts;
}

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function isSameOrInside(candidate, base) {
  const rel = path.relative(base, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function assertSafeScratchPath(targetPath, label) {
  const raw = path.resolve(targetPath);
  const st = lstatOrNull(raw);
  if (st && st.isSymbolicLink()) {
    throw Error(`Refusing symlink ${label}: ${raw}`);
  }
  const distDir = path.join(REPO_ROOT, 'dist');
  const projectsDir = path.join(REPO_ROOT, 'projects');
  if (raw === REPO_ROOT || raw === path.parse(raw).root || raw === os.homedir()) {
    throw Error(`Refusing unsafe ${label}: ${raw}`);
  }
  if (isSameOrInside(raw, distDir)) {
    throw Error(`Refusing ${label} inside dist/ (keep packaged Linux build untouched): ${raw}`);
  }
  if (isSameOrInside(raw, projectsDir)) {
    throw Error(`Refusing ${label} inside projects/: ${raw}`);
  }
  const cacheDir = path.join(REPO_ROOT, '.cache');
  if (isSameOrInside(raw, REPO_ROOT) && !isSameOrInside(raw, cacheDir)) {
    throw Error(`Refusing ${label} inside checkout outside .cache/: ${raw}`);
  }
  return raw;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    while (true) {
      const bytes = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytes === 0) break;
      hash.update(buf.subarray(0, bytes));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function dirSizeBytes(dirPath) {
  let total = 0;
  if (!fs.existsSync(dirPath)) return 0;
  const stack = [dirPath];
  while (stack.length) {
    const cur = stack.pop();
    const entries = fs.readdirSync(cur, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(full);
      } else {
        total += fs.lstatSync(full).size;
      }
    }
  }
  return total;
}

function checkScratchBudget(workDir, maxScratchGb) {
  const bytes = dirSizeBytes(workDir);
  const gib = bytes / (1024 ** 3);
  if (gib >= maxScratchGb) {
    throw Error(`Scratch directory ${workDir} is ${gib.toFixed(2)} GiB, exceeding limit of ${maxScratchGb} GiB.`);
  }
  return { bytes, gib: Number(gib.toFixed(3)) };
}

function downloadFile(url, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  fs.rmSync(tmp, { force: true });
  execFileSync('curl', ['-fSL', '-o', tmp, url], { stdio: 'inherit' });
  fs.renameSync(tmp, dest);
}

function verifySha256(filePath, expectedHex, label) {
  const actual = sha256File(filePath);
  if (actual.toLowerCase() !== expectedHex.toLowerCase()) {
    throw Error(`SHA256 mismatch for ${label}: expected ${expectedHex}, got ${actual}.`);
  }
  return actual;
}

function parseSha256File(filePath) {
  const text = fs.readFileSync(filePath, 'utf8').trim();
  const match = text.match(/^([0-9a-fA-F]{64})\b/);
  if (!match) throw Error(`Could not parse SHA256 digest from ${filePath}.`);
  return match[1].toLowerCase();
}

function findInPath(cmd) {
  return deps.findExecutableInPath([cmd], process.env, process.platform);
}

function ensureMingwToolchain(workDir) {
  const sysGcc = findInPath('x86_64-w64-mingw32-gcc');
  const sysObjdump = findInPath('x86_64-w64-mingw32-objdump');
  if (sysGcc && sysObjdump) {
    return {
      gcc: sysGcc,
      objdump: sysObjdump,
      binDir: path.dirname(sysGcc),
      source: 'system'
    };
  }

  const binDir = path.join(workDir, 'bin');
  const mingwRoot = path.join(workDir, 'mingw-root');
  const wrapperGcc = path.join(binDir, 'x86_64-w64-mingw32-gcc');
  const objdumpLink = path.join(binDir, 'x86_64-w64-mingw32-objdump');
  if (!fs.existsSync(path.join(mingwRoot, 'usr', 'bin', 'x86_64-w64-mingw32-gcc-win32'))) {
    console.log('Downloading MinGW-w64 packages locally (no system install)...');
    const debsDir = path.join(workDir, 'debs-mingw');
    fs.rmSync(debsDir, { recursive: true, force: true });
    fs.mkdirSync(debsDir, { recursive: true });
    fs.mkdirSync(mingwRoot, { recursive: true });
    try {
      execFileSync('apt-get', ['download', ...MINGW_DEBS], { cwd: debsDir, stdio: 'inherit' });
      const debs = fs.readdirSync(debsDir).filter(f => f.endsWith('.deb')).sort();
      for (const deb of debs) {
        execFileSync('dpkg-deb', ['-x', path.join(debsDir, deb), mingwRoot], { stdio: 'inherit' });
      }
    } finally {
      fs.rmSync(debsDir, { recursive: true, force: true });
    }
  }

  const gccBase = path.join(mingwRoot, 'usr', 'lib', 'gcc', 'x86_64-w64-mingw32');
  const gccVerDirs = fs.readdirSync(gccBase).filter(name => fs.statSync(path.join(gccBase, name)).isDirectory()).sort();
  if (!gccVerDirs.length) throw Error(`Could not find GCC version dir under ${gccBase}.`);
  const gccDir = path.join(gccBase, gccVerDirs[0]);

  fs.mkdirSync(binDir, { recursive: true });
  const wrapper = [
    '#!/bin/sh',
    `export GCC_EXEC_PREFIX="${mingwRoot}/usr/lib/gcc/"`,
    `export COMPILER_PATH="${mingwRoot}/usr/x86_64-w64-mingw32/bin:${mingwRoot}/usr/bin:${gccDir}"`,
    `export LIBRARY_PATH="${gccDir}:${mingwRoot}/usr/x86_64-w64-mingw32/lib:${mingwRoot}/usr/lib/x86_64-w64-mingw32"`,
    `exec "${mingwRoot}/usr/bin/x86_64-w64-mingw32-gcc-win32" \\`,
    `  -B"${mingwRoot}/usr/x86_64-w64-mingw32/bin" \\`,
    `  -B"${mingwRoot}/usr/bin" \\`,
    `  -B"${gccDir}" \\`,
    `  -L"${gccDir}" \\`,
    `  -L"${mingwRoot}/usr/x86_64-w64-mingw32/lib" \\`,
    '  "$@"'
  ].join('\n') + '\n';
  fs.writeFileSync(wrapperGcc, wrapper, { mode: 0o755 });

  for (const tool of ['ar', 'ranlib', 'objdump', 'nm', 'readelf', 'strip', 'dlltool', 'as', 'ld', 'windres', 'strings']) {
    const src = path.join(mingwRoot, 'usr', 'bin', `x86_64-w64-mingw32-${tool}`);
    if (fs.existsSync(src)) {
      const dst = path.join(binDir, `x86_64-w64-mingw32-${tool}`);
      fs.rmSync(dst, { force: true });
      fs.symlinkSync(src, dst);
    }
  }
  return { gcc: wrapperGcc, objdump: objdumpLink, binDir, source: 'isolated-deb' };
}

function getHostRustVersion() {
  const out = execFileSync('rustc', ['--version'], { encoding: 'utf8' }).trim();
  const m = out.match(/^rustc\s+(\d+\.\d+\.\d+)/);
  if (!m) throw Error(`Could not determine rustc version from: ${out}`);
  return { version: m[1], full: out };
}

function ensureRustToolchain(workDir) {
  const localRustc = path.join(workDir, 'rust-toolchain', 'bin', 'rustc');
  if (fs.existsSync(localRustc)) {
    const ver = execFileSync(localRustc, ['--version'], { encoding: 'utf8' }).trim();
    const targetLib = path.join(workDir, 'rust-toolchain', 'lib', 'rustlib', TARGET_TRIPLE);
    if (fs.existsSync(targetLib)) {
      return { rustc: localRustc, version: ver, source: 'isolated-official' };
    }
  }

  // Check if host rustc already has the Windows GNU target installed (e.g., via rustup).
  const sysroot = execFileSync('rustc', ['--print', 'sysroot'], { encoding: 'utf8' }).trim();
  if (fs.existsSync(path.join(sysroot, 'lib', 'rustlib', TARGET_TRIPLE))) {
    return {
      rustc: findInPath('rustc') || 'rustc',
      version: execFileSync('rustc', ['--version'], { encoding: 'utf8' }).trim(),
      source: 'system'
    };
  }

  // Download matching official rustc + linux rust-std + windows-gnu rust-std into isolated prefix.
  const host = getHostRustVersion();
  const ver = host.version;
  const dlDir = path.join(workDir, 'downloads');
  const tcDir = path.join(workDir, 'rust-toolchain');
  fs.mkdirSync(dlDir, { recursive: true });
  fs.mkdirSync(tcDir, { recursive: true });

  const components = [
    `rustc-${ver}-x86_64-unknown-linux-gnu`,
    `rust-std-${ver}-x86_64-unknown-linux-gnu`,
    `rust-std-${ver}-${TARGET_TRIPLE}`
  ];
  for (const comp of components) {
    const archive = path.join(dlDir, `${comp}.tar.xz`);
    const shaFile = `${archive}.sha256`;
    const url = `https://static.rust-lang.org/dist/${comp}.tar.xz`;
    if (!fs.existsSync(archive)) {
      console.log(`Downloading ${comp}.tar.xz...`);
      downloadFile(url, archive);
    }
    downloadFile(`${url}.sha256`, shaFile);
    verifySha256(archive, parseSha256File(shaFile), comp);

    const extractTmp = path.join(dlDir, `extract-${comp}`);
    fs.rmSync(extractTmp, { recursive: true, force: true });
    fs.mkdirSync(extractTmp, { recursive: true });
    try {
      execFileSync('tar', ['-xJf', archive, '-C', extractTmp], { stdio: 'inherit' });
      execFileSync(path.join(extractTmp, comp, 'install.sh'), [`--prefix=${tcDir}`, '--disable-ldconfig'], { stdio: 'inherit' });
    } finally {
      fs.rmSync(extractTmp, { recursive: true, force: true });
    }
    if (!comp.includes(TARGET_TRIPLE)) {
      fs.rmSync(archive, { force: true });
      fs.rmSync(shaFile, { force: true });
    }
  }
  fs.rmSync(path.join(tcDir, 'share'), { recursive: true, force: true });

  return {
    rustc: localRustc,
    version: execFileSync(localRustc, ['--version'], { encoding: 'utf8' }).trim(),
    source: 'isolated-official'
  };
}

function ensureElectronWin32(workDir) {
  const version = ELECTRON_PKG.version;
  const zipName = `electron-v${version}-win32-x64.zip`;
  const expectedSha = ELECTRON_CHECKSUMS[zipName];
  if (!expectedSha) {
    throw Error(`Checksum for ${zipName} not found in node_modules/electron/checksums.json.`);
  }
  const dlDir = path.join(workDir, 'downloads');
  const zipPath = path.join(dlDir, zipName);
  if (!fs.existsSync(zipPath)) {
    const url = `https://github.com/electron/electron/releases/download/v${version}/${zipName}`;
    console.log(`Downloading official Electron runtime ${zipName}...`);
    downloadFile(url, zipPath);
  }
  const actualSha = verifySha256(zipPath, expectedSha, zipName);

  const extractDir = path.join(workDir, 'electron-win32-x64');
  const versionFile = path.join(extractDir, 'version');
  const needsExtract = !fs.existsSync(path.join(extractDir, 'electron.exe'))
    || !fs.existsSync(versionFile)
    || fs.readFileSync(versionFile, 'utf8').trim() !== version;
  if (needsExtract) {
    fs.rmSync(extractDir, { recursive: true, force: true });
    fs.mkdirSync(extractDir, { recursive: true });
    execFileSync('unzip', ['-q', zipPath, '-d', extractDir], { stdio: 'inherit' });
  }
  return { version, zipName, zipPath, sha256: actualSha, extractDir };
}

function parsePeHeader(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const mz = Buffer.alloc(64);
    fs.readSync(fd, mz, 0, 64, 0);
    if (mz[0] !== 0x4d || mz[1] !== 0x5a) {
      throw Error(`${filePath} is not a valid PE file (missing MZ header).`);
    }
    const peOffset = mz.readUInt32LE(0x3c);
    const header = Buffer.alloc(26);
    fs.readSync(fd, header, 0, 26, peOffset);
    if (header.toString('ascii', 0, 4) !== 'PE\0\0') {
      throw Error(`${filePath} is missing PE signature.`);
    }
    const machine = header.readUInt16LE(4);
    const optMagic = header.readUInt16LE(24);
    return {
      machineHex: `0x${machine.toString(16).padStart(4, '0')}`,
      peFormat: optMagic === 0x20b ? 'PE32+' : optMagic === 0x10b ? 'PE32' : `0x${optMagic.toString(16)}`
    };
  } finally {
    fs.closeSync(fd);
  }
}

function inspectPeImports(objdumpPath, filePath) {
  const res = spawnSync(
    'bash',
    ['-c', 'set -o pipefail; "$1" -p "$2" | { grep -F "DLL Name:" || test $? -eq 1; }', '_', objdumpPath, filePath],
    { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }
  );
  if (res.status !== 0) {
    throw Error(`objdump failed for ${filePath} (exit ${res.status}): ${(res.stderr || '').trim()}`);
  }
  const dlls = [];
  for (const line of (res.stdout || '').split(/\r?\n/)) {
    const m = line.match(/DLL Name:\s*(.+)\s*$/);
    if (m) dlls.push(m[1].trim());
  }
  return [...new Set(dlls)].sort((a, b) => a.localeCompare(b));
}

function verifyPeBinary(objdumpPath, filePath, expectedMachineHex, expectedPeFormat) {
  const pe = parsePeHeader(filePath);
  if (pe.machineHex !== expectedMachineHex || pe.peFormat !== expectedPeFormat) {
    throw Error(`Unexpected PE format for ${filePath}: got ${pe.peFormat} ${pe.machineHex}, expected ${expectedPeFormat} ${expectedMachineHex}.`);
  }
  const dlls = inspectPeImports(objdumpPath, filePath);
  return { ...pe, sizeBytes: fs.statSync(filePath).size, sha256: sha256File(filePath), dlls };
}

function buildLabExe(workDir, rust, mingw, jobs) {
  const targetDir = path.join(workDir, 'target');
  const labExe = path.join(targetDir, TARGET_TRIPLE, 'release', 'lab.exe');
  const env = {
    ...process.env,
    PATH: `${mingw.binDir}:${path.dirname(rust.rustc)}:${process.env.PATH || ''}`,
    RUSTC: rust.rustc,
    CARGO_BUILD_JOBS: String(jobs),
    CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER: mingw.gcc
  };
  const cargoArgs = [
    'build',
    '--locked',
    '--release',
    '--manifest-path', path.join(REPO_ROOT, 'lab', 'Cargo.toml'),
    '--target', TARGET_TRIPLE,
    '--target-dir', targetDir,
    '-j', String(jobs)
  ];
  // Prefer offline mode if registry cache already contains locked crates.
  const offlineRes = spawnSync('cargo', [...cargoArgs.slice(0, 2), '--offline', ...cargoArgs.slice(2)], {
    env,
    stdio: 'inherit'
  });
  if (offlineRes.status !== 0) {
    console.log('Retrying cargo build without --offline...');
    execFileSync('cargo', cargoArgs, { env, stdio: 'inherit' });
  }
  if (!fs.existsSync(labExe)) throw Error(`Cargo completed without creating ${labExe}.`);
  return labExe;
}

function assertNoSymlinks(dirPath) {
  const stack = [dirPath];
  while (stack.length) {
    const cur = stack.pop();
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isSymbolicLink()) {
        throw Error(`Staging directory must not contain symlinks: ${full}`);
      }
      if (entry.isDirectory()) stack.push(full);
    }
  }
}

function stageWindowsPackage(stageDir, electron, labExe) {
  assertSafeScratchPath(stageDir, 'stage directory');
  if (fs.existsSync(stageDir)) {
    const entries = fs.readdirSync(stageDir);
    if (entries.length > 0) {
      build.verifyExistingPackageTree(stageDir);
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
  }
  const resources = path.join(stageDir, 'resources');
  const appDir = path.join(resources, 'app');
  const benchDir = path.join(resources, 'bench');
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(benchDir, { recursive: true });

  fs.cpSync(electron.extractDir, stageDir, { recursive: true });
  fs.renameSync(path.join(stageDir, 'electron.exe'), path.join(stageDir, `${APP_NAME}.exe`));
  fs.rmSync(path.join(resources, 'default_app.asar'), { force: true });

  for (const rel of REQUIRED_APP_FILES) {
    const src = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(src)) throw Error(`Missing required app file: ${src}`);
    const dst = path.join(appDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.cpSync(src, dst);
  }
  for (const name of REQUIRED_BENCH_DIRS) {
    const src = path.join(REPO_ROOT, name);
    if (!fs.existsSync(src)) throw Error(`Missing required asset directory: ${src}`);
    fs.cpSync(src, path.join(benchDir, name), { recursive: true });
  }
  fs.copyFileSync(labExe, path.join(benchDir, 'lab.exe'));

  const iconFile = path.join(REPO_ROOT, 'desktop', 'windows-icon.ico');
  if (fs.existsSync(iconFile)) {
    fs.copyFileSync(iconFile, path.join(benchDir, 'windows-icon.ico'));
  }
  const windowsDoc = path.join(REPO_ROOT, 'WINDOWS.md');
  if (fs.existsSync(windowsDoc)) {
    fs.copyFileSync(windowsDoc, path.join(stageDir, 'WINDOWS.md'));
  }

  assertNoSymlinks(stageDir);
  const marker = build.writePackageMarker(stageDir, {
    productName: APP_NAME,
    version: PKG.version,
    platform: 'win32',
    arch: 'x64'
  });

  build.verifyStage(stageDir);
  const missingExtra = REQUIRED_EXTRA_STAGE_FILES.filter(rel => !fs.existsSync(path.join(stageDir, rel)));
  if (missingExtra.length) {
    throw Error(`Windows staging directory is missing MCP/AVR assets:\n  - ${missingExtra.join('\n  - ')}`);
  }
  return { fileCount: marker.files.length, dirCount: marker.dirs.length };
}

function compileInstaller(stageDir, installerOut, compressor) {
  assertSafeScratchPath(installerOut, 'installer output');
  // desktop/build.cjs enforces installerOut outside the checkout (or inside dist/).
  // Compile via build.cjs into an OS temp directory, then move to installerOut so dist/ stays untouched.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'esp32-bench-cross-nsis-'));
  try {
    const tmpExe = path.join(tmpDir, path.basename(installerOut));
    execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'desktop', 'build.cjs'),
        '--installer-only',
        '--stage-dir', stageDir,
        '--installer-out', tmpExe,
        '--compressor', compressor,
        '--arch', 'x64'
      ],
      { stdio: 'inherit' }
    );
    fs.mkdirSync(path.dirname(installerOut), { recursive: true });
    fs.copyFileSync(tmpExe, installerOut);
    fs.rmSync(tmpExe, { force: true });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function main() {
  if (process.platform !== 'linux') {
    throw Error('desktop/cross-windows.cjs is intended for cross-building on Linux.');
  }
  const opts = parseArgs(process.argv.slice(2));
  assertSafeScratchPath(opts.workDir, 'work directory');
  assertSafeScratchPath(opts.stageDir, 'stage directory');
  assertSafeScratchPath(opts.installerOut, 'installer output');
  fs.mkdirSync(opts.workDir, { recursive: true });

  if (opts.bundle) {
    console.log('Rebuilding MCP & AVR bundles via desktop/bundle-mcp.cjs...');
    require('./bundle-mcp.cjs')();
  }

  const mingw = ensureMingwToolchain(opts.workDir);
  const rust = ensureRustToolchain(opts.workDir);
  const electron = ensureElectronWin32(opts.workDir);

  let labExe;
  if (opts.skipCargo) {
    labExe = path.join(opts.workDir, 'target', TARGET_TRIPLE, 'release', 'lab.exe');
    if (!fs.existsSync(labExe)) throw Error(`--skip-cargo passed, but ${labExe} does not exist.`);
  } else {
    console.log(`Cross-compiling lab.exe for ${TARGET_TRIPLE} with ${opts.jobs} compile job(s)...`);
    labExe = buildLabExe(opts.workDir, rust, mingw, opts.jobs);
  }

  const labPe = verifyPeBinary(mingw.objdump, labExe, '0x8664', 'PE32+');
  const unexpectedDlls = labPe.dlls.filter(dll => DISALLOWED_LAB_DLL_PATTERNS.some(re => re.test(dll)));
  if (unexpectedDlls.length) {
    throw Error(`lab.exe imports non-system runtime DLLs that are not bundled: ${unexpectedDlls.join(', ')}`);
  }

  console.log(`Staging unsigned Windows x64 package into ${opts.stageDir}...`);
  const stageStats = stageWindowsPackage(opts.stageDir, electron, labExe);
  const electronPe = verifyPeBinary(mingw.objdump, path.join(opts.stageDir, `${APP_NAME}.exe`), '0x8664', 'PE32+');

  let installerPe = null;
  if (!opts.skipInstaller) {
    console.log(`Compiling per-user NSIS installer (${opts.compressor}) -> ${opts.installerOut}...`);
    compileInstaller(opts.stageDir, opts.installerOut, opts.compressor);
    installerPe = verifyPeBinary(mingw.objdump, opts.installerOut, '0x014c', 'PE32');
  }

  const scratch = checkScratchBudget(opts.workDir, opts.maxScratchGb);
  const report = {
    generatedAt: new Date().toISOString(),
    productName: APP_NAME,
    version: PKG.version,
    signed: false,
    cleanWindowsValidated: false,
    targetTriple: TARGET_TRIPLE,
    jobs: opts.jobs,
    compressor: opts.compressor,
    toolchains: {
      mingwSource: mingw.source,
      rustSource: rust.source,
      rustcVersion: rust.version,
      electronVersion: electron.version,
      electronZipSha256: electron.sha256,
      nsis: deps.checkNsis()
    },
    stage: {
      dir: opts.stageDir,
      ...stageStats
    },
    binaries: {
      labExe,
      labPe,
      electronExe: path.join(opts.stageDir, `${APP_NAME}.exe`),
      electronPe,
      installerExe: opts.skipInstaller ? null : opts.installerOut,
      installerPe
    },
    scratch
  };

  const reportDir = path.join(opts.workDir, 'out');
  fs.mkdirSync(reportDir, { recursive: true });
  const reportPath = path.join(reportDir, 'build-report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');

  console.log('\n=== Cross-build summary ===');
  console.log(`Stage:     ${opts.stageDir} (${stageStats.fileCount} files, ${stageStats.dirCount} dirs)`);
  console.log(`lab.exe:   ${labPe.peFormat} ${labPe.machineHex}, ${labPe.sizeBytes} bytes, DLLs: ${labPe.dlls.join(', ')}`);
  console.log(`App .exe:  ${electronPe.peFormat} ${electronPe.machineHex}, ${electronPe.sizeBytes} bytes, Electron v${electron.version}`);
  if (installerPe) {
    console.log(`Installer: ${opts.installerOut} (${installerPe.peFormat} ${installerPe.machineHex}, ${installerPe.sizeBytes} bytes, sha256=${installerPe.sha256})`);
  }
  console.log(`Scratch:   ${scratch.gib} GiB (limit: ${opts.maxScratchGb} GiB)`);
  console.log(`Report:    ${reportPath}`);
}

module.exports = {
  parseArgs,
  assertSafeScratchPath,
  parsePeHeader,
  REQUIRED_APP_FILES,
  REQUIRED_EXTRA_STAGE_FILES,
  DISALLOWED_LAB_DLL_PATTERNS
};

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error('Cross-build failed:', err.message);
    process.exit(1);
  }
}
