// DRUMSHIFT editor UI bound to the production EngineBridge (spec §0.4).
// The UI reads immutable snapshots and dispatches commands; parameter ranges
// and defaults come from the ParameterCatalog, never from UI literals.
// Ships empty: load your own audio (drop a file anywhere or click LOAD AUDIO)
// and your own replacement samples (ADD SAMPLE FOLDER in the rack).

import { EngineBridge } from './engine/bridge.js';
import { generateSnareTake } from './engine/fixtures.js';
import { getVoice } from './engine/sampler.js';
import { decodeWav } from './engine/wav.js';
import { PARAMETERS } from './engine/params.js';
import { isNativeHost, createLiveBridge } from './native.js';

// Inside the JUCE plugin editor the same UI runs against the realtime engine
// through the live bridge; standalone/browser use the offline EngineBridge.
let liveRenderQueued = false;
let lastInteraction = 0;
let gestureActive = false;
const markInteraction = () => { lastInteraction = Date.now(); };
const interactionBusy = () => {
  if (gestureActive || Date.now() - lastInteraction < 700) return true;
  const el = document.activeElement;
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA');
};
const scheduleLiveRender = () => {
  if (liveRenderQueued) return;
  liveRenderQueued = true;
  const attempt = () => {
    // Never replace the DOM mid-gesture: a re-render destroys the element the
    // user is dragging or typing into. Retry once the hands are off.
    if (interactionBusy()) { setTimeout(attempt, 250); return; }
    liveRenderQueued = false;
    render();
  };
  setTimeout(attempt, 90); // ~11 fps refresh when idle
};
const bridge = isNativeHost() ? createLiveBridge(scheduleLiveRender, (msg) => setToast(msg)) : new EngineBridge();
const app = document.querySelector('#app');
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));

// UI-owned preferences (UiPreferences contract — separate from engine state).
const focusDefaults = { focusHz:62, focusWidth:24 }; // engine defaults, mirrored in state.js
const ui = {
  tab: 'DETECT', selected: null, drawer: false, toast: '', playing: false,
  zoom: 1, scroll: 0, auditionMode: 'blend',
  browserOpen: true, selectedLayer: 0, sampleQuery: '', focusListen: false,
  cleanup: { minVelocity: 1, minSpacingMs: 0, quantize: 0, gridMs: 125, noteLengthMs: 80, includeGhosts: true },
  filename: ''
};

// Knob key → host parameter binding (IDs from Appendix B via the catalog).
const KNOB_PARAMS = {
  sensitivity: { id: 'detect.sensitivity', scale: 100, unit: '%' },
  bleed: { id: 'detect.bleedReject', scale: 100, unit: '%' },
  ghost: { id: 'detect.ghostNotes', scale: 100, unit: '%' },
  dynamics: { id: 'dynamics.amount', scale: 100, unit: '%' },
  replace: { id: 'mix.replace', scale: 100, unit: '%' },
  offset: { id: 'align.offset', scale: 1, unit: ' ms' }
};

// SHAPE knob bindings → bridge.setShape paths.
const SHAPE_KNOBS = {
  'transient.attack': { min: -100, max: 100, unit: '%', step: 2 },
  'transient.sustain': { min: -100, max: 100, unit: '%', step: 2 },
  'tone.tilt': { min: -100, max: 100, unit: '%', step: 2 },
  'tone.body': { min: 0, max: 100, unit: '%', step: 2 },
  'tone.air': { min: 0, max: 100, unit: '%', step: 2 },
  'saturation.drive': { min: 0, max: 100, unit: '%', step: 2 },
  'saturation.mix': { min: 0, max: 100, unit: '%', step: 2 },
  'filter.hp': { min: 20, max: 2000, unit: ' Hz', step: 20 },
  'filter.lp': { min: 200, max: 20000, unit: ' Hz', step: 200 },
  'output.original': { min: -24, max: 12, unit: ' dB', step: 0.5 },
  'output.replacement': { min: -24, max: 12, unit: ' dB', step: 0.5 }
};
const shapeValue = (snap, path) => {
  const [m, k] = path.split('.');
  return snap.shape[m][k];
};

function frequencyMatch(ev) { return ev.inBand !== false; }

// --- Audio playback (message thread; engine renders offline) ---------------

let audioCtx = null, playingSource = null, playStart = 0, playDur = 0, rafId = 0, playTimer = 0;

function ctx() { audioCtx = audioCtx || new AudioContext(); return audioCtx; }

function playBuffer(samples, sampleRate, onended) {
  const c = ctx();
  const buf = c.createBuffer(1, samples.length, sampleRate);
  buf.copyToChannel(samples, 0);
  const src = c.createBufferSource();
  src.buffer = buf; src.connect(c.destination);
  if (onended) src.onended = onended;
  src.start();
  return src;
}

function stopAudition() {
  if (playingSource) { try { playingSource.stop(); } catch { /* stopped */ } playingSource = null; }
  cancelAnimationFrame(rafId);
  clearInterval(playTimer);
  ui.playing = false;
}

function startAudition() {
  const snap = bridge.getSnapshot();
  if (!snap.hasAudio) { setToast('Load audio first'); return; }
  if (bridge.isLive) { setToast('The plugin plays through your DAW — press play there'); return; }
  const mix = bridge.renderMix(ui.auditionMode);
  if (!mix) return;
  const src = playBuffer(mix, snap.audio.sampleRate, () => {
    if (playingSource === src) { stopAudition(); render(); }
  });
  playingSource = src;
  playStart = ctx().currentTime;
  playDur = mix.length / snap.audio.sampleRate;
  ui.playing = true;
  // rAF for smooth motion plus a low-rate interval fallback so the playhead
  // keeps tracking when the window is occluded and rAF is throttled.
  clearInterval(playTimer);
  playTimer = setInterval(updatePlayhead, 100);
  animatePlayhead();
}

function updatePlayhead() {
  const el = document.querySelector('.playhead');
  if (!el || !ui.playing || !audioCtx) return;
  const snap = bridge.getSnapshot();
  if (!snap.hasAudio) return;
  const t = (audioCtx.currentTime - playStart) / playDur;
  const { start, width } = visibleRange(snap);
  const pos = t * snap.audio.length;
  el.style.left = `${clamp(((pos - start) / width) * 100, 0, 100)}%`;
}

function animatePlayhead() {
  updatePlayhead();
  if (ui.playing) rafId = requestAnimationFrame(animatePlayhead);
}

// --- Waveform helpers ------------------------------------------------------

function visibleRange(snap) {
  const len = snap.audio.length;
  const width = len / ui.zoom;
  const start = clamp(ui.scroll, 0, 1) * (len - width);
  return { start, width, end: start + width };
}

function pathFromTiles(tiles, mid = 50) {
  const cols = tiles.length / 2;
  let d = '';
  for (let c = 0; c < cols; c++) {
    const x = (c / (cols - 1)) * 100;
    d += `M ${x.toFixed(2)} ${(mid - tiles[c * 2 + 1] * 48).toFixed(2)} L ${x.toFixed(2)} ${(mid - tiles[c * 2] * 48).toFixed(2)} `;
  }
  return d;
}

function tilesFromArray(arr, columns) {
  const per = Math.max(1, arr.length / columns);
  const tiles = new Float32Array(columns * 2);
  let peak = 1e-9;
  for (let i = 0; i < arr.length; i++) peak = Math.max(peak, Math.abs(arr[i]));
  for (let c = 0; c < columns; c++) {
    let mn = 0, mx = 0;
    const a = Math.floor(c * per), b = Math.min(arr.length, Math.floor((c + 1) * per));
    for (let i = a; i < b; i++) { const v = arr[i] / peak; if (v < mn) mn = v; if (v > mx) mx = v; }
    tiles[c * 2] = mn; tiles[c * 2 + 1] = mx;
  }
  return tiles;
}

