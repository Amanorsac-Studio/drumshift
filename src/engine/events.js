// Event model — spec §4.3. Stable IDs, non-destructive annotations and
// reconciliation of manual edits across reanalysis (detector revisions).

let idCounter = 0;

export function makeEventId(seed) {
  // 128-bit style stable id string; deterministic when a seed is supplied.
  idCounter += 1;
  const base = seed != null ? seed : `${Date.now()}-${idCounter}`;
  let h1 = 0x811c9dc5, h2 = 0x1000193;
  const s = String(base);
  for (let i = 0; i < s.length; i++) {
    h1 = (h1 ^ s.charCodeAt(i)) * 0x01000193 >>> 0;
    h2 = ((h2 << 5) - h2 + s.charCodeAt(i) * 31) >>> 0;
  }
  return `ev-${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}-${idCounter.toString(16)}`;
}

export const CLASSIFICATION = ['primary', 'ghost', 'bleed', 'unknown', 'manual'];
export const DECISION = ['accepted', 'rejected', 'forced'];

export function createEvent({
  samplePosition, classification = 'primary', decision = 'accepted',
  confidence = 1, velocity = 100, articulation = 'center',
  manualOffset = 0, detectorRevision = 0, id = null
}) {
  return {
    eventId: id || makeEventId(`${samplePosition}:${classification}:${detectorRevision}`),
    samplePosition: Math.round(samplePosition),
    classification, decision,
    confidence: Math.min(1, Math.max(0, confidence)),
    velocity: Math.min(127, Math.max(1, Math.round(velocity))),
    velocityNorm: Math.min(1, Math.max(0, velocity / 127)),
    articulation,
    manualOffset,          // non-destructive user timing change, samples
    manualEdit: false,     // set once the user touches decision/velocity/etc.
    detectorRevision
  };
}

export function effectivePosition(ev) {
  return ev.samplePosition + Math.round(ev.manualOffset);
}

// Reconcile a fresh detector pass with existing events, preserving manual
// edits (spec: reanalysis must preserve manual edits unless explicitly reset).
// Match window default: 5 ms at 48 kHz.
export function reconcile(existing, detected, { matchWindow = 240 } = {}) {
  const out = [];
  const used = new Set();
  for (const oldEv of existing) {
    if (oldEv.classification === 'manual') { out.push(oldEv); continue; }
    let best = -1, bestDist = matchWindow + 1;
    detected.forEach((d, i) => {
      if (used.has(i)) return;
      const dist = Math.abs(d.samplePosition - oldEv.samplePosition);
      if (dist < bestDist) { bestDist = dist; best = i; }
    });
    if (best >= 0) {
      used.add(best);
      const d = detected[best];
      if (oldEv.manualEdit) {
        // Keep user decisions; refresh detector-owned fields only.
        out.push({
          ...oldEv,
          samplePosition: d.samplePosition,
          confidence: d.confidence,
          detectorRevision: d.detectorRevision
        });
      } else {
        out.push({ ...d, eventId: oldEv.eventId });
      }
    } else if (oldEv.manualEdit) {
      out.push(oldEv); // user-touched events survive detector disappearance
    }
  }
  detected.forEach((d, i) => { if (!used.has(i)) out.push(d); });
  out.sort((a, b) => a.samplePosition - b.samplePosition);
  return out;
}

export function sortEvents(events) {
  return [...events].sort((a, b) => a.samplePosition - b.samplePosition);
}

export function acceptedEvents(events) {
  return events.filter((e) => e.decision !== 'rejected');
}
