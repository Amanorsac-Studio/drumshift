# Integration Status

## I0 — Contracts compile

Browser UI builds independently with Vite (4 modules, `npm run build` green).
Static smoke tests pass. Engine contracts (`src/engine/**`) compile and are
importable without private headers. **I0: PASS** (JS reference).

## I1 — Live data: PASS · I2 — Commands: PASS (2026-08-30)

Production `EngineBridge` publishes immutable frozen snapshots (events,
confidence/threshold lanes, alignment, waveform tiles) and the UI now binds
to them (see evidence below). I3 (state recall) passes for the browser
context via localStorage session restore; host-level recall, I4 performance
and I5 release remain blocked on the native JUCE/CMake baseline.

## I1/I2 evidence (2026-08-30, browser QA)

UI renders live snapshots (waveform tiles, markers, lanes, alignment, layers)
and dispatches commands end to end: load audio (real WAV via
decodeAudioData), learn, accept/reject/ghost/add/remove/move, undo/redo,
frequency focus, sample assign, shape edits, MIDI/WAV export. Verified in
Chrome against dev server and production bundle; no console errors at
1536-wide and 1024x640. Two engine defects found by QA and fixed with
regression tests: refractory masking of a real hit by a quiet pre-hit blip;
short-lag bias in the fundamental estimator on low kicks. 42/42 engine tests,
5/5 UI smoke tests.

## Native audit correction (2026-08-30)

The browser reference gates above do not establish native feature parity.
Native live mode currently supports detector parameters, four synthesized
replacement layers, blend/output, polarity, hit/waveform telemetry and MIDI
capture export. Frequency Focus, user samples, SHAPE, Learn, per-hit edits,
alignment mode/offset and layer pan remain blocked. Any prior “integration
done” wording applies only to the browser reference engine.

## Native correction pass (2026-08-31)

Reproducible VST3/Standalone builds pass. Frequency Focus and user one-shot
assignment now reach the native C++ audio engine. Studio look-ahead, Learn,
SHAPE DSP, per-hit editing and automatic phase/offset alignment remain disabled
and clearly labeled. Automated UI control of the final JUCE file-chooser check
was stopped by the user; manual DAW/import validation remains required.
