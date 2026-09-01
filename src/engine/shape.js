// SHAPE processing — spec §9. Offline, deterministic processors applied to
// the original and/or replacement bus in the normative order:
// Transient → Tone → Saturation → Filter → Output trim.
// (Tune, per-event Envelope and Stereo are V1.1 in this reference: the
// source path is mono and pitch/formant work needs the native engine.)

function onePoleLP(x, sampleRate, cutoffHz) {
  const out = new Float32Array(x.length);
  const g = Math.exp(-2 * Math.PI * cutoffHz / sampleRate);
  let y = 0;
  for (let i = 0; i < x.length; i++) { y = g * y + (1 - g) * x[i]; out[i] = y; }
  return out;
}

export const SHAPE_DEFAULTS = {
  target: 'replacement',                    // 'original' | 'replacement' | 'both'
  transient: { attack: 0, sustain: 0 },     // -100..100
  tone: { tilt: 0, body: 0, air: 0 },       // -100..100 / 0..100 / 0..100
  saturation: { drive: 0, mix: 100 },       // 0..100 / 0..100
  filter: { hp: 20, lp: 20000 },            // Hz
  output: { original: 0, replacement: 0 }   // dB trims
};

// Transient designer: fast/slow envelope difference drives attack/sustain gain.
export function transientShape(x, sampleRate, { attack = 0, sustain = 0 } = {}) {
  if (attack === 0 && sustain === 0) return x;
  const a = attack / 100, s = sustain / 100;
  const gf = Math.exp(-1 / (sampleRate * 0.001));
  const gfr = Math.exp(-1 / (sampleRate * 0.02));
  const gs = Math.exp(-1 / (sampleRate * 0.02));
  const gsr = Math.exp(-1 / (sampleRate * 0.12));
  const out = new Float32Array(x.length);
  let fast = 0, slow = 0;
  for (let i = 0; i < x.length; i++) {
    const ab = Math.abs(x[i]);
    fast = ab > fast ? gf * fast + (1 - gf) * ab : gfr * fast + (1 - gfr) * ab;
    slow = ab > slow ? gs * slow + (1 - gs) * ab : gsr * slow + (1 - gsr) * ab;
    const denom = Math.max(1e-6, fast + slow);
    const attackness = Math.max(0, (fast - slow) / denom);   // 0..1 at onsets
    const sustainness = Math.max(0, (slow - fast) / denom);  // 0..1 in tails
    out[i] = x[i] * (1 + 2 * a * attackness + 2 * s * sustainness);
  }
  return out;
}

// Tone: tilt around 1 kHz plus Body (band add) and Air (high shelf add).
export function toneShape(x, sampleRate, { tilt = 0, body = 0, air = 0, bodyHz = 200 } = {}) {
  if (tilt === 0 && body === 0 && air === 0) return x;
  const t = tilt / 100, b = body / 100, ar = air / 100;
  const lp1k = onePoleLP(x, sampleRate, 1000);
  const lpBodyHi = onePoleLP(x, sampleRate, bodyHz * 1.6);
  const lpBodyLo = onePoleLP(x, sampleRate, bodyHz * 0.6);
  const lp8k = onePoleLP(x, sampleRate, 8000);
  const out = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) {
    const low = lp1k[i], high = x[i] - lp1k[i];
    const bandBody = lpBodyHi[i] - lpBodyLo[i];
    const airBand = x[i] - lp8k[i];
    out[i] = low * (1 - 0.7 * t) + high * (1 + 0.7 * t) + bandBody * b + airBand * ar;
  }
  return out;
}

// Saturation: normalized tanh waveshaper with dry/wet mix, gain compensated.
export function saturate(x, { drive = 0, mix = 100 } = {}) {
  if (drive <= 0 || mix <= 0) return x;
  const d = 1 + (drive / 100) * 6;
  const norm = Math.tanh(d);
  const w = mix / 100;
  const out = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) {
    const wet = Math.tanh(x[i] * d) / norm;
    out[i] = x[i] * (1 - w) + wet * w;
  }
  return out;
}

// Filter: 2-pole (cascaded one-pole) HP/LP; neutral at the range extremes.
export function filterShape(x, sampleRate, { hp = 20, lp = 20000 } = {}) {
  let y = x;
  if (hp > 25) {
    const l1 = onePoleLP(y, sampleRate, hp);
    const s1 = new Float32Array(y.length);
    for (let i = 0; i < y.length; i++) s1[i] = y[i] - l1[i];
    const l2 = onePoleLP(s1, sampleRate, hp);
    const s2 = new Float32Array(y.length);
    for (let i = 0; i < y.length; i++) s2[i] = s1[i] - l2[i];
    y = s2;
  }
  if (lp < 19000) {
    y = onePoleLP(onePoleLP(y, sampleRate, lp), sampleRate, lp);
  }
  return y;
}

const dbToGain = (db) => Math.pow(10, db / 20);

/** Apply the full shape chain to one bus. Returns a new array when any
 *  module is active, the input array untouched otherwise. */
export function applyShapeChain(x, sampleRate, shape) {
  let y = x;
  y = transientShape(y, sampleRate, shape.transient);
  y = toneShape(y, sampleRate, shape.tone);
  y = saturate(y, shape.saturation);
  y = filterShape(y, sampleRate, shape.filter);
  return y;
}

export function shapeBuses(original, replacement, sampleRate, shape = SHAPE_DEFAULTS) {
  const doOrig = shape.target === 'original' || shape.target === 'both';
  const doRep = shape.target === 'replacement' || shape.target === 'both';
  let o = doOrig ? applyShapeChain(original, sampleRate, shape) : original;
  let r = doRep ? applyShapeChain(replacement, sampleRate, shape) : replacement;
  const og = dbToGain(shape.output.original ?? 0);
  const rg = dbToGain(shape.output.replacement ?? 0);
  if (og !== 1) { const t = new Float32Array(o.length); for (let i = 0; i < o.length; i++) t[i] = o[i] * og; o = t; }
  if (rg !== 1) { const t = new Float32Array(r.length); for (let i = 0; i < r.length; i++) t[i] = r[i] * rg; r = t; }
  return { original: o, replacement: r };
}
