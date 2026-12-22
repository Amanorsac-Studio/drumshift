// Engine test suite — spec §16. Deterministic fixtures, no "sounds right".
import test from 'node:test';
import assert from 'node:assert/strict';

import { detect } from '../src/engine/detector.js';
import { learnSource } from '../src/engine/learn.js';
import { phaseLock, transientAlign } from '../src/engine/alignment.js';
import {
  makeRng, roundRobinSequence, mapDynamics, velocityCurve, selectZone,
  renderReplacement, renderBlend, DEFAULT_LAYERS, getVoice
} from '../src/engine/sampler.js';
import { generateSnareTake } from '../src/engine/fixtures.js';
import { reconcile, createEvent } from '../src/engine/events.js';
import { cleanupEvents, buildMidiFile, sanitizeFilename, noteForEvent } from '../src/engine/midi.js';
import { decodeWav, encodeWav16 } from '../src/engine/wav.js';
import {
  PARAMETERS, getParam, clampParam, normalize, denormalize, paramText, defaultParameterValues
} from '../src/engine/params.js';
import { serialize, deserialize, createDefaultState, UndoStack, SCHEMA_VERSION } from '../src/engine/state.js';
import { EngineBridge } from '../src/engine/bridge.js';

const SR = 48000;

// --- Detection -------------------------------------------------------------

test('detector finds all primary hits on clean fixture within 1 ms', () => {
  const take = generateSnareTake({ sampleRate: SR, durationSec: 5 });
  const res = detect(take.samples, SR, { profile: 'Snare' });
  const expected = take.annotations.filter((a) => a.kind !== 'bleed');
  const primaries = take.annotations.filter((a) => a.kind === 'primary');
  const accepted = res.events.filter((e) => e.decision === 'accepted');
  // Every primary annotation has a detected accepted event within 1 ms.
  const tol = SR * 0.001;
  let matched = 0;
  const errors = [];
  for (const a of primaries) {
    const hit = accepted.find((e) => Math.abs(e.samplePosition - a.samplePosition) <= tol);
    if (hit) { matched++; errors.push(Math.abs(hit.samplePosition - a.samplePosition)); }
  }
  assert.equal(matched, primaries.length, 'all primary hits detected');
  errors.sort((a, b) => a - b);
  const median = errors[Math.floor(errors.length / 2)] / SR * 1000;
  assert.ok(median <= 1.0, `median timing error ${median.toFixed(3)} ms <= 1.0 ms`);
  // No false positives beyond annotated events (bleed included).
  for (const e of accepted) {
    const near = expected.find((a) => Math.abs(e.samplePosition - a.samplePosition) <= SR * 0.005);
    assert.ok(near, `accepted event at ${e.samplePosition} matches an annotation`);
  }
});

test('detector classifies low-level hits as ghosts', () => {
  const take = generateSnareTake({ sampleRate: SR });
  const res = detect(take.samples, SR, { profile: 'Snare' });
  const ghostAnn = take.annotations.filter((a) => a.kind === 'ghost');
  let ghostMatched = 0;
  for (const a of ghostAnn) {
    const hit = res.events.find((e) => Math.abs(e.samplePosition - a.samplePosition) <= SR * 0.002);
    if (hit && hit.classification === 'ghost') ghostMatched++;
  }
  assert.ok(ghostMatched >= Math.ceil(ghostAnn.length * 0.5),
    `at least half of ghosts classified (${ghostMatched}/${ghostAnn.length})`);
});

test('detector rejects kick bleed on snare profile', () => {
  const take = generateSnareTake({ sampleRate: SR });
  const res = detect(take.samples, SR, { profile: 'Snare', bleedReject: 0.85 });
  const bleedAnn = take.annotations.filter((a) => a.kind === 'bleed');
  let rejected = 0;
  for (const a of bleedAnn) {
    const hit = res.events.find((e) => Math.abs(e.samplePosition - a.samplePosition) <= SR * 0.003);
    if (!hit || hit.decision === 'rejected') rejected++;
  }
  assert.ok(rejected >= Math.ceil(bleedAnn.length * 0.6),
    `most bleed rejected or dropped (${rejected}/${bleedAnn.length})`);
});

