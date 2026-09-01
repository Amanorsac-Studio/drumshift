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

function synthVoice(role, variant, sampleRate) {
  const rng = makeRng(0xd5 + variant * 977 + role.length * 131);
  const dur = { body: 0.28, crack: 0.12, room: 0.5, sub: 0.35 }[role] ?? 0.25;
  const n = Math.floor(sampleRate * dur);
  const out = new Float32Array(n);
  const detune = 1 + (variant - 1.5) * 0.015;
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    let v = 0;
    if (role === 'body') {
      const f = 190 * detune * (1 + 0.6 * Math.exp(-t * 60)); // pitch drop
      v = Math.sin(2 * Math.PI * f * t) * Math.exp(-t * 18)
        + (rng() * 2 - 1) * Math.exp(-t * 45) * 0.5;
    } else if (role === 'crack') {
      v = (rng() * 2 - 1) * Math.exp(-t * 60);
    } else if (role === 'room') {
      v = (rng() * 2 - 1) * Math.exp(-t * 7) * 0.6;
    } else if (role === 'sub') {
      const f = 55 * detune * (1 + 0.4 * Math.exp(-t * 30));
      v = Math.sin(2 * Math.PI * f * t) * Math.exp(-t * 9);
    }
    // 1 ms attack de-click ramp.
    const atk = Math.min(1, i / (sampleRate * 0.001));
    out[i] = v * atk * 0.9;
  }
  return out;
}

export const DEFAULT_LAYERS = [
  { id: 'layer1', name: 'BODY', role: 'body', sample: 'Maple Center', color: '#d9a94a', gain: -1.2 },
  { id: 'layer2', name: 'CRACK', role: 'crack', sample: 'Birch Rim', color: '#3ea6a0', gain: -3.4 },
  { id: 'layer3', name: 'ROOM', role: 'room', sample: 'Studio B', color: '#8b67b8', gain: -5.1 },
  { id: 'layer4', name: 'SUB', role: 'sub', sample: 'Low Bloom', color: '#c65a42', gain: -7.0 }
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
    events.forEach((ev, ei) => {
      const mapped = mapDynamics(ev.velocity, dynamics);
      const amp = velocityCurve(mapped / 127, opts.velCurve ?? 0);
      // User-loaded sample overrides the synthesized factory voice.
      const voice = layer.buffer || getVoice(layer.role, rrByLayer[li][ei], sampleRate);
      const start = ev.samplePosition + Math.round(ev.manualOffset || 0) + alignOffset;
      for (let i = 0; i < voice.length; i++) {
        const oi = start + i;
        if (oi < 0 || oi >= length) continue;
        out[oi] += voice[i] * amp * layerGain * pol * 0.5;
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
