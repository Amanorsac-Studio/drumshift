# Engine Status

## 2026-08-30 — Engine workstream implemented (JS reference, contract v1)

Current milestone: M2–M4 + M7A equivalents complete in the JavaScript
reference engine under `src/engine/**` (Claude-owned). Native JUCE/CMake
remains blocked (no C++ toolchain, JUCE, or SDKs on this machine).

### Contract revision

- UiSnapshot/IEngineView: snapshot v1 (`EngineBridge.getSnapshot()`, frozen)
- State schema: v2 with v0 (mock) and v1 migrations
- ParameterCatalog: Appendix B — 32 stable IDs implemented

### Implemented

- `detector.js` — hybrid DSP detector: filtering, envelope+HF onset
  functions, adaptive floor, hysteresis peak picking, sample-accurate onset
  refinement, profile scoring, ghost/bleed classification, confidence lanes.
- `learn.js` — Learn Source with deterministic clustering, proposal,
  confidence and analysis fingerprint.
- `alignment.js` — Phase Lock (bounded NCC offset+polarity search, score)
  and Transient alignment.
- `sampler.js` — 4-layer replacement engine, velocity curve/zones, round
  robin (deterministic, no immediate repeat), dynamics mapping, offline
  blend render with soft-clip safety.
- `midi.js` — cleanup rules + SMF type-0 writer with tempo meta; profile and
  articulation note maps; filename sanitization.
- `wav.js` — validated bounded WAV decode, 16-bit encode.
- `state.js` — versioned schema, migrations, labeled undo stack.
- `bridge.js` — production EngineBridge (IEngineView + IEngineCommands +
  WaveformProvider + export backend + session state).
- `fixtures.js` — deterministic annotated golden-audio generator.

### Test evidence

`node --test tests/engine.test.js` → **29/29 pass**, including: all primary
hits found on clean fixture with median timing error ≤ 1 ms; ghost and bleed
classification; phase-lock offset/polarity recovery; MIDI byte-level round
trip; state migration; end-to-end bridge flow; render determinism.

### Blockers

- Native VST3/AU targets: no CMake/compiler/JUCE on this machine.
- Licensed factory samples/Kente assets: unavailable; synthesized
  placeholder voices ship in `sampler.js`.

### Next action

Codex to bind UI per `coordination/requests/to-codex/20260830-2045-bind-ui-to-engine-bridge.md`.
Claude continues with shape-DSP backend modules when requested.

## 2026-08-30 (later) — Native VST3 shipped for DAW validation

Toolchain found on owner's machine (VS 18 Community + bundled CMake/Ninja,
JUCE 9 at C:/JUCE) — native path unblocked. Built and installed:

- `Source/Engine/RealtimeDetector.h` — causal realtime port of the JS
  detector (hop ODF, adaptive floor, confirmed peaks, noise gate, ghost/bleed
  classification). Trigger latency +2/3 ms on the golden fixture.
- `Source/Engine/SampleVoices.h` — voice engine port (deterministic factory
  voices, RR, dynamics mapping, preallocated pool, RT-safe).
- `Source/Plugin/Processor/**` — JUCE AudioProcessor: Appendix-B parameter
  layout (stable IDs), realtime detect->trigger->blend, MIDI note out,
  state save/recall, mono/stereo buses.
- `Source/Plugin/Editor/**` — interim functional editor in the DRUMSHIFT
  palette (pixel-normative Appendix-A editor remains the Codex workstream).
- `Tests/Engine/detector_test.cpp` — no-JUCE console suite: 10/10 hits,
  determinism, mute/solo, dynamics. ALL PASSED.

Artifacts: `C:\Program Files\Common Files\VST3\DRUMSHIFT.vst3` (installed),
`release/DRUMSHIFT-Standalone.exe`. Build: `build-native.cmd` (Ninja/MSVC,
out-of-tree in %LOCALAPPDATA%\Temp\drumshift-native to avoid OneDrive locks).

Known V0 limits (recorded, not hidden): factory synthesized voices only (no
user sample import in the plugin yet), Live-style causal triggering only
(no Studio look-ahead/PDC), align.offset/mode not yet applied in RT path,
no host validator run yet (pluginval/VST3 validator pending).