const waveEl = (d, color) => `<svg class="wave" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><path d="${d}" fill="none" stroke="${color}" vector-effect="non-scaling-stroke"/></svg>`;

function audioWaveSvg(snap, columns = 260, color = '#697078') {
  const { start, end } = visibleRange(snap);
  const tiles = bridge.getWaveformTiles(columns, start, end);
  return tiles ? waveEl(pathFromTiles(tiles), color) : '';
}

function arrayWaveSvg(arr, color, columns = 70) {
  if (!arr || !arr.length) return '';
  return waveEl(pathFromTiles(tilesFromArray(arr, columns)), color);
}

function laneSvg(lane, color, snap) {
  if (!lane || !lane.length) return '';
  const hop = snap.lanes.hop || 64;
  const { start, end } = visibleRange(snap);
  const f0 = clamp(Math.floor(start / hop), 0, lane.length - 1);
  const f1 = clamp(Math.ceil(end / hop), f0 + 1, lane.length);
  const n = Math.min(f1 - f0, 240);
  const step = (f1 - f0) / n;
  let d = '';
  for (let i = 0; i < n; i++) {
    const v = lane[Math.floor(f0 + i * step)];
    d += `${i ? 'L' : 'M'} ${(i / (n - 1)) * 100} ${(29 - v * 27).toFixed(2)} `;
  }
  return `<svg viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true"><path d="${d}" fill="none" stroke="${color}" vector-effect="non-scaling-stroke"/></svg>`;
}

let repCache = { revision: -1, data: null };
function replacementBus() {
  const snap = bridge.getSnapshot();
  if (!snap.hasAudio) return null;
  if (repCache.revision !== snap.revision) {
    repCache = { revision: snap.revision, data: bridge.renderReplacementBus() };
  }
  return repCache.data;
}

// --- Components ------------------------------------------------------------

function icon(name) {
  const m = { gear: '⚙', undo: '↶', redo: '↷', plus: '＋', swap: '⇄', play: '▶', pause: 'Ⅱ', menu: '☰', close: '×', search: '⌕', export: '⇧' };
  return `<span aria-hidden="true">${m[name] || name}</span>`;
}

function knob(label, key, size = 'lg') {
  const kp = KNOB_PARAMS[key];
  const snap = bridge.getSnapshot();
  const p = PARAMETERS.find((x) => x.id === kp.id);
  const value = snap.parameters[kp.id] * kp.scale;
  const min = p.min * kp.scale, max = p.max * kp.scale;
  const angle = -135 + ((value - min) / (max - min)) * 270;
  const shown = kp.scale === 100 ? Math.round(value) : value.toFixed(1);
  return `<div class="knob-row"><div class="knob ${size}" role="slider" tabindex="0" data-knob="${key}" aria-label="${label}" aria-valuemin="${min}" aria-valuemax="${max}" aria-valuenow="${shown}" style="--angle:${angle}deg"><i></i></div><div class="knob-copy"><span>${label}</span><strong>${shown}${kp.unit}</strong></div></div>`;
}

function shapeKnob(label, path, size = 'md') {
  const cfg = SHAPE_KNOBS[path];
  const snap = bridge.getSnapshot();
  const value = shapeValue(snap, path);
  const angle = -135 + ((value - cfg.min) / (cfg.max - cfg.min)) * 270;
  const shown = cfg.unit === ' dB' ? value.toFixed(1) : Math.round(value);
  return `<div class="knob-row"><div class="knob ${size}" role="slider" tabindex="0" data-shape="${path}" aria-label="${label}" aria-valuemin="${cfg.min}" aria-valuemax="${cfg.max}" aria-valuenow="${shown}" style="--angle:${angle}deg"><i></i></div><div class="knob-copy"><span>${label}</span><strong>${shown}${cfg.unit}</strong></div></div>`;
}

function header() {
  const snap = bridge.getSnapshot();
  const presetLabel = bridge.isLive
    ? (snap.hasAudio ? 'LIVE INPUT · ON AIR' : 'LIVE INPUT · WAITING')
    : snap.hasAudio ? snap.audio.name.toUpperCase().slice(0, 22) : 'LOAD AUDIO';
  const outPct = bridge.isLive
    ? clamp(Math.round((snap.outLevel ?? 0) * 100), 2, 100)
    : ui.playing ? 72 : snap.hasAudio ? 14 : 4;
  return `<header><button class="brand" data-tab="DETECT" aria-label="DRUMSHIFT home">DRUM<span>SHIFT</span></button><button class="preset" data-action="load-audio" title="${bridge.isLive ? 'Plugin listens to the track input' : 'Load source audio'}">${presetLabel} <b>⌄</b></button><nav aria-label="Workspaces">${['DETECT', 'LAYERS', 'SHAPE', 'EXPORT'].map((t) => `<button data-tab="${t}" class="${ui.tab === t ? 'active' : ''}">${t}</button>`).join('')}</nav><div class="header-tools"><button data-action="ab" disabled title="A/B snapshots arrive with host integration">A/B</button><button data-action="undo" title="Undo" ${snap.canUndo ? '' : 'disabled'}>${icon('undo')}</button><button data-action="redo" title="Redo" ${snap.canRedo ? '' : 'disabled'}>${icon('redo')}</button><button data-action="settings" title="Audio settings">${icon('gear')}</button><div class="out"><span>OUT</span><i><b style="width:${outPct}%"></b></i></div><button class="power ${snap.parameters['global.bypass'] ? '' : 'active'}" aria-label="Bypass" aria-pressed="${snap.parameters['global.bypass']}" data-action="bypass">◉</button></div></header>`;
}

function leftRail() {
  const snap = bridge.getSnapshot();
  const mode = snap.parameters['detect.mode'];
  const f = snap.focus;
  return `<aside class="left-rail panel"><label>SOURCE</label><button class="select" data-action="profile">${snap.profile.toUpperCase()}<b>⌄</b></button><button class="learn" data-action="learn"><span>◎</span> LEARN SOURCE<small>LISTEN & CALIBRATE</small></button><section class="freq-focus ${f.enabled ? 'active' : ''}"><div><label>FREQUENCY FOCUS</label><button data-action="frequencyFocus" role="switch" aria-checked="${f.enabled}">${f.enabled ? 'ON' : 'OFF'}</button></div><div class="freq-control"><input data-focus-hz type="range" min="30" max="240" value="${f.hz}" aria-label="Trigger fundamental frequency"><strong>${f.hz}<small> Hz</small></strong><button data-action="focusListen" class="${ui.focusListen ? 'listening' : ''}">◉ LISTEN</button></div><div class="widths"><span>BAND</span>${[12, 24, 48].map((w) => `<button data-width="${w}" class="${f.width === w ? 'active' : ''}">±${w / 2}</button>`).join('')}</div></section>${knob('SENSITIVITY', 'sensitivity')}${knob('BLEED REJECT', 'bleed')}${knob('GHOST NOTES', 'ghost')}<div class="mode"><label>MODE</label><div><button data-mode="Live" class="${mode === 'Live' ? 'active' : ''}">LIVE</button><button data-mode="Studio" class="${mode === 'Studio' ? 'active' : ''}">STUDIO</button></div></div></aside>`;
}

