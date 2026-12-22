// Replacement sample engine — spec §6 and §7.3. Deterministic synthesized
// factory content (no licensed samples exist in this repository), velocity
// response mapping, round-robin selection with no immediate repeats, dynamics
// mapping and an offline blend renderer used for audition, alignment and
// audio export. Same input + state → sample-identical output.

// Deterministic PRNG (mulberry32) — fixed seed restores repeatability.
export function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// --- Synthesized factory voices -------------------------------------------
// Each layer role gets 4 round-robin variants generated deterministically.

// Preset table mirrors Source/Engine/SampleVoices.h's kLayerPresets exactly —
// same 4 kinds of synthesis formula, same per-preset carrier/decay constants,
// so the JS reference engine and the native voice engine produce voices with
// the same character (not sample-identical PRNG streams, since this uses the
// JS mulberry32 stream directly rather than porting the C++ seed byte-for-
// byte, but the same shape/duration/decay per layer).
const LAYER_PRESETS = {
  body:  { kind: 'tonalDrop', freq: 190, freqModExp: 60, envExp: 18, dur: 0.28 },
  crack: { kind: 'noiseBurst', envExp: 60, dur: 0.12 },
  room:  { kind: 'noiseDecay', envExp: 7, dur: 0.50 },
  sub:   { kind: 'tonalSub', freq: 55, freqModExp: 30, envExp: 9, dur: 0.35 },
  tom1:  { kind: 'tonalDrop', freq: 140, freqModExp: 55, envExp: 15, dur: 0.30 },
  tom2:  { kind: 'tonalDrop', freq: 100, freqModExp: 50, envExp: 11, dur: 0.34 },
  oh:    { kind: 'noiseDecay', envExp: 4, dur: 0.70 },
  amb:   { kind: 'noiseDecay', envExp: 2.5, dur: 0.95 }
};

function synthVoice(role, variant, sampleRate) {
  const rng = makeRng(0xd5 + variant * 977 + role.length * 131);
  const p = LAYER_PRESETS[role] ?? LAYER_PRESETS.body;
  const n = Math.floor(sampleRate * p.dur);
  const out = new Float32Array(n);
  const detune = 1 + (variant - 1.5) * 0.015;
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    let v = 0;
    if (p.kind === 'tonalDrop') {
      const f = p.freq * detune * (1 + 0.6 * Math.exp(-t * p.freqModExp));
      v = Math.sin(2 * Math.PI * f * t) * Math.exp(-t * p.envExp)
        + (rng() * 2 - 1) * Math.exp(-t * 45) * 0.5;
    } else if (p.kind === 'noiseBurst') {
      v = (rng() * 2 - 1) * Math.exp(-t * p.envExp);
    } else if (p.kind === 'noiseDecay') {
      v = (rng() * 2 - 1) * Math.exp(-t * p.envExp) * 0.6;
    } else if (p.kind === 'tonalSub') {
      const f = p.freq * detune * (1 + 0.4 * Math.exp(-t * p.freqModExp));
      v = Math.sin(2 * Math.PI * f * t) * Math.exp(-t * p.envExp);
    }
    // 1 ms attack de-click ramp.
    const atk = Math.min(1, i / (sampleRate * 0.001));
    out[i] = v * atk * 0.9;
  }
  return out;
}

// Per-layer defaults for the new shaping parameters — mirrors
// VoiceEngine::LayerParams defaults in SampleVoices.h exactly.
const layerDefaults = () => ({ tune: 0, phase: false, attack: 0, sustain: 1500, release: 450, dynamics: 1, velocity: 0 });

export const DEFAULT_LAYERS = [
  { id: 'layer1', name: 'BODY', role: 'body', sample: 'Maple Center', color: '#3d9bff', gain: -1.2, ...layerDefaults() },
  { id: 'layer2', name: 'CRACK', role: 'crack', sample: 'Birch Rim', color: '#3fe0cf', gain: -3.4, ...layerDefaults() },
  { id: 'layer3', name: 'ROOM', role: 'room', sample: 'Studio B', color: '#a78bfa', gain: -5.1, ...layerDefaults() },
  { id: 'layer4', name: 'SUB', role: 'sub', sample: 'Low Bloom', color: '#f0b45a', gain: -7.0, ...layerDefaults() },
  { id: 'layer5', name: 'TOM1', role: 'tom1', sample: 'Tom Hit', color: '#ff8a65', gain: -3.0, ...layerDefaults() },
  { id: 'layer6', name: 'TOM2', role: 'tom2', sample: 'Floor Tom', color: '#4fd1c5', gain: -3.0, ...layerDefaults() },
  { id: 'layer7', name: 'OH', role: 'oh', sample: 'Overhead', color: '#c084fc', gain: -6.0, ...layerDefaults() },
  { id: 'layer8', name: 'AMB', role: 'amb', sample: 'Ambience', color: '#facc15', gain: -9.0, ...layerDefaults() }
];