## 2026-08-30 (v0.2) — Plugin editor hosts the web UI shell

The interim JUCE editor is replaced by a WebView2-hosted build of the
approved web UI (dist embedded as BinaryData, served via resource provider).
Live mode: `src/native.js` streams parameters, detected hits and waveform peak
buckets through the WebView bridge. MIDI export builds an SMF from captured
hits. This is not feature parity with the browser reference engine: Frequency
Focus, user-sample import/assignment, SHAPE DSP, Learn Source, per-hit editing,
alignment mode/offset and layer pan are not implemented in the native audio
path. The UI must label or disable those controls in native mode. Native build
reproducibility was repaired on 2026-08-30 to discover WebView2 from the normal
NuGet cache instead of a missing `%LOCALAPPDATA%/drumshift-sdk` folder.
## 2026-08-30 - Native audit corrections

- Frequency Focus is native DSP with automatable/saved enable, center-Hz and
  bandwidth parameters; it filters only the detector tap.
- Scratch buses reserve the supported 8192-sample block ceiling before audio
  processing, preventing silent failure on variable host blocks.
- The C++ suite directly verifies that a 62 Hz focus retains the kick
  fundamental and attenuates 180 Hz content.
- Unsupported native features are disabled and labeled in the embedded editor
  instead of presenting browser-reference behavior as VST capability.
- User one-shots now load through a JUCE-native WAV/AIFF/FLAC chooser, are
  bounded to 30 seconds, downmixed/resampled off the audio thread, retained in
  a native session library and safely assignable across four layers.

## 2026-08-30 (v0.2.1) — Sample workflow complete, QA pass

Reviewed and kept Codex's native additions (FocusBandFilter on the detector
tap, installUserSample with suspend/drain, file-chooser import, live-mode
capability labels). Fixes applied on review: multi-pick no longer overwrites
one layer with every file (first assigns, rest go to the library),
ds_sampleLoaded no longer drops library-only entries, assign toast now names
the sample. New in this pass:

- OS drag & drop into the plugin: audio dropped anywhere on the editor is
  decoded in the page and imported to the sample library (USE assigns).
- Slate-style disk browser: BROWSE SAMPLE FOLDER opens a native directory
  picker; the rack lists every wav/aif/flac beneath it (recursive, cap 400)
  with search, one-click audition (native preview voice at fixed gain,
  independent of the Replace mix) and USE-to-layer. The chosen folder
  persists in host session state and restores when the editor reopens.
- Verified end to end: 46/46 web tests, native suite ALL PASSED, live-mode
  UI simulated in-browser (state frames, folder list, drop→USE→ds_loadSample
  24k samples), fresh standalone screenshot shows empty boot with the
  browser and drop hints. VST3 reinstalled to Common Files.

Ships empty everywhere: no demo take, no preloaded samples.

## 2026-08-30 (v0.2.2) — Gesture fix + single settings entry

Root cause of "knobs and faders don't work": live-mode state frames re-
rendered the whole DOM every ~90 ms, destroying the element mid-gesture
(pointer capture died on the first drag tick; the offline editor's drag had
the same flaw via render-per-pointermove). Fix: knobs paint themselves in
place during a gesture (angle + readout, host param still updated per tick)
and the page re-renders once on commit; live frames are deferred while a
gesture is active, within 700 ms of any interaction, or while an input has
focus. The frequency slider got the same in-place treatment. Verified in-
browser: a 40 px drag under 20 Hz frame bombardment survives with a smooth
71→95% sweep and 10 ds_setParam events to the host.

Standalone chrome: replaced JUCE's default standalone window (title-bar
"Options" + yellow input-muted bar) with a custom shell
(Source/Plugin/Standalone/StandaloneApp.cpp, JUCE_USE_CUSTOM_PLUGIN_
STANDALONE_APP). One settings entry now: the header gear (⚙) opens the
audio device dialog in the standalone and toasts "managed by your DAW" in
the VST3. Audio input defaults to unmuted (it is a detect-and-replace tool);
the user's saved choice persists. VST3 + standalone rebuilt and installed.
