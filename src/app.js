// DRUMSHIFT — compact 8-channel drum trigger. One page.
//
// Layout: a live level scope with the trigger controls around it, 8 channel
// strips (tune / phase / gain) with a sample slot under each, and a sample
// browser on the right. The page is a persistent shell: the control surface
// re-renders only when something it shows actually changes, the browser and
// the toast are long-lived DOM that is patched in place, and the scope paints
// itself from the audio feed. Every user-provided string (file, folder and
// preset names) is written with textContent, never parsed as HTML.

import { EngineBridge } from './engine/bridge.js';
import { decodeWav } from './engine/wav.js';
import { isNativeHost, createLiveBridge } from './native.js';
import { isElectronHost, attachFolderBrowsing } from './electron.js';

let lastInteraction = 0;
let gestureActive = false;
const markInteraction = () => { lastInteraction = Date.now(); };
const interactionBusy = () => gestureActive || Date.now() - lastInteraction < 500;
let liveRenderQueued = false;
// Host-driven changes (automation, preset recall, a slot loading) re-render
// the control surface, but never in the middle of a gesture.
const scheduleLiveRender = () => {
  if (liveRenderQueued) return;
  liveRenderQueued = true;
  const attempt = () => {
    if (interactionBusy()) { setTimeout(attempt, 150); return; }
    liveRenderQueued = false;
    render();
  };
  setTimeout(attempt, 60);
};
const bridge = isNativeHost() ? createLiveBridge(scheduleLiveRender, (msg) => setToast(msg)) : new EngineBridge();
if (!bridge.isLive && isElectronHost()) attachFolderBrowsing(bridge, scheduleLiveRender);
const app = document.querySelector('#app');
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

const ui = {
  selectedLayer: 0, linkTune: false, linkPhase: false, shapeChannel: -1, shapeHighlight: null,
  settingsOpen: false, presetsOpen: false,
  query: '', browserSel: null, autoAudition: true
};

// --- Level scale shared by the scope and the threshold line -----------------
// The scope is drawn in dB (-60..0 dBFS, mirrored around the centre line) so
// quiet hits are visible and the THRESHOLD line sits exactly where the gate
// is: a peak that reaches the line can trigger, one that does not cannot.

const DB_FLOOR = -60;
const SCOPE_HALF = 0.46;                      // half-height of 0 dBFS, as a fraction of the scope
const ampToNorm = (a) => clamp((20 * Math.log10(Math.max(a, 1e-6)) - DB_FLOOR) / -DB_FLOOR, 0, 1);
const dbToNorm = (db) => clamp((db - DB_FLOOR) / -DB_FLOOR, 0, 1);
const threshToTop = (db) => 50 - dbToNorm(db) * SCOPE_HALF * 100;
const topToThresh = (topPct) => clamp(DB_FLOOR + ((50 - topPct) / (SCOPE_HALF * 100)) * -DB_FLOOR, DB_FLOOR, 0);

// --- Top-row knobs -----------------------------------------------------------

const KNOB_DEFS = {
  input: { id: 'input.gain', min: -12, max: 12, unit: ' dB', signed: true, def: 0, tip: 'Trim into the detector. Does not change what you hear.' },
  threshold: { id: 'detect.thresholdDb', min: -60, max: 0, unit: ' dB', round: true, def: -36, tip: 'Level a hit must reach to trigger. Same as the line on the scope.' },
  sens: { id: 'detect.sensitivity', min: 0, max: 100, scale: 100, unit: '%', def: 50, tip: 'How readily a new hit is accepted over one still ringing: flams, rolls, ghost notes.' },
  retrig: { id: 'detect.retrigger', min: 0, max: 250, unit: ' ms', round: true, def: 35, tip: 'Minimum time between two triggers.' },
  mix: { id: 'mix.replace', min: 0, max: 100, scale: 100, unit: '%', def: 100, tip: '0% = original drum only, 100% = replacement only.' },
  output: { id: 'output.gain', min: -24, max: 12, unit: ' dB', signed: true, def: 0, tip: 'Output level.' }
};

function fmtKnob(cfg, v) {
  const r = cfg.round || cfg.scale ? Math.round(v) : Number(v.toFixed(1));
  return `${cfg.signed && r >= 0 ? '+' : ''}${r}${cfg.unit}`;
}

function knobHTML(key, label, snap) {
  const cfg = KNOB_DEFS[key];
  const value = (snap.parameters[cfg.id] ?? cfg.def / (cfg.scale || 1)) * (cfg.scale || 1);
  const angle = -135 + ((value - cfg.min) / (cfg.max - cfg.min)) * 270;
  return `<div class="kcell" title="${cfg.tip}"><div class="knob" role="slider" tabindex="0" data-knob="${key}" aria-label="${label}" aria-valuemin="${cfg.min}" aria-valuemax="${cfg.max}" aria-valuenow="${Math.round(value)}" style="--a:${angle}deg"><i></i></div><span>${label}</span><b>${fmtKnob(cfg, value)}</b></div>`;
}

// --- Live scope ---------------------------------------------------------------

function scopeState() {
  if (bridge.getScopeState) return bridge.getScopeState();
  const snap = bridge.getSnapshot();
  return { hasAudio: snap.hasAudio, length: snap.audio?.length || 1, events: snap.events, lastHitAt: 0, hitCount: snap.events.length, outLevel: 0 };
}

let scopeRaf = 0, scopeTimer = 0;
let scopeW = 0, scopeH = 0;
let lastFlashAt = 0;
function drawScope() {
  const cv = document.getElementById('scopec');
  let animate = false;
  if (cv) {
    const rect = cv.getBoundingClientRect();
    if (rect.width > 10 && rect.height > 10) {
      const st = scopeState();
      animate = st.hasAudio;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = Math.round(rect.width * dpr), h = Math.round(rect.height * dpr);
      if (w !== scopeW || h !== scopeH) { cv.width = w; cv.height = h; scopeW = w; scopeH = h; }
      const g = cv.getContext('2d');
      const W = cv.width, H = cv.height, mid = Math.round(H / 2), half = H * SCOPE_HALF;
      g.clearRect(0, 0, W, H);

      // dB grid, mirrored.
      g.fillStyle = 'rgba(150,185,255,0.07)';
      for (const db of [-12, -24, -36, -48]) {
        const o = Math.round(dbToNorm(db) * half);
        g.fillRect(0, mid - o, W, 1); g.fillRect(0, mid + o, W, 1);
      }
      g.fillStyle = 'rgba(150,185,255,0.16)';
      g.fillRect(0, mid, W, 1);

      const thrDb = bridge.getSnapshot().parameters['detect.thresholdDb'] ?? -36;
      const thrN = dbToNorm(thrDb);

      if (st.hasAudio) {
        // One min/max column per device pixel, columns touching, with the RMS
        // body drawn over the peak envelope. Anything that reaches the
        // threshold is drawn in the hot colour, full scale in the clip colour.
        const tiles = bridge.getWaveformTiles(W);
        if (tiles) {
          const stride = tiles.length / W;
          for (let x = 0; x < W; x++) {
            const mn = tiles[x * stride], mx = tiles[x * stride + 1];
            const up = ampToNorm(Math.max(0, mx)), dn = ampToNorm(Math.max(0, -mn));
            if (up <= 0 && dn <= 0) continue;
            const top = Math.round(mid - up * half), bot = Math.round(mid + dn * half);
            const pk = Math.max(mx, -mn);
            g.fillStyle = pk >= 0.999 ? '#ff6b6b' : Math.max(up, dn) >= thrN ? '#8cc6ff' : '#3f5680';
            g.fillRect(x, top, 1, Math.max(1, bot - top));
            if (stride >= 3) {
              const r = ampToNorm(tiles[x * stride + 2]);
              if (r > 0) {
                const ro = Math.round(r * half);
                g.fillStyle = Math.max(up, dn) >= thrN ? '#3d9bff' : '#2a3f66';
                g.fillRect(x, mid - ro, 1, Math.max(1, ro * 2));
              }
            }
          }
        }
        // Mirror of the threshold line (the draggable one is a DOM element).
        g.fillStyle = 'rgba(140,198,255,0.28)';
        g.fillRect(0, Math.round(mid + thrN * half), W, 1);

        // Trigger markers: a tick on the top edge and a hairline, height by velocity.
        for (const e of st.events) {
          const x = Math.round((e.position / st.length) * W);
          if (x < 0 || x >= W) continue;
          const ghost = e.classification === 'ghost';
          g.fillStyle = ghost ? 'rgba(63,224,207,0.22)' : 'rgba(255,255,255,0.20)';
          g.fillRect(x, 0, 1, H);
          g.fillStyle = ghost ? '#3fe0cf' : '#ffffff';
          g.fillRect(x - dpr, 0, Math.max(2, 2 * dpr + 1), Math.round(5 * dpr));
        }
      }

      // Hit feedback outside the canvas: TRIG lamp and loaded slots flash.
      if (st.lastHitAt && st.lastHitAt !== lastFlashAt) {
        lastFlashAt = st.lastHitAt;
        document.getElementById('triglamp')?.classList.add('on');
        document.querySelectorAll('.box.loaded').forEach((b) => b.classList.add('hit'));
        setTimeout(() => {
          document.getElementById('triglamp')?.classList.remove('on');
          document.querySelectorAll('.box.hit').forEach((b) => b.classList.remove('hit'));
        }, 110);
      }
      const count = document.getElementById('hitcount');
      if (count && count.dataset.n !== String(st.hitCount)) { count.dataset.n = String(st.hitCount); count.textContent = `${st.hitCount} hits`; }
      const hint = document.getElementById('scopehint');
      if (hint) {
        const anyLoaded = !!document.querySelector('.box.loaded');
        const text = !st.hasAudio ? '' : !anyLoaded && st.hitCount > 0 ? 'Triggering. Drop a sample on a channel to hear it.' : '';
        if (hint.textContent !== text) hint.textContent = text;
      }
    }
  }
  // Idle (no signal yet): poll gently instead of painting every frame.
  if (animate) scopeRaf = requestAnimationFrame(drawScope);
  else scopeTimer = setTimeout(drawScope, 250);
}
function restartScope() {
  cancelAnimationFrame(scopeRaf); clearTimeout(scopeTimer);
  scopeRaf = requestAnimationFrame(drawScope);
}

