// Electron desktop shell: real OS folder browsing bolted onto the offline
// EngineBridge (which has no filesystem access of its own — the renderer is
// sandboxed). The main process does the actual fs work (desktop/main.cjs);
// this module wires the same request/response shape the native JUCE bridge
// uses (src/native.js's dir/openFolderPath/useFolderFile), so app.js's
// Sample Browser UI is identical across both real hosts. Only the browser
// preview shell (no Electron, no JUCE) falls back to a plain file picker.

export function isElectronHost() {
  return typeof window !== 'undefined' && !!window.electronBridge;
}

const ROOT_KEY = 'drumshift.folderRoot';

function baseName(p) {
  return p.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
}
function parentOf(p) {
  const parts = p.replace(/[\\/]+$/, '').split(/[\\/]/);
  parts.pop();
  return parts.length > 1 ? parts.join('/') : null;
}

// Mutates the given EngineBridge instance in place, adding real folder
// browsing. Safe to call once at boot. `onChange` should be the same
// gesture-safe deferred-render scheduler live mode uses (app.js's
// scheduleLiveRender) — folder listings arrive asynchronously over IPC, so a
// raw render() here could land mid-drag and destroy the element the user is
// dragging, exactly the bug that pattern exists to prevent.
export function attachFolderBrowsing(bridge, onChange) {
  const eb = window.electronBridge;
  let rootPath = null;
  let dirState = null;
  let searchState = null;
  let searchQuery = '';

  async function listAndSet(dirPath) {
    const listing = await eb.listDirectory(dirPath, rootPath);
    if (!listing) return;
    const isRoot = dirPath === rootPath;
    dirState = {
      root: rootPath,
      rootName: baseName(rootPath),
      path: listing.path,
      name: listing.name,
      rel: isRoot ? '' : listing.path.slice(rootPath.length).replace(/^[\\/]+/, '').replace(/\\/g, '/'),
      parent: isRoot ? null : parentOf(listing.path),
      truncated: !!listing.truncated,
      folders: listing.folders,
      files: listing.files
    };
    bridge._emit();
    onChange?.();
  }

  let auditionCtx = null, auditionSrc = null;
  bridge.hasFolderBrowsing = true;

  bridge.pickSampleFolder = async () => {
    const picked = await eb.pickFolder();
    if (!picked) return { status: 'cancelled' };
    rootPath = picked;
    try { localStorage.setItem(ROOT_KEY, picked); } catch { /* storage unavailable */ }
    await listAndSet(picked);
    return { status: 'ok' };
  };

  bridge.openFolderPath = async (dirPath) => {
    await listAndSet(dirPath);
    return { status: 'ok' };
  };

  bridge.searchSamples = async (query) => {
    const q = String(query || '').slice(0, 80);
    searchQuery = q;
    if (!q.trim() || !rootPath) { searchState = null; onChange?.(); return { status: 'ok' }; }
    const res = await eb.search(rootPath, q);
    if (q !== searchQuery) return { status: 'stale' };   // a newer query superseded this one
    searchState = res ? { query: q, files: res.files, truncated: res.truncated } : { query: q, files: [], truncated: false };
    onChange?.();
    return { status: 'ok' };
  };

  bridge.readFolderFileBytes = (filePath) => eb.readFile(filePath);

  bridge.auditionPath = async (filePath) => {
    const bytes = await eb.readFile(filePath);
    if (!bytes) return { status: 'error', reason: 'read-failed' };
    // One shared context and one voice: a new audition cuts the previous
    // one instead of stacking them (and never leaks an AudioContext per click).
    auditionCtx = auditionCtx || new AudioContext();
    const buf = await auditionCtx.decodeAudioData(new Uint8Array(bytes).buffer);
    try { auditionSrc?.stop(); } catch { /* already ended */ }
    auditionSrc = auditionCtx.createBufferSource();
    auditionSrc.buffer = buf;
    auditionSrc.connect(auditionCtx.destination);
    auditionSrc.start();
    return { status: 'ok' };
  };

  const origSnapshot = bridge.getSnapshot.bind(bridge);
  bridge.getSnapshot = () => ({ ...origSnapshot(), folder: dirState, search: searchState });

  // Boot: remembered root if it's still there, else the studio default
  // (Documents/Amanorsac Studio/DRUMSHIFT/Samples), created on first run.
  (async () => {
    let stored = null;
    try { stored = localStorage.getItem(ROOT_KEY); } catch { /* storage unavailable */ }
    rootPath = stored || await eb.defaultFolder();
    const check = await eb.listDirectory(rootPath);
    if (!check) rootPath = await eb.defaultFolder(); // remembered path no longer exists
    await listAndSet(rootPath);
  })();
}