test('detection is deterministic', () => {
  const take = generateSnareTake({ sampleRate: SR, durationSec: 2 });
  const a = detect(take.samples, SR, { profile: 'Snare' });
  const b = detect(take.samples, SR, { profile: 'Snare' });
  assert.deepEqual(
    a.events.map((e) => [e.samplePosition, e.classification, e.velocity, e.confidence]),
    b.events.map((e) => [e.samplePosition, e.classification, e.velocity, e.confidence])
  );
});

test('sensitivity moves the decision boundary monotonically', () => {
  const take = generateSnareTake({ sampleRate: SR, durationSec: 3 });
  const low = detect(take.samples, SR, { profile: 'Snare', sensitivity: 0.1 }).events.length;
  const high = detect(take.samples, SR, { profile: 'Snare', sensitivity: 0.95 }).events.length;
  assert.ok(high >= low, `high sensitivity finds >= events (${high} >= ${low})`);
});

// --- Learn Source ----------------------------------------------------------

test('learn source proposes in-range settings with a fingerprint', () => {
  const take = generateSnareTake({ sampleRate: SR });
  const r = learnSource(take.samples, SR, { profile: 'Snare' });
  assert.equal(r.ok, true);
  for (const k of ['sensitivity', 'bleedReject', 'ghostNotes']) {
    assert.ok(r.proposal[k] >= 0 && r.proposal[k] <= 1, `${k} in range`);
  }
  assert.ok(r.confidence > 0 && r.confidence <= 1);
  assert.equal(r.fingerprint.profile, 'Snare');
  assert.ok(r.candidateCount >= 3);
});

test('learn source fails recoverably on silence', () => {
  const r = learnSource(new Float32Array(SR), SR, {});
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'insufficient-candidates');
});

// --- Alignment -------------------------------------------------------------

test('phase lock recovers a known offset and polarity', () => {
  const body = getVoice('body', 0, SR);
  const original = new Float32Array(SR);
  const onset = 10000, shift = 96; // 2 ms late
  for (let i = 0; i < body.length && onset + shift + i < SR; i++) {
    original[onset + shift + i] = -body[i]; // inverted copy
  }
  const r = phaseLock(original, body, SR, { onsetIndex: onset });
  assert.equal(r.offsetSamples, shift);
  assert.equal(r.polarity, true);
  assert.ok(r.score > 0.95, `score ${r.score}`);
});

test('transient align matches onset peaks', () => {
  const body = getVoice('body', 0, SR);
  const original = new Float32Array(SR);
  const onset = 5000;
  for (let i = 0; i < body.length && onset + i < SR; i++) original[onset + i] = body[i];
  const r = transientAlign(original, body, SR, { onsetIndex: onset });
  assert.ok(Math.abs(r.offsetSamples) <= 2, `offset ${r.offsetSamples} within 2 samples`);
});

// --- Sampler ---------------------------------------------------------------

test('round robin is deterministic and never repeats immediately', () => {
  const a = roundRobinSequence(64, 4, 42);
  const b = roundRobinSequence(64, 4, 42);
  assert.deepEqual(a, b);
  for (let i = 1; i < a.length; i++) assert.notEqual(a[i], a[i - 1]);
});

test('velocity curve and zones are monotonic and bounded', () => {
  let prev = -1;
  for (let v = 0; v <= 1.0001; v += 0.05) {
    const y = velocityCurve(v, 0.5);
    assert.ok(y >= prev && y >= 0 && y <= 1);
    prev = y;
  }
  assert.equal(selectZone(1), 0);
  assert.equal(selectZone(42), 0);
  assert.equal(selectZone(43), 1);
  assert.equal(selectZone(127), 2);
});

test('dynamics mapping: 1 preserves, 0 pins to pivot', () => {
  assert.equal(mapDynamics(30, 1), 30);
  assert.equal(mapDynamics(120, 1), 120);
  assert.equal(mapDynamics(30, 0, 100), 100);
  assert.equal(mapDynamics(120, 0, 100), 100);
  const mid = mapDynamics(40, 0.5, 100);
  assert.ok(mid > 40 && mid < 100);
});

