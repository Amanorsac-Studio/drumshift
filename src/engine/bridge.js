// EngineBridge — spec §0.4. Production adapter from the UI-engine contracts
// to the engine. The UI consumes immutable snapshots (IEngineView) and sends
// non-blocking commands (IEngineCommands); it never reads mutable engine
// objects directly. Pure data — usable in the browser and under node --test.

import { detect } from './detector.js';
import { learnSource } from './learn.js';
import { phaseLock, transientAlign } from './alignment.js';
import {
  DEFAULT_LAYERS, getVoice, renderReplacement, renderBlend,
  resampleLinear, prepareUserSample
} from './sampler.js';
import { shapeBuses } from './shape.js';
import { reconcile, effectivePosition, createEvent, acceptedEvents } from './events.js';
import { cleanupEvents, buildMidiFile, noteForEvent, defaultExportName } from './midi.js';
import { encodeWav16 } from './wav.js';
import { createDefaultState, serialize, deserialize, UndoStack, SCHEMA_VERSION } from './state.js';
import { clampParam, getParam, paramText } from './params.js';

export const SNAPSHOT_VERSION = 1;

export class EngineBridge {
  constructor() {
    this.state = createDefaultState();
    this.audio = null;           // {samples: Float32Array, sampleRate, name, bpm}
    this.lanes = { confidence: null, threshold: null, hop: 64 };
    this.alignment = { offsetSamples: 0, offsetMs: 0, polarity: false, score: 0, mode: 'Phase' };
    this.undoStack = new UndoStack();
    this.warnings = [];
    this.revision = 0;           // snapshot revision
    this.listeners = new Set();
    this.layers = DEFAULT_LAYERS.map((l) => ({ ...l, enabled: true, solo: false, mute: false, buffer: null }));
    this.userLibrary = []; // {id, name, samples, sampleRate, frequency}
  }

  // --- internal ------------------------------------------------------------

  _emit() { this.revision++; for (const fn of this.listeners) fn(); }
  subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  _checkpoint(label) { this.undoStack.push(label, serialize(this.state)); }
  _warn(msg) {
    this.warnings = [...this.warnings.filter((w) => w !== msg), msg].slice(-4);
  }

  // The offline reference detector (detector.js) predates the realtime one
  // and takes a 0..1 decision boundary instead of a dB gate. Map the public
  // controls onto it so the preview behaves in the same direction as the
  // plugin: a lower threshold in dB means a more permissive boundary.
  _detectSettings() {
    const p = this.state.parameters;
    return {
      profile: this.state.detector.profile,
      sensitivity: Math.min(1, Math.max(0, -p['detect.thresholdDb'] / 60)),
      bleedReject: p['detect.bleedReject'],
      ghostNotes: p['detect.sensitivity'],
      mode: p['detect.mode']
    };
  }

  _runDetection({ preserveEdits = true } = {}) {
    if (!this.audio) return;
    const rev = this.state.detector.detectorRevision + 1;
    const res = detect(this.audio.samples, this.audio.sampleRate, this._detectSettings(), rev);
    this.state.detector.detectorRevision = rev;
    this.state.events = preserveEdits
      ? reconcile(this.state.events, res.events)
      : res.events;
    this.lanes = { confidence: res.confidenceLane, threshold: res.thresholdLane, hop: res.hopSamples };
    if (res.clippedSamples > 0) this._warn(`Clipped input: ${res.clippedSamples} samples`);
    this._updateAlignment();
  }

  _updateAlignment() {
    if (!this.audio) return;
    const sel = acceptedEvents(this.state.events).find((e) => e.classification === 'primary')
      || acceptedEvents(this.state.events)[0];
    const mode = this.state.parameters['align.mode'];
    this.alignment.mode = mode;
    if (!sel) { this.alignment = { ...this.alignment, score: 0 }; return; }
    const sr = this.audio.sampleRate;
    const body = this.layers[0]?.buffer || getVoice('body', 0, sr);
    if (mode === 'Manual') {
      this.alignment.offsetMs = this.state.parameters['align.offset'];
      this.alignment.offsetSamples = Math.round(this.alignment.offsetMs * sr / 1000);
      this.alignment.polarity = this.state.parameters['align.polarity'];
      this.alignment.score = 0;
      return;
    }
    const fn = mode === 'Transient' ? transientAlign : phaseLock;
    const r = fn(this.audio.samples, body, sr, { onsetIndex: sel.samplePosition });
    this.alignment = { ...r, mode };
  }

  // --- IEngineView: immutable snapshot -------------------------------------

