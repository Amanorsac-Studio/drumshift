# DRUMSHIFT

Drum replacement plug-in from Amanorsac Studio. It detects every kick, snare and tom hit on a track and plays your own samples on top of it or in its place, sample-accurately.

VST3 and Standalone on Windows; VST3, Audio Unit and Standalone on macOS (universal).

## Layout

| Path | What it is |
| --- | --- |
| `Source/Engine` | Detector and sample voices (header-only C++, no JUCE dependency in the detector) |
| `Source/Plugin` | JUCE processor, WebView editor, standalone app |
| `Source/License` | Amanorsac licence client (public-key verification only) |
| `src/` | The editor UI (vanilla JS + CSS, built with Vite, embedded in the plug-in) |
| `src/engine` | JS reference engine used by the offline tests |
| `tests/` | `node --test` suites and the native `detector_test` / `processor_test` |
| `installer/` | Inno Setup script (Windows), productbuild layout (macOS), README and licence page |
| `tools/make-art.ps1` | Generates the icon and installer artwork |
| `.github/workflows/release.yml` | CI: tests, builds, signing, notarisation, installers, release |

## Build locally (Windows)

Needs JUCE 9 at `C:/JUCE` (or `-DJUCE_DIR=`), Visual Studio 2022, Ninja, Node 24 and pnpm.

```powershell
pnpm install
pnpm run build
.\build-native.cmd
```

`build-native.cmd` makes an **unlocked** build for testing (`DRUMSHIFT_LICENSING=OFF`). Set `DS_LICENSING=ON` to build with the licence gate. Never distribute an unlocked build.

Tests:

```powershell
node --test
```

## Release

Bump the version in `CMakeLists.txt` and `package.json` (CI fails if they differ), update `packaging/RELEASE_NOTES.md`, then push a tag `vX.Y.Z`. CI publishes `DRUMSHIFT-X.Y.Z-Windows.exe` and `DRUMSHIFT-X.Y.Z-macOS.pkg`.

macOS signing needs the Amanorsac-Studio organisation secrets listed in the workflow. A tag build fails if they are missing.

See `SECURITY.md` for the release gate.
