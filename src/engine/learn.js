// Learn Source — spec §5.3. Deterministic two-group clustering over candidate
// features; proposes sensitivity / bleed rejection / ghost floor settings and
// a confidence value. Returns a proposal committed by the caller as one
// undoable action. Stores an analysis fingerprint, never raw audio.

import { detect } from './detector.js';

export function learnSource(x, sampleRate, { profile = 'Snare' } = {}) {
  const durationSec = x.length / sampleRate;
  if (durationSec < 0.5) {
    return { ok: false, reason: 'insufficient-audio', message: 'Analysis window shorter than 0.5 s. Play a longer range and retry.' };
  }

  // Wide-open pass to collect candidates across the dynamic range.
  const wide = detect(x, sampleRate, {
    profile, sensitivity: 0.95, bleedReject: 0, ghostNotes: 1
  }, 0);
  const cands = wide.events;
  if (cands.length < 3) {
    return { ok: false, reason: 'insufficient-candidates', message: 'Fewer than 3 candidate hits found. Check input level or extend the analysis range.' };
  }

  // Deterministic 1-D two-means clustering on normalized velocity: separates
  // likely target hits from low-level bleed/ghost energy.
  const vals = cands.map((e) => e.velocityNorm).sort((a, b) => a - b);
  let lo = vals[0], hi = vals[vals.length - 1];
  for (let iter = 0; iter < 16; iter++) {
    const mid = (lo + hi) / 2;
    const g1 = vals.filter((v) => v < mid), g2 = vals.filter((v) => v >= mid);
    const m1 = g1.length ? g1.reduce((a, b) => a + b, 0) / g1.length : lo;
    const m2 = g2.length ? g2.reduce((a, b) => a + b, 0) / g2.length : hi;
    if (m1 === lo && m2 === hi) break;
    lo = m1; hi = m2;
  }
  const separation = hi - lo;
  const boundary = (lo + hi) / 2;

  // Map cluster structure to control proposals.
  const primaryShare = vals.filter((v) => v >= boundary).length / vals.length;
  const sensitivity = Math.min(0.9, Math.max(0.35, 0.45 + primaryShare * 0.35));
  const bleedReject = Math.min(0.95, Math.max(0.3, 0.9 - separation * 0.6));
  const ghostNotes = Math.min(0.85, Math.max(0.2, boundary * 1.2));

  // Median inter-onset interval → retrigger estimate.
  const positions = cands.map((e) => e.samplePosition).sort((a, b) => a - b);
  const iois = [];
  for (let i = 1; i < positions.length; i++) iois.push(positions[i] - positions[i - 1]);
  iois.sort((a, b) => a - b);
  const medianIoiMs = iois.length ? (iois[Math.floor(iois.length / 2)] / sampleRate) * 1000 : 0;

  const confidence = Math.min(1, 0.4 + separation * 0.8 + Math.min(0.2, cands.length / 50));

  return {
    ok: true,
    proposal: { sensitivity, bleedReject, ghostNotes },
    confidence,
    candidateCount: cands.length,
    medianIoiMs,
    fingerprint: {
      profile,
      sampleRate,
      durationSec: Number(durationSec.toFixed(3)),
      candidateCount: cands.length,
      clusterLow: Number(lo.toFixed(4)),
      clusterHigh: Number(hi.toFixed(4))
    }
  };
}
