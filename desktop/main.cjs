const { app, BrowserWindow, Menu, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');

const AUDIO_EXT = new Set(['.wav', '.aif', '.aiff', '.flac', '.ogg', '.mp3']);

// Studio data-path convention: user content lives under
// Documents/Amanorsac Studio/<Product>/. Created on first run.
function defaultSampleFolder() {
  const dir = path.join(app.getPath('documents'), 'Amanorsac Studio', 'DRUMSHIFT', 'Samples');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// One level of a real directory — subfolders and audio files only, no
// recursion — mirroring the native JUCE bridge's listDirectory contract
// exactly so the same app.js UI code works in both hosts.
const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function fileEntry(fullPath, root) {
  const ext = path.extname(fullPath);
  let size = 0;
  try { size = fs.statSync(fullPath).size; } catch { /* placeholder or locked */ }
  const rel = root ? path.relative(root, path.dirname(fullPath)).replace(/\\/g, '/') : '';
  return { name: path.basename(fullPath, ext), path: fullPath, ext: ext.slice(1).toUpperCase(), size, folder: rel };
}

function listDirectory(dirPath, root) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  const folders = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => ({ name: e.name, path: path.join(dirPath, e.name) }))
    .sort((a, b) => natural.compare(a.name, b.name));
  // OneDrive/Dropbox "Files On-Demand" placeholders are reparse points, so
  // Dirent.isFile() reports false for them even though they're real files —
  // only exclude actual directories, don't require isFile() to be true.
  const files = entries
    .filter((e) => !e.isDirectory() && AUDIO_EXT.has(path.extname(e.name).toLowerCase()))
    .map((e) => fileEntry(path.join(dirPath, e.name), root))
    .sort((a, b) => natural.compare(a.name, b.name));
  return { path: dirPath, name: path.basename(dirPath), folders, files: files.slice(0, 1500), truncated: files.length > 1500 };
}

// Bounded recursive name search under the chosen root: every typed word must
// appear in the file's path relative to the root.
function searchSamples(root, query) {
  const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  const out = [];
  let visited = 0, truncated = false;
  if (!words.length) return { files: out, truncated };
  const stack = [root];
  while (stack.length && !truncated) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (++visited > 60000) { truncated = true; break; }
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (!e.name.startsWith('.')) stack.push(full); continue; }
      if (!AUDIO_EXT.has(path.extname(e.name).toLowerCase())) continue;
      const hay = path.relative(root, full).toLowerCase();
      if (!words.every((w) => hay.includes(w))) continue;
      if (out.length >= 300) { truncated = true; break; }
      out.push(fileEntry(full, root));
    }
  }
  out.sort((a, b) => natural.compare(a.name, b.name));
  return { files: out, truncated };
}

ipcMain.handle('ds:defaultFolder', () => defaultSampleFolder());

ipcMain.handle('ds:pickFolder', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

ipcMain.handle('ds:listDirectory', (event, dirPath, root) => {
  if (typeof dirPath !== 'string' || dirPath.length > 1024) return null;
  try { return listDirectory(dirPath, typeof root === 'string' ? root : dirPath); } catch { return null; }
});

ipcMain.handle('ds:search', (event, root, query) => {
  if (typeof root !== 'string' || typeof query !== 'string' || query.length > 80) return null;
  try { return searchSamples(root, query); } catch { return null; }
});

// Only audio files, and only up to 64 MB: the renderer asks for these by
// path, so never let it be used to read arbitrary files off the disk.
ipcMain.handle('ds:readFile', (event, filePath) => {
  try {
    if (typeof filePath !== 'string' || !AUDIO_EXT.has(path.extname(filePath).toLowerCase())) return null;
    if (fs.statSync(filePath).size > 64 * 1024 * 1024) return null;
    return fs.readFileSync(filePath);
  } catch { return null; }
});

function createWindow() {
  const win = new BrowserWindow({
    title: 'DRUMSHIFT',
    width: 1040,
    height: 700,
    useContentSize: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    backgroundColor: '#0c1018',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.cjs')
    }
  });

  Menu.setApplicationMenu(null);
  win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  win.once('ready-to-show', () => {
    win.show();
    win.focus();
  });
}

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