function scopeHTML(snap) {
  const thrDb = snap.parameters['detect.thresholdDb'] ?? -36;
  return `<div class="scope">
    <label>DETECTOR INPUT</label>
    <div class="scopemeta"><span id="hitcount" data-n=""></span><span class="triglamp" id="triglamp">TRIG</span></div>
    <canvas id="scopec"></canvas>
    <div class="dbscale"><i style="top:${threshToTop(-12)}%">-12</i><i style="top:${threshToTop(-24)}%">-24</i><i style="top:${threshToTop(-36)}%">-36</i><i style="top:${threshToTop(-48)}%">-48</i></div>
    <div class="thresh" id="threshline" style="top:${threshToTop(thrDb)}%" title="Drag to set the trigger threshold"><b id="threshtag">${Math.round(thrDb)} dB</b></div>
    <div class="scopehint" id="scopehint"></div>
    ${!snap.hasAudio ? `<div class="empty-msg"><b>Waiting for audio</b>${bridge.isLive ? 'Play the track. Peaks that reach the line trigger the loaded samples.' : 'This preview has no audio input. Run DRUMSHIFT as a plugin or standalone to trigger from a track.'}</div>` : ''}
  </div>`;
}

// --- Detection range ----------------------------------------------------------
// Low cut / high cut on what the detector listens to (never on the audio you
// hear), on a log axis from 20 Hz to 20 kHz. Fully open is a true bypass.

const F_MIN = 20, F_MAX = 20000;
const hzToPct = (hz) => clamp((Math.log(hz / F_MIN) / Math.log(F_MAX / F_MIN)) * 100, 0, 100);
const pctToHz = (pct) => F_MIN * Math.pow(F_MAX / F_MIN, clamp(pct, 0, 100) / 100);
const fmtHz = (hz) => (hz >= 1000 ? `${(hz / 1000).toFixed(hz >= 10000 ? 0 : 1)} kHz` : `${Math.round(hz)} Hz`);
const rangeOpen = (lo, hi) => lo <= 21 && hi >= 19999;

function rangeCellHTML(snap) {
  const lo = snap.range?.lo ?? 20, hi = snap.range?.hi ?? 20000;
  const loPct = hzToPct(lo), hiPct = hzToPct(hi);
  return `<div class="freqcell" title="What the detector listens to. Narrow it to isolate one drum from bleed. Double-click to reset.">
    <label>DETECT RANGE</label>
    <div class="rangestate ${rangeOpen(lo, hi) ? '' : 'on'}" id="rangestate">${rangeOpen(lo, hi) ? 'FULL RANGE' : 'FILTERED'}</div>
    <div class="freqband" id="freqband">
      <div class="ticks"><i style="left:${hzToPct(100)}%"></i><i style="left:${hzToPct(1000)}%"></i><i style="left:${hzToPct(10000)}%"></i></div>
      <div class="fill" id="freqfill" style="left:${loPct}%;width:${hiPct - loPct}%"></div>
      <div class="handle" data-freq="lo" style="left:${loPct}%"></div>
      <div class="handle" data-freq="hi" style="left:${hiPct}%"></div>
    </div>
    <div class="freqaxis"><span style="left:0%">20</span><span style="left:${hzToPct(100)}%">100</span><span style="left:${hzToPct(1000)}%">1k</span><span style="left:${hzToPct(10000)}%">10k</span></div>
    <div class="freqvals"><span><small>LOW CUT</small><em id="freqLoVal">${fmtHz(lo)}</em></span><span><small>HIGH CUT</small><em id="freqHiVal">${fmtHz(hi)}</em></span></div>
  </div>`;
}

// --- 8 channel strips + sample slots -------------------------------------------

const fmtDb = (v) => (v <= -59.5 ? '−∞ dB' : `${v >= 0 ? '+' : ''}${v.toFixed(1)} dB`);

function stripHTML(l, i) {
  const angle = -135 + ((l.tune + 12) / 24) * 270;
  const tuneShown = `${l.tune > 0 ? '+' : ''}${Math.round(l.tune)}`;
  return `<article class="strip ${i === ui.selectedLayer ? 'active' : ''} ${l.hasUserSample ? 'loaded' : ''}" style="--c:${l.color}" data-select-layer="${i}">
    <div class="ch"><i></i>${i + 1}</div>
    <div class="pcell"><span>TUNE</span><div class="knob tune" role="slider" tabindex="0" data-layer-tune="${i}" aria-label="Channel ${i + 1} tune" aria-valuemin="-12" aria-valuemax="12" aria-valuenow="${l.tune}" style="--a:${angle}deg"><i></i></div><span class="tuneval">${tuneShown}st</span></div>
    <div class="btnrow"><button class="phasebtn ${l.phase ? 'on' : ''}" data-layer-phase="${i}" aria-pressed="${l.phase}" title="Phase invert">Ø</button><button class="mutebtn ${l.mute ? 'on' : ''}" data-layer-mute="${i}" aria-pressed="${l.mute}" title="Mute">M</button><button class="solobtn ${l.solo ? 'on' : ''}" data-layer-solo="${i}" aria-pressed="${l.solo}" title="Solo">S</button></div>
    <div class="fadwrap"><div class="fad" data-fader="${i}"><b></b></div></div>
    <div class="db" data-plate>${fmtDb(l.gain)}</div>
  </article>`;
}

function mainrowHTML(snap) {
  return `<div class="mainrow">
    <div class="linkcol">
      <button class="linkbtn ${ui.linkTune ? 'on' : ''}" data-action="link-tune" aria-pressed="${ui.linkTune}">LINK<br>TUNE</button>
      <button class="linkbtn ${ui.linkPhase ? 'on' : ''}" data-action="link-phase" aria-pressed="${ui.linkPhase}">LINK<br>PHASE</button>
    </div>
    ${snap.layers.map(stripHTML).join('')}
  </div>`;
}

const SHAPE_LAYER_KNOBS = { attack: { min: 0, max: 150 }, sustain: { min: 0, max: 1500 }, release: { min: 10, max: 2000 }, dynamics: { min: 0, max: 1 }, velocity: { min: -1, max: 1 } };
const SHAPE_DEFAULTS = { attack: 0, sustain: 1500, release: 450, dynamics: 1, velocity: 0 };
const isShaped = (l) => l.attack !== SHAPE_DEFAULTS.attack || l.sustain < 1499.5 || l.dynamics !== 1 || l.velocity !== 0;