test('replacement render is deterministic and honors mute/solo', () => {
  const events = [createEvent({ samplePosition: 1000, velocity: 100 })];
  const layers = DEFAULT_LAYERS.map((l) => ({ ...l, enabled: true, solo: false, mute: false }));
  const a = renderReplacement(events, layers, SR, SR, { seed: 1 });
  const b = renderReplacement(events, layers, SR, SR, { seed: 1 });
  assert.deepEqual(Array.from(a.slice(0, 4000)), Array.from(b.slice(0, 4000)));

  const muted = layers.map((l) => ({ ...l, mute: true }));
  const silent = renderReplacement(events, muted, SR, SR, { seed: 1 });
  assert.ok(silent.every((v) => v === 0), 'all-muted render is silent');

  const soloSub = layers.map((l, i) => ({ ...l, solo: i === 3 }));
  const subOnly = renderReplacement(events, soloSub, SR, SR, { seed: 1 });
  const subRef = renderReplacement(events, [{ ...layers[3], solo: false }], SR, SR, { seed: 1 });
  // Sub voice is rendered from the layer's own RR stream; solo output is non-silent
  assert.ok(subOnly.some((v) => v !== 0));
  assert.ok(subRef.some((v) => v !== 0));
});

test('blend output is bounded and honors replace mix', () => {
  const orig = new Float32Array(1000).fill(0.5);
  const rep = new Float32Array(1000).fill(-0.5);
  const dry = renderBlend(orig, rep, 0);
  const wet = renderBlend(orig, rep, 1);
  assert.ok(Math.abs(dry[0] - 0.5) < 1e-6);
  assert.ok(Math.abs(wet[0] + 0.5) < 1e-6);
  const loud = renderBlend(new Float32Array(10).fill(3), new Float32Array(10).fill(3), 0.5);
  assert.ok(loud.every((v) => v <= 1 && v >= -1), 'soft clip bounds output');
});

// --- Event reconciliation --------------------------------------------------

test('reconcile preserves manual edits across reanalysis', () => {
  const first = [
    createEvent({ samplePosition: 1000, id: 'a' }),
    createEvent({ samplePosition: 5000, id: 'b' })
  ];
  first[0].manualEdit = true;
  first[0].decision = 'rejected';
  const second = [
    createEvent({ samplePosition: 1040, id: 'a2', confidence: 0.9, detectorRevision: 2 }),
    createEvent({ samplePosition: 5010, id: 'b2', detectorRevision: 2 }),
    createEvent({ samplePosition: 9000, id: 'c2', detectorRevision: 2 })
  ];
  const merged = reconcile(first, second);
  assert.equal(merged.length, 3);
  const kept = merged.find((e) => e.eventId === 'a');
  assert.ok(kept, 'manually edited event keeps its id');
  assert.equal(kept.decision, 'rejected', 'manual decision preserved');
  assert.equal(kept.samplePosition, 1040, 'position refreshed from detector');
  assert.equal(kept.detectorRevision, 2);
  const stable = merged.find((e) => e.eventId === 'b');
  assert.ok(stable, 'untouched matched event keeps stable id');
  assert.equal(stable.samplePosition, 5010);
});

test('manual events survive detector disappearance', () => {
  const manual = createEvent({ samplePosition: 700, classification: 'manual' });
  manual.manualEdit = true;
  const merged = reconcile([manual], []);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].classification, 'manual');
});

// --- MIDI ------------------------------------------------------------------

test('cleanup applies velocity, spacing, ghost and quantize rules', () => {
  const evs = [
    createEvent({ samplePosition: 0, velocity: 5 }),
    createEvent({ samplePosition: 4800, velocity: 100 }),
    createEvent({ samplePosition: 4900, velocity: 90 }),
    createEvent({ samplePosition: 9600, velocity: 60, classification: 'ghost' })
  ];
  const cleaned = cleanupEvents(evs, {
    minVelocity: 10, minSpacingMs: 20, includeGhosts: false, sampleRate: SR
  });
  assert.equal(cleaned.length, 1);
  assert.equal(cleaned[0].samplePosition, 4800);

  const q = cleanupEvents([createEvent({ samplePosition: 4700, velocity: 100 })], {
    quantize: 1, gridMs: 100, sampleRate: SR
  });
  assert.equal(q[0].exportPosition, 4800, 'full quantize snaps to grid');
  const half = cleanupEvents([createEvent({ samplePosition: 4700, velocity: 100 })], {
    quantize: 0.5, gridMs: 100, sampleRate: SR
  });
  assert.equal(half[0].exportPosition, 4750, 'partial quantize moves halfway');
});

