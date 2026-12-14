const { contextBridge, ipcRenderer } = require('electron')

// 页面只能请求检查更新，打开下载地址由主进程处理。
if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('stablogUpdater', {
    checkForUpdates: () => ipcRenderer.invoke('stablog:check-update'),
  })
}