function hitMarker(ev, snap, range) {
  const x = ((ev.position - range.start) / range.width) * 100;
  if (x < -1 || x > 101) return '';
  const cls = ev.decision === 'rejected' ? 'reject' : ev.classification === 'ghost' ? 'ghost' : 'accept';
  const sel = ev.eventId === ui.selected ? 'selected' : '';
  const filtered = frequencyMatch(ev) ? '' : 'filtered';
  const conf = clamp((ev.confidence - 0.4) / 0.6, 0.25, 1);
  return `<button class="hit ${cls} ${filtered} ${sel}" style="left:${x.toFixed(3)}%;--height:${(22 + ev.velocityNorm * 68).toFixed(1)}%;opacity:${(0.55 + conf * 0.45).toFixed(2)}" data-hit="${ev.eventId}" aria-label="${filtered ? 'frequency filtered' : cls === 'reject' ? 'rejected' : ev.classification} hit, ${ev.frequency ?? '—'} hertz, velocity ${ev.velocity}, confidence ${Math.round(ev.confidence * 100)}%"><i></i></button>`;
}

function fmtTime(sec) {
  const m = Math.floor(sec / 60), s = sec % 60;
  return `${String(m).padStart(2, '0')}:${s < 10 ? '0' : ''}${s.toFixed(sec < 60 && ui.zoom > 2 ? 2 : 0)}`;
}

function hitMap() {
  const snap = bridge.getSnapshot();
  if (!snap.hasAudio) {
    const emptyMsg = bridge.isLive
      ? `<b>Waiting for audio from your DAW</b><br>Press play on the drum track — detected hits appear here in realtime.`
      : `<b>Drop a drum recording anywhere</b> — WAV, AIFF, FLAC or MP3<br><br><button class="learn" data-action="load-audio" style="width:auto;padding:10px 22px">${icon('plus')} LOAD AUDIO</button> <button data-action="load-demo" class="select" style="width:auto;padding:10px 18px">TRY DEMO TAKE</button>`;
    return `<section class="hit-map panel"><div class="map-head"><strong>${bridge.isLive ? 'LIVE · NO SIGNAL YET' : 'NO AUDIO LOADED'}</strong></div><div class="waveform empty" tabindex="0" aria-label="Empty hit map. ${bridge.isLive ? 'Play audio in the host to begin.' : 'Load audio to begin.'}"><div class="selection-info" style="inset:auto 0 auto 0;top:38%;text-align:center">${emptyMsg}</div></div><div class="lane"><label>CONFIDENCE</label><div class="confidence"></div></div><div class="lane threshold"><label>THRESHOLD</label><div></div></div><div class="legend"><span class="accepted">◆ ACCEPTED</span><span class="rejected">× REJECTED (BLEED)</span><span class="ghosted">◇ GHOST NOTE</span><span class="filtered-key">│ OUT OF BAND</span><em>LOAD AUDIO TO DETECT HITS</em></div></section>`;
  }
  const range = visibleRange(snap);
  const inBandAccepted = snap.events.filter((e) => e.decision !== 'rejected' && frequencyMatch(e));
  const sel = snap.events.find((e) => e.eventId === ui.selected);
  const sr = snap.audio.sampleRate;
  const selInfo = sel
    ? `<b>${(sel.position / sr).toFixed(3)}s</b> · ${sel.frequency ?? '—'} Hz · VEL ${sel.velocity} · ${Math.round(sel.confidence * 100)}% CONF · ${sel.decision === 'rejected' ? 'REJECTED' : frequencyMatch(sel) ? sel.classification.toUpperCase() : 'FILTERED'}`
    : '';
  const warn = snap.warnings.length ? ` <em>· ${snap.warnings[snap.warnings.length - 1]}</em>` : '';
  const focusNote = snap.focus.enabled ? ` <em>· ${snap.focus.hz} Hz ±${snap.focus.width / 2}</em>` : '';
  const headline = bridge.isLive
    ? `LIVE · ${inBandAccepted.length} HITS IN VIEW · ${snap.hitCountTotal ?? 0} TOTAL`
    : `${inBandAccepted.length} HITS DETECTED${focusNote}`;
  return `<section class="hit-map panel"><div class="map-head"><strong>${headline}${warn}</strong><div><button data-action="zoomout" aria-label="Zoom out">−</button><span>${ui.zoom.toFixed(1)}×</span><button data-action="zoomin" aria-label="Zoom in">＋</button>${bridge.isLive ? '' : `<button class="select" data-action="audition-mode" title="Audition bus">${ui.auditionMode.toUpperCase()}</button><button data-action="play">${icon(ui.playing ? 'pause' : 'play')} AUDITION</button>`}</div></div><div class="ruler">${[0, 1, 2, 3, 4, 5].map((n) => `<span style="left:${n * 20}%">${fmtTime((range.start + range.width * n / 5) / sr)}</span>`).join('')}</div><div class="waveform" tabindex="0" aria-label="Hit map waveform. Arrow keys select hits; A accept, R reject, G ghost; double-click adds a manual hit; Ctrl+wheel zooms.">${audioWaveSvg(snap)}<div class="playhead ${ui.playing ? 'moving' : ''}"></div>${snap.events.map((e) => hitMarker(e, snap, range)).join('')}<div class="selection-info">${selInfo}</div></div><div class="lane"><label>CONFIDENCE</label><div class="confidence">${laneSvg(snap.lanes.confidence, '#d9a94a', snap)}</div></div><div class="lane threshold"><label>THRESHOLD</label><div>${laneSvg(snap.lanes.threshold, '#8e9398', snap)}</div></div><div class="legend"><span class="accepted">◆ ACCEPTED</span><span class="rejected">× REJECTED (BLEED)</span><span class="ghosted">◇ GHOST NOTE</span><span class="filtered-key">│ OUT OF BAND</span><em>A/R/G EDIT · DBL-CLICK ADDS · CTRL+WHEEL ZOOM</em></div></section>`;
}

const escAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

function sampleLibraryRows(snap) {
  const q = ui.sampleQuery.toLowerCase();
  const visible = snap.userLibrary.filter((s) => s.name.toLowerCase().includes(q));
  const parts = [];

  if (visible.length) {
    parts.push(visible.map((s) => `<article class="quick-sample"><button class="audition" data-audition="${s.id}" aria-label="Audition ${s.name}">▶</button><button class="sample-info" data-assign-sample="${s.id}"><span>${arrayWaveSvg(bridge.getUserSample(s.id)?.samples, '#8e9398', 60)}</span><b>${escAttr(s.name)}</b><small>LOADED · ${s.frequency ?? '—'} Hz · ${s.durationSec.toFixed(2)}s</small></button><button data-assign-sample="${s.id}" class="assign">USE</button></article>`).join(''));
  }

  // Disk browser (plugin only): every one-shot under the chosen folder,
  // auditioned and assigned without leaving the rack.
  const folderFiles = bridge.isLive && snap.folder
    ? snap.folder.files.filter((f) => `${f.name} ${f.folder}`.toLowerCase().includes(q))
    : [];
  if (folderFiles.length) {
    parts.push(folderFiles.slice(0, 200).map((f) => `<article class="quick-sample"><button class="audition" data-audition-path="${escAttr(f.path)}" aria-label="Audition ${escAttr(f.name)}">▶</button><button class="sample-info" data-use-path="${escAttr(f.path)}"><b>${escAttr(f.name)}</b><small>${escAttr(f.folder)}</small></button><button data-use-path="${escAttr(f.path)}" class="assign">USE</button></article>`).join(''));
    if (snap.folder.truncated || folderFiles.length > 200) {
      parts.push(`<div class="no-samples"><span>Showing the first ${Math.min(folderFiles.length, 200)} files — refine the search to narrow down.</span></div>`);
    }
  }

  if (parts.length) return parts.join('');
  if (bridge.isLive && snap.folder) {
    return `<div class="no-samples"><b>No matching samples</b><span>Try another search, or choose a different folder.</span></div>`;
  }
  if (bridge.isLive) {
    return `<div class="no-samples"><b>No samples loaded yet</b><span>Drop audio files here, or browse your sample folder below — like your trigger library.</span></div>`;
  }
  if (!snap.userLibrary.length) {
    return `<div class="no-samples"><b>No samples loaded yet</b><span>Add your own one-shots below — they replace the synthesized factory voices.</span></div>`;
  }
  return `<div class="no-samples"><b>No matching samples</b><span>Try another search or add a folder.</span></div>`;
}