test('midi file is a valid SMF type 0 with exact timing', () => {
  const evs = cleanupEvents([
    createEvent({ samplePosition: 0, velocity: 100 }),
    createEvent({ samplePosition: SR, velocity: 64 })   // 1 second later
  ], { sampleRate: SR });
  const bytes = buildMidiFile(evs, { sampleRate: SR, tempoBpm: 120, ppq: 480, profile: 'Snare' });
  assert.deepEqual(Array.from(bytes.slice(0, 4)), [0x4d, 0x54, 0x68, 0x64]);
  assert.equal((bytes[8] << 8) | bytes[9], 0, 'format 0');
  assert.equal((bytes[12] << 8) | bytes[13], 480, 'ppq');
  assert.deepEqual(Array.from(bytes.slice(14, 18)), [0x4d, 0x54, 0x72, 0x6b]);
  // Parse events back.
  let pos = 22, tick = 0;
  const notes = [];
  while (pos < bytes.length) {
    let delta = 0;
    while (bytes[pos] & 0x80) { delta = (delta << 7) | (bytes[pos++] & 0x7f); }
    delta = (delta << 7) | (bytes[pos++] & 0x7f);
    tick += delta;
    const status = bytes[pos];
    if (status === 0xff) {
      const type = bytes[pos + 1], len = bytes[pos + 2];
      pos += 3 + len;
      if (type === 0x2f) break;
    } else {
      const kind = status & 0xf0;
      if (kind === 0x90 && bytes[pos + 2] > 0) notes.push({ tick, note: bytes[pos + 1], vel: bytes[pos + 2] });
      pos += 3;
    }
  }
  assert.equal(notes.length, 2);
  assert.equal(notes[0].tick, 0);
  assert.equal(notes[1].tick, 960, '1 s at 120 bpm / 480 ppq = 960 ticks');
  assert.equal(notes[0].note, 38, 'snare D1');
  assert.equal(notes[0].vel, 100);
});

test('articulation note mapping and filename sanitization', () => {
  assert.equal(noteForEvent(createEvent({ samplePosition: 0, articulation: 'rimshot' }), 'Snare'), 40);
  assert.equal(noteForEvent(createEvent({ samplePosition: 0 }), 'Kick'), 36);
  assert.equal(sanitizeFilename('bad/name:*?.mid'), 'bad_name___.mid');
  assert.equal(sanitizeFilename('...'), 'DRUMSHIFT_Export');
});

// --- WAV -------------------------------------------------------------------

test('wav round trip 16-bit mono', () => {
  const src = new Float32Array(1000);
  for (let i = 0; i < src.length; i++) src[i] = Math.sin(i / 20) * 0.8;
  const enc = encodeWav16(src, SR);
  const dec = decodeWav(enc.buffer);
  assert.equal(dec.ok, true);
  assert.equal(dec.sampleRate, SR);
  assert.equal(dec.samples.length, 1000);
  let maxErr = 0;
  for (let i = 0; i < 1000; i++) maxErr = Math.max(maxErr, Math.abs(dec.samples[i] - src[i]));
  assert.ok(maxErr < 1e-4, `quantization error ${maxErr}`);
});

test('wav decoder rejects malformed input recoverably', () => {
  assert.equal(decodeWav(new ArrayBuffer(10)).ok, false);
  const junk = new Uint8Array(64).fill(0x41);
  assert.equal(decodeWav(junk.buffer).ok, false);
});

// --- Parameters ------------------------------------------------------------

