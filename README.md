# DRUMSHIFT UI

Interactive browser implementation of the approved DRUMSHIFT editor specification. It implements the four workspaces, responsive DETECT layout, waveform/event states, layer solo/mute, keyboard hit editing, knobs, alignment controls, export preview, reduced motion, and accessible control semantics against deterministic mock data.

## Run

```powershell
npm install
npm run dev
```

Open the local URL printed by Vite. The production bundle is created with `npm run build`; tests run with `npm test`.

For the standalone desktop window:

```powershell
pnpm build
pnpm desktop
```

## Native integration boundary

This repository began without JUCE, CMake, an engine bridge, DSP sources, SDKs, or licensed factory content. The browser UI is intentionally self-contained. A production VST3/AU build still requires a JUCE/CMake baseline and implementation of the audio-thread-safe contracts described in the supplied specification.