// The sample name is filled in with textContent after render (see fillText).
function boxHTML(l, i) {
  const state = l.hasUserSample ? 'loaded' : l.sampleMissing ? 'missing' : '';
  return `<article class="box ${state} ${i === ui.selectedLayer ? 'active' : ''}" style="--c:${l.color}" data-select-layer="${i}" title="${l.hasUserSample ? 'Double-click to shape. Drop a sample to replace it, or hold Shift while dropping to add a velocity layer.' : 'Drop a sample here, or select this channel and press Enter in the browser. Drop a folder for velocity layers.'}">
    ${isShaped(l) && l.hasUserSample ? '<span class="shapebadge" title="Shaped">S</span>' : ''}
    ${l.hasUserSample && (l.zones?.length || 0) > 1 ? `<span class="velbadge" title="${l.zones.length} velocity layers, soft to loud">${l.zones.length} VEL</span>` : ''}
    ${l.hasUserSample || l.sampleMissing
      ? `<b data-box-name="${i}"></b>${l.sampleMissing ? '<small>file not found</small>' : ''}<button class="boxclear" data-clear-layer="${i}" aria-label="Remove sample from channel ${i + 1}" title="Remove sample">✕</button>`
      : `<small class="droplabel">DROP<br>SAMPLE</small>`}
  </article>`;
}

function boxrowHTML(snap) {
  return `<div class="boxrow"><div></div>${snap.layers.map(boxHTML).join('')}</div>`;
}

// --- Sample browser (persistent DOM, patched in place) -----------------------

// Real folder browsing is available in both real hosts — the native JUCE
// plugin (bridge.isLive) and the Electron desktop shell
// (bridge.hasFolderBrowsing). Only the plain browser preview, with no
// filesystem access at all, falls back to an imported sample library.
const hasFolders = () => bridge.isLive || bridge.hasFolderBrowsing;

let browserEl = null, flistEl = null, searchEl = null;
let listSignature = '';
const fmtSize = (n) => (!n ? '' : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

function buildBrowser() {
  browserEl = el('div', 'browser');
  browserEl.innerHTML = `
    <div class="bhead"><label>SAMPLES</label><button class="auditionbtn on" id="auditionbtn" aria-pressed="true" title="Play a sample when you select it">AUDITION</button></div>
    <button class="folderpath" data-action="pick-folder"><span id="folderName"></span><b>CHANGE</b></button>
    <div class="crumbs" id="crumbs"></div>
    <div class="searchwrap"><input id="bsearch" type="text" placeholder="Search all samples" maxlength="80" spellcheck="false" autocomplete="off" aria-label="Search samples"><button id="bclear" aria-label="Clear search" title="Clear">✕</button></div>
    <div class="flist" id="flist" tabindex="0" role="listbox" aria-label="Samples"></div>
    <div class="bfoot"><span id="bcount"></span><span id="bhint"></span></div>`;
  flistEl = browserEl.querySelector('#flist');
  searchEl = browserEl.querySelector('#bsearch');

  browserEl.querySelector('[data-action="pick-folder"]').onclick = () => {
    markInteraction();
    if (hasFolders()) bridge.pickSampleFolder();
    else pickFile({ multiple: true, onpick: importSampleFiles });
  };
  browserEl.querySelector('#auditionbtn').onclick = (e) => {
    ui.autoAudition = !ui.autoAudition;
    e.currentTarget.classList.toggle('on', ui.autoAudition);
    e.currentTarget.setAttribute('aria-pressed', String(ui.autoAudition));
  };

  let searchTimer = 0;
  const runSearch = () => {
    ui.query = searchEl.value;
    browserEl.classList.toggle('searching', !!ui.query.trim());
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      if (bridge.searchSamples) bridge.searchSamples(ui.query);
      updateBrowser();
    }, 160);
  };
  searchEl.oninput = runSearch;
  searchEl.onkeydown = (e) => {
    if (e.key === 'Escape') { searchEl.value = ''; runSearch(); e.stopPropagation(); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter') browserKey(e);
  };
  browserEl.querySelector('#bclear').onclick = () => { searchEl.value = ''; runSearch(); searchEl.focus(); };

  // One set of delegated handlers for every row, present and future.
  const rowOf = (e) => e.target.closest?.('.frow');
  flistEl.onpointerdown = () => markInteraction();
  flistEl.onclick = (e) => {
    const r = rowOf(e); if (!r) return;
    markInteraction();
    if (r.dataset.openDir) { bridge.openFolderPath?.(r.dataset.openDir); return; }
    selectRow(r, { audition: ui.autoAudition || !!e.target.closest('em') });
  };
  flistEl.ondblclick = (e) => {
    const r = rowOf(e); if (!r || r.dataset.openDir) return;
    loadRowToLayer(r, ui.selectedLayer, e.shiftKey);
  };
  flistEl.ondragstart = (e) => {
    const r = rowOf(e); if (!r || (r.dataset.openDir && !r.draggable)) { e.preventDefault(); return; }
    markInteraction(); gestureActive = true;
    // A folder dragged onto a channel becomes that channel's velocity layers.
    if (r.dataset.openDir) e.dataTransfer.setData('text/x-ds-folder', r.dataset.openDir);
    if (r.dataset.path) e.dataTransfer.setData('text/x-ds-path', r.dataset.path);
    if (r.dataset.sample) e.dataTransfer.setData('text/x-ds-sample', r.dataset.sample);
    e.dataTransfer.effectAllowed = 'copy';
    r.classList.add('dragging');
    document.body.classList.add('dragging-sample');
  };
  flistEl.ondragend = () => {
    gestureActive = false; markInteraction();
    flistEl.querySelector('.dragging')?.classList.remove('dragging');
    document.body.classList.remove('dragging-sample');
  };
  flistEl.onkeydown = browserKey;
}

const rowKey = (r) => r.dataset.path || r.dataset.sample || '';
const fileRows = () => [...flistEl.querySelectorAll('.frow[data-path],.frow[data-sample]')];

function auditionRow(r) {
  if (r.dataset.path) bridge.auditionPath?.(r.dataset.path);
  else if (r.dataset.sample) {
    const res = bridge.auditionById(r.dataset.sample);
    if (res?.status === 'local' && res.sample) playBuffer(res.sample.samples, res.sample.sampleRate);
  }
}

function selectRow(r, { audition = false, scroll = false } = {}) {
  ui.browserSel = rowKey(r);
  flistEl.querySelector('.frow.sel')?.classList.remove('sel');
  r.classList.add('sel');
  if (scroll) r.scrollIntoView({ block: 'nearest' });
  if (audition) auditionRow(r);
}

// add = stack as another velocity layer on the channel (Shift), live mode only.
async function loadRowToLayer(r, layer, add = false) {
  markInteraction();
  const path = r.dataset.path, sampleId = r.dataset.sample;
  ui.selectedLayer = layer;
  if (path && bridge.isLive) { bridge.useFolderFile(path, layer, add); return; }
  if (path && bridge.readFolderFileBytes) {
    const bytes = await bridge.readFolderFileBytes(path);
    if (!bytes) { setToast('Could not read file'); return; }
    await importAndAssign(new File([new Uint8Array(bytes)], path.split(/[\\/]/).pop()), layer);
    return;
  }
  if (sampleId) {
    const res = bridge.assignSampleToLayer(sampleId, layer);
    if (res.status === 'ok') { persist(); render(); setToast(`${res.name} on channel ${layer + 1}`); }
  }
}

// Up/Down walk the list (auditioning as they go), Enter loads the selection
// onto the selected channel, Space auditions it again.
function browserKey(e) {
  const rows = fileRows();
  if (!rows.length) return;
  const idx = rows.findIndex((r) => rowKey(r) === ui.browserSel);
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault(); markInteraction();
    const next = idx < 0 ? 0 : clamp(idx + (e.key === 'ArrowDown' ? 1 : -1), 0, rows.length - 1);
    selectRow(rows[next], { audition: ui.autoAudition, scroll: true });
  } else if (e.key === 'Enter' && idx >= 0) {
    e.preventDefault(); loadRowToLayer(rows[idx], ui.selectedLayer, e.shiftKey);
  } else if (e.key === ' ' && idx >= 0 && e.target !== searchEl) {
    e.preventDefault(); auditionRow(rows[idx]);
  }
}

