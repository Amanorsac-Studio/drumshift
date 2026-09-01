// Deterministic golden-audio fixture generator — spec §16.2. Synthesizes an
// annotated drum take (primary hits, ghost notes, low-frequency bleed) with
// sample-accurate expected event lists. Used by engine tests and as the
// built-in demo take for the browser UI.

import { makeRng } from './sampler.js';

/**
 * Generate a snare-like take.
 * @returns {{samples: Float32Array, sampleRate: number, annotations: Array}}
 * annotations: {samplePosition, kind: 'primary'|'ghost'|'bleed', velocity}
 */
export function generateSnareTake({
  sampleRate = 48000, durationSec = 5, bpm = 120, seed = 7,
  ghostEvery = 4, bleedEvery = 5
} = {}) {
  const n = Math.floor(sampleRate * durationSec);
  const out = new Float32Array(n);
  const rng = makeRng(seed);
  const beat = (60 / bpm) * sampleRate;
  const annotations = [];

  const addSnare = (pos, amp) => {
    for (let i = 0; i < sampleRate * 0.18; i++) {
      const t = i / sampleRate;
      const oi = pos + i;
      if (oi >= n) break;
      const tone = Math.sin(2 * Math.PI * 195 * t) * Math.exp(-t * 22);
      const noise = (rng() * 2 - 1) * Math.exp(-t * 40);
      const atk = Math.min(1, i / (sampleRate * 0.0005));
      out[oi] += (tone * 0.5 + noise * 0.8) * amp * atk;
    }
  };
  const addKickBleed = (pos, amp) => {
    for (let i = 0; i < sampleRate * 0.15; i++) {
      const t = i / sampleRate;
      const oi = pos + i;
      if (oi >= n) break;
      const f = 60 * (1 + 0.5 * Math.exp(-t * 40));
      const atk = Math.min(1, i / (sampleRate * 0.003)); // slow, dull attack
      out[oi] += Math.sin(2 * Math.PI * f * t) * Math.exp(-t * 20) * amp * atk;
    }
  };

  let idx = 0;
  for (let pos = Math.floor(beat * 0.5); pos < n - sampleRate * 0.2; pos += Math.floor(beat / 2)) {
    idx++;
    if (idx % bleedEvery === 0) {
      addKickBleed(pos, 0.3);
      annotations.push({ samplePosition: pos, kind: 'bleed', velocity: 40 });
    } else if (idx % ghostEvery === 0) {
      const amp = 0.09 + rng() * 0.04;
      addSnare(pos, amp);
      annotations.push({ samplePosition: pos, kind: 'ghost', velocity: Math.round(amp * 127) });
    } else {
      const amp = 0.55 + rng() * 0.4;
      addSnare(pos, amp);
      annotations.push({ samplePosition: pos, kind: 'primary', velocity: Math.round(amp * 127) });
    }
  }

  // Low noise floor.
  for (let i = 0; i < n; i++) out[i] += (rng() * 2 - 1) * 0.004;
  return { samples: out, sampleRate, annotations, bpm, durationSec };
}
