# DRUMSHIFT security release gate (AMS-SEC-001 v1.0)

DRUMSHIFT is an offline audio plug-in and desktop app. It has no accounts, no
database, no network calls, no analytics and no payments. The rules below are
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
- [ ] **Licensing.** Not implemented (local testing only, by decision). When added: verify with a public key only; no signing key in the client.
- [ ] **Signed installers.** The Windows installer and VST3 are unsigned. Sign before public release.
- [ ] **Dependency audit.** Run `npm audit --omit=dev` before release; no high or critical.

## Check before shipping

1. `node --test` and `detector_test.exe` both pass.
2. `grep -rnE "insertAdjacentHTML|outerHTML|eval\(|new Function|document\.write" src desktop` returns nothing.
3. Rename a sample to `<img src=x onerror=alert(1)>.wav`, load it: the name shows as text in the browser, the slot and the toast.
4. Open a corrupt or zero-length WAV: the app reports it and keeps running.
