// Detection and classification engine — spec §5. Hybrid DSP detector:
// DC removal → profile emphasis → parallel onset functions → adaptive floor →
// peak picking with hysteresis/min-spacing → feature extraction → profile
// scoring/confidence → ghost/primary classification → refractory handling.
// Deterministic: same input + settings produce identical events.

import { createEvent } from './events.js';

export const PROFILES = {
  Kick:       { minSpacingMs: 45, hpHz: 20,  lowBandHz: 120,  hfWeight: 0.25, lowWeight: 1.0 },
  Snare:      { minSpacingMs: 28, hpHz: 60,  lowBandHz: 400,  hfWeight: 1.0,  lowWeight: 0.5 },
  Tom:        { minSpacingMs: 40, hpHz: 40,  lowBandHz: 250,  hfWeight: 0.5,  lowWeight: 0.9 },
  'Floor Tom':{ minSpacingMs: 45, hpHz: 30,  lowBandHz: 180,  hfWeight: 0.4,  lowWeight: 1.0 },
  Percussion: { minSpacingMs: 22, hpHz: 100, lowBandHz: 600,  hfWeight: 1.0,  lowWeight: 0.4 },
  Custom:     { minSpacingMs: 30, hpHz: 40,  lowBandHz: 300,  hfWeight: 0.7,  lowWeight: 0.7 }
};

function onePoleHP(x, sampleRate, cutoffHz) {
  const out = new Float32Array(x.length);
  const rc = 1 / (2 * Math.PI * cutoffHz);
  const dt = 1 / sampleRate;
  const a = rc / (rc + dt);
  let yPrev = 0, xPrev = 0;
  for (let i = 0; i < x.length; i++) {
    const y = a * (yPrev + x[i] - xPrev);
    out[i] = y; yPrev = y; xPrev = x[i];
  }
  return out;
}

// Envelope follower with fast attack / slower release.
function envelope(x, sampleRate, attackMs = 0.5, releaseMs = 12) {
  const out = new Float32Array(x.length);
  const ga = Math.exp(-1 / (sampleRate * attackMs / 1000));
  const gr = Math.exp(-1 / (sampleRate * releaseMs / 1000));
  let e = 0;
  for (let i = 0; i < x.length; i++) {
    const a = Math.abs(x[i]);
    e = a > e ? ga * e + (1 - ga) * a : gr * e + (1 - gr) * a;
    out[i] = e;
  }
  return out;
}

// Downsampled onset function frame hop (deterministic).
const HOP = 64;

// Compute onset detection function: rectified envelope derivative combined
// with high-frequency content (first-difference energy) per hop frame.
function onsetFunction(x, sampleRate) {
  const env = envelope(x, sampleRate);
  const frames = Math.max(1, Math.floor(x.length / HOP));
  const odf = new Float32Array(frames);
  const hf = new Float32Array(frames);
  const en = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    const start = f * HOP;
    const end = Math.min(x.length, start + HOP);
    let hfe = 0, te = 0;
    for (let i = Math.max(1, start); i < end; i++) {
      const d = x[i] - x[i - 1];
      hfe += d * d;
      te += x[i] * x[i];
    }
    hf[f] = hfe; en[f] = te;
    const prev = env[Math.max(0, start - HOP)];
    const cur = env[Math.min(env.length - 1, start)];
    odf[f] = Math.max(0, cur - prev);
  }
  return { odf, hf, en, env };
}

// Adaptive floor: running mean + deviation with slow statistics (spec 5.1.4).
function adaptiveFloor(odf, windowFrames = 40) {
  const floor = new Float32Array(odf.length);
  let mean = 0, dev = 0;
  const g = 1 / windowFrames;
  for (let i = 0; i < odf.length; i++) {
    mean += g * (odf[i] - mean);
    dev += g * (Math.abs(odf[i] - mean) - dev);
    floor[i] = mean + dev;
  }
  return floor;
}

function refineOnset(x, approxSample, sampleRate, searchMs = 6) {
  // Find the local peak, then scan forward from the pre-onset region for the
  // first crossing of a fraction of that peak — sample-accurate estimate that
  // is immune to the zero crossings of the oscillating waveform.
  const search = Math.floor(sampleRate * searchMs / 1000);
  const start = Math.max(0, approxSample - search);
  const end = Math.min(x.length, approxSample + search);
  let peak = 0, peakAt = approxSample;
  for (let i = start; i < end; i++) {
    const a = Math.abs(x[i]);
    if (a > peak) { peak = a; peakAt = i; }
  }
  const gate = peak * 0.12;
  let onset = peakAt;
  for (let i = start; i <= peakAt; i++) {
    if (Math.abs(x[i]) >= gate) { onset = i; break; }
  }
  return { onset, peak, peakAt };
}