function browserModel(snap) {
  const q = ui.query.trim();
  if (!hasFolders()) {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const files = snap.userLibrary
      .filter((s) => words.every((w) => s.name.toLowerCase().includes(w)))
      .map((s) => ({ sample: s.id, name: s.name, meta: `${s.durationSec.toFixed(2)} s` }));
    return { mode: 'library', files, folders: [], parent: null, empty: snap.userLibrary.length ? 'No samples match.' : 'Click CHANGE to add sample files, then drag them onto a channel.' };
  }
  if (q) {
    const s = snap.search;
    if (!s || s.query !== ui.query) return { mode: 'search', pending: true, files: [], folders: [], parent: null };
    return {
      mode: 'search', files: s.files.map((f) => ({ path: f.path, name: f.name, meta: [f.ext, fmtSize(f.size)].filter(Boolean).join(' · '), sub: f.folder })),
      folders: [], parent: null, truncated: s.truncated, empty: 'No samples match.'
    };
  }
  const d = snap.folder;
  if (!d) return { mode: 'folder', files: [], folders: [], parent: null, empty: 'Click CHANGE to choose a folder of one-shots.' };
  return {
    mode: 'folder', path: d.path, parent: d.parent, folders: d.folders, truncated: d.truncated,
    files: d.files.map((f) => ({ path: f.path, name: f.name, meta: [f.ext, fmtSize(f.size)].filter(Boolean).join(' · ') })),
    empty: 'No audio files in this folder.'
  };
}

function updateBrowser(snapIn) {
  if (!browserEl) return;
  const snap = snapIn || bridge.getSnapshot();
  const d = hasFolders() ? snap.folder : null;
  const m = browserModel(snap);

  browserEl.querySelector('#folderName').textContent = d ? (d.rootName || d.root) : 'USER SAMPLES';
  browserEl.querySelector('.folderpath').title = d ? d.root : 'Add sample files';
  searchEl.placeholder = hasFolders() ? 'Search all samples' : 'Filter samples';

  // Breadcrumb: root, then each folder below it.
  const crumbs = browserEl.querySelector('#crumbs');
  const crumbSig = d ? `${d.root}|${d.rel || ''}` : '';
  if (crumbs.dataset.sig !== crumbSig) {
    crumbs.dataset.sig = crumbSig;
    crumbs.replaceChildren();
    if (d) {
      const sep = d.root.includes('\\') ? '\\' : '/';
      const parts = (d.rel || '').split('/').filter(Boolean);
      const mk = (label, path, last) => {
        const b = el('button', last ? 'here' : '', label);
        if (!last) b.onclick = () => { markInteraction(); bridge.openFolderPath?.(path); };
        return b;
      };
      crumbs.append(mk(d.rootName || 'Root', d.root, parts.length === 0));
      parts.forEach((p, i) => {
        crumbs.append(el('i', '', '›'), mk(p, d.root + sep + parts.slice(0, i + 1).join(sep), i === parts.length - 1));
      });
    }
  }

  const sig = JSON.stringify([m.mode, m.path, m.pending, ui.query, m.parent, m.folders.map((f) => f.path), m.files.map((f) => f.path || f.sample), m.truncated]);
  if (sig !== listSignature) {
    const keepScroll = listSignature.startsWith(JSON.stringify([m.mode, m.path]).slice(0, -1)) ? flistEl.scrollTop : 0;
    listSignature = sig;
    const frag = document.createDocumentFragment();
    if (m.pending) frag.append(el('div', 'empty', 'Searching…'));
    if (m.parent) {
      const r = el('div', 'frow dirrow'); r.dataset.openDir = m.parent;
      r.append(el('em', 'up', '↰'), el('span', 'fname', 'Back'));
      frag.append(r);
    }
    for (const f of m.folders) {
      const r = el('div', 'frow dirrow'); r.dataset.openDir = f.path; r.draggable = !!bridge.useFolderAsLayers;
      r.append(el('em', 'dir'), el('span', 'fname', f.name), el('small', '', '›'));
      frag.append(r);
    }
    for (const f of m.files) {
      const r = el('div', 'frow'); r.draggable = true; r.setAttribute('role', 'option');
      if (f.path) r.dataset.path = f.path; else r.dataset.sample = f.sample;
      const name = el('span', 'fname', f.name);
      if (f.sub) name.append(el('u', '', f.sub));
      r.append(el('em', 'play', '▶'), name, el('span', 'chips'), el('small', '', f.meta));
      r.title = f.sub ? `${f.sub}/${f.name}` : f.name;
      frag.append(r);
    }
    if (!m.pending && !m.folders.length && !m.files.length) frag.append(el('div', 'empty', m.empty));
    if (m.truncated) frag.append(el('div', 'empty', m.mode === 'search' ? 'Showing the first 300 matches. Refine the search.' : 'Showing the first 1500 files.'));
    flistEl.replaceChildren(frag);
    flistEl.scrollTop = keepScroll;
  }

  // Cheap pass: selection highlight and "loaded on channel N" chips.
  const loaded = new Map();
  snap.layers.forEach((l, i) => {
    const key = l.samplePath || l.sampleId || '';
    if (key && (l.hasUserSample || l.sampleMissing)) loaded.set(key, [...(loaded.get(key) || []), { n: i + 1, c: l.color }]);
  });
  for (const r of flistEl.children) {
    if (!r.classList?.contains('frow') || r.dataset.openDir) continue;
    const key = rowKey(r);
    r.classList.toggle('sel', key === ui.browserSel);
    const chips = r.querySelector('.chips');
    const on = loaded.get(key) || [];
    const chipSig = on.map((c) => c.n).join(',');
    if (chips.dataset.sig !== chipSig) {
      chips.dataset.sig = chipSig;
      chips.replaceChildren(...on.map((c) => { const b = el('b', '', String(c.n)); b.style.setProperty('--c', c.c); return b; }));
    }
  }

  const nFiles = m.files.length, nDirs = m.folders.length;
  browserEl.querySelector('#bcount').textContent = m.pending ? '' : m.mode === 'search'
    ? `${nFiles} match${nFiles === 1 ? '' : 'es'}`
    : `${nFiles} sample${nFiles === 1 ? '' : 's'}${nDirs ? ` · ${nDirs} folder${nDirs === 1 ? '' : 's'}` : ''}`;
  browserEl.querySelector('#bhint').textContent = nFiles ? `Enter → CH ${ui.selectedLayer + 1}${bridge.isLive ? ' · Shift+Enter adds a velocity layer' : ''}` : '';
}

// --- Transient-shape popup ---------------------------------------------------

const shapeReadout = (key, v) => key === 'dynamics' ? `${Math.round(v * 100)}%` : key === 'velocity' ? v.toFixed(2)
  : key === 'sustain' && v >= 1499.5 ? 'FULL' : `${Math.round(v)} ms`;

function shapeLayerKnob(key, label, l) {
  const cfg = SHAPE_LAYER_KNOBS[key];
  const v = l[key];
  const angle = -135 + ((v - cfg.min) / (cfg.max - cfg.min)) * 270;
  return `<div class="spctrl"><div class="knob small" role="slider" tabindex="0" data-shape-knob="${key}" aria-label="${label}" aria-valuemin="${cfg.min}" aria-valuemax="${cfg.max}" aria-valuenow="${v}" style="--a:${angle}deg"><i></i></div><span class="lbl">${label}</span><b data-shape-readout="${key}">${shapeReadout(key, v)}</b></div>`;
}

function shapePopupHTML(snap) {
  const i = ui.shapeChannel;
  if (i < 0) return '';
  const l = snap.layers[i];
  if (!l) return '';
  const hi = ui.shapeHighlight;
  return `<div class="shapeveil" id="shapeveil">
    <div class="shapepop" role="dialog" aria-label="Channel ${i + 1} transient shape">
      <div class="sphead" style="--c:${l.color}"><i></i><b>CH ${i + 1} · TRANSIENT SHAPE</b><small data-shape-name></small><button class="spclose" data-action="close-shape" aria-label="Close">✕</button></div>
      <div class="spgraphwrap"><canvas class="spgraph" id="spgraph"></canvas>
        <div class="splegend">
          <span class="${!hi || hi === 'shape' ? 'hot' : ''}"><i style="background:var(--amber)"></i>ENVELOPE</span>
          <span class="${hi === 'velocity' ? 'hot' : ''}"><i style="background:var(--accent)"></i>VELOCITY CURVE</span>
          <span class="${hi === 'dynamics' ? 'hot' : ''}"><i style="background:var(--rose)"></i>DYNAMICS</span>
        </div>
      </div>
      <div class="sprow">
        <div class="spgroup">${shapeLayerKnob('attack', 'ATTACK', l)}${shapeLayerKnob('sustain', 'SUSTAIN', l)}${shapeLayerKnob('release', 'RELEASE', l)}</div>
        <div class="spdivider"></div>
        <div class="spgroup">${shapeLayerKnob('dynamics', 'DYNAMICS', l)}${shapeLayerKnob('velocity', 'VELOCITY', l)}</div>
      </div>
      ${(l.zones?.length || 0) > 1 ? `<div class="spzones"><div class="spzhead">VELOCITY LAYERS · SOFT TO LOUD</div><div id="spzonelist"></div></div>` : ''}
      <div class="spfoot">SUSTAIN at FULL plays the whole sample. Lower it to gate the tail, then RELEASE sets the fade. DYNAMICS and VELOCITY shape how hit strength maps to level.</div>
    </div>
  </div>`;
}

