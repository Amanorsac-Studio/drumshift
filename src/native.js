// Live-mode bridge: runs when the web UI is hosted inside the JUCE plugin
// editor (WebView2 with native integration). Presents the same snapshot/
// command surface as EngineBridge, but state comes from the realtime engine:
// - waveform tiles + hits stream in from the audio thread via the editor
// - parameter edits go to the host (automation-visible) instead of localStorage
// - MIDI export builds a real SMF from the hits captured during playback
//
// Detection of native hosting: window.__JUCE__ is injected by
// juce::WebBrowserComponent when native integration is enabled.

import { DEFAULT_LAYERS } from './engine/sampler.js';
import { SHAPE_DEFAULTS } from './engine/shape.js';
import { cleanupEvents, buildMidiFile, defaultExportName } from './engine/midi.js';
import { LAYER_COUNT } from './engine/params.js';

const PROFILES = ['Kick', 'Snare', 'Tom', 'Floor Tom', 'Percussion', 'Custom'];
const MODES = ['Studio', 'Live'];
const ALIGN = ['Transient', 'Phase', 'Manual'];

export function isNativeHost() {
  return typeof window !== 'undefined' && !!window.__JUCE__?.backend;
}

export function createLiveBridge(onChange, onToast) {
  const backend = window.__JUCE__.backend;
  const WINDOW_SEC = 8;                 // rolling scope window
  const BUCKET = 256;                   // samples per peak bucket (matches C++)
  const STRIDE = 3;                     // min, max, rms per bucket (matches C++)

  const state = {
    params: {},                         // plain values keyed by stable ID
    sampleRate: 48000,
    streamSamples: 0,                   // total samples processed by the engine
    started: false,
    hits: [],                           // {samplePosition, velocity, ghost, confidence}
    hitCount: 0,
    peaks: [],                          // interleaved min/max/rms, one triple per BUCKET
    userLibrary: [],
    search: null,                       // {query, files, truncated} from the last ds_search
    searchQuery: '',
    lastHitAt: 0, lastHitVelocity: 0,
    layerSamples: Array.from({ length: LAYER_COUNT }, () => null),
    // Licence status comes from the plugin; the page only displays it.
    license: { enabled: false, licensed: true, key: '', expiring: false, days: 0 },
    dir: null,                          // {root, rootName, path, name, parent, truncated, folders:[{path,name}], files:[{path,name}]}
    presets: [],                        // [{name, path}] under Documents/Amanorsac Studio/DRUMSHIFT/Presets
    nextSampleId: 1,
    revision: 0
  };

  const emit = (name, payload) => backend.emitEvent(name, payload ?? {});

  // What the page has to re-render for. Scope audio and hit markers are
  // painted by the canvas loop straight from this state, so a frame that only
  // carries new audio never rebuilds the DOM; only a real change to what the
  // controls show does. This is what keeps the editor responsive (and drags
  // and scrolling intact) while the transport runs.
  let lastSignature = '';
  const signature = () => JSON.stringify([state.params, state.layerSamples.map((s) => (s ? s.name + '|' + s.zones.length : '')), state.started, state.license.licensed, state.license.key, state.license.expiring]);

  backend.addEventListener('ds_state', (msg) => {
    try {
      const m = typeof msg === 'string' ? JSON.parse(msg) : msg;
      if (m.sampleRate) state.sampleRate = m.sampleRate;
      if (m.params) state.params = m.params;
      if (typeof m.streamSamples === 'number') state.streamSamples = m.streamSamples;
      if (typeof m.hitCount === 'number') state.hitCount = m.hitCount;
      if (typeof m.outPeak === 'number') state.outLevel = Math.max(m.outPeak, (state.outLevel || 0) * 0.8);
      if (m.license && typeof m.license === 'object') {
        state.license = {
          enabled: !!m.license.enabled, licensed: !!m.license.licensed,
          key: String(m.license.key || '').slice(0, 40), expiring: !!m.license.expiring, days: Number(m.license.days) || 0
        };
      }
      if (Array.isArray(m.slots)) {
        state.layerSamples = Array.from({ length: LAYER_COUNT }, (_, i) => {
          const s = m.slots[i];
          return s && s.name ? { name: String(s.name), path: String(s.path || ''), zones: Array.isArray(s.zones) ? s.zones.slice(0, 8).map(String) : [], missing: !s.path && / \(missing\)$/.test(s.name) } : null;
        });
      }
      if (Array.isArray(m.peaks) && m.peaks.length) {
        state.started = true;
        for (let i = 0; i < m.peaks.length; i++) state.peaks.push(m.peaks[i]);
        const maxBuckets = Math.ceil(state.sampleRate * WINDOW_SEC / BUCKET);
        if (state.peaks.length > maxBuckets * STRIDE) state.peaks.splice(0, state.peaks.length - maxBuckets * STRIDE);
      }
      if (Array.isArray(m.hits) && m.hits.length) {
        state.started = true;
        for (const h of m.hits) {
          state.hits.push({
            samplePosition: h.pos, velocity: Math.round(h.vel * 127) || 1,
            ghost: !!h.ghost, confidence: h.conf ?? 0.8
          });
          state.lastHitAt = Date.now();
          state.lastHitVelocity = h.vel;
        }
        const cutoff = state.streamSamples - state.sampleRate * 60;
        if (state.hits.length > 2000) state.hits = state.hits.filter((h) => h.samplePosition > cutoff);
      }
      state.revision++;
      const sig = signature();
      if (sig !== lastSignature) { lastSignature = sig; onChange?.(); }
    } catch { /* malformed frame — skip */ }
  });
  backend.addEventListener('ds_dirList', (msg) => {
    const m = typeof msg === 'string' ? JSON.parse(msg) : msg;
    if (!m?.root) return;
    state.dir = {
      root: m.root, rootName: m.rootName || m.root,
      path: m.path || m.root, name: m.name || m.rootName || m.root,
      rel: m.rel || '', parent: m.parent || null, truncated: !!m.truncated,
      folders: Array.isArray(m.folders) ? m.folders : [],
      files: Array.isArray(m.files) ? m.files : []
    };
    state.revision++;
    onChange?.();
  });
  backend.addEventListener('ds_searchResults', (msg) => {
    const m = typeof msg === 'string' ? JSON.parse(msg) : msg;
    if (!m || m.query !== state.searchQuery) return;   // stale answer to an older query
    state.search = { query: m.query, files: Array.isArray(m.files) ? m.files : [], truncated: !!m.truncated };
    state.revision++;
    onChange?.();
  });
  backend.addEventListener('ds_licenseResult', (msg) => {
    const m = typeof msg === 'string' ? JSON.parse(msg) : msg;
    window.dispatchEvent(new CustomEvent('ds-license-result', { detail: { ok: !!m?.ok, message: String(m?.message || '') } }));
  });
  backend.addEventListener('ds_toast', (msg) => {
    const text = typeof msg === 'string' ? msg : String(msg ?? '');
    if (text) onToast?.(text);
  });
  backend.addEventListener('ds_presetList', (msg) => {
    const m = typeof msg === 'string' ? JSON.parse(msg) : msg;
    state.presets = Array.isArray(m) ? m : [];
    state.revision++;
    onChange?.();
  });
  emit('ds_ready');

  const windowSamples = () => Math.round(state.sampleRate * WINDOW_SEC);
  const windowStart = () => Math.max(0, state.streamSamples - windowSamples());

  const param = (id, fallback = 0) => (id in state.params ? state.params[id] : fallback);

  const setLocalAndSend = (id, value) => {
    state.params[id] = value;
    emit('ds_setParam', { id, value });
    state.revision++;
  };

  const layersFromParams = () => DEFAULT_LAYERS.map((l, i) => ({
    ...l,
    name: l.name,
    sample: state.layerSamples[i]?.name || '',
    samplePath: state.layerSamples[i]?.path || '',
    zones: state.layerSamples[i]?.zones || [],
    enabled: param(`layer${i + 1}.enabled`, 1) > 0.5,
    solo: param(`layer${i + 1}.solo`, 0) > 0.5,
    mute: param(`layer${i + 1}.mute`, 0) > 0.5,
    gain: param(`layer${i + 1}.gain`, 0),
    tune: param(`layer${i + 1}.tune`, 0),
    phase: param(`layer${i + 1}.phase`, 0) > 0.5,
    attack: param(`layer${i + 1}.attack`, 0),
    sustain: param(`layer${i + 1}.sustain`, 250),
    release: param(`layer${i + 1}.release`, 450),
    dynamics: param(`layer${i + 1}.dynamics`, 1),
    velocity: param(`layer${i + 1}.velocity`, 0),
    hasUserSample: !!state.layerSamples[i] && !state.layerSamples[i].missing,
    sampleMissing: !!state.layerSamples[i]?.missing,
    buffer: null
  }));

  // Positions are relative to the right-aligned rolling window, the same
  // frame getWaveformTiles() draws in, so a marker always sits on its hit
  // (including while the window is still filling).
  const visibleEvents = () => {
    const start = state.streamSamples - windowSamples();
    return state.hits
      .filter((h) => h.samplePosition >= start)
      .map((h, i) => ({
        eventId: `live-${h.samplePosition}-${i}`,
        samplePosition: h.samplePosition - start,
        position: h.samplePosition - start,
        classification: h.ghost ? 'ghost' : 'primary',
        decision: 'accepted',
        confidence: h.confidence,
        velocity: h.velocity,
        velocityNorm: h.velocity / 127,
        articulation: 'center',
        manualOffset: 0,
        frequency: null,
        inBand: true,
        manualEdit: false
      }));
  };

  const err = (message) => ({ status: 'error', reason: 'live-mode', message });

  const bridge = {
    isLive: true,
    layers: layersFromParams(),
    audio: { samples: new Float32Array(0), sampleRate: state.sampleRate },
    userLibrary: state.userLibrary,

    getSnapshot() {
      this.layers = layersFromParams();
      const profile = PROFILES[Math.round(param('detect.profile', 1))] || 'Snare';
      const mode = 'Live';
      const alignMode = 'Manual';
      const params = { ...state.params };
      params['detect.mode'] = mode;                    // UI expects names
      params['align.mode'] = alignMode;
      params['align.polarity'] = param('align.polarity', 0) > 0.5;
      params['global.bypass'] = param('global.bypass', 0) > 0.5;
      return Object.freeze({
        snapshotVersion: 1,
        revision: state.revision,
        live: true,
        hasAudio: state.started,
        audio: state.started ? {
          name: 'LIVE INPUT', sampleRate: state.sampleRate,
          length: windowSamples(), durationSec: WINDOW_SEC, bpm: 120
        } : null,
        parameters: params,
        profile,
        detectorRevision: 0,
        events: visibleEvents(),
        lanes: { confidence: null, threshold: null, hop: 64 },
        alignment: {
          mode: alignMode, offsetMs: param('align.offset', 0),
          offsetSamples: 0, polarity: params['align.polarity'], score: 0
        },
        shape: JSON.parse(JSON.stringify(SHAPE_DEFAULTS)),
        range: { lo: param('detect.lowCut', 20), hi: param('detect.highCut', 20000) },
        search: state.search,
        lastHitAt: state.lastHitAt,
        lastHitVelocity: state.lastHitVelocity,
        streamSamples: state.streamSamples,
        layers: this.layers.map((l) => ({ ...l })),
        userLibrary: state.userLibrary.map(({ samples, ...meta }) => meta),
        folder: state.dir,
        license: { ...state.license },
        presets: state.presets,
        warnings: [],
        outLevel: state.outLevel || 0,
        hitCountTotal: state.hitCount,
        canUndo: false, canRedo: false
      });
    },

    // One (min, max, rms) triple per pixel column over the rolling window.
    // Buckets are aligned to absolute stream position, so a column always
    // covers the same audio from frame to frame and the picture scrolls
    // without shimmering.
    // Lightweight per-frame view for the scope's paint loop (no DOM state).
    getScopeState() {
      return {
        hasAudio: state.started, length: windowSamples(), events: visibleEvents(),
        lastHitAt: state.lastHitAt, hitCount: state.hitCount, outLevel: state.outLevel || 0
      };
    },

    getWaveformTiles(columns) {
      if (!state.started) return null;
      const buckets = Math.floor(state.peaks.length / STRIDE);
      if (buckets < 2) return null;
      const windowBuckets = Math.ceil(state.sampleRate * WINDOW_SEC / BUCKET);
      const tiles = new Float32Array(columns * 3);
      const per = windowBuckets / columns;
      const offset = windowBuckets - buckets;       // window not full yet: right-align
      for (let c = 0; c < columns; c++) {
        const a = Math.floor(c * per) - offset;
        const b = Math.max(a + 1, Math.floor((c + 1) * per) - offset);
        let mn = 0, mx = 0, sq = 0, n = 0;
        for (let i = Math.max(0, a); i < Math.min(buckets, b); i++) {
          const v0 = state.peaks[i * STRIDE], v1 = state.peaks[i * STRIDE + 1], r = state.peaks[i * STRIDE + 2];
          if (v0 < mn) mn = v0;
          if (v1 > mx) mx = v1;
          sq += r * r; n++;
        }
        tiles[c * 3] = mn; tiles[c * 3 + 1] = mx; tiles[c * 3 + 2] = n ? Math.sqrt(sq / n) : 0;
      }
      return tiles;
    },

    setParameter(id, value) {
      if (id === 'detect.mode') value = Math.max(0, MODES.indexOf(value));
      else if (id === 'align.mode') value = Math.max(0, ALIGN.indexOf(value));
      else if (typeof value === 'boolean') value = value ? 1 : 0;
      setLocalAndSend(id, value);
      return { status: 'ok', value };
    },
    setProfile(name) {
      setLocalAndSend('detect.profile', Math.max(0, PROFILES.indexOf(name)));
      return { status: 'ok' };
    },

    // Live capture → real SMF from the hits heard so far.
    exportMidi(opts = {}) {
      if (!state.hits.length) return err('No hits captured yet — play the track first.');
      const events = state.hits.map((h) => ({
        samplePosition: h.samplePosition, manualOffset: 0,
        velocity: h.velocity, classification: h.ghost ? 'ghost' : 'primary',
        articulation: 'center', decision: 'accepted'
      }));
      const cleaned = cleanupEvents(events, { sampleRate: state.sampleRate, ...opts });
      const profile = PROFILES[Math.round(param('detect.profile', 1))] || 'Snare';
      const bytes = buildMidiFile(cleaned, {
        sampleRate: state.sampleRate, tempoBpm: 120, profile,
        noteLengthMs: opts.noteLengthMs ?? 80
      });
      return {
        status: 'ok', bytes, eventCount: cleaned.length,
        filename: opts.filename || defaultExportName({ profile, preset: 'Live' })
      };
    },
    getExportPreview(opts = {}) {
      const events = state.hits.map((h) => ({
        samplePosition: h.samplePosition, manualOffset: 0, velocity: h.velocity,
        classification: h.ghost ? 'ghost' : 'primary'
      }));
      const cleaned = cleanupEvents(events, { sampleRate: state.sampleRate, ...opts });
      const start = windowStart();
      return {
        events: cleaned
          .filter((e) => (e.exportPosition ?? e.samplePosition) >= start)
          .map((e) => ({
            position: (e.exportPosition ?? e.samplePosition) - start,
            velocity: e.velocity, classification: e.classification, note: 38
          })),
        eventCount: cleaned.length
      };
    },

    // Not applicable while listening live — return recoverable errors so the
    // UI toasts instead of breaking.
    learn: () => err('Learn Source runs on the incoming audio automatically in the plugin.'),
    loadAudio: () => err('The plugin listens to the track input.'),
    exportAudio: () => err('Render audio from your DAW — the plugin processes in place.'),
    renderMix: () => null,
    renderReplacementBus: () => null,
    acceptHit: () => err('Live hits are already committed.'),
    rejectHit: () => err('Hit editing applies to captured takes in the desktop editor.'),
    markGhost: () => err('Hit editing applies to captured takes in the desktop editor.'),
    setVelocity: () => err('Hit editing applies to captured takes in the desktop editor.'),
    setArticulation: () => err('Hit editing applies to captured takes in the desktop editor.'),
    moveHit: () => err('Hit editing applies to captured takes in the desktop editor.'),
    addManualHit: () => err('Hit editing applies to captured takes in the desktop editor.'),
    removeHit: () => err('Hit editing applies to captured takes in the desktop editor.'),
    reanalyze: () => err('Adjust Sensitivity — detection is continuous.'),
    resetToDetector: () => err('Detection is continuous in the plugin.'),
    undo: () => err('Use your DAW undo for parameter changes.'),
    redo: () => err('Use your DAW undo for parameter changes.'),
    setDetectRange({ lo, hi } = {}) {
      let l = lo != null ? Math.max(20, Math.min(20000, lo)) : param('detect.lowCut', 20);
      let h = hi != null ? Math.max(20, Math.min(20000, hi)) : param('detect.highCut', 20000);
      if (h < l * 1.26) { if (lo != null && hi == null) l = h / 1.26; else h = l * 1.26; }
      setLocalAndSend('detect.lowCut', Math.max(20, l));
      setLocalAndSend('detect.highCut', Math.min(20000, h));
      return { status: 'ok' };
    },
    searchSamples(query) {
      const q = String(query || '').slice(0, 80);
      state.searchQuery = q;
      if (!q.trim()) { state.search = null; state.revision++; onChange?.(); return { status: 'ok' }; }
      emit('ds_search', { query: q });
      return { status: 'ok' };
    },
    setShape: () => err('SHAPE DSP arrives in the native engine next.'),
    addUserSample(name, samples, sampleRate) {
      if (!(samples instanceof Float32Array) || !samples.length || samples.length > sampleRate * 30)
        return err('Sample must be a mono one-shot no longer than 30 seconds.');
      const id = `native-user-${state.nextSampleId++}`;
      const peak = samples.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
      if (peak < 1e-6) return err('Sample is silent.');
      const entry = {
        id, name, samples: new Float32Array(samples), sampleRate,
        durationSec: samples.length / sampleRate, frequency: null
      };
      state.userLibrary.push(entry);
      state.revision++;
      onChange?.();
      return { status: 'ok', id };
    },
    // A file dropped from the OS arrives as decoded audio; hand it to the
    // engine directly. The slot shows up in the next state frame.
    assignSampleToLayer(id, layer) {
      const sample = state.userLibrary.find((s) => s.id === id);
      if (!sample?.samples || layer < 0 || layer >= LAYER_COUNT) return err('Sample or layer not found.');
      emit('ds_loadSample', {
        layer, name: sample.name.replace(/\.[^.]+$/, ''), sampleRate: sample.sampleRate,
        samples: Array.from(sample.samples)
      });
      return { status: 'ok', name: sample.name, layer };
    },
    pickSampleFolder() {
      emit('ds_pickFolder', {});
      return { status: 'ok' };
    },
    openFolderPath(path) {
      emit('ds_openDir', { path });
      return { status: 'ok' };
    },
    savePreset(name) {
      if (!name || !name.trim()) return err('Name the preset first.');
      emit('ds_savePreset', { name: name.trim() });
      return { status: 'ok' };
    },
    loadPreset(path) {
      emit('ds_loadPreset', { path });
      return { status: 'ok' };
    },
    deletePreset(path) {
      emit('ds_deletePreset', { path });
      return { status: 'ok' };
    },
    openSettings() {
      emit('ds_openSettings', {});
      return { status: 'ok' };
    },
    // add: stack the file as another velocity layer instead of replacing.
    useFolderFile(path, layer, add = false) {
      emit('ds_useFile', { path, layer: Math.max(0, Math.min(LAYER_COUNT - 1, layer)), add: !!add });
      return { status: 'ok' };
    },
    // A folder of samples becomes the channel's velocity layers.
    useFolderAsLayers(path, layer) {
      emit('ds_useFolder', { path, layer: Math.max(0, Math.min(LAYER_COUNT - 1, layer)) });
      return { status: 'ok' };
    },
    activateLicense(key) {
      emit('ds_activate', { key: String(key || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 32) });
      return { status: 'ok' };
    },
    deactivateLicense() {
      emit('ds_deactivate', {});
      return { status: 'ok' };
    },
    removeVelocityLayer(layer, zone) {
      emit('ds_removeZone', { layer, zone });
      return { status: 'ok' };
    },
    auditionPath(path) {
      emit('ds_auditionPath', { path });
      return { status: 'ok' };
    },
    auditionById(id) {
      const sample = state.userLibrary.find((s) => s.id === id);
      return sample?.samples ? { status: 'local', sample } : err('Sample not found.');
    },
    auditionLayer(layer) {
      const entry = state.layerSamples[layer];
      if (!entry?.path) return err('No file-backed sample on this channel.');
      return this.auditionPath(entry.path);
    },
    clearLayerSample(layer) {
      if (layer < 0 || layer >= LAYER_COUNT) return err('Layer not found.');
      state.layerSamples[layer] = null;
      emit('ds_clearSample', { layer });
      state.revision++;
      onChange?.();
      return { status: 'ok' };
    },
    getUserSample(id) { return state.userLibrary.find((s) => s.id === id) || null; },
    saveState: () => '{}',
    loadState: () => ({ status: 'ok' }),
    subscribe: () => () => {}
  };

  return bridge;
}
