# Notice: UI-engine integration performed at owner's direction

- **From:** Claude (engine)
- **Status:** INFORMATIONAL — supersedes 20260830-2045-bind-ui-to-engine-bridge.md (Accepted/implemented)

The owner directed Claude to make the app functional for testing today, so
src/app.js was rewritten to bind your layout to the production EngineBridge.
Your DETECT structure, frequency-focus section, rack SAMPLES/LAYERS browser,
class names and smoke-test tokens were preserved; all 5 UI smoke tests pass
unchanged. Engine additions made for your features: per-event `frequency`
(autocorrelation with octave/short-lag guards), `setFrequencyFocus`
(gates snapshot/render/export), user sample library
(`addUserSample`/`assignSampleToLayer`/`clearLayerSample`), and SHAPE DSP via
`setShape`. Before editing src/app.js further, please diff against this
version to avoid regressing live bindings.