function layerRack() {
  const snap = bridge.getSnapshot();
  return `<aside class="layer-rack panel ${ui.drawer ? 'open' : ''}"><div class="rack-mode"><div><button data-rack="samples" class="${ui.browserOpen ? 'active' : ''}">SAMPLES</button><button data-rack="layers" class="${!ui.browserOpen ? 'active' : ''}">LAYERS</button></div><button class="rack-close" data-action="drawer" aria-label="Close layer drawer">${icon('close')}</button></div>${ui.browserOpen
    ? `<section class="quick-browser"><div class="browser-purpose"><span>Choose the sound that will replace each detected hit</span><b>ASSIGN TO LAYER ${ui.selectedLayer + 1} · ${snap.layers[ui.selectedLayer].name}</b></div><div class="quick-search">${icon('search')}<input data-sample-search aria-label="Search user samples" placeholder="Search your samples" value="${ui.sampleQuery}"></div><div class="library-path">${bridge.isLive && snap.folder ? `<button data-action="pick-folder" title="${escAttr(snap.folder.root)}">${escAttr(snap.folder.rootName.toUpperCase())}</button><span>›</span><button>${snap.folder.files.length} FILES</button>` : `<button>USER SAMPLES</button><span>›</span><button>${snap.profile.toUpperCase()}S</button>`}<button class="folder" data-action="${bridge.isLive ? 'pick-folder' : 'add-samples'}">＋ FOLDER</button></div><div class="quick-results">${sampleLibraryRows(snap)}</div><button class="import-samples" data-action="${bridge.isLive ? 'pick-folder' : 'add-samples'}">${icon('plus')} ${bridge.isLive ? 'BROWSE SAMPLE FOLDER' : 'ADD SAMPLE FOLDER'}</button></section>`
    : `<section class="rack-layers">${snap.layers.map((l, i) => {
      const anySolo = snap.layers.some((x) => x.solo);
      const wavData = l.hasUserSample ? bridge.layers[i].buffer : getVoice(l.role, 0, 8000);
      return `<article class="layer ${i === ui.selectedLayer ? 'selected-layer' : ''} ${anySolo && !l.solo ? 'dim' : ''} ${l.mute ? 'muted' : ''}" style="--accent:${l.color}" data-select-layer="${i}"><div class="accent"></div><b class="index">${i + 1}</b><div class="layer-name"><strong>${l.name}</strong><small>${l.sample}${l.hasUserSample ? '' : ' · FACTORY'}</small></div><button data-solo="${i}" class="${l.solo ? 'on' : ''}" aria-pressed="${l.solo}">S</button><button data-mute="${i}" class="${l.mute ? 'on' : ''}" aria-pressed="${l.mute}">M</button><div class="mini-wave">${arrayWaveSvg(wavData, l.color)}</div><div class="mini-level"><i style="--angle:${-135 + (l.gain + 12) / 24 * 270}deg"></i><small>${l.gain.toFixed(1)} dB</small></div><button class="swap" data-rack="samples" title="Browse replacement samples">${icon('swap')}</button></article>`;
    }).join('')}<button class="add-layer" data-action="add-samples">${icon('plus')} ADD LAYER</button></section>`}</aside>`;
}

function alignment() {
  const snap = bridge.getSnapshot();
  const a = snap.alignment;
  const rep = replacementBus();
  const score = Math.round(a.score * 100);
  const polarity = a.mode === 'Manual' ? snap.parameters['align.polarity'] : a.polarity;
  // Live mode has no offline alignment analysis — show the ring as inactive
  // rather than pretending a score of zero.
  const ring = bridge.isLive
    ? `<div class="score inactive" role="status" aria-label="Alignment analysis runs on captured takes"><span>ALIGN</span><strong>—</strong></div>`
    : `<div class="score" style="--score-pct:${score}" role="status" aria-label="Phase compatibility ${score} percent, ${a.mode} mode"><span data-action="align-mode" title="Change alignment mode">${a.mode === 'Phase' ? 'PHASE LOCK' : a.mode.toUpperCase()}</span><strong>${score}<small>%</small></strong></div>`;
  return `<footer class="alignment"><div class="align-waves"><div><label>ORIGINAL</label>${snap.hasAudio ? audioWaveSvg(snap, 180, '#8e9398') : ''}</div><div><label>REPLACEMENT</label>${rep ? arrayWaveSvg(rep, '#d9a94a', 180) : ''}</div></div><div class="phase">${ring}</div>${knob('OFFSET', 'offset', 'md')}<div class="polarity"><label>POLARITY</label><button data-action="polarity" class="${polarity ? 'active' : ''}" aria-pressed="${polarity}">Ø</button><small>${polarity ? 'INVERTED' : 'NORMAL'}</small></div>${knob('DYNAMICS', 'dynamics', 'md')}${knob('REPLACE', 'replace', 'xl')}<button class="midi" draggable="true" data-action="drag-midi" title="Drag a Standard MIDI File into your DAW"><span>♫</span><strong>MIDI</strong><small>DRAG</small></button></footer>`;
}

function detect() {
  return `<div class="workspace detect">${leftRail()}${hitMap()}<button class="drawer-toggle" data-action="drawer">${icon('menu')} LAYERS</button>${layerRack()}</div>${alignment()}`;
}

function layersScreen() {
  const snap = bridge.getSnapshot();
  const l = snap.layers[ui.selectedLayer];
  const layerWave = l.hasUserSample ? bridge.layers[ui.selectedLayer].buffer : getVoice(l.role, 0, 8000);
  return `<div class="workspace two-col"><aside class="browser panel"><div class="section-title"><span>SAMPLE LIBRARY</span><small>${snap.userLibrary.length} USER FILES</small></div><div class="search">${icon('search')}<input data-sample-search aria-label="Search samples" placeholder="Search your samples" value="${ui.sampleQuery}"></div><div class="filters"><button class="active">${snap.profile.toUpperCase()}</button><button data-action="add-samples">＋ IMPORT</button></div><div class="results quick-results">${sampleLibraryRows(snap)}</div><button class="import-samples" data-action="${bridge.isLive ? 'pick-folder' : 'add-samples'}">${icon('plus')} ${bridge.isLive ? 'BROWSE SAMPLE FOLDER' : 'ADD SAMPLE FOLDER'}</button></aside><section class="layer-editor panel"><div class="layer-tabs">${snap.layers.map((x, i) => `<button class="${i === ui.selectedLayer ? 'active' : ''}" style="--accent:${x.color}" data-select-layer="${i}">${i + 1} ${x.name}</button>`).join('')}</div><div class="editor-grid"><article class="velocity card"><label>VELOCITY MAP</label><div class="big-wave">${arrayWaveSvg(layerWave, l.color, 160)}<i style="left:68%"></i></div><div class="zones"><span>1–42</span><span>43–82</span><span>83–127</span></div></article><article class="rr card"><label>ROUND ROBIN ${l.hasUserSample ? '· SINGLE SHOT' : ''}</label><div>${[1, 2, 3, 4].map((n) => `<button class="${n === 1 ? 'active' : ''}" data-audition-rr="${n - 1}" ${l.hasUserSample && n > 1 ? 'disabled' : ''}><b>RR ${n}</b>${arrayWaveSvg(l.hasUserSample ? (n === 1 ? layerWave : null) : getVoice(l.role, n - 1, 8000), n === 1 ? '#d9a94a' : '#697078')}</button>`).join('')}</div></article><article class="mixer card"><label>LAYER MIX</label>${snap.layers.map((x, i) => `<div><span>${x.name}</span><i><b style="height:${clamp((x.gain + 24) / 36 * 100, 5, 100)}%"></b></i><small>${x.gain.toFixed(1)} dB</small></div>`).join('')}</article><article class="envelope card"><label>ENVELOPE · V1.1</label><svg viewBox="0 0 100 40" preserveAspectRatio="none"><path d="M0 38 L8 4 L20 8 L32 19 L70 27 L100 38"/></svg><div class="micro-controls"><span>A 2ms</span><span>H 8ms</span><span>D 84ms</span><span>R 240ms</span></div></article><article class="routing card"><label>VARIATION & ROUTING</label><p><span>SEED</span><b>1 · DETERMINISTIC</b></p><p><span>MIDI NOTE</span><b>${noteLabel(snap)}</b></p><p><span>OUTPUT</span><b>MAIN</b></p><p><span>SAMPLE</span><b>${l.hasUserSample ? 'USER' : 'FACTORY'}${l.hasUserSample ? ` · <button data-action="clear-layer-sample" style="all:unset;cursor:pointer;text-decoration:underline">RESET</button>` : ''}</b></p></article></div></section></div>${alignment()}`;
}

