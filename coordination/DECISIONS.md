# Decisions

## 2026-08-29 - Browser reference implementation first

Because the supplied Git repository was empty and contained no JUCE dependency or native contracts, implement the complete interactive visual surface against deterministic mocks. Do not claim VST3/AU or DSP completion until native prerequisites and host-validation evidence exist.

## 2026-08-30 - Engine implemented in JS behind spec contracts (Claude)

No C++ toolchain (CMake/compiler/JUCE) exists on this machine, so the engine
workstream is implemented as deterministic, DOM-free ES modules under
`src/engine/**` mirroring the spec's module map (detector, learn, alignment,
sampler, midi, wav, state, bridge, fixtures). The public surface matches the
section 0.4 contracts (ParameterCatalog, IEngineView snapshot, IEngineCommands,
WaveformProvider, export backend, versioned state) so the algorithms and
interfaces port 1:1 to the future JUCE targets. Compatibility impact: additive;
UI binds via `EngineBridge` and drops mock data at its own pace.

## 2026-08-30 - Owner-directed UI-engine integration (Claude, at owner request)

The repository owner directed Claude to verify Codex's UI work and ship a
working app. Codex's DETECT layout, frequency-focus and sample-browser designs
were preserved verbatim (including their smoke-test contract), but the UI was
still fully mock-driven, so Claude bound src/app.js to the production
EngineBridge across the ownership boundary at the owner's explicit direction.
The app now ships EMPTY: no demo data preloaded; the user loads source audio
and replacement samples. A deterministic demo take remains available behind a
"TRY DEMO TAKE" button in the empty state.