let shapeGraphRaf = 0;
function drawShapeGraph() {
  const cv = document.getElementById('spgraph');
  if (!cv || ui.shapeChannel < 0) { cancelAnimationFrame(shapeGraphRaf); return; }
  const rect = cv.getBoundingClientRect();
  if (rect.width < 10 || rect.height < 10) { shapeGraphRaf = requestAnimationFrame(drawShapeGraph); return; }
  const w = Math.round(rect.width * 2), h = Math.round(rect.height * 2);
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  const g = cv.getContext('2d');
  const l = bridge.getSnapshot().layers[ui.shapeChannel];
  if (!l) return;
  const W = cv.width, H = cv.height, baseY = H * 0.92, topPad = H * 0.08, usable = baseY - topPad, peak = 0.92;
  const hi = ui.shapeHighlight;
  g.clearRect(0, 0, W, H);

  const full = l.sustain >= 1499.5;
  const total = Math.max(1, l.attack + l.sustain + (full ? 0 : l.release));
  const aFrac = l.attack / total, sFrac = l.sustain / total;
  const peakY = baseY - peak * usable;
  g.globalAlpha = hi && hi !== 'shape' ? 0.28 : 1;
  g.strokeStyle = '#f0b45a'; g.lineWidth = hi === 'shape' ? 3 : 2;
  g.shadowColor = hi === 'shape' ? '#f0b45a' : 'transparent'; g.shadowBlur = hi === 'shape' ? 10 : 0;
  g.beginPath();
  g.moveTo(0, baseY);
  g.lineTo(aFrac * W, peakY);
  g.lineTo((aFrac + sFrac) * W, peakY);
  if (!full) {
    for (let px = (aFrac + sFrac) * W; px <= W; px += 3) {
      const rx = (px / W - aFrac - sFrac) / Math.max(0.0001, 1 - aFrac - sFrac);
      g.lineTo(px, baseY - peak * Math.exp(-rx * 5.2) * usable);
    }
  }
  g.stroke(); g.shadowBlur = 0; g.globalAlpha = 1;

  const vk = Math.pow(2, l.velocity * 2);
  g.globalAlpha = hi && hi !== 'velocity' ? 0.25 : 1;
  g.strokeStyle = '#3d9bff'; g.lineWidth = hi === 'velocity' ? 3 : 1.6;
  g.shadowColor = hi === 'velocity' ? '#3d9bff' : 'transparent'; g.shadowBlur = hi === 'velocity' ? 10 : 0;
  g.beginPath();
  for (let px = 0; px <= W; px += 3) {
    const x = px / W, y = Math.pow(x, vk);
    px === 0 ? g.moveTo(px, baseY - y * usable) : g.lineTo(px, baseY - y * usable);
  }
  g.stroke(); g.shadowBlur = 0; g.globalAlpha = 1;

  const amt = l.dynamics, pivot = 0.5;
  g.globalAlpha = hi && hi !== 'dynamics' ? 0.25 : 1;
  g.strokeStyle = '#ff6b6b'; g.lineWidth = hi === 'dynamics' ? 3 : 1.6;
  g.shadowColor = hi === 'dynamics' ? '#ff6b6b' : 'transparent'; g.shadowBlur = hi === 'dynamics' ? 10 : 0;
  g.beginPath();
  for (let px = 0; px <= W; px += 3) {
    const x = px / W, y = clamp(pivot + (x - pivot) * amt, 0, 1);
    px === 0 ? g.moveTo(px, baseY - y * usable) : g.lineTo(px, baseY - y * usable);
  }
  g.stroke(); g.shadowBlur = 0; g.globalAlpha = 1;

  shapeGraphRaf = requestAnimationFrame(drawShapeGraph);
}

function closeShape() { ui.shapeChannel = -1; ui.shapeHighlight = null; persist(); render(); }

// --- Settings / presets --------------------------------------------------------

function closeSettings() { ui.settingsOpen = false; render(); }

function settingsPopupHTML() {
  if (!ui.settingsOpen) return '';
  return `<div class="shapeveil" id="settingsveil">
    <div class="shapepop" style="width:440px" role="dialog" aria-label="Settings">
      <div class="sphead"><i></i><b>SETTINGS</b><button class="spclose" data-action="close-settings" aria-label="Close">✕</button></div>
      <div class="setting-body">
        <label class="setting-label">SAMPLE FOLDER</label>
        <button class="folderpath" data-action="pick-folder-settings"><span data-settings-folder></span><b>BROWSE</b></button>
        <p class="setting-note">${hasFolders()
          ? 'The browser opens on this folder every time, until you change it. Samples you load are saved with your session and with presets.'
          : 'Folder browsing needs a real filesystem. Open the plugin, the standalone or the desktop app.'}</p>
        ${bridge.isLive ? '<button class="widebtn" data-action="audio-settings">AUDIO DEVICE SETTINGS</button>' : ''}
        ${licenseSettingsHTML()}
      </div>
    </div>
  </div>`;
}

// Licence row in Settings: which key is active here, and the way to move it.
function licenseSettingsHTML() {
  const lic = bridge.getSnapshot().license;
  if (!lic?.enabled || !lic.licensed) return '';
  return `<label class="setting-label" style="margin-top:16px">LICENCE</label>
    <div class="licenserow"><span>${lic.key.replace(/[^A-Z0-9·-]/g, '')}</span><button data-action="deactivate-license">DEACTIVATE THIS DEVICE</button></div>
    <p class="setting-note">${lic.expiring ? `Connect to the internet within ${Math.max(0, lic.days)} days to keep this licence active. ` : ''}Deactivating frees this computer's seat so you can use the key on another one.</p>`;
}

function closePresets() { ui.presetsOpen = false; render(); }

function presetsPopupHTML() {
  if (!ui.presetsOpen) return '';
  return `<div class="shapeveil" id="presetsveil">
    <div class="shapepop" style="width:380px" role="dialog" aria-label="Presets">
      <div class="sphead"><i></i><b>PRESETS</b><button class="spclose" data-action="close-presets" aria-label="Close">✕</button></div>
      <div class="setting-body">
        <label class="setting-label">SAVE CURRENT AS</label>
        <div class="presetsave"><input type="text" id="presetNameInput" placeholder="Preset name" maxlength="48" spellcheck="false" autocomplete="off"><button data-action="save-preset">SAVE</button></div>
        <label class="setting-label" style="margin-top:14px">SAVED PRESETS</label>
        <div class="presetlist" id="presetlist"></div>
      </div>
    </div>
  </div>`;
}

// --- Render -----------------------------------------------------------------

let mainEl = null, overlayEl = null, toastEl = null;

function buildShell() {
  app.innerHTML = `<div class="unit"><div class="titlebar"><button class="presetbtn" data-action="open-presets" title="Presets">PRESETS</button><b class="appname">DRUM<i>SHIFT</i></b><button class="gearbtn" data-action="open-settings" aria-label="Settings" title="Settings">⚙</button></div><div class="body"><div class="maincells" id="maincells"></div></div><div id="overlays"></div></div><div class="toast" role="status" aria-live="polite"></div>`;
  mainEl = app.querySelector('#maincells');
  overlayEl = app.querySelector('#overlays');
  toastEl = app.querySelector('.toast');
  buildBrowser();
  app.querySelector('.body').append(browserEl);
  app.querySelector('[data-action="open-settings"]').onclick = () => { ui.settingsOpen = true; render(); };
  app.querySelector('[data-action="open-presets"]').onclick = () => { ui.presetsOpen = true; render(); };
  buildLicenseGate();
}

