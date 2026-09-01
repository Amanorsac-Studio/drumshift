// MIDI export backend — spec §10 and §13.1. Builds a Standard MIDI File
// type 0 with exact event timing, mapped velocities, tempo metadata and
// cleanup rules (min velocity, min spacing, quantize strength, note length,
// ghost include/exclude).

export const PROFILE_NOTES = {
  Kick: 36, Snare: 38, Tom: 48, 'Floor Tom': 41, Percussion: 60, Custom: 38
};
export const ARTICULATION_NOTES = {
  Snare: { center: 38, rimshot: 40, sidestick: 37 }
};

export function noteForEvent(ev, profile = 'Snare') {
  const art = ARTICULATION_NOTES[profile];
  if (art && art[ev.articulation] != null) return art[ev.articulation];
  return PROFILE_NOTES[profile] ?? 38;
}

// --- Cleanup — spec §10 ----------------------------------------------------

/**
 * @param {Array} events accepted events
 * @param {object} opts {minVelocity, minSpacingMs, quantize (0..1), gridMs,
 *                       includeGhosts, sampleRate}
 */
export function cleanupEvents(events, opts = {}) {
  const {
    minVelocity = 1, minSpacingMs = 0, quantize = 0, gridMs = 0,
    includeGhosts = true, sampleRate = 48000
  } = opts;
  const minSpacing = Math.floor(minSpacingMs * sampleRate / 1000);
  const grid = gridMs * sampleRate / 1000;

  const sorted = [...events].sort((a, b) => a.samplePosition - b.samplePosition);
  const out = [];
  let lastPos = -Infinity;
  for (const ev of sorted) {
    if (!includeGhosts && ev.classification === 'ghost') continue;
    if (ev.velocity < minVelocity) continue;
    let pos = ev.samplePosition + Math.round(ev.manualOffset || 0);
    if (quantize > 0 && grid > 0) {
      const snapped = Math.round(pos / grid) * grid;
      pos = Math.round(pos + (snapped - pos) * Math.min(1, quantize));
    }
    if (pos - lastPos < minSpacing) continue;
    lastPos = pos;
    out.push({ ...ev, exportPosition: pos });
  }
  return out;
}

// --- SMF type 0 writer -----------------------------------------------------

function vlq(value) {
  // Variable-length quantity encoding.
  const bytes = [value & 0x7f];
  let v = value >> 7;
  while (v > 0) { bytes.unshift((v & 0x7f) | 0x80); v >>= 7; }
  return bytes;
}

/**
 * Build a type-0 SMF from cleaned events.
 * @param {Array} events with exportPosition (samples)
 * @param {object} opts {sampleRate, tempoBpm, ppq, profile, channel, noteLengthMs}
 * @returns {Uint8Array}
 */
export function buildMidiFile(events, opts = {}) {
  const {
    sampleRate = 48000, tempoBpm = 120, ppq = 480,
    profile = 'Snare', channel = 9, noteLengthMs = 80
  } = opts;
  const ticksPerSecond = (tempoBpm / 60) * ppq;
  const toTicks = (samples) => Math.round((samples / sampleRate) * ticksPerSecond);
  const noteLenTicks = Math.max(1, Math.round((noteLengthMs / 1000) * ticksPerSecond));

  // Absolute-tick event list: tempo meta, then note on/off pairs.
  const msgs = [{ tick: 0, bytes: [0xff, 0x51, 0x03, ...tempoBytes(tempoBpm)] }];
  for (const ev of events) {
    const tick = toTicks(ev.exportPosition ?? ev.samplePosition);
    const note = noteForEvent(ev, profile);
    msgs.push({ tick, bytes: [0x90 | channel, note, ev.velocity & 0x7f], order: 1 });
    msgs.push({ tick: tick + noteLenTicks, bytes: [0x80 | channel, note, 0], order: 0 });
  }
  msgs.sort((a, b) => a.tick - b.tick || (a.order ?? 0) - (b.order ?? 0));

  const track = [];
  let lastTick = 0;
  for (const m of msgs) {
    track.push(...vlq(m.tick - lastTick), ...m.bytes);
    lastTick = m.tick;
  }
  track.push(0x00, 0xff, 0x2f, 0x00); // end of track

  const header = [
    0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6,           // MThd
    0, 0,                                          // format 0
    0, 1,                                          // one track
    (ppq >> 8) & 0xff, ppq & 0xff
  ];
  const trkHead = [
    0x4d, 0x54, 0x72, 0x6b,
    (track.length >>> 24) & 0xff, (track.length >>> 16) & 0xff,
    (track.length >>> 8) & 0xff, track.length & 0xff
  ];
  return Uint8Array.from([...header, ...trkHead, ...track]);
}

function tempoBytes(bpm) {
  const usPerQuarter = Math.round(60000000 / bpm);
  return [(usPerQuarter >> 16) & 0xff, (usPerQuarter >> 8) & 0xff, usPerQuarter & 0xff];
}

// Sanitize filenames across Windows/macOS — spec §10.
export function sanitizeFilename(name) {
  const cleaned = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').trim();
  return (cleaned || 'DRUMSHIFT_Export').slice(0, 120);
}

export function defaultExportName({ profile = 'Snare', preset = 'Take', date = new Date() }) {
  const d = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`;
  return sanitizeFilename(`DRUMSHIFT_${profile}_${preset}_${d}.mid`);
}
