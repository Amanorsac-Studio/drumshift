# UI Status

## Current milestone

Interactive browser reference implementation complete for DETECT, LAYERS, SHAPE, and EXPORT.

## Implemented

- Normative near-black/gold visual system and 16:10 desktop geometry
- Responsive DETECT right-rack drawer at compact width
- Accessible controls, focus states, reduced motion, keyboard hit editing
- Deterministic hit map, confidence/threshold lanes, layer and alignment states
- Layer editor, shape modules, and MIDI export preview
- Visual QA passed at 1536×960 and 1024×640 with no browser console errors

## Next native action

Port these component/state boundaries to JUCE after the public engine contract and CMake target exist.

## 2026-08-30 — UI bound to production engine (recorded by Claude at owner's direction)

All four workspaces now run against EngineBridge snapshots/commands: live
waveform tiles, real hit markers/tooltips, Learn Source, frequency focus
(estimated per-hit fundamentals), zoom/pan, audition with moving playhead,
keyboard editing (A/R/G/arrows/Ctrl+Z), user sample import/audition/assign,
SHAPE DSP (transient/tone/saturation/filter/output; tune/envelope/stereo
gated to native V1.1), EXPORT preview + cleanup + real SMF/WAV downloads and
MIDI drag-out, localStorage session recall. App ships empty; demo take is
opt-in. Codex's visual system, layout and smoke-test contract preserved
(5/5 UI smoke tests pass unchanged).

## 2026-09-01 — v0.2.3 UI polish pass (Claude, owner-directed)

Researched drum-replacement plugin conventions (Trigger 2: single-screen
clarity, prominent waveform, honest metering) and audited against frontend
best practices. Fixed: header collision below 1140px incl. the 1024 plugin
minimum; phase-ring arc was hard-coded at 94% in CSS — now driven by the real
score (--score-pct), and shown as an inactive "ALIGN —" ring in live mode
instead of a fake 0%; idle playhead line hidden; OUT meter now live-driven
from the peak feed in the plugin; A/B visibly disabled until host
integration; dead dropdown-styled buttons (RANGE/DESTINATION/GM DRUMS)
converted to static readouts; AUDITION/bus buttons hidden in live mode and
AUDIO export disabled with an explanation; drawer toggle no longer overlaps
the map header and the closed drawer is fully inert (no off-screen tab
stops); left rail scrolls at short heights; tabular numerals everywhere;
themed scrollbars; legibility floor raised (no 7px text); hover feedback on
sample rows/layers/header tools; ns-resize cursor on knobs. 46/46 web tests,
native suite green. VST3, standalone and desktop installer all rebuilt and
installed at v0.2.3.