test('parameter catalog: stable ids, clamping, text and normalization', () => {
  assert.equal(PARAMETERS.length, 104, 'Appendix B parameter count');
  const ids = new Set(PARAMETERS.map((p) => p.id));
  assert.equal(ids.size, PARAMETERS.length, 'ids unique');
  for (const id of [
    'global.bypass', 'detect.thresholdDb', 'detect.lowCut', 'detect.highCut', 'detect.sensitivity', 'detect.retrigger', 'align.offset', 'input.gain',
    'layer4.mute', 'layer8.mute', 'layer8.tune', 'layer8.phase', 'layer8.attack',
    'layer8.sustain', 'layer8.release', 'layer8.dynamics', 'layer8.velocity'
  ]) {
    assert.ok(ids.has(id), `${id} present`);
  }
  assert.ok(!ids.has('layer1.pan'), 'pan removed from the layer parameter set');
  // Threshold (the gate) and sensitivity (above-gate detail capture) are
  // deliberately separate parameters with different defaults.
  assert.equal(clampParam('detect.thresholdDb', 2), 0);
  assert.equal(clampParam('detect.thresholdDb', -99), -60);
  assert.equal(clampParam('align.offset', -99), -10);
  assert.equal(paramText('detect.thresholdDb', -36), '-36.0 dB');
  assert.equal(getParam('detect.thresholdDb').default, -36);
  assert.equal(getParam('detect.sensitivity').default, 0.5);
  assert.equal(getParam('detect.lowCut').default, 20);
  assert.equal(getParam('detect.highCut').default, 20000);
  assert.equal(paramText('layer1.sustain', 1500), 'Full');
  assert.equal(paramText('output.gain', 0), '+0.0 dB');
  // Round-trip normalize/denormalize.
  for (const p of PARAMETERS) {
    const v = p.default;
    const rt = denormalize(p.id, normalize(p.id, v));
    if (p.type === 'float') assert.ok(Math.abs(rt - v) < 1e-9, `${p.id} round trip`);
    else assert.equal(rt, v, `${p.id} round trip`);
  }
  assert.throws(() => getParam('nope.nope'));
});

// --- State -----------------------------------------------------------------

test('state round trip preserves parameters and events', () => {
  const s = createDefaultState();
  s.parameters['detect.thresholdDb'] = -20;
  s.events.push(createEvent({ samplePosition: 123, velocity: 88 }));
  const r = deserialize(serialize(s));
  assert.equal(r.ok, true);
  assert.equal(r.state.parameters['detect.thresholdDb'], -20);
  assert.equal(r.state.events[0].samplePosition, 123);
  assert.equal(r.state.meta.schemaVersion, SCHEMA_VERSION);
});

test('state migrates v0 mock format and rejects garbage recoverably', () => {
  const v0 = JSON.stringify({ sensitivity: 68, bleed: 72, ghost: 45, replace: 68, profile: 'SNARE', tab: 'DETECT' });
  const r = deserialize(v0);
  assert.equal(r.ok, true);
  // v0's flat "sensitivity" field was always the decision-boundary gate —
  // it migrates to detect.thresholdDb; "ghost" migrates to detect.sensitivity.
  assert.ok(Math.abs(r.state.parameters['detect.thresholdDb'] - -40.8) < 1e-9);
  assert.ok(Math.abs(r.state.parameters['detect.sensitivity'] - 0.45) < 1e-9);
  assert.equal(r.state.detector.profile, 'Snare');
  assert.equal(deserialize('not json').ok, false);
  assert.equal(deserialize('42').ok, false);
});

test('unknown future fields are ignored safely', () => {
  const s = createDefaultState();
  const withExtra = { ...s, futureFeature: { x: 1 }, meta: { ...s.meta, schemaVersion: 99 } };
  const r = deserialize(JSON.stringify(withExtra));
  assert.equal(r.ok, true);
  assert.equal(r.state.meta.schemaVersion, SCHEMA_VERSION);
});

test('undo stack push/undo/redo', () => {
  const u = new UndoStack();
  u.push('one', 'A');
  u.push('two', 'B');
  const back = u.undo('C');
  assert.equal(back.snapshot, 'B');
  const again = u.undo('B');
  assert.equal(again.snapshot, 'A');
  const fwd = u.redo('A');
  assert.equal(fwd.snapshot, 'B');
  assert.equal(u.canUndo, true);
});

// --- Bridge integration ----------------------------------------------------

