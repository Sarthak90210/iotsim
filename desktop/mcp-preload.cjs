const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('benchReducedGraphics', process.argv.includes('--bench-reduced-graphics'));
// One-way registration only. No general-purpose IPC or Node API reaches the page.
contextBridge.exposeInMainWorld('benchAgent', {
  listen(handler) {
    if (typeof handler !== 'function' || ipcRenderer.listenerCount('bench:request')) return;
    ipcRenderer.on('bench:request', async (_, id, request) => {
      try { ipcRenderer.send('bench:reply', id, { value: await handler(request) }); }
      catch(e) { ipcRenderer.send('bench:reply', id, { error: String(e?.message || 'Operation failed').slice(0,400) }); }
    });
  }
});
// Opens the browser window of a laptop on the bench. The answer is what went wrong, or nothing.
contextBridge.exposeInMainWorld('benchBrowser', {
  open: ({ id, name, port, address }) => ipcRenderer.invoke('bench:browse', { id, name, port, address })
});