const voiceCache = new Map();
export function getVoice(role, variant, sampleRate) {
  const key = `${role}:${variant}:${sampleRate}`;
  if (!voiceCache.has(key)) voiceCache.set(key, synthVoice(role, variant, sampleRate));
  return voiceCache.get(key);
}

// Offline linear resampler for user-imported content (spec §6.2: never
// resample from disk on the audio thread — this runs at load time).
export function resampleLinear(x, fromRate, toRate) {
  if (fromRate === toRate) return x;
  const outLen = Math.max(1, Math.round(x.length * toRate / fromRate));
  const out = new Float32Array(outLen);
  const step = fromRate / toRate;
  for (let i = 0; i < outLen; i++) {
    const pos = i * step;
    const i0 = Math.floor(pos);
    const i1 = Math.min(x.length - 1, i0 + 1);
    const f = pos - i0;
    out[i] = x[i0] * (1 - f) + x[i1] * f;
  }
  return out;
}

// Trim leading silence to the onset and apply a short de-click fade so user
// samples trigger tight to the detected hit.
export function prepareUserSample(x, sampleRate, { maxSeconds = 2 } = {}) {
  let peak = 1e-9;
  for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]));
  const gate = peak * 0.05;
  let start = 0;
  for (let i = 0; i < x.length; i++) { if (Math.abs(x[i]) >= gate) { start = i; break; } }
  start = Math.max(0, start - Math.floor(sampleRate * 0.002));
  const len = Math.min(x.length - start, Math.floor(sampleRate * maxSeconds));
  const out = new Float32Array(len);
  const fade = Math.max(1, Math.floor(sampleRate * 0.001));
  const norm = peak > 0 ? 0.9 / peak : 1;
  for (let i = 0; i < len; i++) {
    let g = norm;
    if (i < fade) g *= i / fade;
    if (i > len - fade) g *= (len - i) / fade;
    out[i] = x[start + i] * g;
  }
  return out;
}

// --- Velocity mapping ------------------------------------------------------

// User-adjustable response curve: curve 0 = linear, >0 expands, <0 compresses.
export function velocityCurve(vNorm, curve = 0) {
  const v = Math.min(1, Math.max(0, vNorm));
  const k = Math.pow(2, curve);
  return Math.pow(v, k);
}

// Velocity zones with optional crossfade. Zones: [{lo, hi}] in 1..127.
export const DEFAULT_ZONES = [
  { lo: 1, hi: 42 }, { lo: 43, hi: 82 }, { lo: 83, hi: 127 }
];

export function selectZone(velocity, zones = DEFAULT_ZONES) {
  for (let i = 0; i < zones.length; i++) {
    if (velocity >= zones[i].lo && velocity <= zones[i].hi) return i;
  }
  return zones.length - 1;
}

// --- Dynamics mapping — spec §7.3 -----------------------------------------
// amount 1 preserves the source velocity contour; amount 0 produces the fixed
// pivot velocity; intermediate values compress/expand around the pivot.
export function mapDynamics(velocity, amount, pivot = 100) {
  const v = Math.min(127, Math.max(1, velocity));
  const out = pivot + (v - pivot) * Math.min(1, Math.max(0, amount));
  return Math.min(127, Math.max(1, Math.round(out)));
}

// --- Round robin -----------------------------------------------------------
// Deterministic per event stream, avoiding immediate repeats.
export function roundRobinSequence(count, variants, seed = 1) {
  const rng = makeRng(seed);
  const out = [];
  let prev = -1;
  for (let i = 0; i < count; i++) {
    let pick = Math.floor(rng() * variants);
    if (pick === prev) pick = (pick + 1) % variants;
    out.push(pick);
    prev = pick;
  }
  return out;
}

// --- Offline blend renderer ------------------------------------------------

const dbToGain = (db) => (db <= -60 ? 0 : Math.pow(10, db / 20));

// Three-stage amplitude envelope over a voice's own age in samples — mirrors
// envelopeGain() in Source/Engine/SampleVoices.h. attackSamples === 0 is a
// hard vertical onset.
function envelopeGain(ageSamples, attackSamples, sustainSamples, totalSamples) {
  if (ageSamples < attackSamples) return attackSamples > 0 ? ageSamples / attackSamples : 1;
  if (ageSamples < attackSamples + sustainSamples) return 1;
  const releaseSamples = Math.max(1, totalSamples - attackSamples - sustainSamples);
  const relPos = (ageSamples - attackSamples - sustainSamples) / releaseSamples;
  return Math.exp(-relPos * 5.2);
}

