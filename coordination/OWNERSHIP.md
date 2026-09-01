# Ownership

Updated 2026-08-30 to the dual-agent boundaries from the build specification,
mapped onto this browser repository.

| Path | Writer | Purpose |
|---|---|---|
| `src/engine/**` | Claude | Detection, learn, alignment, sampling, MIDI/WAV, state, EngineBridge contracts, fixtures. |
| `tests/engine.test.js` | Claude | Engine unit/golden/integration tests. |
| `src/app.js`, `src/style.css` | Codex | Editor UI, visual system, interaction. |
| `tests/smoke.test.js` | Codex | UI/static smoke tests. |
| `index.html`, `desktop/**` | Codex | Entry shell and desktop window. |
| `package.json`, `vite.config.js`, `pnpm-*` | Claude | Build orchestration; Codex requests changes. |
| `coordination/**` | Both, append-only by role | Status, requests, decisions. |

Rules (spec §0.1–0.3): one writing owner per file; cross-boundary changes go
through `coordination/requests/to-claude/` or `.../to-codex/`; neither agent
reverts or "fixes" the other's files; UI consumes engine data only through
`src/engine/bridge.js` and `src/engine/params.js`, never by duplicating
ranges, defaults or detection logic.
