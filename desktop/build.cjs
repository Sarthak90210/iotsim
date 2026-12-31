'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { checkNsis, inspectDependencies } = require('./windows-deps.cjs');

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const lab = path.join(root, 'lab');
const target = path.join(lab, 'target');
const APP_NAME = pkg.productName || 'ESP32 Bench';
const APP_ID = 'ESP32Bench';
const PACKAGE_MARKER = '.esp32-bench-package.json';
const PACKAGE_GENERATOR = 'esp32-bench/desktop/build.cjs';
const PACKAGE_SCHEMA_VERSION = 1;

function parseArgs(argv) {
  const opts = {
    package: false,
    windowsInstaller: false,
    installerOnly: false,
    skipCargo: false,
    checkWindowsDeps: false,
    out: null,
    stageDir: null,
    installerOut: null,
    labBin: null,
    arch: process.arch,
    compressor: 'lzma'
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw Error(`Missing value for ${arg}.`);
      return argv[++i];
    };
    if (arg === '--package') opts.package = true;
    else if (arg === '--windows-installer') opts.windowsInstaller = true;
    else if (arg === '--installer-only') { opts.installerOnly = true; opts.windowsInstaller = true; opts.skipCargo = true; }
    else if (arg === '--skip-cargo') opts.skipCargo = true;
    else if (arg === '--check-windows-deps') opts.checkWindowsDeps = true;
    else if (arg === '--out') opts.out = path.resolve(next());
    else if (arg === '--stage-dir') opts.stageDir = path.resolve(next());
    else if (arg === '--installer-out') opts.installerOut = path.resolve(next());
    else if (arg === '--lab-bin') opts.labBin = path.resolve(next());
    else if (arg === '--arch') opts.arch = next();
    else if (arg === '--compressor') opts.compressor = next();
    else if (arg === '-h' || arg === '--help') {
      console.log([
        'Usage: node desktop/build.cjs [options]',
        '',
        'Options:',
        '  --package                 Build release package for host OS/arch into dist/ (or --out)',
        '  --windows-installer       Compile per-user NSIS Windows installer from staged Windows package',
        '  --installer-only          Compile NSIS installer from --stage-dir without running cargo or staging',
        '  --stage-dir <dir>         Existing Windows staging directory for --installer-only',
        '  --installer-out <file>    Output installer .exe path',
        '  --out <dir>               Override package output directory (must be new, empty, or verified package tree)',
        '  --lab-bin <path>          Use prebuilt lab/lab.exe binary with --skip-cargo',
        '  --skip-cargo              Skip cargo build (requires existing binary or --installer-only)',
        '  --arch <x64|arm64>        Target architecture (default: host arch)',
        '  --compressor <lzma|zlib>  NSIS compression method (default: lzma)',
        '  --check-windows-deps      Report Windows build and runtime dependency status'
      ].join('\n'));
      process.exit(0);
    } else {
      throw Error(`Unknown option: ${arg}`);
    }
  }
  if (!['x64', 'arm64'].includes(opts.arch)) throw Error(`Unsupported architecture: ${opts.arch} (expected x64 or arm64).`);
  if (!['lzma', 'zlib'].includes(opts.compressor)) throw Error(`Unsupported compressor: ${opts.compressor} (expected lzma or zlib).`);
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

