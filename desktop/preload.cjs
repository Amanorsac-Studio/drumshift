const { contextBridge, ipcRenderer } = require('electron');

// Exposes real OS folder browsing to the renderer, matching the same
// contract the native JUCE bridge uses (src/native.js's ds_dirList /
// ds_openDir), so src/electron.js can drive the identical Sample Browser UI
// without the offline "import audio files" fallback.
contextBridge.exposeInMainWorld('electronBridge', {
  defaultFolder: () => ipcRenderer.invoke('ds:defaultFolder'),
  pickFolder: () => ipcRenderer.invoke('ds:pickFolder'),
  listDirectory: (dirPath, root) => ipcRenderer.invoke('ds:listDirectory', dirPath, root),
  search: (root, query) => ipcRenderer.invoke('ds:search', root, query),
  readFile: (filePath) => ipcRenderer.invoke('ds:readFile', filePath)
});