// --- Licence gate -------------------------------------------------------------
// Shown over the whole interface until the plugin reports a verified licence.
// The page never decides that itself: it follows snap.license.licensed.
let gateEl = null;
function buildLicenseGate() {
  gateEl = el('div', 'licensegate');
  gateEl.hidden = true;
  gateEl.innerHTML = `<form class="licensecard" autocomplete="off">
      <b class="appname">DRUM<i>SHIFT</i></b>
      <h2>Activate DRUMSHIFT</h2>
      <p>Paste the licence key from your account at <u>amanorsac.studio/my-apps</u>.</p>
      <input type="text" id="licenseKey" placeholder="XXXX-XXXX-XXXX-XXXX" maxlength="32" spellcheck="false" autocapitalize="characters" aria-label="Licence key">
      <button type="submit" id="licenseGo">ACTIVATE</button>
      <div class="licensemsg" id="licenseMsg" role="status" aria-live="polite"></div>
      <small>One key covers two computers. Until it is activated, audio passes through unchanged.</small>
    </form>`;
  app.querySelector('.unit').append(gateEl);
  const input = gateEl.querySelector('#licenseKey'), go = gateEl.querySelector('#licenseGo'), msg = gateEl.querySelector('#licenseMsg');
  input.oninput = () => { input.value = input.value.toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 32); };
  input.onkeydown = (e) => e.stopPropagation();
  gateEl.querySelector('form').onsubmit = (e) => {
    e.preventDefault();
    const key = input.value.trim();
    if (!key) { msg.className = 'licensemsg bad'; msg.textContent = 'Enter your licence key.'; return; }
    go.disabled = true; msg.className = 'licensemsg'; msg.textContent = 'Checking…';
    bridge.activateLicense?.(key);
  };
  window.addEventListener('ds-license-result', (e) => {
    go.disabled = false;
    msg.className = `licensemsg ${e.detail.ok ? 'good' : 'bad'}`;
    msg.textContent = e.detail.message;
    if (e.detail.ok) input.value = '';
  });
}
function updateLicenseGate(snap) {
  if (!gateEl) return;
  const locked = !!snap.license?.enabled && !snap.license.licensed;
  if (gateEl.hidden === !locked) return;
  gateEl.hidden = !locked;
  if (locked) setTimeout(() => gateEl.querySelector('#licenseKey')?.focus(), 30);
}

// User-provided strings go in as text, never as markup.
function fillText(snap) {
  mainEl.querySelectorAll('[data-box-name]').forEach((b) => { b.textContent = snap.layers[+b.dataset.boxName]?.sample || ''; });
  const shapeName = overlayEl.querySelector('[data-shape-name]');
  if (shapeName) { const l = snap.layers[ui.shapeChannel]; shapeName.textContent = l?.hasUserSample ? ((l.zones?.length || 0) > 1 ? `${l.zones.length} velocity layers` : l.sample) : 'no sample loaded'; }
  const zl = overlayEl.querySelector('#spzonelist');
  if (zl) {
    const zones = snap.layers[ui.shapeChannel]?.zones || [];
    zl.replaceChildren();
    zones.forEach((name, z) => {
      const row = el('div', 'spzone');
      const lo = Math.round((z / zones.length) * 127) + (z ? 1 : 0), hi = Math.round(((z + 1) / zones.length) * 127);
      row.append(el('span', 'spzrange', `${Math.max(1, lo)}–${hi}`), el('b', '', name));
      const rm = el('button', 'spzrm', '✕'); rm.title = 'Remove this velocity layer'; rm.setAttribute('aria-label', `Remove velocity layer ${z + 1}`);
      rm.onclick = () => { markInteraction(); bridge.removeVelocityLayer?.(ui.shapeChannel, z); };
      row.append(rm); zl.append(row);
    });
  }
  const sf = overlayEl.querySelector('[data-settings-folder]');
  if (sf) sf.textContent = hasFolders() && snap.folder ? snap.folder.root : 'Not set';
  const pl = overlayEl.querySelector('#presetlist');
  if (pl) {
    pl.replaceChildren();
    if (!snap.presets.length) pl.append(el('div', 'empty', 'No presets saved yet.'));
    for (const p of snap.presets) {
      const row = el('div', 'frow presetrow');
      const load = el('button', 'presetname', p.name);
      load.onclick = () => {
        const r = bridge.loadPreset(p.path);
        if (r.status === 'ok') { closePresets(); if (!bridge.isLive) setToast('Preset loaded'); } else setToast(r.message || 'Could not load preset');
      };
      const del = el('em', '', '✕'); del.title = 'Delete';
      del.onclick = (e) => { e.stopPropagation(); bridge.deletePreset(p.path); render(); };
      row.append(load, del);
      pl.append(row);
    }
  }
}

function render() {
  if (!mainEl) buildShell();
  const snap = bridge.getSnapshot();
  ui.selectedLayer = clamp(ui.selectedLayer, 0, snap.layers.length - 1);
  mainEl.innerHTML = `
    <div class="toprow">
      <div class="kstack">${knobHTML('input', 'INPUT', snap)}${knobHTML('threshold', 'THRESH', snap)}${knobHTML('sens', 'SENS', snap)}</div>
      ${scopeHTML(snap)}
      <div class="kstack">${knobHTML('retrig', 'RETRIG', snap)}${knobHTML('mix', 'MIX', snap)}${knobHTML('output', 'OUTPUT', snap)}</div>
      ${rangeCellHTML(snap)}
    </div>
    ${mainrowHTML(snap)}
    ${boxrowHTML(snap)}`;
  overlayEl.innerHTML = `${shapePopupHTML(snap)}${settingsPopupHTML()}${presetsPopupHTML()}`;
  fillText(snap);
  updateLicenseGate(snap);
  bind();
  updateBrowser(snap);
  scopeW = scopeH = 0;
  restartScope();
  if (ui.shapeChannel >= 0) { cancelAnimationFrame(shapeGraphRaf); shapeGraphRaf = requestAnimationFrame(drawShapeGraph); }
}

// --- Persistence / toast -----------------------------------------------------

let saveTimer = 0;
function persist() {
  if (bridge.isLive) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { localStorage.setItem('drumshift.state', bridge.saveState()); } catch { /* denied/full */ }
  }, 400);
}

let toastTimer = 0;
function setToast(t) {
  if (!toastEl) return;
  toastEl.textContent = String(t ?? '');
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2200);
}

// --- Audio decode / load / import --------------------------------------------

let audioCtx = null, auditionSrc = null;
function ctx() { audioCtx = audioCtx || new AudioContext(); return audioCtx; }

function playBuffer(samples, sampleRate) {
  const c = ctx();
  const buf = c.createBuffer(1, samples.length, sampleRate);
  buf.copyToChannel(samples, 0);
  try { auditionSrc?.stop(); } catch { /* already ended */ }
  auditionSrc = c.createBufferSource();
  auditionSrc.buffer = buf; auditionSrc.connect(c.destination); auditionSrc.start();
}

const MAX_IMPORT_BYTES = 64 * 1024 * 1024;
async function decodeFile(file) {
  if (file.size > MAX_IMPORT_BYTES) return null;
  const buf = await file.arrayBuffer();
  try {
    const decoded = await ctx().decodeAudioData(buf.slice(0));
    const samples = new Float32Array(decoded.length);
    for (let c = 0; c < decoded.numberOfChannels; c++) {
      const ch = decoded.getChannelData(c);
      for (let i = 0; i < ch.length; i++) samples[i] += ch[i] / decoded.numberOfChannels;
    }
    return { samples, sampleRate: decoded.sampleRate };
  } catch {
    const wav = decodeWav(buf);
    return wav.ok ? { samples: wav.samples, sampleRate: wav.sampleRate } : null;
  }
}

async function importSampleFiles(files) {
  let ok = 0;
  for (const f of files) {
    const dec = await decodeFile(f);
    if (dec && bridge.addUserSample(f.name, dec.samples, dec.sampleRate).status === 'ok') ok++;
  }
  render();
  setToast(ok ? `${ok} sample${ok > 1 ? 's' : ''} added` : 'No supported audio files');
}

async function importAndAssign(file, layerIndex) {
  const dec = await decodeFile(file);
  if (!dec) { setToast(`Unsupported file: ${file.name}`); return; }
  const added = bridge.addUserSample(file.name, dec.samples, dec.sampleRate);
  if (added.status !== 'ok') { setToast(added.message || 'Could not add sample'); return; }
  const r = bridge.assignSampleToLayer(added.id, layerIndex);
  ui.selectedLayer = layerIndex;
  if (r.status === 'ok') { persist(); render(); if (!bridge.isLive) setToast(`${file.name} on channel ${layerIndex + 1}`); }
  else setToast(r.message || 'Could not load sample');
}