// Per-layer dynamics + velocity-curve shaping — mirrors layerVelocityShape()
// in Source/Engine/SampleVoices.h.
function layerVelocityShape(v01, dynAmt, velCurve) {
  const pivot = 0.5;
  let afterDyn = pivot + (v01 - pivot) * Math.min(1, Math.max(0, dynAmt));
  afterDyn = Math.min(1, Math.max(0.0001, afterDyn));
  const k = Math.pow(2, Math.min(1, Math.max(-1, velCurve)) * 2);
  return Math.pow(afterDyn, k);
}

// Linear resample by a fixed playback rate (pitch/tune) — mirrors the
// fractional-position voice read in VoiceEngine::render().
function resampleByRate(buf, rate) {
  if (rate === 1) return buf;
  const outLen = Math.max(1, Math.floor((buf.length - 1) / rate));
  const out = new Float32Array(outLen);
  let pos = 0;
  for (let i = 0; i < outLen; i++) {
    const i0 = Math.floor(pos);
    const i1 = Math.min(buf.length - 1, i0 + 1);
    const frac = pos - i0;
    out[i] = buf[i0] * (1 - frac) + buf[i1] * frac;
    pos += rate;
  }
  return out;
}

/**
 * Render the replacement bus for a set of accepted events.
 * @param {Array} events accepted events ({samplePosition, manualOffset, velocity})
 * @param {Array} layers layer configs {role, gain, enabled, mute, solo}
 * @param {number} length output samples
 * @param {number} sampleRate
 * @param {object} opts {dynamics, pivot, alignOffsetSamples, polarity, seed, velCurve}
 */
export function renderReplacement(events, layers, length, sampleRate, opts = {}) {
  const out = new Float32Array(length);
  const dynamics = opts.dynamics ?? 1;
  const seed = opts.seed ?? 1;
  const alignOffset = Math.round(opts.alignOffsetSamples ?? 0);
  const pol = opts.polarity ? -1 : 1;
  const anySolo = layers.some((l) => l.solo);
  const rrByLayer = layers.map((l, li) =>
    roundRobinSequence(events.length, 4, seed + li * 7919));

  layers.forEach((layer, li) => {
    if (layer.enabled === false || layer.mute) return;
    if (anySolo && !layer.solo) return;
    const layerGain = dbToGain(layer.gain ?? 0);
    const rate = Math.pow(2, (layer.tune ?? 0) / 12);
    const layerPol = layer.phase ? -1 : 1;
    const attackSamples = ((layer.attack ?? 0) / 1000) * sampleRate;
    const sustainSamples = ((layer.sustain ?? 1500) / 1000) * sampleRate;
    const releaseSamples = ((layer.release ?? 450) / 1000) * sampleRate;
    const totalSamples = attackSamples + sustainSamples + releaseSamples;
    events.forEach((ev, ei) => {
      const mapped = mapDynamics(ev.velocity, dynamics);
      const globalAmp = velocityCurve(mapped / 127, opts.velCurve ?? 0);
      const layerAmp = layerVelocityShape(mapped / 127, layer.dynamics ?? 1, layer.velocity ?? 0);
      const amp = globalAmp * layerAmp;
      // User-loaded sample overrides the synthesized factory voice.
      const rawVoice = layer.buffer || getVoice(layer.role, rrByLayer[li][ei], sampleRate);
      const voice = resampleByRate(rawVoice, rate);
      const start = ev.samplePosition + Math.round(ev.manualOffset || 0) + alignOffset;
      for (let i = 0; i < voice.length; i++) {
        const oi = start + i;
        if (oi < 0 || oi >= length) continue;
        const env = envelopeGain(i, attackSamples, sustainSamples, totalSamples);
        out[oi] += voice[i] * amp * layerGain * pol * layerPol * env * 0.5;
      }
    });
  });
  return out;
}

/** Blend original and replacement per mix.replace (equal-gain crossfade). */
export function renderBlend(original, replacement, replace, outputGainDb = 0) {
  const n = Math.min(original.length, replacement.length);
  const out = new Float32Array(n);
  const g = dbToGain(outputGainDb);
  const wetG = Math.min(1, Math.max(0, replace));
  const dryG = 1 - wetG;
  for (let i = 0; i < n; i++) {
    let v = (original[i] * dryG + replacement[i] * wetG) * g;
    // Output safety soft clip.
    if (v > 1) v = 1 - 1 / (1 + v); else if (v < -1) v = -1 + 1 / (1 - v);
    out[i] = v;
  }
  return out;
}
