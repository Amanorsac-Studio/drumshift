# Test Matrix

| Area | Evidence | Status |
|---|---|---|
| Production bundle | Vite 7.3.6, 4 modules, 14.02 kB JS | Pass |
| Static smoke tests | Node test runner, 3/3 | Pass |
| Responsive layout | 1536×960 reference and 1024×640 compact render | Pass |
| Keyboard hit edit | Left/Right, A, R/Delete, G | Implemented |
| Reduced motion | `prefers-reduced-motion` | Implemented |
| VST3/AU host validation | JUCE/native target unavailable | Blocked |

| Engine unit/golden tests | node --test tests/engine.test.js, 29/29 | Pass |
| Detection timing | Median <= 1 ms on clean annotated fixture | Pass |
| Ghost/bleed classification | Fixture corpus assertions | Pass |
| Phase lock | Known offset/polarity recovery, score > 0.95 | Pass |
| MIDI export | SMF type-0 byte-level parse-back | Pass |
| State migration | v0/v1 -> v2 + garbage rejection | Pass |
| Render determinism | Identical state -> identical samples | Pass |
| Engine suite (expanded) | node --test, 42/42 incl. shape DSP, freq estimate, user samples | Pass |
| Browser functional QA | Live load->detect->edit->learn->focus->assign->shape->export flows | Pass |
| Refractory masking regression | Quiet pre-hit blip must not mask real hit | Pass |
| Kick fundamental estimate | 60 Hz kick reads ~60 Hz (octave/short-lag guards) | Pass |
| Production bundle QA | vite build + preview: empty boot, demo, MIDI bytes | Pass |
| Responsive compact QA | 1024x640 drawer + full lanes, no console errors | Pass |
| Native realtime detector | detector_test.exe: 10/10, +2-3ms, deterministic, no FPs | Pass |
| Native voice engine | trigger/render, mute-solo silence, dynamics endpoints | Pass |
| VST3 module | Builds, moduleinfo manifest generated, installed to Common Files | Pass |
| Native C++ detector/voice/focus suite | `detector_test.exe` | Pass |
| Reproducible VST3 + Standalone build | `build-native.cmd` | Pass |
| VST3 validator/pluginval | Validator not installed | Blocked |
