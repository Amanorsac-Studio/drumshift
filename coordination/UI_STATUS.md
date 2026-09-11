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

## 2026-09-11 — One-Window merge: DETECT + LAYERS combined

Implemented the "One-Window" direction from the design exploration: the
separate LAYERS tab is gone. The four real layers (Body/Crack/Room/Sub) now
render as a persistent mixer row directly under the hit map — always
visible alongside detection, never a tab flip away. Top nav is DETECT /
SHAPE / EXPORT (3 tabs, was 4).

- Sample browser panel is no longer a SAMPLES/LAYERS toggle; it's always in
  "assign a sample" mode, since layer selection/mixing now lives in the row
  below. Clicking a mixer card sets it as the assign target.
- New: dropping a file directly on a mixer card imports it and assigns it to
  that layer in one motion (`importAndAssign`), in addition to the existing
  browser-panel assign flow.
- Dropped the decorative-only Layers-tab content that wasn't backed by real
  engine controls (static velocity-zone labels, static envelope SVG, routing
  info card) rather than carry it into the merged view as filler. The one
  real affordance it had (reset a layer to factory) moved onto the mixer
  card itself as an inline RESET link.
- smoke.test.js updated: the old "four workspaces" assertion was replaced
  with one that actually checks the 3-tab nav + `mixer-row`/
  `data-select-layer` markup, instead of accidentally passing off comment
  text. New test added for the drag-onto-card assign path.
- 47/47 web tests, native detector_test.exe ALL PASSED. Verified live in
  Chrome (demo take loaded, hits + mixer row visible together, SHAPE/EXPORT
  tabs unaffected) and rebuilt into the native VST3 + Standalone (WebView2
  hosts the same dist/ bundle, so the plugin gets this for free). VST3
  reinstalled to Common Files; fresh Standalone at release/.