// Fundamental estimate via normalized autocorrelation over 40–500 Hz on a
// decimated 45 ms window. Noise-dominated hits return a high ZCR-based value
// so a narrow low-frequency focus band naturally excludes them.
function estimateFrequency(x, onset, sampleRate, zcrFallbackHz) {
  const DEC = 4;
  const sr = sampleRate / DEC;
  const winLen = Math.floor(sr * 0.045);
  const w = new Float32Array(winLen);
  for (let i = 0; i < winLen; i++) {
    const src = onset + i * DEC;
    w[i] = src < x.length ? x[src] : 0;
  }
  const minLag = Math.max(2, Math.floor(sr / 500));
  const maxLag = Math.min(winLen - 2, Math.ceil(sr / 40));
  let e0 = 0;
  for (let i = 0; i < winLen; i++) e0 += w[i] * w[i];
  if (e0 < 1e-12) return zcrFallbackHz;
  const corr = new Float32Array(maxLag + 2);
  for (let lag = minLag; lag <= maxLag; lag++) {
    let dot = 0, e1 = 0;
    for (let i = 0; i < winLen - lag; i++) { dot += w[i] * w[i + lag]; e1 += w[i + lag] * w[i + lag]; }
    corr[lag] = dot / Math.sqrt(e0 * Math.max(1e-12, e1));
  }
  // Smooth low-frequency signals correlate strongly at every short lag, so
  // only lags beyond the first autocorrelation dip are period candidates.
  let searchFrom = minLag;
  while (searchFrom < maxLag && corr[searchFrom + 1] <= corr[searchFrom]) searchFrom++;
  let bestCorr = 0;
  for (let lag = searchFrom; lag <= maxLag; lag++) if (corr[lag] > bestCorr) bestCorr = corr[lag];
  if (bestCorr < 0.35) return zcrFallbackHz;
  // Octave-error guard: take the SHORTEST candidate lag whose correlation is
  // close to the global best (subharmonics at 2x/4x the period score alike).
  for (let lag = searchFrom; lag <= maxLag; lag++) {
    if (corr[lag] >= bestCorr * 0.85 &&
        corr[lag] >= corr[lag - 1] && corr[lag] >= corr[lag + 1]) {
      return Math.round(sr / lag);
    }
  }
  return zcrFallbackHz;
}

function extractFeatures(x, onset, peakAt, sampleRate) {
  const win = Math.floor(sampleRate * 0.02);
  const end = Math.min(x.length, peakAt + win);
  let hfe = 0, te = 0, zc = 0;
  for (let i = Math.max(1, onset); i < end; i++) {
    const d = x[i] - x[i - 1];
    hfe += d * d; te += x[i] * x[i];
    if ((x[i] >= 0) !== (x[i - 1] >= 0)) zc++;
  }
  const n = Math.max(1, end - onset);
  const attackSamples = Math.max(1, peakAt - onset);
  const zcr = zc / n;
  return {
    hfRatio: te > 0 ? hfe / te : 0,
    zcr,
    attackMs: attackSamples / sampleRate * 1000,
    rms: Math.sqrt(te / n),
    frequency: estimateFrequency(x, onset, sampleRate, Math.round(Math.min(2000, zcr * sampleRate / 2)))
  };
}

// Profile score 0..1: how much the candidate looks like the target instrument.
function profileScore(features, profile) {
  // Sharp attacks score high everywhere; hfRatio discriminates bright (snare/
  // perc) from low (kick/tom) sources. hfRatio grows with spectral brightness.
  const attackScore = 1 / (1 + features.attackMs / 8);
  const brightness = Math.min(1, features.hfRatio * 6);
  const spectral = profile.hfWeight >= profile.lowWeight
    ? brightness
    : 1 - brightness * 0.85;
  return Math.min(1, 0.45 * attackScore + 0.55 * spectral);
}

/**
 * Detect hits in a mono Float32Array.
 * @param {Float32Array} x audio
 * @param {number} sampleRate
 * @param {object} settings {profile, sensitivity, bleedReject, ghostNotes, mode}
 * @returns {{events: Array, confidenceLane: Float32Array, thresholdLane: Float32Array, clippedSamples: number, detectorRevision: number}}
 */