function noteLabel(snap) {
  const notes = { Kick: '36 · C1', Snare: '38 · D1', Tom: '48 · C2', 'Floor Tom': '41 · F1' };
  return notes[snap.profile] || '38 · D1';
}

function shape() {
  const snap = bridge.getSnapshot();
  const target = snap.shape.target;
  const mods = [
    { name: 'TRANSIENT', knobs: [['ATTACK', 'transient.attack'], ['SUSTAIN', 'transient.sustain']] },
    { name: 'TUNE', disabled: true },
    { name: 'TONE', knobs: [['TILT', 'tone.tilt'], ['BODY', 'tone.body'], ['AIR', 'tone.air']] },
    { name: 'ENVELOPE', disabled: true },
    { name: 'SATURATION', knobs: [['DRIVE', 'saturation.drive'], ['MIX', 'saturation.mix']] },
    { name: 'FILTER', knobs: [['HIGH PASS', 'filter.hp'], ['LOW PASS', 'filter.lp']] },
    { name: 'STEREO', disabled: true },
    { name: 'OUTPUT', knobs: [['ORIGINAL', 'output.original'], ['REPLACEMENT', 'output.replacement']] }
  ];
  const visuals = { TRANSIENT: getVoice('crack', 0, 8000), TONE: getVoice('body', 0, 8000), SATURATION: getVoice('sub', 0, 8000), OUTPUT: getVoice('room', 0, 8000) };
  return `<section class="shape-screen"><div class="target panel"><label>TARGET</label>${['original', 'replacement', 'both'].map((t) => `<button data-shape-target="${t}" class="${target === t ? 'active' : ''}">${t.toUpperCase()}</button>`).join('')}<span>TRANSIENT → TONE → SATURATION → FILTER → OUTPUT · AUDITION REFLECTS SHAPE</span></div><div class="modules">${mods.map((m) => m.disabled
    ? `<article class="module panel" style="opacity:.45"><header><b>${m.name}</b><button aria-label="${m.name} arrives with the native engine" disabled>◌</button></header><div class="module-visual"><svg viewBox="0 0 100 40"><path d="M0 35 C20 35 20 8 40 8 L75 8 C88 8 88 35 100 35"/></svg></div><div class="module-controls"><div class="knob-copy" style="grid-column:1/-1;text-align:center"><span>NATIVE ENGINE · V1.1</span></div></div></article>`
    : `<article class="module panel"><header><b>${m.name}</b><button aria-label="${m.name} active" class="active">◉</button></header><div class="module-visual">${m.name === 'FILTER' ? `<svg viewBox="0 0 100 40"><path d="M0 35 C20 35 20 8 40 8 L75 8 C88 8 88 35 100 35"/></svg>` : arrayWaveSvg(visuals[m.name], { TRANSIENT: '#d9a94a', TONE: '#3ea6a0', SATURATION: '#c65a42', OUTPUT: '#8b67b8' }[m.name])}</div><div class="module-controls">${m.knobs.map(([label, path]) => `<div>${shapeKnob(label, path)}</div>`).join('')}</div></article>`).join('')}</div></section>`;
}

function exportScreen() {
  const snap = bridge.getSnapshot();
  const c = ui.cleanup;
  const preview = bridge.getExportPreview({
    minVelocity: c.minVelocity, minSpacingMs: c.minSpacingMs,
    quantize: c.quantize, gridMs: c.gridMs, includeGhosts: c.includeGhosts
  });
  const dur = snap.hasAudio ? snap.audio.durationSec : 0;
  const len = snap.hasAudio ? snap.audio.length : 1;
  const filename = ui.filename || (snap.hasAudio ? `DRUMSHIFT_${snap.profile.replace(/ /g, '')}_Take.mid` : 'DRUMSHIFT.mid');
  return `<div class="workspace export-screen"><aside class="export-format panel"><div class="section-title"><span>DELIVERY</span><small>MIDI / AUDIO</small></div><label>FORMAT</label><div class="format-toggle"><button class="active">MIDI</button><button data-action="export-audio" ${bridge.isLive ? 'disabled title="Render audio from your DAW — the plugin processes in place"' : `title="Render ${ui.auditionMode} bus to WAV"`}>AUDIO</button></div><label>RANGE</label><div class="select static">${bridge.isLive ? 'LIVE CAPTURE' : 'ANALYZED RANGE'}<b>AUTO</b></div><label>DESTINATION</label><div class="select static">DRAG OR EXPORT<b>FILE</b></div><div class="export-stats"><p><span>EVENTS</span><b>${preview.eventCount}</b></p><p><span>RANGE</span><b>${fmtTime(0)}–${fmtTime(dur)}</b></p><p><span>NOTE</span><b>${noteLabel(snap)}</b></p></div></aside><section class="export-preview panel"><div class="map-head"><strong>EVENT PREVIEW</strong><span>${dur.toFixed(2)} SEC · ${snap.hasAudio ? snap.audio.bpm : 120} BPM</span></div><div class="piano-roll"><div class="keys"><span>D1</span><span>C1</span><span>B0</span></div><div class="notes">${preview.events.map((e) => `<i style="left:${(e.position / len * 100).toFixed(2)}%;height:${(15 + e.velocity / 127 * 65).toFixed(1)}%"></i>`).join('')}</div></div><div class="cleanup"><label>CLEANUP</label><button data-cleanup="minVelocity">MIN VELOCITY ${c.minVelocity}</button><button data-cleanup="minSpacingMs">MIN SPACING ${c.minSpacingMs}ms</button><button data-cleanup="quantize" class="${c.quantize > 0 ? 'active' : ''}">QUANTIZE ${c.quantize > 0 ? Math.round(c.quantize * 100) + '%' : 'OFF'}</button><button data-cleanup="noteLengthMs">NOTE LENGTH ${c.noteLengthMs}ms</button><button data-cleanup="includeGhosts" class="${c.includeGhosts ? 'active' : ''}">GHOSTS ${c.includeGhosts ? 'INCLUDE' : 'EXCLUDE'}</button></div></section><aside class="export-actions panel"><label>MIDI MAPPING</label><div class="select static">GM DRUMS<b>${noteLabel(snap)}</b></div><label>FILENAME</label><input data-input="filename" value="${filename}" aria-label="Export filename"><div class="drag-file" draggable="true" data-action="drag-midi"><span>♫</span><b>DRAG MIDI</b><small>DROP INTO YOUR DAW</small></div><button class="export-button" data-action="export-midi">${icon('export')} EXPORT MIDI</button></aside></div>`;
}