  _inBand(ev) {
    const f = this.state.focus;
    if (!f.enabled) return true;
    if (ev.frequency == null) return true; // manual hits are never filtered
    return Math.abs(ev.frequency - f.hz) <= f.width / 2;
  }

  _inRange(ev) {
    const p = this.state.parameters;
    const lo = p['detect.lowCut'], hi = p['detect.highCut'];
    if (lo <= 21 && hi >= 19999) return true;   // fully open = bypass
    if (ev.frequency == null) return true;
    return ev.frequency >= lo && ev.frequency <= hi;
  }

  getSnapshot() {
    const events = this.state.events.map((e) => ({
      ...e, position: effectivePosition(e), inBand: this._inBand(e) && this._inRange(e)
    }));
    return Object.freeze({
      snapshotVersion: SNAPSHOT_VERSION,
      revision: this.revision,
      schemaVersion: SCHEMA_VERSION,
      hasAudio: !!this.audio,
      audio: this.audio ? {
        name: this.audio.name,
        sampleRate: this.audio.sampleRate,
        length: this.audio.samples.length,
        durationSec: this.audio.samples.length / this.audio.sampleRate,
        bpm: this.audio.bpm ?? 120
      } : null,
      parameters: { ...this.state.parameters },
      profile: this.state.detector.profile,
      detectorRevision: this.state.detector.detectorRevision,
      events,
      lanes: this.lanes,
      alignment: { ...this.alignment },
      shape: JSON.parse(JSON.stringify(this.state.shape)),
      focus: { ...this.state.focus },
      range: { lo: this.state.parameters['detect.lowCut'], hi: this.state.parameters['detect.highCut'] },
      layers: this.layers.map((l) => ({ ...l, buffer: undefined, hasUserSample: !!l.buffer })),
      userLibrary: this.userLibrary.map((s) => ({
        id: s.id, name: s.name, frequency: s.frequency,
        durationSec: s.samples.length / s.sampleRate
      })),
      warnings: [...this.warnings],
      canUndo: this.undoStack.canUndo,
      canRedo: this.undoStack.canRedo,
      presets: this.listPresets()
    });
  }