function pickFile({ multiple = false, onpick }) {
  const input = document.createElement('input');
  input.type = 'file'; input.multiple = multiple;
  input.accept = 'audio/*,.wav,.aif,.aiff,.flac,.mp3,.ogg';
  input.onchange = () => { if (input.files.length) onpick([...input.files]); };
  input.click();
}

// --- Binding ------------------------------------------------------------------

// Shared rotary behaviour: drag (Shift = fine), wheel, double-click to reset,
// arrow keys when focused.
function bindKnob(k, getVal, setVal, min, max, format, def, { onLive, onCommit } = {}) {
  const readout = k.parentElement?.querySelector('b, .tuneval');
  const paint = (v) => {
    k.style.setProperty('--a', `${-135 + ((v - min) / (max - min)) * 270}deg`);
    k.setAttribute('aria-valuenow', String(Math.round(v * 100) / 100));
    if (readout) readout.textContent = format(v);
  };
  let commitTimer = 0;
  const commit = () => { clearTimeout(commitTimer); onCommit?.(); persist(); render(); };
  const setLive = (v) => { markInteraction(); setVal(v); paint(v); onLive?.(v); clearTimeout(commitTimer); commitTimer = setTimeout(commit, 600); };
  let dragY = null, dragStart = 0;
  k.onpointerdown = (e) => { markInteraction(); gestureActive = true; dragY = e.clientY; dragStart = getVal(); k.setPointerCapture(e.pointerId); k.classList.add('dragging'); e.stopPropagation(); };
  k.onpointermove = (e) => { if (dragY == null) return; const dv = (dragY - e.clientY) / 150 * (max - min) * (e.shiftKey ? 0.1 : 1); setLive(clamp(dragStart + dv, min, max)); };
  k.onpointerup = () => { k.classList.remove('dragging'); if (dragY == null) { gestureActive = false; return; } dragY = null; gestureActive = false; commit(); };
  k.onpointercancel = k.onpointerup;
  k.onwheel = (e) => { e.preventDefault(); setLive(clamp(getVal() + (e.deltaY < 0 ? 1 : -1) * (max - min) / (e.shiftKey ? 500 : 100), min, max)); };
  k.ondblclick = (e) => { e.stopPropagation(); setLive(def); commit(); };
  k.onkeydown = (e) => {
    const step = (max - min) / (e.shiftKey ? 200 : 50);
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') { e.preventDefault(); setLive(clamp(getVal() + step, min, max)); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') { e.preventDefault(); setLive(clamp(getVal() - step, min, max)); }
  };
}

function bindFader(node, getVal, setVal, min, max, format) {
  const handle = node.querySelector('b');
  const plate = node.closest('.strip')?.querySelector('[data-plate]');
  const paint = (v) => { handle.style.top = `${(1 - (v - min) / (max - min)) * 100}%`; if (plate) plate.textContent = format(v); };
  let commitTimer = 0;
  const commit = () => { clearTimeout(commitTimer); persist(); render(); };
  const setLive = (v) => { markInteraction(); setVal(v); paint(v); clearTimeout(commitTimer); commitTimer = setTimeout(commit, 600); };
  let dragY = null, dragStart = 0, trackH = 0;
  handle.onpointerdown = (e) => { markInteraction(); gestureActive = true; dragY = e.clientY; dragStart = getVal(); trackH = node.clientHeight || 60; handle.setPointerCapture(e.pointerId); e.preventDefault(); e.stopPropagation(); };
  handle.onpointermove = (e) => { if (dragY == null) return; const dv = -((e.clientY - dragY) / trackH) * (max - min) * (e.shiftKey ? 0.2 : 1); setLive(clamp(dragStart + dv, min, max)); };
  handle.onpointerup = () => { if (dragY == null) { gestureActive = false; return; } dragY = null; gestureActive = false; commit(); };
  handle.onpointercancel = handle.onpointerup;
  node.onwheel = (e) => { e.preventDefault(); setLive(clamp(getVal() + (e.deltaY < 0 ? 0.5 : -0.5), min, max)); };
  handle.ondblclick = (e) => { e.stopPropagation(); setLive(0); commit(); };
  paint(getVal());
}

function bindRange() {
  const band = document.getElementById('freqband');
  if (!band) return;
  const lo = band.querySelector('[data-freq="lo"]'), hi = band.querySelector('[data-freq="hi"]');
  const fill = document.getElementById('freqfill');
  const loVal = document.getElementById('freqLoVal'), hiVal = document.getElementById('freqHiVal');
  const stateEl = document.getElementById('rangestate');
  const minGap = hzToPct(F_MIN * 1.26);                 // a third of an octave, as the engine enforces
  const read = () => ({ lp: parseFloat(lo.style.left), hp: parseFloat(hi.style.left) });
  const paint = () => {
    const { lp, hp } = read();
    fill.style.left = `${lp}%`; fill.style.width = `${hp - lp}%`;
    const l = pctToHz(lp), h = pctToHz(hp);
    loVal.textContent = fmtHz(l); hiVal.textContent = fmtHz(h);
    const open = rangeOpen(l, h);
    stateEl.textContent = open ? 'FULL RANGE' : 'FILTERED';
    stateEl.classList.toggle('on', !open);
  };
  const send = () => { const { lp, hp } = read(); bridge.setDetectRange({ lo: lp <= 0.05 ? F_MIN : pctToHz(lp), hi: hp >= 99.95 ? F_MAX : pctToHz(hp) }); };
  const commit = () => { send(); persist(); render(); };
  const makeDraggable = (handle, isLo) => {
    let dragging = false;
    handle.onpointerdown = (e) => { dragging = true; markInteraction(); gestureActive = true; handle.setPointerCapture(e.pointerId); e.stopPropagation(); };
    handle.onpointermove = (e) => {
      if (!dragging) return;
      markInteraction();
      const r = band.getBoundingClientRect();
      let pct = clamp(((e.clientX - r.left) / r.width) * 100, 0, 100);
      const { lp, hp } = read();
      pct = isLo ? Math.min(pct, hp - minGap) : Math.max(pct, lp + minGap);
      handle.style.left = `${pct}%`;
      paint(); send();
    };
    handle.onpointerup = () => { if (!dragging) return; dragging = false; gestureActive = false; commit(); };
    handle.onpointercancel = handle.onpointerup;
  };
  makeDraggable(lo, true); makeDraggable(hi, false);
  band.parentElement.ondblclick = () => { lo.style.left = '0%'; hi.style.left = '100%'; paint(); commit(); };
}

function bindThreshold() {
  const scope = document.querySelector('.scope');
  const line = document.getElementById('threshline');
  if (!scope || !line) return;
  const tag = document.getElementById('threshtag');
  const cfg = KNOB_DEFS.threshold;
  let dragging = false;
  const commit = () => { persist(); render(); };
  const apply = (db) => {
    line.style.top = `${threshToTop(db)}%`;
    if (tag) tag.textContent = `${Math.round(db)} dB`;
    bridge.setParameter(cfg.id, db);
    const knob = document.querySelector('[data-knob="threshold"]');
    if (knob) {
      knob.style.setProperty('--a', `${-135 + ((db - cfg.min) / (cfg.max - cfg.min)) * 270}deg`);
      const readout = knob.parentElement?.querySelector('b');
      if (readout) readout.textContent = fmtKnob(cfg, db);
    }
  };
  line.onpointerdown = (e) => { dragging = true; markInteraction(); gestureActive = true; line.setPointerCapture(e.pointerId); line.classList.add('dragging'); e.preventDefault(); };
  line.onpointermove = (e) => {
    if (!dragging) return;
    markInteraction();
    const r = scope.getBoundingClientRect();
    apply(topToThresh(((e.clientY - r.top) / r.height) * 100));
  };
  line.onpointerup = () => { line.classList.remove('dragging'); if (!dragging) return; dragging = false; gestureActive = false; commit(); };
  line.onpointercancel = line.onpointerup;
  line.ondblclick = (e) => { e.stopPropagation(); apply(cfg.def); commit(); };
}

function setLayerParam(i, key, value, linked) {
  const n = bridge.getSnapshot().layers.length;
  if (linked) for (let j = 0; j < n; j++) bridge.setParameter(`layer${j + 1}.${key}`, value);
  else bridge.setParameter(`layer${i + 1}.${key}`, value);
}

