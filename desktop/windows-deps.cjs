'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const MIN_NODE = [22, 12, 0];
const ARDUINO_BUNDLED_REL = path.join('resources', 'app', 'lib', 'backend', 'resources', 'arduino-cli.exe');

function isFile(filePath) {
  try {
    return Boolean(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function parseVersion(text) {
  const match = String(text || '').match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3] || 0)];
}

function versionAtLeast(actual, required) {
  if (!actual) return false;
  for (let i = 0; i < 3; i++) {
    if (actual[i] > required[i]) return true;
    if (actual[i] < required[i]) return false;
  }
  return true;
}

function splitPathEnv(pathValue, platform) {
  if (!pathValue) return [];
  const delim = platform === 'win32' ? ';' : ':';
  return pathValue
    .split(delim)
    .map(entry => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
}

function findExecutableInPath(names, env = process.env, platform = process.platform) {
  const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const dirs = splitPathEnv(env[pathKey], platform);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

function envValue(env, key) {
  if (env[key] !== undefined) return env[key];
  const lower = key.toLowerCase();
  const match = Object.keys(env).find(k => k.toLowerCase() === lower);
  return match ? env[match] : '';
}

function arduinoIdeCandidates(env = process.env, platform = process.platform) {
  if (platform !== 'win32') return [];
  const candidates = [];
  const localAppData = envValue(env, 'LOCALAPPDATA');
  const programFiles = envValue(env, 'ProgramFiles');
  const programFilesX86 = envValue(env, 'ProgramFiles(x86)');
  if (localAppData) {
    candidates.push(path.join(localAppData, 'Programs', 'Arduino IDE', ARDUINO_BUNDLED_REL));
    candidates.push(path.join(localAppData, 'Programs', 'arduino-ide', ARDUINO_BUNDLED_REL));
  }
  if (programFiles) {
    candidates.push(path.join(programFiles, 'Arduino IDE', ARDUINO_BUNDLED_REL));
  }
  if (programFilesX86) {
    candidates.push(path.join(programFilesX86, 'Arduino IDE', ARDUINO_BUNDLED_REL));
  }
  return candidates;
}

function findArduinoCli(env = process.env, platform = process.platform) {
  const configured = envValue(env, 'ARDUINO_CLI').trim();
  if (configured && isFile(configured)) return configured;
  const pathNames = platform === 'win32' ? ['arduino-cli.exe', 'arduino-cli'] : ['arduino-cli'];
  const fromPath = findExecutableInPath(pathNames, env, platform);
  if (fromPath) return fromPath;
  for (const candidate of arduinoIdeCandidates(env, platform)) {
    if (isFile(candidate)) return candidate;
  }
  return null;
}

function checkArduinoCli(env = process.env, platform = process.platform) {
  const configured = envValue(env, 'ARDUINO_CLI').trim();
  const found = findArduinoCli(env, platform);
  const setup = platform === 'win32'
    ? 'Install Arduino CLI (winget install ArduinoSA.CLI) or Arduino IDE 2, or set ARDUINO_CLI to arduino-cli.exe.'
    : 'Install arduino-cli on PATH or set ARDUINO_CLI to the executable path.';
  if (!found) {
    return {
      name: 'Arduino CLI (optional for MicroPython, required for Arduino C++)',
      required: false,
      ok: false,
      found: false,
      path: null,
      version: null,
      detail: configured
        ? `ARDUINO_CLI is set to "${configured}", which was not found.`
        : 'Not found on PATH, ARDUINO_CLI, or standard Arduino IDE locations.',
      setup
    };
  }
  let version = null;
  try {
    const out = execFileSync(found, ['version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10000,
      windowsHide: true,
      env
    }).trim();
    version = out.split(/\r?\n/)[0] || null;
  } catch (err) {
    return {
      name: 'Arduino CLI (optional for MicroPython, required for Arduino C++)',
      required: false,
      ok: false,
      found: true,
      path: found,
      version: null,
      detail: `Found at ${found}, but running "version" failed: ${err.message}`,
      setup
    };
  }
  const staleOverride = configured && !isFile(configured)
    ? ` (note: ARDUINO_CLI="${configured}" does not exist)`
    : '';
  return {
    name: 'Arduino CLI (optional for MicroPython, required for Arduino C++)',
    required: false,
    ok: true,
    found: true,
    path: found,
    version,
    detail: `Found at ${found}${version ? ` (${version})` : ''}${staleOverride}`,
    setup
  };
}

const BOARD_CORES = [
  { id: 'esp32:esp32', boards: 'ESP32, ESP32-S3 and ESP32-C3', url: 'https://espressif.github.io/arduino-esp32/package_esp32_index.json' },
  { id: 'esp8266:esp8266', boards: 'NodeMCU and D1 mini', version: '3.1.2', url: 'https://arduino.esp8266.com/stable/package_esp8266com_index.json' },
  { id: 'arduino:avr', boards: 'Uno, Nano, Pro Mini and Mega' }
];

// Query the CLI once. Manual I/O and bundled MicroPython run without these cores.
function checkBoardCores(cliPath, env = process.env) {
  let platforms = [], error;
  if (!cliPath) error = 'Skipped because Arduino CLI was not found.';
  else {
    try {
      const raw = execFileSync(cliPath, ['core', 'list', '--format', 'json'], {
        encoding:'utf8', stdio:['ignore','pipe','pipe'], timeout:15000, windowsHide:true, env,
        maxBuffer: 8 * 1024 * 1024,
      });
      const parsed = JSON.parse(raw);
      const rows = Array.isArray(parsed) ? parsed : parsed?.platforms;
      if (!Array.isArray(rows)) throw Error('Unexpected response from Arduino CLI.');
      platforms = rows;
    } catch (err) {
      error = 'Could not query installed cores. Check arduino-cli core list. ' + err.message.slice(0,240);
    }
  }
  return BOARD_CORES.map(({id, boards, version:tested, url}) => {
    const opts = url ? ' --additional-urls ' + url : '';
    const target = tested ? id + '@' + tested : id;
    const setup = 'arduino-cli core update-index' + opts + ' && arduino-cli core install ' + target + opts;
    const row = platforms.find(p => (p?.id || p?.ID) === id);
    const version = row && (row.installed_version || row.installed || row.version);
    const found = Boolean(version);
    const detail = error || (found
      ? id + ' ' + version + ' is installed.' + (tested && tested !== version ? ' Tested with ' + tested + '.' : '')
      : 'Install ' + id + ' to compile Arduino sketches for ' + boards + '.');
    return { name: boards + ' Arduino core (' + id + ')', required:false, ok:found, found, version:version || null, detail, setup };
  });
}

function checkEsp32Core(cliPath, env = process.env) {
  return checkBoardCores(cliPath, env)[0];
}

function checkWindowsRuntime(env = process.env, platform = process.platform) {
  if (platform !== 'win32') return null;
  const sysRoot = envValue(env, 'SystemRoot') || envValue(env, 'WINDIR');
  const setup = 'Install Microsoft Visual C++ 2015-2022 Redistributable (x64): winget install Microsoft.VCRedist.2015+.x64';
  if (!sysRoot) {
    return {
      name: 'Visual C++ 2015-2022 Redistributable (x64)',
      required: true,
      ok: false,
      found: false,
      path: null,
      version: null,
      detail: 'SystemRoot is not set; could not inspect System32 runtime DLLs.',
      setup
    };
  }
  const sys32 = path.join(sysRoot, 'System32');
  const requiredDlls = ['vcruntime140.dll', 'vcruntime140_1.dll', 'ucrtbase.dll'];
  const missing = requiredDlls.filter(dll => !isFile(path.join(sys32, dll)));
  return {
    name: 'Visual C++ 2015-2022 Redistributable (x64)',
    required: true,
    ok: missing.length === 0,
    found: missing.length === 0,
    path: sys32,
    version: null,
    detail: missing.length === 0
      ? `Found ${requiredDlls.join(', ')} in ${sys32}.`
      : `Missing in ${sys32}: ${missing.join(', ')}.`,
    setup
  };
}

function checkNode() {
  const actual = parseVersion(process.versions.node);
  const ok = versionAtLeast(actual, MIN_NODE);
  return {
    name: 'Node.js (>= 22.12)',
    required: true,
    ok,
    found: true,
    path: process.execPath,
    version: process.versions.node,
    detail: ok
      ? `Node.js ${process.versions.node} at ${process.execPath}.`
      : `Node.js ${process.versions.node} is older than required 22.12.0.`,
    setup: 'Install Node.js 22.12 LTS or newer (winget install OpenJS.NodeJS.LTS).'
  };
}

function probeCommand(names, args, env, platform, candidates = []) {
  let found = findExecutableInPath(names, env, platform);
  if (!found) found = candidates.find(isFile) || null;
  if (!found) return { found: false, path: null, version: null, error: null };
  try {
    const out = execFileSync(found, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10000,
      windowsHide: true,
      shell: platform === 'win32' && /\.(cmd|bat)$/i.test(found),
      env
    }).trim();
    return { found: true, path: found, version: out.split(/\r?\n/)[0] || null, error: null };
  } catch (err) {
    return { found: true, path: found, version: null, error: err.message };
  }
}

function checkNpm(env = process.env, platform = process.platform) {
  const names = platform === 'win32' ? ['npm.cmd', 'npm'] : ['npm'];
  const probe = probeCommand(names, ['--version'], env, platform);
  return {
    name: 'npm',
    required: true,
    ok: probe.found && !probe.error,
    found: probe.found,
    path: probe.path,
    version: probe.version,
    detail: !probe.found
      ? 'npm was not found on PATH.'
      : probe.error
        ? `Found at ${probe.path}, but "--version" failed: ${probe.error}`
        : `npm ${probe.version} at ${probe.path}.`,
    setup: 'Install Node.js LTS (includes npm) and reopen your terminal.'
  };
}

function checkCargo(env = process.env, platform = process.platform) {
  const names = platform === 'win32' ? ['cargo.exe', 'cargo'] : ['cargo'];
  const cargoHome = envValue(env, 'CARGO_HOME');
  const userHome = envValue(env, 'USERPROFILE') || envValue(env, 'HOME');
  const candidates = [];
  if (cargoHome) candidates.push(path.join(cargoHome, 'bin', names[0]));
  if (userHome) candidates.push(path.join(userHome, '.cargo', 'bin', names[0]));
  const probe = probeCommand(names, ['--version'], env, platform, candidates);
  return {
    name: 'Rust / Cargo',
    required: true,
    ok: probe.found && !probe.error,
    found: probe.found,
    path: probe.path,
    version: probe.version,
    detail: !probe.found
      ? 'cargo was not found on PATH or in CARGO_HOME/bin.'
      : probe.error
        ? `Found at ${probe.path}, but "--version" failed: ${probe.error}`
        : `${probe.version} at ${probe.path}.`,
    setup: platform === 'win32'
      ? 'Install Rust via rustup (winget install Rustlang.Rustup) and Visual Studio Build Tools (Desktop development with C++).'
      : 'Install Rust and Cargo via your package manager or rustup.'
  };
}

function findNsis(env = process.env, platform = process.platform) {
  const configured = envValue(env, 'MAKENSIS').trim();
  if (configured && isFile(configured)) return configured;
  const names = platform === 'win32' ? ['makensis.exe', 'makensis'] : ['makensis'];
  const fromPath = findExecutableInPath(names, env, platform);
  if (fromPath) return fromPath;
  if (platform === 'win32') {
    for (const key of ['ProgramFiles', 'ProgramFiles(x86)']) {
      const base = envValue(env, key);
      if (!base) continue;
      const candidate = path.join(base, 'NSIS', 'makensis.exe');
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

function checkNsis(env = process.env, platform = process.platform) {
  const configured = envValue(env, 'MAKENSIS').trim();
  const found = findNsis(env, platform);
  const setup = platform === 'win32'
    ? 'Install NSIS 3.x (winget install NSIS.NSIS) or set MAKENSIS to makensis.exe.'
    : 'Install NSIS (e.g. sudo apt-get install nsis) or set MAKENSIS to makensis.';
  if (!found) {
    return {
      name: 'NSIS (makensis, required for Windows installer)',
      required: false,
      ok: false,
      found: false,
      path: null,
      version: null,
      detail: configured
        ? `MAKENSIS is set to "${configured}", which was not found.`
        : 'makensis was not found on PATH, MAKENSIS, or Program Files\\NSIS.',
      setup
    };
  }
  let version = null;
  try {
    version = execFileSync(found, ['-VERSION'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10000,
      windowsHide: true,
      env
    }).trim();
  } catch (err) {
    return {
      name: 'NSIS (makensis, required for Windows installer)',
      required: false,
      ok: false,
      found: true,
      path: found,
      version: null,
      detail: `Found at ${found}, but "-VERSION" failed: ${err.message}`,
      setup
    };
  }
  return {
    name: 'NSIS (makensis, required for Windows installer)',
    required: false,
    ok: true,
    found: true,
    path: found,
    version,
    detail: `NSIS ${version} at ${found}.`,
    setup
  };
}

function inspectDependencies(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const includeBuild = options.includeBuild !== false;
  const includeRuntime = options.includeRuntime !== false;
  const checks = [];
  if (includeBuild) {
    checks.push(checkNode(), checkNpm(env, platform), checkCargo(env, platform), checkNsis(env, platform));
  }
  if (includeRuntime) {
    const vc = checkWindowsRuntime(env, platform);
    if (vc) checks.push(vc);
    const cli = checkArduinoCli(env, platform);
    checks.push(cli);
    checks.push(...checkBoardCores(cli.ok ? cli.path : null, env));
  }
  return checks;
}

function formatExitCodeHint(code, signal, platform = process.platform) {
  if (
    platform === 'win32' &&
    typeof code === 'number' &&
    (code === 3221225781 || code === -1073741515 || (code >>> 0) === 0xC0000135)
  ) {
    return 'A required Windows DLL is missing (exit code 0xC0000135 / -1073741515, such as vcruntime140.dll or vcruntime140_1.dll). Install the Microsoft Visual C++ 2015-2022 Redistributable (x64): winget install Microsoft.VCRedist.2015+.x64';
  }
  if (signal) return `Process terminated by signal ${signal}.`;
  return code !== null && code !== undefined ? `Process exited with code ${code}.` : '';
}

function printReport(checks) {
  for (const check of checks) {
    const tag = check.ok ? 'OK' : (check.required ? 'MISSING' : 'OPTIONAL');
    console.log(`[${tag}] ${check.name}`);
    console.log(`       ${check.detail}`);
    if (!check.ok && check.setup) {
      console.log(`       Setup: ${check.setup}`);
    }
  }
}

module.exports = {
  findExecutableInPath,
  findArduinoCli,
  findNsis,
  checkArduinoCli,
  checkEsp32Core,
  checkBoardCores,
  checkWindowsRuntime,
  checkNode,
  checkNpm,
  checkCargo,
  checkNsis,
  inspectDependencies,
  formatExitCodeHint
};

if (require.main === module) {
  const args = process.argv.slice(2);
  const buildOnly = args.includes('--build-only');
  const runtimeOnly = args.includes('--runtime-only');
  const requireBuild = args.includes('--require-build');
  const requireInstaller = args.includes('--require-installer');
  const asJson = args.includes('--json');
  const checks = inspectDependencies({
    includeBuild: !runtimeOnly,
    includeRuntime: !buildOnly
  });
  if (asJson) {
    console.log(JSON.stringify({ platform: process.platform, arch: process.arch, checks }, null, 2));
  } else {
    printReport(checks);
  }
  const missingRequired = checks.filter(c => c.required && !c.ok);
  const missingNsis = requireInstaller && checks.some(c => c.name.startsWith('NSIS') && !c.ok);
  if ((requireBuild && missingRequired.length > 0) || missingNsis) {
    process.exitCode = 1;
  }
}