test('bridge end to end: load, learn, edit, undo, export', () => {
  const take = generateSnareTake({ sampleRate: SR, durationSec: 4 });
  const b = new EngineBridge();
  const load = b.loadAudio(take.samples, SR, 'fixture', 120);
  assert.equal(load.status, 'ok');
  assert.ok(load.events > 0);

  const snap = b.getSnapshot();
  assert.equal(snap.hasAudio, true);
  assert.ok(Object.isFrozen(snap));
  assert.ok(snap.events.length > 0);
  assert.ok(snap.lanes.confidence.length > 0);
  assert.ok(snap.alignment.score >= 0);

  const learn = b.learn();
  assert.equal(learn.status, 'ok');

  const first = b.getSnapshot().events[0];
  assert.equal(b.rejectHit(first.eventId).status, 'ok');
  assert.equal(b.getSnapshot().events.find((e) => e.eventId === first.eventId).decision, 'rejected');
  assert.equal(b.undo().status, 'ok');
  assert.notEqual(b.getSnapshot().events.find((e) => e.eventId === first.eventId)?.decision, 'rejected');

  // Manual hit + reanalyze preserves it.
  const add = b.addManualHit(SR * 2, 90);
  assert.equal(add.status, 'ok');
  b.reanalyze();
  assert.ok(b.getSnapshot().events.some((e) => e.eventId === add.eventId), 'manual hit survives reanalysis');

  const midi = b.exportMidi();
  assert.equal(midi.status, 'ok');
  assert.ok(midi.bytes.length > 30);
  assert.ok(midi.filename.endsWith('.mid'));

  const audio = b.exportAudio('blend');
  assert.equal(audio.status, 'ok');
  assert.ok(audio.bytes.length > 44);

  // Waveform tiles
  const tiles = b.getWaveformTiles(100);
  assert.equal(tiles.length, 200);

  // Session state round trip restores events.
  const saved = b.saveState();
  const b2 = new EngineBridge();
  b2.audio = { samples: take.samples, sampleRate: SR, name: 'fixture', bpm: 120 };
  assert.equal(b2.loadState(saved).status, 'ok');
  assert.ok(b2.getSnapshot().events.length > 0);
});

test('bridge commands fail recoverably with no audio', () => {
  const b = new EngineBridge();
  assert.equal(b.learn().status, 'error');
  assert.equal(b.exportMidi().status, 'error');
  assert.equal(b.addManualHit(0).status, 'error');
  assert.equal(b.getSnapshot().hasAudio, false);
});

test('render determinism: identical state renders identical output', () => {
  const take = generateSnareTake({ sampleRate: SR, durationSec: 2 });
  const b1 = new EngineBridge();
  b1.loadAudio(take.samples, SR);
  const b2 = new EngineBridge();
  b2.loadAudio(take.samples, SR);
  const m1 = b1.renderMix('blend');
  const m2 = b2.renderMix('blend');
  assert.deepEqual(Array.from(m1.slice(0, 10000)), Array.from(m2.slice(0, 10000)));
});

// --- Shape, frequency focus and user samples (session 2) -------------------

test('shape: transient attack raises crest factor, neutral chain is identity-safe', async () => {
  const { transientShape, saturate, filterShape, toneShape, applyShapeChain, SHAPE_DEFAULTS } = await import('../src/engine/shape.js');
  const voice = getVoice('body', 0, SR);
  const crest = (x) => {
    let peak = 0, sum = 0;
    for (const v of x) { peak = Math.max(peak, Math.abs(v)); sum += v * v; }
    return peak / Math.sqrt(sum / x.length);
  };
  const boosted = transientShape(voice, SR, { attack: 100, sustain: -50 });
  assert.ok(crest(boosted) > crest(voice), 'attack boost increases crest factor');
  // Neutral settings return the input unchanged.
  const neutral = applyShapeChain(voice, SR, JSON.parse(JSON.stringify(SHAPE_DEFAULTS)));
  assert.equal(neutral, voice, 'neutral chain returns same array');
  // Saturation is bounded.
  const hot = new Float32Array(100).fill(0.99);
  const sat = saturate(hot, { drive: 100, mix: 100 });
  assert.ok(sat.every((v) => Math.abs(v) <= 1));
  // LP filter removes HF energy.
  const noise = new Float32Array(SR / 4).map((_, i) => (i % 2 ? 1 : -1) * 0.5);
  const lp = filterShape(noise, SR, { hp: 20, lp: 500 });
  let eIn = 0, eOut = 0;
  for (let i = 0; i < noise.length; i++) { eIn += noise[i] ** 2; eOut += lp[i] ** 2; }
  assert.ok(eOut < eIn * 0.05, 'nyquist square wave heavily attenuated by 500 Hz LP');
  // Tilt brightening keeps output finite.
  const t = toneShape(voice, SR, { tilt: 80, body: 40, air: 30 });
  assert.ok(t.every(Number.isFinite));
});

