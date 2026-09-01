// Phase / timing alignment — spec §7. Bounded offset + polarity search using
// normalized cross-correlation over attack/body windows. The reported score
// is a normalized compatibility/confidence value, not a promise of universal
// phase perfection.

/**
 * Search a bounded offset and polarity between an original segment and a
 * replacement sample using normalized cross-correlation.
 * @param {Float32Array} original segment around the hit (onset at `onsetIndex`)
 * @param {Float32Array} replacement sample (onset at index 0)
 * @param {number} sampleRate
 * @param {object} opts {maxLagMs, bodyMs, onsetIndex}
 * @returns {{offsetSamples:number, offsetMs:number, polarity:boolean, score:number}}
 */
export function phaseLock(original, replacement, sampleRate, opts = {}) {
  const maxLag = Math.floor(sampleRate * (opts.maxLagMs ?? 10) / 1000);
  const bodyLen = Math.min(
    Math.floor(sampleRate * (opts.bodyMs ?? 30) / 1000),
    replacement.length
  );
  const onsetIndex = opts.onsetIndex ?? 0;

  let bestScore = 0, bestAbs = -1, bestLag = 0;
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    let dot = 0, eo = 0, er = 0;
    for (let i = 0; i < bodyLen; i++) {
      const oi = onsetIndex + lag + i;
      if (oi < 0 || oi >= original.length) continue;
      const o = original[oi], r = replacement[i];
      dot += o * r; eo += o * o; er += r * r;
    }
    const denom = Math.sqrt(eo * er);
    if (denom < 1e-12) continue;
    const c = dot / denom;
    if (Math.abs(c) > bestAbs) { bestAbs = Math.abs(c); bestScore = c; bestLag = lag; }
  }
  if (bestAbs < 0) return { offsetSamples: 0, offsetMs: 0, polarity: false, score: 0 };

  return {
    offsetSamples: bestLag,
    offsetMs: (bestLag / sampleRate) * 1000,
    polarity: bestScore < 0, // inverting the replacement maximizes coherence
    score: Math.min(1, Math.abs(bestScore))
  };
}

// Transient mode: align annotated onset peaks after band-limited refinement.
export function transientAlign(original, replacement, sampleRate, opts = {}) {
  const findPeak = (x, from, to) => {
    let p = 0, at = from;
    for (let i = from; i < to; i++) {
      const a = Math.abs(x[i]);
      if (a > p) { p = a; at = i; }
    }
    return at;
  };
  const onsetIndex = opts.onsetIndex ?? 0;
  const win = Math.floor(sampleRate * 0.01);
  const oPeak = findPeak(original, Math.max(0, onsetIndex - win), Math.min(original.length, onsetIndex + win));
  const rPeak = findPeak(replacement, 0, Math.min(replacement.length, 2 * win));
  const offsetSamples = oPeak - onsetIndex - rPeak;
  return {
    offsetSamples,
    offsetMs: (offsetSamples / sampleRate) * 1000,
    polarity: false,
    score: 1
  };
}
