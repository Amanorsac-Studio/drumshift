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

  const state = {
    params: {},                         // plain values keyed by stable ID
    sampleRate: 48000,
    streamSamples: 0,                   // total samples processed by the engine
    started: false,
    hits: [],                           // {samplePosition, velocity, ghost, confidence}
    hitCount: 0,
    peaks: [],                          // interleaved min/max, one pair per BUCKET
    userLibrary: [],
    layerSamples: [null, null, null, null],
    folder: null,                       // {root, rootName, truncated, files:[{path,name,folder}]}
    nextSampleId: 1,
    revision: 0
  };

  const emit = (name, payload) => backend.emitEvent(name, payload ?? {});

  backend.addEventListener('ds_state', (msg) => {
    try {
      const m = typeof msg === 'string' ? JSON.parse(msg) : msg;
      if (m.sampleRate) state.sampleRate = m.sampleRate;
      if (m.params) state.params = m.params;
      if (typeof m.streamSamples === 'number') state.streamSamples = m.streamSamples;
      if (typeof m.hitCount === 'number') state.hitCount = m.hitCount;
      if (Array.isArray(m.peaks) && m.peaks.length) {
        state.started = true;
        let frameMax = 0;
        for (const v of m.peaks) frameMax = Math.max(frameMax, Math.abs(v));
        state.outLevel = Math.max(frameMax, (state.outLevel || 0) * 0.75);
        state.peaks.push(...m.peaks);
        const maxPairs = Math.ceil(state.sampleRate * WINDOW_SEC / BUCKET);
        if (state.peaks.length > maxPairs * 2) {
          state.peaks.splice(0, state.peaks.length - maxPairs * 2);
        }
      }
      if (Array.isArray(m.hits) && m.hits.length) {
        state.started = true;
        for (const h of m.hits) {
          state.hits.push({
            samplePosition: h.pos, velocity: Math.round(h.vel * 127) || 1,
            ghost: !!h.ghost, confidence: h.conf ?? 0.8
          });
        }
        const cutoff = state.streamSamples - state.sampleRate * 60 * 10;
        if (state.hits.length > 5000) state.hits = state.hits.filter((h) => h.samplePosition > cutoff);
      }
      state.revision++;
      onChange?.();
    } catch { /* malformed frame — skip */ }
  });
  backend.addEventListener('ds_sampleLoaded', (msg) => {
    const m = typeof msg === 'string' ? JSON.parse(msg) : msg;
    if (!m?.id) return;
    const entry = {
      id: m.id, name: m.name || 'User Sample', samples: null,
      sampleRate: m.sampleRate || state.sampleRate,
      durationSec: m.durationSec || 0, frequency: null
    };
    state.userLibrary.push(entry);
    // A layer index in range means the native side already installed it there;
    // out-of-range means library-only (assign later with USE).
    if (m.layer >= 0 && m.layer <= 3) state.layerSamples[m.layer] = entry;
    state.revision++;
    onChange?.();
  });
  backend.addEventListener('ds_folderList', (msg) => {
    const m = typeof msg === 'string' ? JSON.parse(msg) : msg;
    if (!m?.root) return;
    state.folder = {
      root: m.root, rootName: m.rootName || m.root,
      truncated: !!m.truncated, files: Array.isArray(m.files) ? m.files : []
    };
    state.revision++;
    onChange?.();
  });
  backend.addEventListener('ds_toast', (msg) => {
    const text = typeof msg === 'string' ? msg : String(msg ?? '');
    if (text) onToast?.(text);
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
    sample: state.layerSamples[i]?.name || l.sample,
    enabled: param(`layer${i + 1}.enabled`, 1) > 0.5,
    solo: param(`layer${i + 1}.solo`, 0) > 0.5,
    mute: param(`layer${i + 1}.mute`, 0) > 0.5,
    gain: param(`layer${i + 1}.gain`, 0),
    hasUserSample: !!state.layerSamples[i],
    buffer: state.layerSamples[i]?.samples || null
  }));

  const visibleEvents = () => {
    const start = windowStart();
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
        focus: {
          enabled: param('detect.focusEnabled', 0) > 0.5,
          hz: Math.round(param('detect.focusHz', 62)),
          width: Math.round(param('detect.focusWidth', 24))
        },
        layers: this.layers.map((l) => ({ ...l })),
        userLibrary: state.userLibrary.map(({ samples, ...meta }) => meta),
        folder: state.folder,
        warnings: [],
        outLevel: state.outLevel || 0,
        hitCountTotal: state.hitCount,
        canUndo: false, canRedo: false
      });
    },

    getWaveformTiles(columns) {
      if (!state.started) return null;
      const pairs = state.peaks.length / 2;
      if (pairs < 2) return null;
      const tiles = new Float32Array(columns * 2);
      const per = pairs / columns;
      for (let c = 0; c < columns; c++) {
        let mn = 0, mx = 0;
        const a = Math.floor(c * per), b = Math.min(pairs, Math.max(a + 1, Math.floor((c + 1) * per)));
        for (let i = a; i < b; i++) {
          mn = Math.min(mn, state.peaks[i * 2]);
          mx = Math.max(mx, state.peaks[i * 2 + 1]);
        }
        tiles[c * 2] = mn; tiles[c * 2 + 1] = mx;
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
    setFrequencyFocus(next = {}) {
      if ('enabled' in next) setLocalAndSend('detect.focusEnabled', next.enabled ? 1 : 0);
      if ('hz' in next) setLocalAndSend('detect.focusHz', Math.max(30, Math.min(240, next.hz)));
      if ('width' in next) setLocalAndSend('detect.focusWidth', Math.max(12, Math.min(48, next.width)));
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
    requestUserSamples(layer = 0) {
      emit('ds_pickSamples', { layer: Math.max(0, Math.min(3, layer)) });
      return { status: 'ok' };
    },
    assignSampleToLayer(id, layer) {
      const sample = state.userLibrary.find((s) => s.id === id);
      if (!sample || layer < 0 || layer > 3) return err('Sample or layer not found.');
      state.layerSamples[layer] = sample;
      if (sample.samples) {
        emit('ds_loadSample', {
          layer, name: sample.name, sampleRate: sample.sampleRate,
          samples: Array.from(sample.samples)
        });
      } else {
        emit('ds_assignSample', { id, layer });
      }
      state.revision++;
      onChange?.();
      return { status: 'ok', name: sample.name, layer };
    },
    pickSampleFolder() {
      emit('ds_pickFolder', {});
      return { status: 'ok' };
    },
    openSettings() {
      emit('ds_openSettings', {});
      return { status: 'ok' };
    },
    useFolderFile(path, layer) {
      emit('ds_useFile', { path, layer: Math.max(0, Math.min(3, layer)) });
      return { status: 'ok' };
    },
    auditionPath(path) {
      emit('ds_auditionPath', { path });
      return { status: 'ok' };
    },
    auditionById(id) {
      const sample = state.userLibrary.find((s) => s.id === id);
      if (sample?.samples) return { status: 'local', sample };
      emit('ds_audition', { id });
      return { status: 'ok' };
    },
    auditionLayer(layer) {
      const entry = state.layerSamples[layer];
      if (!entry) return err('No user sample on this layer.');
      return this.auditionById(entry.id);
    },
    clearLayerSample(layer) {
      if (layer < 0 || layer > 3) return err('Layer not found.');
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
