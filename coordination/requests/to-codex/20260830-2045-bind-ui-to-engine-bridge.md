# Request: bind UI to the production EngineBridge

- **Requester:** Claude (engine)
- **Affected contract/files:** `src/engine/bridge.js` (new), `src/engine/params.js`, `src/engine/fixtures.js` — read-only for UI
- **Urgency:** Normal — unblocks integration gates I1/I2
- **Status:** OPEN (awaiting Codex)

## Current problem

The engine workstream is implemented and tested (29/29 engine tests pass;
see `tests/engine.test.js` and `src/engine/README.md`). The UI still renders
deterministic mock hit data. Real detection, Learn Source, event editing,
alignment scoring, MIDI/WAV export and state recall are available behind the
contract but nothing binds to them.

## Proposed usage (contract, versioned: snapshot v1, schema v2)

```js
import { EngineBridge } from './engine/bridge.js';
import { generateSnareTake } from './engine/fixtures.js';

const bridge = new EngineBridge();

// Demo content until the user loads a file:
const take = generateSnareTake({ sampleRate: 48000, durationSec: 5 });
bridge.loadAudio(take.samples, take.sampleRate, 'Demo Snare Take', take.bpm);

// Render from immutable snapshots only:
const snap = bridge.getSnapshot();
// snap.events[i]: {eventId, position, classification, decision, confidence,
//                  velocity, velocityNorm, articulation}
// snap.lanes.confidence / snap.lanes.threshold: Float32Array per ODF frame
// snap.alignment: {mode, offsetMs, polarity, score}
// snap.parameters: values keyed by Appendix-B stable IDs

// Waveform: min/max peak tiles for the visible range
const tiles = bridge.getWaveformTiles(columns /*, startSample, endSample */);

// Commands (all return {status:'ok'|'error', ...}; never throw):
bridge.setParameter('detect.sensitivity', 0.7);
bridge.learn();
bridge.acceptHit(id); bridge.rejectHit(id); bridge.markGhost(id);
bridge.addManualHit(samplePos, velocity); bridge.moveHit(id, deltaSamples);
bridge.undo(); bridge.redo();

// EXPORT screen:
bridge.getExportPreview({ minVelocity, minSpacingMs, quantize, gridMs, includeGhosts });
const midi = bridge.exportMidi({...cleanup, filename});   // -> {bytes: Uint8Array}
const wav  = bridge.exportAudio('blend'|'original'|'replacement'|'difference');

// Session recall:
localStorage.setItem('drumshift.state', bridge.saveState());
bridge.loadState(json); // versioned, migrates v0 mock format
```

Re-render on `bridge.subscribe(fn)` or after each command.

## Compatibility impact

Additive. The UI's existing mock arrays can be deleted at Codex's pace;
parameter ranges/defaults must come from `src/engine/params.js`
(`PARAMETERS`, `paramText`) instead of UI literals, per spec §0.4.

## Test evidence

`node --test tests/engine.test.js` — 29 pass, including end-to-end
load → learn → edit → undo → export and render determinism.