export function detect(x, sampleRate, settings = {}, detectorRevision = 1) {
  const profileName = settings.profile || 'Snare';
  const profile = PROFILES[profileName] || PROFILES.Custom;
  const sensitivity = settings.sensitivity ?? 0.68;
  const bleedReject = settings.bleedReject ?? 0.72;
  const ghostNotes = settings.ghostNotes ?? 0.45;

  const filtered = onePoleHP(x, sampleRate, profile.hpHz);
  const { odf } = onsetFunction(filtered, sampleRate);
  const floor = adaptiveFloor(odf);

  // Sensitivity moves the decision boundary (not audio gain): 0 → 4× floor,
  // 1 → 0.6× floor.
  const thrScale = 4 - sensitivity * 3.4;
  const minSpacing = Math.floor(sampleRate * profile.minSpacingMs / 1000);

  // Candidate peak picking on the ODF with hysteresis + minimum spacing.
  const candidates = [];
  for (let f = 2; f < odf.length - 2; f++) {
    const v = odf[f];
    const thr = Math.max(1e-6, floor[f] * thrScale);
    if (v <= thr) continue;
    if (!(v >= odf[f - 1] && v >= odf[f - 2] && v > odf[f + 1] && v > odf[f + 2])) continue;
    const approx = f * HOP;
    const { onset, peak, peakAt } = refineOnset(filtered, approx, sampleRate);
    const prev = candidates[candidates.length - 1];
    if (prev && onset - prev.onset < minSpacing) {
      // Refractory: within the retrigger interval keep the louder candidate,
      // so a low-level pre-hit blip never masks the real onset behind it.
      if (peak > prev.peak) candidates.pop();
      else continue;
    }
    candidates.push({ onset, peak, peakAt, odfValue: v, floorValue: thr });
  }

  // Session peak for velocity normalization.
  let sessionPeak = 1e-9;
  for (const c of candidates) sessionPeak = Math.max(sessionPeak, c.peak);

  let clippedSamples = 0;
  for (let i = 0; i < x.length; i++) if (Math.abs(x[i]) >= 0.999) clippedSamples++;

  const events = [];
  for (const c of candidates) {
    const features = extractFeatures(filtered, c.onset, c.peakAt, sampleRate);
    const pScore = profileScore(features, profile);
    const rel = c.peak / sessionPeak;

    // Confidence: margin above adaptive floor blended with profile score.
    const margin = Math.min(1, Math.log10(1 + c.odfValue / c.floorValue) / 1.2);
    const confidence = Math.min(1, Math.max(0, 0.55 * margin + 0.45 * pScore));

    // Bleed decision: strong profile mismatch weighted by bleedReject.
    const bleedThreshold = 0.25 + bleedReject * 0.4;
    const isBleed = pScore < bleedThreshold && rel < 0.75;

    // Ghost floor: ghostNotes raises retention of low-level hits.
    const ghostCeiling = 0.18 + ghostNotes * 0.3; // rel below this => ghost
    const dropFloor = 0.04 * (1 - ghostNotes);    // rel below this => dropped
    if (rel < dropFloor) continue;
    const isGhost = !isBleed && rel < ghostCeiling;

    const velocity = Math.max(1, Math.round(Math.pow(rel, 0.85) * 127));
    const ev = createEvent({
      samplePosition: c.onset,
      classification: isBleed ? 'bleed' : isGhost ? 'ghost' : 'primary',
      decision: isBleed ? 'rejected' : 'accepted',
      confidence,
      velocity,
      articulation: 'center',
      detectorRevision,
      id: `ev-r${detectorRevision}-${c.onset}`
    });
    ev.frequency = features.frequency;
    events.push(ev);
  }

  // Lanes for UI (normalized, one value per ODF frame).
  let odfMax = 1e-9;
  for (let i = 0; i < odf.length; i++) odfMax = Math.max(odfMax, odf[i]);
  const confidenceLane = new Float32Array(odf.length);
  const thresholdLane = new Float32Array(odf.length);
  for (let i = 0; i < odf.length; i++) {
    confidenceLane[i] = odf[i] / odfMax;
    thresholdLane[i] = Math.min(1, (floor[i] * thrScale) / odfMax);
  }

  return { events, confidenceLane, thresholdLane, clippedSamples, detectorRevision, hopSamples: HOP };
}
