// The browser of a laptop on the bench. Everything it loads goes through that laptop's own
// connection to the simulated router, so names, addresses and the internet are what they are there.
const { BrowserWindow, WebContentsView, ipcMain, session } = require('electron');
const path = require('node:path');

const BAR = 52;
/// What somebody typed, as an address to load. Null when it is not one.
function addressOf(text) {
  text = String(text ?? '').trim();
  if (!text || text.length > 2000) return null;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : 'http://' + text);
    return ['http:', 'https:'].includes(url.protocol) && url.hostname ? url.href : null;
  } catch { return null; }
}
const WHY = {
  ERR_SOCKS_CONNECTION_FAILED: 'cannot be reached', ERR_SOCKS_CONNECTION_HOST_UNREACHABLE: 'cannot be reached', ERR_PROXY_CONNECTION_FAILED: 'cannot be reached: the laptop is off',
  ERR_EMPTY_RESPONSE: 'sent no answer', ERR_CONNECTION_CLOSED: 'closed the connection', ERR_CONNECTION_RESET: 'closed the connection', ERR_TIMED_OUT: 'does not answer', ERR_CONNECTION_TIMED_OUT: 'does not answer'
};

module.exports = function install(main) {
  const open = new Map();
  function create(id, name) {
    // in memory only: a laptop that is opened again starts without cookies and pages
    const own = session.fromPartition('laptop-' + id + '-' + Date.now());
    own.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
    own.setPermissionCheckHandler(() => false);
    own.on('will-download', event => event.preventDefault());
    const win = new BrowserWindow({ title: name, width: 980, height: 720, minWidth: 420, minHeight: 300, backgroundColor: '#f3f5f6',
      webPreferences: { preload: path.join(__dirname, 'laptop-browser-preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false } });
    const view = new WebContentsView({ webPreferences: { session: own, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false } });
    const page = view.webContents, bar = win.webContents;
    const it = { win, view, own, name, port: 0, note: '', wanted: '' };
    view.setBackgroundColor('#ffffff');
    win.contentView.addChildView(view);
    const fit = () => { const [w, h] = win.getContentSize(); view.setBounds({ x: 0, y: BAR, width: w, height: Math.max(0, h - BAR) }); };
    win.on('resize', fit); fit();
    page.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    page.setWindowOpenHandler(({ url }) => { const to = addressOf(url); if (to) load(it, to); return { action: 'deny' }; });
    for (const kind of ['will-navigate', 'will-redirect']) page.on(kind, event => { if (event.url !== 'about:blank' && !addressOf(event.url)) event.preventDefault(); });
    const tell = moved => { if (!win.isDestroyed()) bar.send('laptop:state', { address: it.wanted || page.getURL(), back: page.navigationHistory.canGoBack(), forward: page.navigationHistory.canGoForward(), note: it.note, moved }); };
    page.on('did-start-loading', () => { it.note = 'Loading'; tell(); });
    page.on('did-stop-loading', () => { if (it.note === 'Loading') it.note = ''; tell(); });
    page.on('did-navigate', (_, url) => { it.wanted = url; it.note = ''; tell(true); });
    page.on('did-navigate-in-page', (_, url, isMain) => { if (isMain) { it.wanted = url; tell(true); } });
    page.on('did-fail-load', (_, code, reason, url, isMain) => {
      if (!isMain || code === -3) return;
      let host = url; try { host = new URL(url).host; } catch {}
      it.wanted = url; it.note = host + ' ' + (WHY[reason] || 'cannot be shown (' + reason + ')'); tell(true);
    });
    page.on('page-title-updated', (_, title) => win.setTitle(title + ' - ' + it.name));
    win.on('page-title-updated', event => event.preventDefault());
    bar.setWindowOpenHandler(() => ({ action: 'deny' }));
    bar.on('will-navigate', event => event.preventDefault());
    bar.on('did-finish-load', () => tell(true));
    win.on('closed', () => { open.delete(id); if (!page.isDestroyed()) page.close(); });
    win.loadFile(path.join(__dirname, 'laptop-browser.html'));
    open.set(id, it);
    return it;
  }
  function load(it, url) { it.wanted = url; it.note = 'Loading'; it.view.webContents.loadURL(url).catch(() => {}); }
  async function connect(it, port) {
    if (it.port === port) return;
    it.port = port;
    // names are looked up on the laptop's side, and nothing goes around it
    await it.own.setProxy({ proxyRules: 'socks5://127.0.0.1:' + port, proxyBypassRules: '<-loopback>' });
    await it.own.closeAllConnections();
  }
  ipcMain.handle('bench:browse', async (event, ask) => {
    if (event.sender !== main.webContents || event.senderFrame !== main.webContents.mainFrame) return 'Not allowed.';
    const { id, name, port, address } = ask ?? {};
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return 'There is no such laptop.';
    if (!Number.isInteger(port) || port < 1 || port > 65535) return 'Switch the laptop on first.';
    const url = addressOf(address);
    if (!url) return 'That is not an address.';
    const it = open.get(id) ?? create(id, String(name || id).slice(0, 60));
    await connect(it, port);
    load(it, url);
    it.win.show();
    return '';
  });
  const of = event => [...open.values()].find(it => event.sender === it.win.webContents);
  const on = {
    'laptop:go': (it, text) => { const url = addressOf(text); if (url) load(it, url); },
    'laptop:back': it => it.view.webContents.navigationHistory.goBack(),
    'laptop:forward': it => it.view.webContents.navigationHistory.goForward(),
    'laptop:again': it => { if (it.wanted) load(it, it.wanted); }
  };
  for (const [name, act] of Object.entries(on)) ipcMain.on(name, (event, text) => { const it = of(event); if (it) act(it, text); });
  main.on('closed', () => { for (const it of open.values()) it.win.destroy(); });
};
module.exports.addressOf = addressOf;
