# DRUMSHIFT Engine (Claude-owned workstream)

JavaScript implementation of the engine/backend contracts from the Dual-Agent
Build Specification, structured so the algorithms and contracts port directly
to the C++/JUCE targets once a native toolchain exists. All modules are pure
ES modules with no DOM dependency; they run in the browser and under
`node --test`.

## Ownership

Everything under `src/engine/**` and `tests/engine.test.js` is engine-owned
(Claude). UI code must consume it **only** through `EngineBridge` and must not
duplicate parameter ranges/defaults or detection logic.

## Contract surface (spec §0.4)

| Contract | Module | Notes |
|---|---|---|
| ParameterCatalog | `params.js` | Appendix B stable IDs, ranges, defaults, text conversion, normalize/denormalize. |
| Event model | `events.js` | Stable event IDs, non-destructive edits, reconciliation across detector revisions. |
| IEngineView | `bridge.js` → `getSnapshot()` | Immutable frozen snapshot: audio meta, parameters, events, lanes, alignment, layers, warnings, undo flags. |
| WaveformProvider | `bridge.js` → `getWaveformTiles(cols, start?, end?)` | Min/max peak tiles for the visible range. |
| IEngineCommands | `bridge.js` methods | `loadAudio`, `setParameter`, `setProfile`, `learn`, `acceptHit`, `rejectHit`, `markGhost`, `setArticulation`, `setVelocity`, `moveHit`, `addManualHit`, `removeHit`, `reanalyze`, `resetToDetector`, `undo`, `redo`. All return `{status, ...}` — never throw for recoverable conditions. |
| Export backend | `bridge.js` → `getExportPreview`, `exportMidi`, `exportAudio` | Cleanup rules per spec §10; SMF type 0 bytes; 16-bit WAV render. |
| State | `bridge.js` → `saveState`/`loadState` | Versioned schema v2 with v0/v1 migrations (`state.js`). |
| Fixtures | `fixtures.js` | Deterministic annotated golden-audio generator (`generateSnareTake`). |

## Engine internals

- `detector.js` — hybrid DSP detector (spec §5): DC/HP filtering, envelope +
  HF onset functions, adaptive floor, hysteresis peak picking, sample-accurate
  onset refinement, feature extraction, profile scoring, ghost/bleed
  classification, confidence calibration. Deterministic.
- `learn.js` — Learn Source (spec §5.3): deterministic two-means clustering,
  proposal + confidence + analysis fingerprint (no raw audio stored).
- `alignment.js` — Phase Lock (normalized cross-correlation, bounded offset,
  polarity) and Transient alignment (spec §7.1).
- `sampler.js` — four-layer replacement engine (spec §6): deterministic
  synthesized factory voices, velocity curve/zones, round robin without
  immediate repeats, dynamics mapping (§7.3), offline blend renderer with
  output soft-clip safety.
- `midi.js` — cleanup (min velocity/spacing, quantize strength, ghost
  include) and SMF type-0 writer with tempo meta (spec §10, §13.1).
- `wav.js` — bounded/validated WAV parse (spec §17) and 16-bit encode.
- `state.js` — schema v2, migrations, safe unknown-field handling, undo
  stack with labeled groups.

## Verification

`npm test` runs 29 deterministic engine tests plus UI smoke tests: detection
precision/timing (median ≤ 1 ms on the clean fixture), ghost/bleed
classification, Learn Source, phase-lock offset/polarity recovery, round
robin, dynamics, MIDI byte-level round trip, WAV round trip, parameter
catalog stability, state migration, undo, and end-to-end bridge flows
including render determinism.

## Native port boundary

The audio-thread-safety rules in the spec (no allocation/locks/IO on the RT
thread, atomic snapshot handoff) are contracts for the future C++ port; in
this JS reference the same shapes appear as immutable snapshots and offline
renders. Do not add DOM, timing, or random calls to engine modules —
determinism is load-bearing for the golden tests.