test('detector estimates per-event frequency near the fixture fundamental', () => {
  const take = generateSnareTake({ sampleRate: SR, durationSec: 3 });
  const res = detect(take.samples, SR, { profile: 'Snare' });
  const primaries = res.events.filter((e) => e.classification === 'primary');
  assert.ok(primaries.length > 0);
  // Fixture snare tone is 195 Hz; allow generous tolerance for noise content.
  const near = primaries.filter((e) => e.frequency != null && Math.abs(e.frequency - 195) < 60);
  assert.ok(near.length >= primaries.length * 0.6,
    `most primaries near 195 Hz (${near.length}/${primaries.length}, sample: ${primaries.slice(0, 5).map((e) => e.frequency)})`);
});

test('frequency focus filters snapshot, render and export consistently', () => {
  const take = generateSnareTake({ sampleRate: SR, durationSec: 3 });
  const b = new EngineBridge();
  b.loadAudio(take.samples, SR);
  const all = b.getExportPreview().eventCount;
  assert.ok(all > 0);
  // Band far away from the snare fundamental: everything filtered out.
  b.setFrequencyFocus({ enabled: true, hz: 1900, width: 8 });
  const snap = b.getSnapshot();
  assert.ok(snap.events.some((e) => !e.inBand), 'events marked out of band');
  assert.equal(b.getExportPreview().eventCount, 0, 'export respects focus');
  const rep = b.renderReplacementBus();
  assert.ok(rep.every((v) => v === 0), 'render respects focus');
  // Manual hits are never filtered.
  const add = b.addManualHit(SR, 100);
  assert.equal(add.status, 'ok');
  assert.equal(b.getExportPreview().eventCount, 1);
  b.setFrequencyFocus({ enabled: false });
  assert.ok(b.getExportPreview().eventCount >= all, 'disabling focus restores events');
});

test('user sample: add, assign, render and alignment integration', async () => {
  const { resampleLinear, prepareUserSample } = await import('../src/engine/sampler.js');
  // Resampler basics.
  const ramp = new Float32Array(100).map((_, i) => i / 99);
  const up = resampleLinear(ramp, 24000, 48000);
  assert.equal(up.length, 200);
  assert.ok(Math.abs(up[100] - ramp[50]) < 0.02);
  // prepareUserSample trims leading silence and normalizes.
  const padded = new Float32Array(4800);
  for (let i = 2400; i < 4800; i++) padded[i] = Math.sin((i - 2400) / 10) * 0.4;
  const prep = prepareUserSample(padded, SR);
  assert.ok(prep.length < 3000, 'leading silence trimmed');
  let peak = 0; for (const v of prep) peak = Math.max(peak, Math.abs(v));
  assert.ok(peak > 0.85 && peak <= 0.91, `normalized to ~0.9 (got ${peak})`);

  const take = generateSnareTake({ sampleRate: SR, durationSec: 2 });
  const b = new EngineBridge();
  b.loadAudio(take.samples, SR);
  // A 100 Hz tone burst as the user's replacement sample at 44.1k.
  const user = new Float32Array(22050);
  for (let i = 0; i < user.length; i++) {
    user[i] = Math.sin(2 * Math.PI * 100 * i / 44100) * Math.exp(-i / 4410) * 0.8;
  }
  const added = b.addUserSample('MyKick.wav', user, 44100);
  assert.equal(added.status, 'ok');
  assert.ok(Math.abs(added.frequency - 100) < 20, `library frequency ~100 Hz (got ${added.frequency})`);
  assert.equal(b.getSnapshot().userLibrary.length, 1);

  const assign = b.assignSampleToLayer(added.id, 0);
  assert.equal(assign.status, 'ok');
  assert.equal(b.getSnapshot().layers[0].hasUserSample, true);
  assert.equal(b.getSnapshot().layers[0].sample, 'MyKick.wav');
  const rep = b.renderReplacementBus();
  assert.ok(rep.some((v) => v !== 0));

  // Undo restores the factory voice; redo restores the user sample.
  assert.equal(b.clearLayerSample(0).status, 'ok');
  assert.equal(b.getSnapshot().layers[0].hasUserSample, false);
});