  // Min/max peak tiles for the visible range — WaveformProvider contract.
  getWaveformTiles(columns, start = 0, end = null) {
    if (!this.audio) return null;
    const s = this.audio.samples;
    const from = Math.max(0, Math.floor(start));
    const to = Math.min(s.length, Math.ceil(end ?? s.length));
    const per = Math.max(1, (to - from) / columns);
    const tiles = new Float32Array(columns * 2);
    for (let c = 0; c < columns; c++) {
      let mn = 0, mx = 0;
      const a = Math.floor(from + c * per), b = Math.min(to, Math.floor(from + (c + 1) * per));
      for (let i = a; i < b; i++) { const v = s[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
      tiles[c * 2] = mn; tiles[c * 2 + 1] = mx;
    }
    return tiles;
  }

  // --- IEngineCommands ------------------------------------------------------

  loadAudio(samples, sampleRate, name = 'Imported audio', bpm = 120) {
    this._checkpoint('Load audio');
    this.audio = { samples, sampleRate, name, bpm };
    // Re-prepare assigned user samples at the new session rate.
    for (const layer of this.layers) {
      if (layer.sampleId) {
        const smp = this.getUserSample(layer.sampleId);
        if (smp) layer.buffer = resampleLinear(smp.samples, smp.sampleRate, sampleRate);
      }
    }
    this.state.events = [];
    this._runDetection({ preserveEdits: false });
    this._emit();
    return { status: 'ok', events: this.state.events.length };
  }

  setParameter(id, value, { checkpoint = false } = {}) {
    const clamped = clampParam(id, value);
    if (checkpoint) this._checkpoint(`Set ${getParam(id).name}`);
    this.state.parameters[id] = clamped;
    if (id.startsWith('detect.')) this._runDetection();
    if (id.startsWith('align.')) this._updateAlignment();
    if (id.startsWith('layer')) {
      const m = id.match(/^layer(\d)\.(enabled|solo|mute|gain|tune|phase|attack|sustain|release|dynamics|velocity)$/);
      if (m) {
        const layer = this.layers[+m[1] - 1];
        if (layer) layer[m[2]] = clamped;
      }
    }
    this._emit();
    return { status: 'ok', value: clamped, text: paramText(id, clamped) };
  }

  setProfile(profile) {
    this._checkpoint('Change profile');
    this.state.detector.profile = profile;
    this._runDetection();
    this._emit();
    return { status: 'ok' };
  }

  learn() {
    if (!this.audio) return { status: 'error', reason: 'no-audio', message: 'Play audio, then select Learn Source.' };
    const r = learnSource(this.audio.samples, this.audio.sampleRate, { profile: this.state.detector.profile });
    if (!r.ok) return { status: 'error', reason: r.reason, message: r.message };
    this._checkpoint('Learn Source'); // one undoable action
    this.state.parameters['detect.thresholdDb'] = clampParam('detect.thresholdDb', -60 * r.proposal.sensitivity);
    this.state.parameters['detect.bleedReject'] = r.proposal.bleedReject;
    this.state.parameters['detect.sensitivity'] = r.proposal.ghostNotes;
    this.state.detector.fingerprint = r.fingerprint;
    this._runDetection();
    this._emit();
    return { status: 'ok', confidence: r.confidence, candidateCount: r.candidateCount };
  }

  _editEvent(id, label, fn) {
    const ev = this.state.events.find((e) => e.eventId === id);
    if (!ev) return { status: 'error', reason: 'unknown-event' };
    this._checkpoint(label);
    fn(ev);
    ev.manualEdit = true;
    this._emit();
    return { status: 'ok', eventId: id };
  }

  acceptHit(id) {
    return this._editEvent(id, 'Accept hit', (e) => {
      e.decision = e.classification === 'bleed' ? 'forced' : 'accepted';
      if (e.classification === 'bleed') e.classification = 'primary';
    });
  }
  rejectHit(id) { return this._editEvent(id, 'Reject hit', (e) => { e.decision = 'rejected'; }); }
  markGhost(id) {
    return this._editEvent(id, 'Mark ghost', (e) => { e.classification = 'ghost'; e.decision = 'accepted'; });
  }
  setArticulation(id, articulation) {
    return this._editEvent(id, 'Set articulation', (e) => { e.articulation = articulation; });
  }
  setVelocity(id, velocity) {
    return this._editEvent(id, 'Set velocity', (e) => {
      e.velocity = Math.min(127, Math.max(1, Math.round(velocity)));
      e.velocityNorm = e.velocity / 127;
    });
  }
  moveHit(id, deltaSamples) {
    return this._editEvent(id, 'Move hit', (e) => { e.manualOffset += deltaSamples; });
  }
  addManualHit(samplePosition, velocity = 100) {
    if (!this.audio) return { status: 'error', reason: 'no-audio' };
    this._checkpoint('Add hit');
    const ev = createEvent({
      samplePosition, classification: 'manual', decision: 'accepted',
      confidence: 1, velocity, detectorRevision: this.state.detector.detectorRevision
    });
    ev.manualEdit = true;
    this.state.events.push(ev);
    this.state.events.sort((a, b) => a.samplePosition - b.samplePosition);
    this._emit();
    return { status: 'ok', eventId: ev.eventId };
  }
  removeHit(id) {
    const i = this.state.events.findIndex((e) => e.eventId === id);
    if (i < 0) return { status: 'error', reason: 'unknown-event' };
    this._checkpoint('Remove hit');
    this.state.events.splice(i, 1);
    this._emit();
    return { status: 'ok' };
  }
  resetToDetector() {
    this._checkpoint('Reset to detector');
    this._runDetection({ preserveEdits: false });
    this._emit();
    return { status: 'ok' };
  }
  reanalyze() {
    if (!this.audio) return { status: 'error', reason: 'no-audio' };
    this._checkpoint('Reanalyze');
    this._runDetection({ preserveEdits: true });
    this._emit();
    return { status: 'ok', events: this.state.events.length };
  }

  undo() {
    const entry = this.undoStack.undo(serialize(this.state));
    if (!entry) return { status: 'error', reason: 'nothing-to-undo' };
    const r = deserialize(entry.snapshot);
    if (!r.ok) return { status: 'error', reason: r.reason };
    this.state = r.state;
    this._emit();
    return { status: 'ok', label: entry.label };
  }
  redo() {
    const entry = this.undoStack.redo(serialize(this.state));
    if (!entry) return { status: 'error', reason: 'nothing-to-redo' };
    const r = deserialize(entry.snapshot);
    if (!r.ok) return { status: 'error', reason: r.reason };
    this.state = r.state;
    this._emit();
    return { status: 'ok', label: entry.label };
  }

  // --- Render / export backend ---------------------------------------------

  _renderEvents() {
    // Frequency focus gates playback and export the same way (spec: every
    // trigger decision is visible/editable; out-of-band hits do not sound).
    return acceptedEvents(this.state.events).filter((e) => this._inBand(e) && this._inRange(e));
  }

  renderReplacementBus() {
    if (!this.audio) return null;
    return renderReplacement(
      this._renderEvents(), this.layers,
      this.audio.samples.length, this.audio.sampleRate,
      {
        dynamics: this.state.parameters['dynamics.amount'],
        alignOffsetSamples: this.alignment.mode === 'Manual'
          ? Math.round(this.state.parameters['align.offset'] * this.audio.sampleRate / 1000)
          : this.alignment.offsetSamples,
        polarity: this.alignment.mode === 'Manual'
          ? this.state.parameters['align.polarity']
          : this.alignment.polarity,
        seed: 1
      }
    );
  }

  renderMix(mode = 'blend') {
    if (!this.audio) return null;
    const shaped = shapeBuses(
      this.audio.samples, this.renderReplacementBus(),
      this.audio.sampleRate, this.state.shape
    );
    const replace = mode === 'original' ? 0 : mode === 'replacement' ? 1
      : this.state.parameters['mix.replace'];
    if (mode === 'difference') {
      const out = new Float32Array(this.audio.samples.length);
      for (let i = 0; i < out.length; i++) out[i] = shaped.original[i] - shaped.replacement[i];
      return out;
    }
    return renderBlend(shaped.original, shaped.replacement, replace, this.state.parameters['output.gain']);
  }

  // --- SHAPE, frequency focus and user content ------------------------------

  setShape(path, value, { checkpoint = false } = {}) {
    const [mod, key] = path.split('.');
    if (checkpoint) this._checkpoint('Shape edit');
    if (mod === 'target') this.state.shape.target = value;
    else if (this.state.shape[mod] && key in this.state.shape[mod]) {
      this.state.shape[mod][key] = Number(value);
    } else {
      return { status: 'error', reason: 'unknown-shape-path' };
    }
    this._emit();
    return { status: 'ok' };
  }

  setFrequencyFocus({ enabled, hz, width }) {
    const f = this.state.focus;
    if (enabled != null) f.enabled = !!enabled;
    if (hz != null) f.hz = Math.min(2000, Math.max(20, Math.round(hz)));
    if (width != null) f.width = Math.min(400, Math.max(4, Math.round(width)));
    this._emit();
    return { status: 'ok', focus: { ...f } };
  }

  // Detection range (low cut / high cut in Hz). Keeps a third of an octave
  // open so the two cuts can never cross.
  setDetectRange({ lo, hi }) {
    const p = this.state.parameters;
    let l = lo != null ? clampParam('detect.lowCut', lo) : p['detect.lowCut'];
    let h = hi != null ? clampParam('detect.highCut', hi) : p['detect.highCut'];
    if (h < l * 1.26) { if (lo != null && hi == null) l = h / 1.26; else h = l * 1.26; }
    p['detect.lowCut'] = clampParam('detect.lowCut', l);
    p['detect.highCut'] = clampParam('detect.highCut', h);
    this._emit();
    return { status: 'ok', range: { lo: p['detect.lowCut'], hi: p['detect.highCut'] } };
  }

  addUserSample(name, samples, sampleRate) {
    const targetRate = this.audio ? this.audio.sampleRate : sampleRate;
    const prepared = prepareUserSample(resampleLinear(samples, sampleRate, targetRate), targetRate);
    // Rough fundamental for browser display, reusing detector heuristics.
    const probe = detect(prepared, targetRate, { profile: 'Custom', sensitivity: 0.9, ghostNotes: 1 }, 0);
    const frequency = probe.events[0]?.frequency ?? null;
    const id = `smp-${this.userLibrary.length + 1}-${name.replace(/\W+/g, '').slice(0, 16)}`;
    this.userLibrary.push({ id, name, samples: prepared, sampleRate: targetRate, frequency });
    this._emit();
    return { status: 'ok', id, frequency };
  }

  getUserSample(id) {
    return this.userLibrary.find((s) => s.id === id) || null;
  }

  assignSampleToLayer(sampleId, layerIndex) {
    const smp = this.getUserSample(sampleId);
    const layer = this.layers[layerIndex];
    if (!smp || !layer) return { status: 'error', reason: 'unknown-sample-or-layer' };
    this._checkpoint('Assign sample');
    const targetRate = this.audio ? this.audio.sampleRate : smp.sampleRate;
    layer.buffer = resampleLinear(smp.samples, smp.sampleRate, targetRate);
    layer.sample = smp.name;
    layer.sampleId = sampleId;
    this._updateAlignment();
    this._emit();
    return { status: 'ok', layer: layerIndex, name: smp.name };
  }

  clearLayerSample(layerIndex) {
    const layer = this.layers[layerIndex];
    if (!layer) return { status: 'error', reason: 'unknown-layer' };
    this._checkpoint('Clear layer sample');
    layer.buffer = null;
    layer.sampleId = null;
    layer.sample = DEFAULT_LAYERS[layerIndex]?.sample ?? layer.sample;
    this._updateAlignment();
    this._emit();
    return { status: 'ok' };
  }

  // Cleaned event list for the EXPORT preview lane (positions in samples).
  getExportPreview(opts = {}) {
    if (!this.audio) return { events: [], eventCount: 0 };
    const cleaned = cleanupEvents(this._renderEvents(), {
      sampleRate: this.audio.sampleRate, ...opts
    });
    return {
      events: cleaned.map((e) => ({
        position: e.exportPosition ?? e.samplePosition,
        velocity: e.velocity,
        classification: e.classification,
        note: noteForEvent(e, this.state.detector.profile)
      })),
      eventCount: cleaned.length
    };
  }

  exportMidi(opts = {}) {
    if (!this.audio) return { status: 'error', reason: 'no-audio' };
    const cleaned = cleanupEvents(this._renderEvents(), {
      sampleRate: this.audio.sampleRate, ...opts
    });
    const bytes = buildMidiFile(cleaned, {
      sampleRate: this.audio.sampleRate,
      tempoBpm: this.audio.bpm ?? 120,
      profile: this.state.detector.profile,
      noteLengthMs: opts.noteLengthMs ?? 80
    });
    return {
      status: 'ok', bytes, eventCount: cleaned.length,
      note: cleaned.length ? noteForEvent(cleaned[0], this.state.detector.profile) : null,
      filename: opts.filename || defaultExportName({ profile: this.state.detector.profile })
    };
  }

  exportAudio(mode = 'blend') {
    if (!this.audio) return { status: 'error', reason: 'no-audio' };
    const mix = this.renderMix(mode);
    return {
      status: 'ok',
      bytes: encodeWav16(mix, this.audio.sampleRate),
      filename: defaultExportName({ profile: this.state.detector.profile }).replace(/\.mid$/, `_${mode}.wav`)
    };
  }

  // --- Session state --------------------------------------------------------

  saveState() { return serialize(this.state); }
  loadState(json) {
    const r = deserialize(json);
    if (!r.ok) return { status: 'error', reason: r.reason };
    this._checkpoint('Load preset');
    this.state = r.state;
    if (this.audio) this._runDetection();
    this._emit();
    return { status: 'ok' };
  }

  // --- Presets (offline fallback: named localStorage snapshots) ------------
  // The native/live bridge saves these as real files under
  // Documents/Amanorsac Studio/DRUMSHIFT/Presets/; this preview shell has no
  // filesystem access, so it keeps the same named-snapshot idea in
  // localStorage instead, under its own key so it never collides with the
  // regular session-restore state.

  _presetIndexKey() { return 'drumshift.presets.index'; }
  _presetKey(name) { return `drumshift.preset.${name}`; }

  listPresets() {
    try {
      const idx = JSON.parse(localStorage.getItem(this._presetIndexKey()) || '[]');
      return idx.map((name) => ({ name, path: name }));
    } catch { return []; }
  }

  savePreset(name) {
    const trimmed = String(name || '').trim();
    if (!trimmed) return { status: 'error', reason: 'empty-name' };
    try {
      localStorage.setItem(this._presetKey(trimmed), serialize(this.state));
      const idx = this.listPresets().map((p) => p.name).filter((n) => n !== trimmed);
      idx.push(trimmed);
      localStorage.setItem(this._presetIndexKey(), JSON.stringify(idx));
      this._emit();
      return { status: 'ok', name: trimmed };
    } catch {
      return { status: 'error', reason: 'storage-unavailable' };
    }
  }

  loadPreset(name) {
    try {
      const json = localStorage.getItem(this._presetKey(name));
      if (!json) return { status: 'error', reason: 'not-found' };
      return this.loadState(json);
    } catch {
      return { status: 'error', reason: 'storage-unavailable' };
    }
  }

  deletePreset(name) {
    try {
      localStorage.removeItem(this._presetKey(name));
      const idx = this.listPresets().map((p) => p.name).filter((n) => n !== name);
      localStorage.setItem(this._presetIndexKey(), JSON.stringify(idx));
      this._emit();
      return { status: 'ok' };
    } catch {
      return { status: 'error', reason: 'storage-unavailable' };
    }
  }
}