// --- Render + persistence --------------------------------------------------

function render() {
  app.innerHTML = `<div class="shell">${header()}<div class="content">${ui.tab === 'DETECT' ? detect() : ui.tab === 'LAYERS' ? layersScreen() : ui.tab === 'SHAPE' ? shape() : exportScreen()}</div><div class="toast ${ui.toast ? 'show' : ''}">${ui.toast}</div></div>`;
  applyNativeCapabilityLabels();
  bind();
}

function applyNativeCapabilityLabels() {
  if (!bridge.isLive) return;

  const disable = (selector, title) => document.querySelectorAll(selector).forEach((el) => {
    el.disabled = true;
    el.setAttribute('aria-disabled', 'true');
    el.title = title;
  });

  const shapeTab = [...document.querySelectorAll('[data-tab]')].find((el) => el.dataset.tab === 'SHAPE');
  if (shapeTab) {
    shapeTab.disabled = true;
    shapeTab.textContent = 'SHAPE · NEXT';
    shapeTab.title = 'Native SHAPE DSP is not implemented in this build';
  }

  const learn = document.querySelector('[data-action="learn"]');
  if (learn) {
    learn.disabled = true;
    learn.title = 'Native Learn Source is not implemented in this build';
    const small = learn.querySelector('small');
    if (small) small.textContent = 'NATIVE ENGINE · NEXT';
  }

  disable('[data-knob="offset"], [data-action="align-mode"]',
    'Native alignment offset and analysis are not implemented in this build');
  disable('[data-mode="Studio"]', 'This native detector currently runs in low-latency Live mode');

  const editHint = document.querySelector('.hit-map .legend em');
  if (editHint) editHint.textContent = 'LIVE DETECTION · EDITING NOT YET AVAILABLE';
}

let toastTimer = 0;
function setToast(t) {
  ui.toast = t; render();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { ui.toast = ''; render(); }, 1700);
}

let saveTimer = 0;
function persist() {
  if (bridge.isLive) return; // host session owns plugin state
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { localStorage.setItem('drumshift.state', bridge.saveState()); } catch { /* denied/full */ }
  }, 400);
}

// --- File loading ----------------------------------------------------------

async function decodeFile(file) {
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
    if (wav.ok) return { samples: wav.samples, sampleRate: wav.sampleRate };
    return null;
  }
}

async function loadSourceFile(file) {
  const dec = await decodeFile(file);
  if (!dec) { setToast(`Unsupported file: ${file.name}`); return; }
  stopAudition();
  ui.selected = null; ui.zoom = 1; ui.scroll = 0;
  bridge.loadAudio(dec.samples, dec.sampleRate, file.name);
  const first = bridge.getSnapshot().events.find((e) => e.decision !== 'rejected');
  ui.selected = first?.eventId ?? null;
  persist();
  setToast(`${bridge.getSnapshot().events.filter((e) => e.decision !== 'rejected').length} hits detected in ${file.name}`);
}

async function importSampleFiles(files) {
  let ok = 0;
  for (const f of files) {
    const dec = await decodeFile(f);
    if (dec) { bridge.addUserSample(f.name, dec.samples, dec.sampleRate); ok++; }
  }
  ui.browserOpen = true;
  render();
  setToast(ok ? `${ok} sample${ok > 1 ? 's' : ''} added to library` : 'No supported audio files');
}

function pickFile({ multiple = false, onpick }) {
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = multiple;
  input.accept = 'audio/*,.wav,.aif,.aiff,.flac,.mp3,.ogg';
  input.onchange = () => { if (input.files.length) onpick([...input.files]); };
  input.click();
}

// --- Downloads / drag-out --------------------------------------------------