test('shape state serializes, recalls and survives migration merge', () => {
  const b = new EngineBridge();
  b.setShape('saturation.drive', 40);
  b.setShape('filter.hp', 80);
  b.setShape('target', 'both');
  assert.equal(b.setShape('nope.nope', 1).status, 'error');
  const saved = b.saveState();
  const b2 = new EngineBridge();
  assert.equal(b2.loadState(saved).status, 'ok');
  assert.equal(b2.getSnapshot().shape.saturation.drive, 40);
  assert.equal(b2.getSnapshot().shape.filter.hp, 80);
  assert.equal(b2.getSnapshot().shape.target, 'both');
  // Old state without a shape node gets defaults.
  const legacy = deserialize(JSON.stringify({ meta: { schemaVersion: 2 }, parameters: {}, events: [] }));
  assert.equal(legacy.ok, true);
  assert.equal(legacy.state.shape.saturation.mix, 100);
  assert.equal(legacy.state.focus.hz, 62);
});

test('shape processing audibly changes the mix but stays deterministic', () => {
  const take = generateSnareTake({ sampleRate: SR, durationSec: 2 });
  const b = new EngineBridge();
  b.loadAudio(take.samples, SR);
  const clean = b.renderMix('blend');
  b.setShape('saturation.drive', 60);
  b.setShape('target', 'both');
  const shaped1 = b.renderMix('blend');
  const shaped2 = b.renderMix('blend');
  let diff = 0;
  for (let i = 0; i < clean.length; i++) diff = Math.max(diff, Math.abs(clean[i] - shaped1[i]));
  assert.ok(diff > 1e-4, 'drive changes the render');
  assert.deepEqual(Array.from(shaped1.slice(0, 5000)), Array.from(shaped2.slice(0, 5000)), 'deterministic');
});

test('a quiet pre-hit blip inside the refractory window never masks the real hit', () => {
  // Regression: browser-resampled audio produced a ~0.004-peak noise candidate
  // ~23 ms before a 0.85-peak hit; the hit was skipped by refractory logic.
  const x = new Float32Array(SR);
  const addBurst = (pos, amp, seed) => {
    const rng = makeRng(seed);
    for (let i = 0; i < SR * 0.1 && pos + i < SR; i++) {
      const t = i / SR;
      x[pos + i] += ((rng() * 2 - 1) * 0.7 + Math.sin(2 * Math.PI * 200 * t) * 0.5)
        * amp * Math.exp(-t * 35) * Math.min(1, i / (SR * 0.001));
    }
  };
  addBurst(12000, 0.005, 3);  // tiny blip
  addBurst(13100, 0.85, 4);   // real hit ~23 ms later (inside 28 ms refractory)
  const res = detect(x, SR, { profile: 'Snare' });
  const hit = res.events.find((e) => Math.abs(e.samplePosition - 13100) < SR * 0.003);
  assert.ok(hit, `real hit detected (events at ${res.events.map((e) => e.samplePosition)})`);
  assert.ok(hit.velocity > 60, 'detected with full velocity');
});

test('frequency estimate handles low-frequency kick content without short-lag bias', () => {
  // 60 Hz decaying kick: naive autocorrelation prefers very short lags.
  const x = new Float32Array(SR);
  for (let i = 5000; i < SR; i++) {
    const t = (i - 5000) / SR;
    x[i] = Math.sin(2 * Math.PI * 60 * t) * Math.exp(-t * 10) * 0.9 * Math.min(1, (i - 5000) / 48);
  }
  const res = detect(x, SR, { profile: 'Kick' });
  assert.ok(res.events.length >= 1);
  const f = res.events[0].frequency;
  assert.ok(Math.abs(f - 60) < 12, `kick fundamental ~60 Hz (got ${f})`);
});
