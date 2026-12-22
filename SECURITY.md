# DRUMSHIFT security release gate (AMS-SEC-001 v1.0)

DRUMSHIFT is an audio plug-in and desktop app. It has no accounts, no database,
no analytics and no payments. Its only network calls are licence activation,
deactivation and an hourly licence check to https://amanorsac.studio. The rules below are
checked before every build that leaves this machine.

## Gate

- [x] **SEC-1 Input validation.** Preset names: letters, numbers, space, `-`, `_`, 48 characters max (UI and `maxlength`). Search: 80 characters max. Detection range, threshold and every other control are clamped by the parameter range in the processor. Audio imports capped at 64 MB in the UI; the processor rejects silent files and files over 30 s. Folder listings capped at 1500 entries, search at 300 results / 60000 files visited.
- [x] **SEC-2 Queries.** Not applicable: no database.
- [x] **SEC-3 Output escaping.** File, folder, sample and preset names are written with `textContent` only. The remaining `innerHTML` templates contain app constants and numbers only. A file named `Kick <b>x</b>.wav` shows as literal text (covered by `tests/fixtures/live-sim.html` and a smoke test that fails if a name is interpolated into markup).
- [ ] **SEC-3 CSP.** Not set yet. The JUCE WebView host injects its own inline bootstrap script, so a strict `script-src 'self'` needs testing inside the plug-in before it can ship. The page loads no remote scripts, styles or fonts.
- [x] **SEC-4 Database.** Not applicable.
- [x] **SEC-5 Tracking.** None. No analytics, cookies, telemetry or web fonts.
- [ ] **SEC-6 Legal.** Terms, Privacy Policy and EULA must be published and linked before the first sale.
- [x] **SEC-7 Secrets.** None in the repository or the bundle. Electron: `contextIsolation` on, `nodeIntegration` off, file reads limited to audio extensions up to 64 MB.
- [x] **Licensing.** Implemented to the Amanorsac License Integration Standard v1.1 (`Source/License/`). The binary holds the studio **public** key only; proofs are ECDSA P-256 signatures verified locally; the key and proof are stored encrypted and bound to the machine and user (DPAPI on Windows; AES-256 under a key derived from the hardware UUID and login name on macOS) under `Amanorsac Studio/DRUMSHIFT`. Licence keys typed in the UI are trimmed, upper-cased and limited to `A-Z 0-9 -`, 32 characters. Server messages are shown with `textContent`. CI fails the build if the studio key is missing or duplicated, or if the server is not `https://amanorsac.studio`. Local builds made with `build-native.cmd` are unlocked (`DRUMSHIFT_LICENSING=OFF`) and must never be distributed.
- [ ] **Licensing acceptance tests A1-A10.** Not run: they need a DRUMSHIFT entry in the studio catalogue and a real key.
- [x] **Signed installer, macOS.** Developer ID Application + Installer, hardened runtime, notarised and stapled in CI. A tag build fails rather than publish unsigned.
- [ ] **Signed installer, Windows.** Not Authenticode-signed: the studio has no Windows code-signing certificate yet.
- [ ] **Dependency audit.** Run `npm audit --omit=dev` before release; no high or critical.

## Check before shipping

1. `node --test` and `detector_test.exe` both pass.
2. `grep -rnE "insertAdjacentHTML|outerHTML|eval\(|new Function|document\.write" src desktop` returns nothing.
3. Rename a sample to `<img src=x onerror=alert(1)>.wav`, load it: the name shows as text in the browser, the slot and the toast.
4. Open a corrupt or zero-length WAV: the app reports it and keeps running.
