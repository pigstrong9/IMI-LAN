// 无边框窗口的渲染进程桥：只暴露窗口控制和最大化状态查询。
// contextIsolation + sandbox 下必须用 preload 才能安全调用 ipcRenderer。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('IMIWin', {
  isMac: process.platform === 'darwin',
  platform: process.platform,
  minimize: () => ipcRenderer.send('win:minimize'),
  maximize: () => ipcRenderer.send('win:maximize'),
  close: () => ipcRenderer.send('win:close'),
  isMaximized: () => ipcRenderer.invoke('win:isMaximized'),
  repairFirewall: () => ipcRenderer.invoke('win:repairFirewall'),
  onMaximized: (cb) => {
    ipcRenderer.on('win:maximized', (_ev, value) => cb(!!value));
    return () => ipcRenderer.removeAllListeners('win:maximized');
  },
});
