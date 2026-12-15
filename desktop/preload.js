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
    // 只移除本订阅者的监听，removeAllListeners 会误伤其它订阅（如页面重载后新挂的回调）
    const handler = (_ev, value) => cb(!!value);
    ipcRenderer.on('win:maximized', handler);
    return () => ipcRenderer.removeListener('win:maximized', handler);
  },
});
