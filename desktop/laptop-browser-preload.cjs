const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('bar', {
  go: address => ipcRenderer.send('laptop:go', String(address)),
  back: () => ipcRenderer.send('laptop:back'), forward: () => ipcRenderer.send('laptop:forward'), again: () => ipcRenderer.send('laptop:again'),
  show: then => ipcRenderer.on('laptop:state', (_, s) => then(s))
});
