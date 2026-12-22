Drum replacement plug-in and standalone app.

## Downloads
- **Windows (64-bit):** `DRUMSHIFT-…-Windows-x64.zip` — VST3 plug-in and standalone app.
- **macOS (Apple Silicon + Intel, macOS 11+):** `DRUMSHIFT-…-macOS.pkg` installer — VST3, Audio Unit and standalone app. A plain `…-macOS-universal.zip` is also provided for manual install.

Install steps are in `INSTALL.txt` inside each download.

## In this version
- Fixed: audio came through but samples did not trigger.
- Threshold (dB), sensitivity and retrigger are now independent controls; the threshold line on the scope sits at the real level.
- Detection range (20 Hz – 20 kHz) starts fully open.
- Sample-accurate triggering; samples play in full by default.
- Loaded samples are saved with the session and with presets.
- Rebuilt sample browser: search, breadcrumbs, keyboard audition and load.
- Refined interface.

## Known limits
- These builds are not code-signed or notarised. Windows SmartScreen and macOS Gatekeeper will ask for confirmation on first run; see `INSTALL.txt`.
- The macOS build is compiled and unit-tested automatically but has not yet been tried in a Mac DAW.