function realpathIfExists(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isSameOrInside(candidate, base) {
  const rel = path.relative(base, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isStrictAncestor(candidate, targetPath) {
  const rel = path.relative(candidate, targetPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolveWithExistingAncestor(rawPath) {
  const resolved = path.resolve(rawPath);
  const missing = [];
  let cur = resolved;
  while (true) {
    const st = lstatOrNull(cur);
    if (st) {
      if (st.isSymbolicLink()) {
        throw Error(`Refusing symlink path in output location: ${cur}`);
      }
      const realBase = fs.realpathSync(cur);
      return missing.length ? path.join(realBase, ...missing.reverse()) : realBase;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return resolved;
    missing.push(path.basename(cur));
    cur = parent;
  }
}

function hasSymlinkComponent(targetPath, stopRoot) {
  let cur = path.resolve(targetPath);
  const resolvedStop = path.resolve(stopRoot);
  while (true) {
    const st = lstatOrNull(cur);
    if (st && st.isSymbolicLink()) return cur;
    if (cur === resolvedStop) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function collectHomeDirs(env = process.env) {
  const homes = new Set();
  for (const candidate of [os.homedir(), env.HOME, env.USERPROFILE]) {
    if (!candidate) continue;
    homes.add(path.resolve(candidate));
    homes.add(realpathIfExists(candidate));
  }
  return [...homes];
}

function walkTree(baseDir, options = {}) {
  const includeMarker = options.includeMarker !== false;
  const dirs = [];
  const files = [];
  const symlinks = [];
  function visit(rel) {
    const abs = rel ? path.join(baseDir, rel) : baseDir;
    const entries = fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const childRel = (rel ? path.join(rel, entry.name) : entry.name).replaceAll('\\', '/');
      if (!includeMarker && childRel === PACKAGE_MARKER) continue;
      if (entry.isSymbolicLink()) {
        symlinks.push(childRel);
      } else if (entry.isDirectory()) {
        dirs.push(childRel);
        visit(childRel);
      } else {
        files.push(childRel);
      }
    }
  }
  visit('');
  return { dirs, files, symlinks };
}

function isSafeRelativeEntry(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || rel.includes('\\')) return false;
  if (path.posix.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return false;
  const parts = rel.split('/');
  return parts.every(part => part !== '' && part !== '.' && part !== '..');
}

function verifyExistingPackageTree(dir) {
  const markerPath = path.join(dir, PACKAGE_MARKER);
  const markerStat = lstatOrNull(markerPath);
  if (!markerStat || !markerStat.isFile() || markerStat.isSymbolicLink()) {
    throw Error(`Refusing to overwrite non-empty directory without ${PACKAGE_MARKER}: ${dir}`);
  }
  let marker;
  try {
    marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  } catch (err) {
    throw Error(`Refusing to overwrite directory with unreadable ${PACKAGE_MARKER} (${dir}): ${err.message}`);
  }
  if (
    !marker ||
    marker.generator !== PACKAGE_GENERATOR ||
    marker.schemaVersion !== PACKAGE_SCHEMA_VERSION ||
    !Array.isArray(marker.dirs) ||
    !Array.isArray(marker.files) ||
    !Array.isArray(marker.symlinks)
  ) {
    throw Error(`Refusing to overwrite directory whose ${PACKAGE_MARKER} does not prove it is a dedicated generated package tree: ${dir}`);
  }
  const declaredDirs = new Set();
  const declaredFiles = new Set();
  const declaredSymlinks = new Set();
  for (const [list, set] of [
    [marker.dirs, declaredDirs],
    [marker.files, declaredFiles],
    [marker.symlinks, declaredSymlinks]
  ]) {
    for (const rel of list) {
      if (!isSafeRelativeEntry(rel)) {
        throw Error(`Refusing to overwrite directory with unsafe entry "${rel}" in ${PACKAGE_MARKER}: ${dir}`);
      }
      set.add(rel);
    }
  }
  const actual = walkTree(dir, { includeMarker: false });
  for (const rel of actual.dirs) {
    if (!declaredDirs.has(rel)) {
      throw Error(`Refusing to delete unrelated or untracked directory "${rel}" in ${dir}`);
    }
  }
  for (const rel of actual.files) {
    if (!declaredFiles.has(rel)) {
      throw Error(`Refusing to delete unrelated or untracked file "${rel}" in ${dir}`);
    }
  }
  for (const rel of actual.symlinks) {
    if (!declaredSymlinks.has(rel)) {
      throw Error(`Refusing to delete unrelated or untracked symlink "${rel}" in ${dir}`);
    }
  }
  return marker;
}

function writePackageMarker(outDir, meta) {
  const tree = walkTree(outDir, { includeMarker: false });
  const marker = {
    generator: PACKAGE_GENERATOR,
    schemaVersion: PACKAGE_SCHEMA_VERSION,
    productName: meta.productName || APP_NAME,
    version: meta.version || pkg.version,
    platform: meta.platform,
    arch: meta.arch,
    dirs: tree.dirs,
    files: tree.files,
    symlinks: tree.symlinks
  };
  fs.writeFileSync(path.join(outDir, PACKAGE_MARKER), JSON.stringify(marker, null, 2) + '\n');
  return marker;
}

function assertSafeOutputDir(dir, context = {}) {
  const repoRoot = path.resolve(context.repoRoot || root);
  const repoReal = realpathIfExists(repoRoot);
  const distReal = path.join(repoReal, 'dist');
  const distRaw = path.join(repoRoot, 'dist');
  const env = context.env || process.env;
  const homes = context.homeDirs || collectHomeDirs(env);

  if (!dir || typeof dir !== 'string') {
    throw Error('Output directory must be a non-empty path.');
  }
  const raw = path.resolve(dir);
  const parsedRaw = path.parse(raw);
  if (raw === parsedRaw.root) {
    throw Error(`Refusing to use filesystem root as output directory: ${raw}`);
  }

  // Reject if the target path itself (or any existing component above its deepest existing ancestor)
  // is a symlink, unless it matches a known OS temp alias like /var -> /private/var outside the leaf.
  const targetStat = lstatOrNull(raw);
  if (targetStat) {
    if (targetStat.isSymbolicLink()) {
      throw Error(`Refusing symlink output directory: ${raw}`);
    }
    if (!targetStat.isDirectory()) {
      throw Error(`Refusing non-directory output path: ${raw}`);
    }
  }

  // Also reject any symlink strictly inside repoRoot (or inside the immediate user-supplied parent)
  // and resolve the canonical path via the deepest existing ancestor.
  const canonical = resolveWithExistingAncestor(raw);
  const parsedCanonical = path.parse(canonical);
  if (canonical === parsedCanonical.root) {
    throw Error(`Refusing to use filesystem root as output directory: ${canonical}`);
  }

  // Reject symlinks anywhere along raw when the raw path overlaps the checkout.
  const repoSymlink = hasSymlinkComponent(raw, path.dirname(raw));
  if (repoSymlink) {
    throw Error(`Refusing symlink path in output location: ${repoSymlink}`);
  }

  for (const checkPath of new Set([raw, canonical])) {
    if (checkPath === repoRoot || checkPath === repoReal) {
      throw Error(`Refusing to overwrite repository root: ${checkPath}`);
    }
    if (isStrictAncestor(checkPath, repoRoot) || isStrictAncestor(checkPath, repoReal)) {
      throw Error(`Refusing to use ancestor of repository checkout as output directory: ${checkPath}`);
    }
    if (checkPath === distRaw || checkPath === distReal) {
      throw Error(`Refusing to overwrite dist root directly: ${checkPath}`);
    }
    if (isSameOrInside(checkPath, repoRoot) || isSameOrInside(checkPath, repoReal)) {
      const baseDist = isSameOrInside(checkPath, distReal) ? distReal : distRaw;
      const inDist = isSameOrInside(checkPath, baseDist) && checkPath !== baseDist;
      if (!inDist) {
        throw Error(`Refusing to use path inside repository checkout outside dist/: ${checkPath}`);
      }
      // Inside dist/, only allow direct child package directories (never nested subtrees of another package).
      const rel = path.relative(baseDist, checkPath);
      if (!rel || rel.includes(path.sep) || rel === '.' || rel === '..') {
        throw Error(`Refusing nested or invalid dist/ output directory: ${checkPath}`);
      }
    }
    for (const homeDir of homes) {
      if (checkPath === homeDir) {
        throw Error(`Refusing to use home directory as output directory: ${checkPath}`);
      }
      if (isStrictAncestor(checkPath, homeDir)) {
        throw Error(`Refusing to use ancestor of home directory as output directory: ${checkPath}`);
      }
    }
  }

  if (targetStat) {
    const entries = fs.readdirSync(raw);
    if (entries.length > 0) {
      verifyExistingPackageTree(raw);
    }
  }
  return canonical;
}

function assertSafeInstallerOut(outFile, context = {}) {
  const repoRoot = path.resolve(context.repoRoot || root);
  const repoReal = realpathIfExists(repoRoot);
  const raw = path.resolve(outFile);
  const st = lstatOrNull(raw);
  if (st && st.isSymbolicLink()) {
    throw Error(`Refusing symlink installer output path: ${raw}`);
  }
  if (st && st.isDirectory()) {
    throw Error(`Refusing directory as installer output path: ${raw}`);
  }
  const canonical = resolveWithExistingAncestor(raw);
  for (const checkPath of new Set([raw, canonical])) {
    if (checkPath === repoRoot || checkPath === repoReal || isStrictAncestor(checkPath, repoRoot) || isStrictAncestor(checkPath, repoReal)) {
      throw Error(`Refusing unsafe installer output path: ${checkPath}`);
    }
    const projectsRoot = path.join(repoReal, 'projects');
    if (isSameOrInside(checkPath, projectsRoot)) {
      throw Error(`Refusing to write installer inside projects/: ${checkPath}`);
    }
    if (isSameOrInside(checkPath, repoReal) && !isSameOrInside(checkPath, path.join(repoReal, 'dist'))) {
      throw Error(`Refusing to write installer inside checkout outside dist/: ${checkPath}`);
    }
  }
  return raw;
}

function escapeNsisRuntime(value) {
  // Runtime NSIS paths expand $VAR; use replacer functions so '$$' is emitted literally.
  return String(value).replace(/\$/g, () => '$$').replace(/"/g, () => '$\\"');
}

function escapeNsisCompilePath(value) {
  // NSIS File source paths do not unescape '$$', only quotes need escaping.
  return String(value).replace(/"/g, () => '$\\"');
}

function walkFiles(baseDir) {
  const { dirs, files, symlinks } = walkTree(baseDir, { includeMarker: true });
  if (symlinks.length) {
    throw Error(`Windows staging directory must not contain symlinks: ${symlinks.slice(0, 5).join(', ')}`);
  }
  return { dirs, files };
}

function totalSizeKb(baseDir, files) {
  let bytes = 0;
  for (const rel of files) {
    bytes += fs.lstatSync(path.join(baseDir, rel)).size;
  }
  return Math.max(1, Math.ceil(bytes / 1024));
}

function buildNsisManifests(stageDir, tempDir) {
  const { dirs, files } = walkFiles(stageDir);
  const installLines = [
    '; Auto-generated per-file install manifest',
    ...dirs.map(rel => `CreateDirectory "$INSTDIR\\${escapeNsisRuntime(rel.replaceAll('/', '\\'))}"`)
  ];
  const fileDirs = new Map();
  for (const rel of files) {
    const dirRel = path.posix.dirname(rel) === '.' ? '' : path.posix.dirname(rel);
    if (!fileDirs.has(dirRel)) fileDirs.set(dirRel, []);
    fileDirs.get(dirRel).push(rel);
  }
  for (const [dirRel, relFiles] of fileDirs) {
    const targetDir = dirRel ? `$INSTDIR\\${escapeNsisRuntime(dirRel.replaceAll('/', '\\'))}` : '$INSTDIR';
    installLines.push(`SetOutPath "${targetDir}"`);
    for (const rel of relFiles) {
      const src = path.join(stageDir, rel).replaceAll('\\', '/');
      const base = path.posix.basename(rel);
      if (base.includes('$')) {
        installLines.push(`File "/oname=${escapeNsisRuntime(base)}" "${escapeNsisCompilePath(src)}"`);
      } else {
        installLines.push(`File "${escapeNsisCompilePath(src)}"`);
      }
    }
  }
  installLines.push('SetOutPath "$INSTDIR"');

  const uninstallLines = [
    '; Auto-generated per-file uninstall manifest (preserves unrelated files and %APPDATA%)',
    ...files.slice().reverse().map(rel => `Delete "$INSTDIR\\${escapeNsisRuntime(rel.replaceAll('/', '\\'))}"`),
    ...dirs.slice().reverse().map(rel => `RMDir "$INSTDIR\\${escapeNsisRuntime(rel.replaceAll('/', '\\'))}"`)
  ];

  const installNsh = path.join(tempDir, 'install-files.nsh');
  const uninstallNsh = path.join(tempDir, 'uninstall-files.nsh');
  fs.writeFileSync(installNsh, installLines.join('\n') + '\n');
  fs.writeFileSync(uninstallNsh, uninstallLines.join('\n') + '\n');
  return { installNsh, uninstallNsh, estimatedSizeKb: totalSizeKb(stageDir, files), fileCount: files.length };
}

function verifyStage(stageDir) {
  const st = lstatOrNull(stageDir);
  if (!st || !st.isDirectory() || st.isSymbolicLink()) {
    throw Error(`Windows staging directory is missing or invalid: ${stageDir}`);
  }
  const required = [
    'ESP32 Bench.exe',
    'resources/app/package.json',
    'resources/app/desktop/main.cjs',
    'resources/app/desktop/windows-deps.cjs',
    'resources/app/desktop/laptop-browser.cjs',
    'resources/bench/lab.exe',
    'resources/bench/roms/esp32_rev300_rom.elf',
    'resources/bench/roms/esp32s3_rev0_rom.elf',
    'resources/bench/roms/esp32c3_rev3_rom.elf',
    'resources/bench/roms/micropython-1.29.0-esp32.bin',
    'resources/bench/roms/micropython-1.29.0-esp32s3.bin',
    'resources/bench/roms/micropython-1.29.0-esp32c3.bin',
    'resources/bench/web/index.html',
    'resources/bench/web/catalog.json'
  ];
  const missing = required.filter(rel => !fs.existsSync(path.join(stageDir, rel)));
  if (missing.length) {
    throw Error(`Windows staging directory is incomplete (${stageDir}). Missing:\n  - ${missing.join('\n  - ')}`);
  }
}

function buildWindowsInstaller(stageDir, opts) {
  verifyStage(stageDir);
  const nsis = checkNsis();
  if (!nsis.ok) {
    throw Error(`${nsis.detail}\nSetup: ${nsis.setup}`);
  }
  const version = pkg.version;
  const parts = version.split('.').map(n => Number.parseInt(n, 10) || 0);
  const viVersion = `${parts[0] || 0}.${parts[1] || 0}.${parts[2] || 0}.${parts[3] || 0}`;
  const outFile = assertSafeInstallerOut(
    opts.installerOut || path.join(path.dirname(stageDir), `ESP32-Bench-Setup-${version}-${opts.arch}.exe`)
  );
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const iconFile = path.join(root, 'desktop', 'windows-icon.ico');
  const scriptFile = path.join(root, 'desktop', 'windows-installer.nsi');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'esp32-bench-nsis-'));
  try {
    const manifest = buildNsisManifests(stageDir, tempDir);
    const args = [
      '-V3',
      '-WX',
      `-DAPP_NAME=${APP_NAME}`,
      `-DAPP_ID=${APP_ID}`,
      `-DAPP_VERSION=${version}`,
      `-DAPP_VI_VERSION=${viVersion}`,
      `-DAPP_ARCH=${opts.arch}`,
      `-DCOMPRESSOR=${opts.compressor}`,
      `-DSTAGE_DIR=${stageDir.replaceAll('\\', '/')}`,
      `-DOUT_FILE=${outFile.replaceAll('\\', '/')}`,
      `-DINSTALL_FILES_NSH=${manifest.installNsh.replaceAll('\\', '/')}`,
      `-DUNINSTALL_FILES_NSH=${manifest.uninstallNsh.replaceAll('\\', '/')}`,
      `-DESTIMATED_SIZE_KB=${manifest.estimatedSizeKb}`
    ];
    if (fs.existsSync(iconFile)) args.push(`-DICON_FILE=${iconFile.replaceAll('\\', '/')}`);
    args.push(scriptFile);
    execFileSync(nsis.path, args, { stdio: 'inherit' });
    if (!fs.existsSync(outFile)) throw Error(`NSIS completed without creating ${outFile}.`);
    const bytes = fs.statSync(outFile).size;
    console.log(`Built Windows installer (${manifest.fileCount} files staged, ${bytes} bytes): ${outFile}`);
    return outFile;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function copyBundledDocumentation(stageDir, { windows }) {
  const docs = path.join(root, 'documentation');
  fs.copyFileSync(path.join(docs, 'MCP_README.md'), path.join(stageDir, 'resources', 'app', 'MCP_README.md'));
  for (const asset of ['web', 'arduino']) {
    fs.cpSync(path.join(docs, asset), path.join(stageDir, 'resources', 'bench', asset), { recursive: true });
  }
  if (windows) {
    fs.copyFileSync(path.join(docs, 'WINDOWS.md'), path.join(stageDir, 'WINDOWS.md'));
  }
}

function stagePackage(opts) {
  const platform = process.platform;
  if (!['linux', 'win32'].includes(platform)) throw Error('Build packages on Linux or Windows.');
  const windows = platform === 'win32';
  const out = opts.out || path.join(root, 'dist', `esp32-bench-${platform}-${opts.arch}`);
  assertSafeOutputDir(out);
  const labBinaryName = windows ? 'lab.exe' : 'lab';
  const builtLab = opts.labBin || path.join(target, 'release', labBinaryName);
  if (!fs.existsSync(builtLab)) {
    throw Error(`Simulator binary not found at ${builtLab}. Run without --skip-cargo or pass --lab-bin.`);
  }
  const runtime = require('electron');
  const resources = path.join(out, 'resources');
  const appDir = path.join(resources, 'app');
  const assets = path.join(resources, 'bench');
  const executable = windows ? `${APP_NAME}.exe` : 'esp32-bench';

  if (fs.existsSync(out)) {
    const entries = fs.readdirSync(out);
    if (entries.length > 0) {
      // Already verified to match .esp32-bench-package.json exactly.
      fs.rmSync(out, { recursive: true, force: true });
    }
  }
  fs.mkdirSync(appDir, { recursive: true });
  fs.cpSync(path.dirname(runtime), out, { recursive: true });
  fs.renameSync(path.join(out, path.basename(runtime)), path.join(out, executable));
  fs.rmSync(path.join(resources, 'default_app.asar'), { force: true });
  for (const name of ['package.json', 'desktop/main.cjs', 'desktop/windows-deps.cjs', 'desktop/mcp-preload.cjs', 'desktop/mcp-host.cjs', 'desktop/mcp-client.cjs', 'desktop/mcp-server.cjs', 'desktop/laptop-browser.cjs', 'desktop/laptop-browser-preload.cjs', 'desktop/laptop-browser.html', 'desktop/laptop-browser-page.js']) {
    const dest = path.join(appDir, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(path.join(root, name), dest);
  }
  for (const name of ['web', 'arduino', 'roms', 'examples']) {
    const dest = path.join(assets, name);
    // files that start with an underscore are drafts and references for people who work on the app
    fs.cpSync(path.join(root, name), dest, { recursive: true, filter: from => !path.basename(from).startsWith('_') });
  }
  fs.copyFileSync(builtLab, path.join(assets, labBinaryName));
  const iconFile = path.join(root, 'desktop', 'windows-icon.ico');
  if (windows && fs.existsSync(iconFile)) {
    fs.copyFileSync(iconFile, path.join(assets, 'windows-icon.ico'));
  }
  copyBundledDocumentation(out, { windows });
  writePackageMarker(out, { productName: APP_NAME, version: pkg.version, platform, arch: opts.arch });
  console.log('Built', path.join(out, executable));
  return out;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.checkWindowsDeps) {
    const checks = inspectDependencies();
    for (const c of checks) {
      const tag = c.ok ? 'OK' : (c.required ? 'MISSING' : 'OPTIONAL');
      console.log(`[${tag}] ${c.name}: ${c.detail}`);
      if (!c.ok && c.setup) console.log(`       Setup: ${c.setup}`);
    }
    return;
  }
  if (opts.installerOnly) {
    if (!opts.stageDir) throw Error('--installer-only requires --stage-dir <dir>.');
    buildWindowsInstaller(opts.stageDir, opts);
    return;
  }
  require('./bundle-mcp.cjs')();
  if (!opts.skipCargo) {
    execFileSync('cargo', ['build', '--locked', '--release', '--target-dir', target], { cwd: lab, stdio: 'inherit' });
  }
  if (!opts.package && !opts.windowsInstaller) return;
  if (opts.windowsInstaller && process.platform !== 'win32' && !opts.stageDir) {
    throw Error('Building a full Windows installer requires a Windows host (for win32 Electron + lab.exe). On Linux, use --installer-only --stage-dir <fixture-dir> to compile-test the NSIS script.');
  }
  const stageDir = opts.stageDir || stagePackage(opts);
  if (opts.windowsInstaller) {
    buildWindowsInstaller(stageDir, opts);
  }
}

module.exports = {
  PACKAGE_MARKER,
  PACKAGE_GENERATOR,
  PACKAGE_SCHEMA_VERSION,
  assertSafeOutputDir,
  assertSafeInstallerOut,
  verifyExistingPackageTree,
  writePackageMarker,
  copyBundledDocumentation,
  buildNsisManifests,
  verifyStage,
  parseArgs
};

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error('Build failed:', err.message);
    process.exit(1);
  }
}