function bind() {
  mainEl.querySelectorAll('[data-knob]').forEach((k) => {
    const key = k.dataset.knob, cfg = KNOB_DEFS[key];
    const line = key === 'threshold' ? () => document.getElementById('threshline') : null;
    bindKnob(k,
      () => bridge.getSnapshot().parameters[cfg.id] * (cfg.scale || 1),
      (v) => bridge.setParameter(cfg.id, v / (cfg.scale || 1)),
      cfg.min, cfg.max, (v) => fmtKnob(cfg, v), cfg.def,
      line ? { onLive: (v) => { const l = line(); if (l) { l.style.top = `${threshToTop(v)}%`; const t = document.getElementById('threshtag'); if (t) t.textContent = `${Math.round(v)} dB`; } } } : {});
  });

  mainEl.querySelectorAll('[data-layer-tune]').forEach((k) => {
    const i = +k.dataset.layerTune;
    bindKnob(k, () => bridge.getSnapshot().layers[i].tune, (v) => setLayerParam(i, 'tune', Math.round(v), ui.linkTune), -12, 12,
      (v) => `${Math.round(v) > 0 ? '+' : ''}${Math.round(v)}st`, 0);
  });

  const toggle = (attr, key, linkedFn) => mainEl.querySelectorAll(`[${attr}]`).forEach((b) => b.onclick = (e) => {
    e.stopPropagation(); markInteraction();
    const i = +b.getAttribute(attr);
    setLayerParam(i, key, !bridge.getSnapshot().layers[i][key], linkedFn?.());
    persist(); render();
  });
  toggle('data-layer-phase', 'phase', () => ui.linkPhase);
  toggle('data-layer-mute', 'mute');
  toggle('data-layer-solo', 'solo');

  mainEl.querySelectorAll('[data-fader]').forEach((node) => {
    const i = +node.dataset.fader;
    bindFader(node, () => bridge.getSnapshot().layers[i].gain, (v) => bridge.setParameter(`layer${i + 1}.gain`, v), -60, 12, fmtDb);
  });

  bindRange();
  bindThreshold();

  mainEl.querySelectorAll('[data-select-layer]').forEach((node) => node.onclick = (e) => {
    if (e.target.closest('[data-layer-tune],[data-layer-phase],[data-layer-mute],[data-layer-solo],[data-fader],[data-clear-layer]')) return;
    const i = +node.dataset.selectLayer;
    if (i === ui.selectedLayer) return;
    ui.selectedLayer = i;
    mainEl.querySelectorAll('[data-select-layer]').forEach((n) => n.classList.toggle('active', +n.dataset.selectLayer === i));
    updateBrowser();
  });
  mainEl.querySelectorAll('[data-clear-layer]').forEach((b) => b.onclick = (e) => {
    e.stopPropagation(); markInteraction();
    bridge.clearLayerSample(+b.dataset.clearLayer);
    persist(); render();
  });
  mainEl.querySelectorAll('.box[data-select-layer]').forEach((box) => {
    const i = +box.dataset.selectLayer;
    box.ondblclick = (e) => {
      if (e.target.closest('[data-clear-layer]')) return;
      e.stopPropagation();
      ui.shapeChannel = i; ui.shapeHighlight = null; render();
    };
    // Hold the gesture for the whole hover so a host-driven re-render can
    // never replace the drop target out from under the drop.
    box.ondragover = (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; markInteraction(); gestureActive = true; box.classList.add('dragover'); };
    box.ondragleave = () => { box.classList.remove('dragover'); };
    box.ondrop = async (e) => {
      e.preventDefault(); gestureActive = false; markInteraction(); box.classList.remove('dragover');
      document.body.classList.remove('dragging-sample');
      const files = [...(e.dataTransfer?.files || [])];
      if (files.length) { await importAndAssign(files[0], i); return; }
      const folder = e.dataTransfer.getData('text/x-ds-folder');
      if (folder && bridge.useFolderAsLayers) { ui.selectedLayer = i; bridge.useFolderAsLayers(folder, i); render(); return; }
      const path = e.dataTransfer.getData('text/x-ds-path');
      const sampleId = e.dataTransfer.getData('text/x-ds-sample');
      const row = [...flistEl.querySelectorAll('.frow')].find((r) => (path && r.dataset.path === path) || (sampleId && r.dataset.sample === sampleId));
      if (row) await loadRowToLayer(row, i, e.shiftKey);
      render();
    };
  });

  mainEl.querySelector('[data-action="link-tune"]').onclick = () => { ui.linkTune = !ui.linkTune; render(); };
  mainEl.querySelector('[data-action="link-phase"]').onclick = () => { ui.linkPhase = !ui.linkPhase; render(); };

  overlayEl.querySelectorAll('[data-shape-knob]').forEach((k) => {
    const key = k.dataset.shapeKnob, cfg = SHAPE_LAYER_KNOBS[key], i = ui.shapeChannel;
    const highlightFor = key === 'dynamics' ? 'dynamics' : key === 'velocity' ? 'velocity' : 'shape';
    bindKnob(k, () => bridge.getSnapshot().layers[i][key], (v) => bridge.setParameter(`layer${i + 1}.${key}`, v),
      cfg.min, cfg.max, (v) => shapeReadout(key, v), SHAPE_DEFAULTS[key],
      { onLive: () => { ui.shapeHighlight = highlightFor; }, onCommit: () => { ui.shapeHighlight = null; } });
  });
  const closeOn = (veilId, action, fn) => {
    const veil = document.getElementById(veilId);
    if (veil) veil.onclick = (e) => { if (e.target === veil) fn(); };
    const btn = overlayEl.querySelector(`[data-action="${action}"]`);
    if (btn) btn.onclick = fn;
  };
  closeOn('shapeveil', 'close-shape', closeShape);
  closeOn('settingsveil', 'close-settings', closeSettings);
  closeOn('presetsveil', 'close-presets', closePresets);

  const pickSettings = overlayEl.querySelector('[data-action="pick-folder-settings"]');
  if (pickSettings) pickSettings.onclick = () => {
    markInteraction();
    if (hasFolders()) bridge.pickSampleFolder();
    else pickFile({ multiple: true, onpick: importSampleFiles });
  };
  const deact = overlayEl.querySelector('[data-action="deactivate-license"]');
  if (deact) deact.onclick = () => {
    if (deact.dataset.armed) { bridge.deactivateLicense?.(); ui.settingsOpen = false; render(); return; }
    deact.dataset.armed = '1'; deact.textContent = 'CLICK AGAIN TO CONFIRM';
  };
  const audioBtn = overlayEl.querySelector('[data-action="audio-settings"]');
  if (audioBtn) audioBtn.onclick = () => bridge.openSettings?.();

  const savePreset = overlayEl.querySelector('[data-action="save-preset"]');
  if (savePreset) {
    const input = document.getElementById('presetNameInput');
    const save = () => {
      // Letters, numbers, spaces, dash and underscore only, up to 48 characters.
      const name = (input?.value || '').replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 48);
      if (!name) { setToast('Name the preset first'); return; }
      const r = bridge.savePreset(name);
      if (r.status === 'ok') { if (!bridge.isLive) setToast(`Saved preset "${name}"`); render(); }
      else setToast(r.message || 'Could not save preset');
    };
    savePreset.onclick = save;
    input.onkeydown = (e) => { if (e.key === 'Enter') save(); e.stopPropagation(); };
    input.focus();
  }
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (ui.shapeChannel >= 0) closeShape();
    else if (ui.settingsOpen) closeSettings();
    else if (ui.presetsOpen) closePresets();
    return;
  }
  // Browser keys work from anywhere on the surface unless a field or a
  // control that uses the same keys has focus.
  const t = e.target;
  if (t.closest?.('input, button, .knob, .flist') || ui.shapeChannel >= 0 || ui.settingsOpen || ui.presetsOpen) return;
  if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) browserKey(e);
});

window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  gestureActive = false;
  document.body.classList.remove('dragging-sample');
  const files = [...(e.dataTransfer?.files || [])];
  if (!files.length) return;
  if (e.target.closest?.('.box[data-select-layer]')) return; // handled by the box's own drop
  if (bridge.isLive) { setToast('Drop the file on a channel to load it'); return; }
  importSampleFiles(files);
});

// --- Boot ---------------------------------------------------------------------

function boot() {
  if (!bridge.isLive) {
    try {
      const restored = localStorage.getItem('drumshift.state');
      if (restored) bridge.loadState(restored);
    } catch { /* storage unavailable */ }
  }
  render();
}

window.__drumshift = { bridge, importSampleFiles, ui, render };

boot();