function download(bytes, filename, mime) {
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function currentMidi() {
  const c = ui.cleanup;
  return bridge.exportMidi({
    minVelocity: c.minVelocity, minSpacingMs: c.minSpacingMs, quantize: c.quantize,
    gridMs: c.gridMs, noteLengthMs: c.noteLengthMs, includeGhosts: c.includeGhosts,
    filename: ui.filename || undefined
  });
}

// --- Actions ---------------------------------------------------------------

const PROFILE_CYCLE = ['Kick', 'Snare', 'Tom', 'Floor Tom', 'Percussion', 'Custom'];
const AUDITION_CYCLE = ['blend', 'original', 'replacement', 'difference'];
const ALIGN_CYCLE = ['Phase', 'Transient', 'Manual'];

function actions(a) {
  const snap = bridge.getSnapshot();
  switch (a) {
    case 'learn': {
      if (!snap.hasAudio) { setToast('Load audio first'); break; }
      const r = bridge.learn();
      setToast(r.status === 'ok'
        ? `Learned from ${r.candidateCount} candidates · ${Math.round(r.confidence * 100)}% confidence`
        : r.message || 'Learn failed');
      persist(); break;
    }
    case 'profile': {
      const next = PROFILE_CYCLE[(PROFILE_CYCLE.indexOf(snap.profile) + 1) % PROFILE_CYCLE.length];
      bridge.setProfile(next); persist(); render(); break;
    }
    case 'play': ui.playing ? stopAudition() : startAudition(); render(); break;
    case 'audition-mode':
      ui.auditionMode = AUDITION_CYCLE[(AUDITION_CYCLE.indexOf(ui.auditionMode) + 1) % AUDITION_CYCLE.length];
      if (ui.playing) { stopAudition(); startAudition(); }
      render(); break;
    case 'align-mode': {
      const next = ALIGN_CYCLE[(ALIGN_CYCLE.indexOf(snap.alignment.mode) + 1) % ALIGN_CYCLE.length];
      bridge.setParameter('align.mode', next, { checkpoint: true }); persist(); render(); break;
    }
    case 'polarity':
      bridge.setParameter('align.polarity', !snap.parameters['align.polarity'], { checkpoint: true });
      persist(); render(); break;
    case 'bypass':
      bridge.setParameter('global.bypass', !snap.parameters['global.bypass']);
      setToast(bridge.getSnapshot().parameters['global.bypass'] ? 'Bypassed' : 'Active'); break;
    case 'drawer': ui.drawer = !ui.drawer; render(); break;
    case 'undo': { const r = bridge.undo(); setToast(r.status === 'ok' ? `Undo: ${r.label}` : 'Nothing to undo'); persist(); break; }
    case 'redo': { const r = bridge.redo(); setToast(r.status === 'ok' ? `Redo: ${r.label}` : 'Nothing to redo'); persist(); break; }
    case 'ab': setToast('A/B snapshots arrive with host integration'); break;
    case 'load-audio':
      if (bridge.isLive) { setToast('The plugin listens to the track it sits on'); break; }
      pickFile({ onpick: (f) => loadSourceFile(f[0]) }); break;
    case 'load-demo': {
      stopAudition();
      const take = generateSnareTake({ sampleRate: 48000, durationSec: 5, bpm: 120 });
      bridge.loadAudio(take.samples, take.sampleRate, 'Demo Snare Take', take.bpm);
      ui.selected = bridge.getSnapshot().events.find((e) => e.decision !== 'rejected')?.eventId ?? null;
      ui.zoom = 1; ui.scroll = 0;
      render(); setToast('Demo take loaded — try LEARN SOURCE');
      break;
    }
    case 'settings':
      if (bridge.isLive) bridge.openSettings();
      else setToast('Audio settings live in your DAW or system output');
      break;
    case 'pick-folder':
      if (bridge.isLive) bridge.pickSampleFolder();
      else pickFile({ multiple: true, onpick: importSampleFiles });
      break;
    case 'add-samples':
      if (bridge.isLive) bridge.requestUserSamples(ui.selectedLayer);
      else pickFile({ multiple: true, onpick: importSampleFiles });
      break;
    case 'clear-layer-sample':
      bridge.clearLayerSample(ui.selectedLayer); persist(); render(); break;
    case 'frequencyFocus':
      bridge.setFrequencyFocus({ enabled: !snap.focus.enabled }); persist(); render(); break;
    case 'focusListen': {
      // Audition the focus band: filtered original around the band edges.
      ui.focusListen = !ui.focusListen;
      if (bridge.isLive) { ui.focusListen = false; setToast('Frequency Focus arrives in the native detector next'); break; }
      if (ui.focusListen && snap.hasAudio) {
        stopAudition();
        const f = bridge.getSnapshot().focus;
        import('./engine/shape.js').then(({ filterShape }) => {
          const band = filterShape(bridge.audio.samples, snap.audio.sampleRate, {
            hp: Math.max(20, f.hz - f.width), lp: f.hz + f.width
          });
          const src = playBuffer(band, snap.audio.sampleRate, () => { ui.focusListen = false; render(); });
          playingSource = src;
        });
      } else stopAudition();
      render(); break;
    }
    case 'zoomin': ui.zoom = clamp(ui.zoom * 1.5, 1, 16); render(); break;
    case 'zoomout': ui.zoom = clamp(ui.zoom / 1.5, 1, 16); if (ui.zoom === 1) ui.scroll = 0; render(); break;
    case 'export-midi': {
      const r = currentMidi();
      if (r.status !== 'ok') { setToast('Load audio first'); break; }
      download(r.bytes, r.filename, 'audio/midi');
      setToast(`Exported ${r.eventCount} events to ${r.filename}`);
      break;
    }
    case 'export-audio': {
      const r = bridge.exportAudio(ui.auditionMode);
      if (r.status !== 'ok') { setToast('Load audio first'); break; }
      download(r.bytes, r.filename, 'audio/wav');
      setToast(`Rendered ${ui.auditionMode} bus to WAV`);
      break;
    }
  }
}

// --- Binding ---------------------------------------------------------------

function bindKnob(k, getVal, setVal, min, max, step, fineStep, format) {
  // During a gesture the knob paints itself in place — a full render would
  // destroy the element mid-drag and kill pointer capture. The whole page
  // re-renders once on commit (gesture end / short keyboard pause).
  const paint = (v) => {
    k.style.setProperty('--angle', `${-135 + ((v - min) / (max - min)) * 270}deg`);
    const shown = format(v);
    k.setAttribute('aria-valuenow', shown);
    const strong = k.parentElement?.querySelector('.knob-copy strong');
    if (strong) strong.textContent = shown + (format.unit || '');
  };
  const refocusSel = k.dataset.knob ? `[data-knob="${k.dataset.knob}"]` : `[data-shape="${k.dataset.shape}"]`;
  const commit = (refocus) => {
    persist(); render();
    if (refocus) document.querySelector(refocusSel)?.focus?.();
  };
  let commitTimer = 0;
  const move = (d) => {
    markInteraction();
    const v = clamp(getVal() + d, min, max);
    setVal(v); paint(v);
    clearTimeout(commitTimer);
    commitTimer = setTimeout(() => commit(true), 450);
  };
  k.onkeydown = (e) => {
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') { e.preventDefault(); move(e.shiftKey ? fineStep : step); }
    if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') { e.preventDefault(); move(e.shiftKey ? -fineStep : -step); }
  };
  k.onwheel = (e) => { e.preventDefault(); move(e.deltaY < 0 ? step : -step); };
  let dragY = null, dragStart = 0;
  k.onpointerdown = (e) => {
    markInteraction(); gestureActive = true;
    dragY = e.clientY; dragStart = getVal();
    k.setPointerCapture(e.pointerId);
  };
  k.onpointermove = (e) => {
    if (dragY == null) return;
    markInteraction();
    const dv = (dragY - e.clientY) / 150 * (max - min) * (e.shiftKey ? 0.1 : 1);
    const v = clamp(dragStart + dv, min, max);
    setVal(v); paint(v);
  };
  k.onpointerup = () => {
    if (dragY == null) { gestureActive = false; return; }
    dragY = null; gestureActive = false;
    commit(false);
  };
  k.onpointercancel = k.onpointerup;
}

function bind() {
  document.querySelectorAll('[data-tab]').forEach((b) => b.onclick = () => { ui.tab = b.dataset.tab; ui.drawer = false; render(); });
  document.querySelectorAll('[data-mode]').forEach((b) => b.onclick = () => { bridge.setParameter('detect.mode', b.dataset.mode); persist(); render(); });
  document.querySelectorAll('[data-rack]').forEach((b) => b.onclick = (e) => { e.stopPropagation(); ui.browserOpen = b.dataset.rack === 'samples'; render(); });
  document.querySelectorAll('[data-select-layer]').forEach((b) => b.onclick = () => { ui.selectedLayer = +b.dataset.selectLayer; render(); });
  document.querySelectorAll('[data-assign-sample]').forEach((b) => b.onclick = (e) => {
    e.stopPropagation();
    const r = bridge.assignSampleToLayer(b.dataset.assignSample, ui.selectedLayer);
    if (r.status === 'ok') { persist(); render(); setToast(`${r.name} assigned to Layer ${ui.selectedLayer + 1}`); }
  });
  document.querySelectorAll('[data-audition]').forEach((b) => b.onclick = (e) => {
    e.stopPropagation();
    const smp = bridge.getUserSample(b.dataset.audition);
    if (smp?.samples) playBuffer(smp.samples, smp.sampleRate);
    else if (bridge.isLive) bridge.auditionById(b.dataset.audition);
  });
  document.querySelectorAll('[data-audition-path]').forEach((b) => b.onclick = (e) => {
    e.stopPropagation();
    bridge.auditionPath?.(b.dataset.auditionPath);
  });
  document.querySelectorAll('[data-use-path]').forEach((b) => b.onclick = (e) => {
    e.stopPropagation();
    bridge.useFolderFile?.(b.dataset.usePath, ui.selectedLayer);
    setToast(`Loading into Layer ${ui.selectedLayer + 1}…`);
  });
  document.querySelectorAll('[data-audition-rr]').forEach((b) => b.onclick = () => {
    const snap = bridge.getSnapshot();
    const l = snap.layers[ui.selectedLayer];
    if (l.hasUserSample) {
      const buf = bridge.layers[ui.selectedLayer].buffer;
      if (buf) playBuffer(buf, snap.hasAudio ? snap.audio.sampleRate : 48000);
      else if (bridge.isLive) bridge.auditionLayer(ui.selectedLayer);
      return;
    }
    const sr = ctx().sampleRate;
    playBuffer(getVoice(l.role, +b.dataset.auditionRr, sr), sr);
  });
  document.querySelectorAll('[data-sample-search]').forEach((i) => i.oninput = () => {
    ui.sampleQuery = i.value;
    const results = document.querySelectorAll('.quick-results');
    render();
    const inp = document.querySelector('[data-sample-search]');
    if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
    void results;
  });
  document.querySelectorAll('[data-width]').forEach((b) => b.onclick = () => { bridge.setFrequencyFocus({ width: +b.dataset.width }); persist(); render(); });
  document.querySelectorAll('[data-focus-hz]').forEach((i) => {
    // Update the readout in place while dragging; re-render on release so the
    // slider element survives its own gesture.
    i.oninput = () => {
      markInteraction(); gestureActive = true;
      bridge.setFrequencyFocus({ hz: +i.value });
      const strong = i.parentElement?.querySelector('strong');
      if (strong) strong.innerHTML = `${i.value}<small> Hz</small>`;
    };
    i.onchange = () => { gestureActive = false; persist(); render(); };
  });
  document.querySelectorAll('[data-shape-target]').forEach((b) => b.onclick = () => { bridge.setShape('target', b.dataset.shapeTarget, { checkpoint: true }); persist(); render(); });
  document.querySelectorAll('[data-hit]').forEach((b) => b.onclick = (e) => { e.stopPropagation(); ui.selected = b.dataset.hit; render(); });
  document.querySelectorAll('[data-solo]').forEach((b) => b.onclick = (e) => {
    e.stopPropagation();
    const i = +b.dataset.solo;
    bridge.setParameter(`layer${i + 1}.solo`, !bridge.getSnapshot().layers[i].solo);
    persist(); render();
  });
  document.querySelectorAll('[data-mute]').forEach((b) => b.onclick = (e) => {
    e.stopPropagation();
    const i = +b.dataset.mute;
    bridge.setParameter(`layer${i + 1}.mute`, !bridge.getSnapshot().layers[i].mute);
    persist(); render();
  });
  document.querySelectorAll('[data-cleanup]').forEach((b) => b.onclick = () => {
    const k = b.dataset.cleanup, c = ui.cleanup;
    if (k === 'includeGhosts') c.includeGhosts = !c.includeGhosts;
    else if (k === 'quantize') c.quantize = c.quantize >= 1 ? 0 : +(c.quantize + 0.25).toFixed(2);
    else if (k === 'minVelocity') c.minVelocity = c.minVelocity >= 40 ? 1 : c.minVelocity + (c.minVelocity === 1 ? 9 : 10);
    else if (k === 'minSpacingMs') c.minSpacingMs = c.minSpacingMs >= 60 ? 0 : c.minSpacingMs + 20;
    else if (k === 'noteLengthMs') c.noteLengthMs = c.noteLengthMs >= 200 ? 40 : c.noteLengthMs + 40;
    render();
  });
  document.querySelectorAll('[data-input="filename"]').forEach((inp) => inp.onchange = () => { ui.filename = inp.value; });

  document.querySelectorAll('[data-action]').forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); actions(b.dataset.action); };
    if (b.dataset.action === 'drag-midi') {
      b.ondragstart = (e) => {
        const r = currentMidi();
        if (r.status !== 'ok') return;
        const url = URL.createObjectURL(new Blob([r.bytes], { type: 'audio/midi' }));
        e.dataTransfer.setData('DownloadURL', `audio/midi:${r.filename}:${url}`);
        e.dataTransfer.setData('text/plain', r.filename);
        e.dataTransfer.effectAllowed = 'copy';
      };
    }
  });

  // Host-parameter knobs.
  document.querySelectorAll('[data-knob]').forEach((k) => {
    const kp = KNOB_PARAMS[k.dataset.knob];
    if (!kp) return;
    const p = PARAMETERS.find((x) => x.id === kp.id);
    const fmt = (v) => kp.scale === 100 ? String(Math.round(v)) : v.toFixed(1);
    fmt.unit = kp.unit;
    bindKnob(k,
      () => bridge.getSnapshot().parameters[kp.id] * kp.scale,
      (v) => bridge.setParameter(kp.id, v / kp.scale),
      p.min * kp.scale, p.max * kp.scale, 1, 0.1, fmt);
    k.ondblclick = () => { bridge.setParameter(kp.id, p.default, { checkpoint: true }); persist(); render(); };
  });

  // SHAPE knobs.
  document.querySelectorAll('[data-shape]').forEach((k) => {
    const path = k.dataset.shape;
    const cfg = SHAPE_KNOBS[path];
    if (!cfg) return;
    const fmt = (v) => cfg.unit === ' dB' ? v.toFixed(1) : String(Math.round(v));
    fmt.unit = cfg.unit;
    bindKnob(k,
      () => shapeValue(bridge.getSnapshot(), path),
      (v) => bridge.setShape(path, v),
      cfg.min, cfg.max, cfg.step, cfg.step / 10, fmt);
  });

  // Hit map surface: double-click adds; Ctrl+wheel zooms; Shift+wheel pans.
  const wf = document.querySelector('.waveform');
  if (wf) {
    wf.ondblclick = (e) => {
      const snap = bridge.getSnapshot();
      if (!snap.hasAudio) { actions('load-audio'); return; }
      const rect = wf.getBoundingClientRect();
      const range = visibleRange(snap);
      const pos = Math.round(range.start + ((e.clientX - rect.left) / rect.width) * range.width);
      const r = bridge.addManualHit(pos, 100);
      if (r.status === 'ok') { ui.selected = r.eventId; persist(); setToast('Manual hit added'); }
    };
    wf.onwheel = (e) => {
      if (!e.ctrlKey && !e.shiftKey) return;
      e.preventDefault();
      if (e.ctrlKey) ui.zoom = clamp(ui.zoom * (e.deltaY < 0 ? 1.25 : 0.8), 1, 16);
      else ui.scroll = clamp(ui.scroll + (e.deltaY > 0 ? 0.06 : -0.06) / ui.zoom * 4, 0, 1);
      if (ui.zoom === 1) ui.scroll = 0;
      render();
    };
  }
}

