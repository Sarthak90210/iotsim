const { app, BrowserWindow, dialog, Menu } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { findArduinoCli, formatExitCodeHint } = require('./windows-deps.cjs');

const windows = process.platform === 'win32';
const assets = app.isPackaged ? path.join(process.resourcesPath, 'bench') : app.getAppPath();
const home = path.resolve(process.env.LAB_ROOT || (app.isPackaged ? path.join(app.getPath('userData'), 'workspace') : assets));
const bin = path.join(app.isPackaged ? assets : path.join(assets, 'lab', 'target', 'release'), windows ? 'lab.exe' : 'lab');
const port = Number(process.env.LAB_PORT || 8032);
const iconFile = windows ? path.join(app.isPackaged ? assets : path.join(assets, 'desktop'), 'windows-icon.ico') : null;
let stopAgents;
let win, server, closing = false, stopping = false;

if (windows) app.setAppUserModelId('io.esp32bench.desktop');
if (process.platform === 'linux' && process.env.LAB_VULKAN !== '0') {
  app.commandLine.appendSwitch('use-angle', 'vulkan');
  app.commandLine.appendSwitch('enable-features', 'Vulkan');
  app.commandLine.appendSwitch('disable-vulkan-surface');
}
app.commandLine.appendSwitch('force_high_performance_gpu');

function stop() {
  stopping = true;
  stopAgents?.();
  if (!server || server.exitCode !== null || server.killed) return;
  if (windows && server.pid) {
    // Ensure any child compiler launched by lab.exe exits with the simulator.
    const killer = spawn('taskkill', ['/PID', String(server.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore'
    });
    killer.once('error', () => {
      try { server.kill(); } catch {}
    });
  } else {
    server.kill();
  }
}

function fail(message) {
  if (stopping) return;
  stop();
  dialog.showErrorBox('ESP32 Bench', message);
  app.exit(1);
}

function verifyAssets() {
  const assetBase = app.isPackaged ? assets : path.resolve(home);
  const required = [
    bin,
    path.join(assetBase, 'roms', 'esp32_rev300_rom.elf'),
    path.join(assetBase, 'roms', 'esp32s3_rev0_rom.elf'),
    path.join(assetBase, 'roms', 'esp32c3_rev3_rom.elf'),
    path.join(assetBase, 'web', 'catalog.json'),
    path.join(assetBase, 'web', 'index.html')
  ];
  const missing = required.filter(file => !fs.existsSync(file));
  if (missing.length) {
    throw Error('ESP32 Bench installation is incomplete. Missing:\n' + missing.join('\n'));
  }
}

function startServer() {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('LAB_PORT must be between 1 and 65535.');
  verifyAssets();
  fs.mkdirSync(path.join(home, 'projects'), { recursive: true });
  const libs = path.join(home, 'arduino');
  const bundledLibs = path.join(assets, 'arduino');
  if (app.isPackaged && fs.existsSync(bundledLibs)) {
    if (!fs.existsSync(libs)) fs.cpSync(bundledLibs, libs, { recursive: true });
    else if (!fs.existsSync(path.join(libs, 'libraries')) && fs.existsSync(path.join(bundledLibs, 'libraries'))) {
      fs.cpSync(path.join(bundledLibs, 'libraries'), path.join(libs, 'libraries'), { recursive: true });
    }
  }
  const serverEnv = {
    ...process.env,
    LAB_ROOT: home,
    LAB_ASSETS: app.isPackaged ? assets : home,
    ...(process.env.LAB_TZ_OFFSET_SECS === undefined
      ? { LAB_TZ_OFFSET_SECS: String(-new Date().getTimezoneOffset() * 60) }
      : {}),
  };
  // Bridge Windows PATH lookup because lab/src/builder.rs only checks PATH on non-Windows.
  if (windows && !serverEnv.ARDUINO_CLI) {
    const cli = findArduinoCli(serverEnv, process.platform);
    if (cli) serverEnv.ARDUINO_CLI = cli;
  }
  const url = 'http://127.0.0.1:' + port;
  // Only trust readiness from our own process, never a different listener on this port.
  return new Promise((resolve, reject) => {
    server = spawn(bin, [String(port)], {
      cwd: home, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: serverEnv
    });
    const timer = setTimeout(() => reject(Error('The simulator did not start within 20 seconds.')), 20000);
    let detail = '';
    server.stderr.on('data', chunk => { detail = (detail + chunk).slice(-2048); });
    server.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    server.once('exit', (code, signal) => {
      clearTimeout(timer);
      if (stopping) return;
      const hint = formatExitCodeHint(code, signal, process.platform);
      const parts = [detail.trim() || 'The simulator stopped unexpectedly.'];
      if (hint) parts.push(hint);
      parts.push('Port ' + port + ' must be available.');
      fail(parts.join('\n'));
    });
    createInterface({ input: server.stdout }).on('line', line => {
      if (line === 'ESP32 lab is running at ' + url) { clearTimeout(timer); resolve(url); }
    });
  });
}

// Leave headroom for the compositor and other windows on small AMD GPUs.
function graphicsPressure() {
  if (process.platform !== 'linux') return false;
  try {
    return fs.readdirSync('/sys/class/drm').filter(n => /^card[0-9]+$/.test(n)).some(card => {
      const read = key => {
        try { return Number(fs.readFileSync('/sys/class/drm/'+card+'/device/mem_info_vram_'+key,'utf8')); }
        catch { return NaN; }
      };
      const total = read('total');
      return total > 0 && total - read('used') < 384 * 1024 * 1024;
    });
  } catch { return false; }
}

async function launch() {
  Menu.setApplicationMenu(null);
  const url = await startServer();
  if (stopping) return;
  const options = {
    title: 'ESP32 Bench', width: 1440, height: 900, minWidth: 840, minHeight: 560,
    backgroundColor: '#eceeed', show: false,
    webPreferences: { additionalArguments: graphicsPressure()?['--bench-reduced-graphics']:[], preload: path.join(__dirname,'mcp-preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false }
  };
  if (iconFile && fs.existsSync(iconFile)) options.icon = iconFile;
  win = new BrowserWindow(options);
  const page = win.webContents;
  page.setWindowOpenHandler(() => ({ action: 'deny' }));
  page.on('will-navigate', event => event.preventDefault());
  page.on('will-redirect', event => event.preventDefault());
  page.session.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  win.once('ready-to-show', () => { win.maximize(); win.show(); });
  win.on('close', async event => {
    if (stopping) return;
    event.preventDefault();
    if (closing) return;
    closing = true;
    const saved = await Promise.race([
      page.executeJavaScript('window.lab?.finishSaving?.({ closing: true }) ?? true').catch(() => false),
      new Promise(resolve => setTimeout(() => resolve(false), 9000))
    ]);
    if (!saved && dialog.showMessageBoxSync(win, {
      type: 'warning', message: 'The last save could not be confirmed.',
      buttons: ['Keep working', 'Close without saving'], defaultId: 0, cancelId: 0
    }) === 0) {
      closing = false;
      page.executeJavaScript('window.lab?.keepWorking?.()').catch(() => {});
      return;
    }
    stop();
    win.destroy();
    app.quit();
  });
  require('./laptop-browser.cjs')(win);
  await win.loadURL(url);
  stopAgents = require('./mcp-host.cjs')(win,port,url);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show(); win.focus();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', stop);
  process.on('exit', stop);
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => app.quit());
  app.whenReady().then(launch).catch(error => fail(error.message));
}