// Global keyboard — spec Appendix C.
document.addEventListener('keydown', (e) => {
  if (['INPUT', 'TEXTAREA'].includes(e.target.tagName)) return;
  const snap = bridge.getSnapshot();
  const events = snap.events;
  const idx = events.findIndex((ev) => ev.eventId === ui.selected);
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    actions(e.shiftKey ? 'redo' : 'undo');
    return;
  }
  const onKnob = e.target.matches?.('[data-knob],[data-shape]');
  if (e.key === 'ArrowRight' && !onKnob) {
    if (events.length) { ui.selected = events[clamp(idx + 1, 0, events.length - 1)].eventId; render(); }
  } else if (e.key === 'ArrowLeft' && !onKnob) {
    if (events.length) { ui.selected = events[clamp(idx < 0 ? 0 : idx - 1, 0, events.length - 1)].eventId; render(); }
  } else if (e.key === 'a' && ui.selected) {
    bridge.acceptHit(ui.selected); persist(); setToast('Hit accepted');
  } else if ((e.key === 'r' || e.key === 'Delete') && ui.selected) {
    const ev = events[idx];
    if (ev && ev.classification === 'manual') { bridge.removeHit(ui.selected); ui.selected = null; setToast('Manual hit removed'); }
    else { bridge.rejectHit(ui.selected); setToast('Hit rejected'); }
    persist();
  } else if (e.key === 'g' && ui.selected) {
    bridge.markGhost(ui.selected); persist(); setToast('Marked ghost note');
  } else if (e.key === ' ' && ui.tab === 'DETECT') {
    e.preventDefault(); actions('play');
  }
});

// Drag & drop: single file over the hit map loads as source; audio files
// dropped on the rack/browser import as samples.
window.addEventListener('dragover', (e) => { e.preventDefault(); });
window.addEventListener('drop', (e) => {
  e.preventDefault();
  const files = [...(e.dataTransfer?.files || [])];
  if (!files.length) return;
  // In the plugin, dropped audio is always replacement-sample import — the
  // source is the live track input.
  if (bridge.isLive) { importSampleFiles(files); return; }
  const overBrowser = e.target.closest?.('.layer-rack, .browser');
  if (overBrowser) importSampleFiles(files);
  else if (files.length > 1) importSampleFiles(files);
  else loadSourceFile(files[0]);
});

// --- Boot (ships empty; restores parameters from the previous session) -----

function boot() {
  if (!bridge.isLive) {
    try {
      const restored = localStorage.getItem('drumshift.state');
      if (restored) bridge.loadState(restored);
    } catch { /* storage unavailable */ }
  }
  render();
}

// QA/debug hook (also used by automated checks).
window.__drumshift = { bridge, loadSourceFile, importSampleFiles, ui, render };

boot();
