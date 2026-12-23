# FAIRWAVE

A single-window, zero-dependency browser synthesizer inspired by the **Fairlight CMI Page 6** waveform-drawing workflow, styled with the **Espace** design system.

Runs from a single self-contained HTML file with no build step, no external libraries, and zero network requests.

## Features

- **128-Byte 8-Bit Wavetable (`Int8Array(128)`):** Two independent waveform slots (**A** and **B**, seeded with *Choir* and *Brass*) quantized to signed 8-bit integers (`-128` to `127`), plus a live **A ⇄ B morph** slider.
- **Variable-Clock `AudioWorklet` Playback:** 8-voice polyphonic engine (`fairwave-processor`) loaded from an inline `Blob` URL (with a `data:` URI fallback). Uses a phase accumulator (`phaseInc = (freq * 128) / sampleRate`) and pure **zero-order hold** (`Math.floor(phase) & 127`) with no interpolation for authentic stair-stepped, aliased Fairlight crunch.
- **Analog DAC Anti-Alias Filter:** Bypassable `BiquadFilterNode` low-pass stage (`800 Hz – 16 kHz` logarithmic cutoff, default `~5.6 kHz`, `Q 0.5 – 8.0`) routed into a master level control and a live porthole oscilloscope.
- **Amplitude ADSR:** Per-voice sample-accurate Attack, Decay, Sustain, and Release envelope (`12 ms / 240 ms / 68% / 320 ms` default).
- **Page 6 · Draw:** Interactive 128-byte waveform drawing canvas with gap-free stroke interpolation, **Smooth**, **Invert**, **Clear**, and 8 waveform seeds (*Choir*, *Brass*, *Sine*, *Saw*, *Square*, *Tri*, *Organ*, *8-Bit Noise*). Edits stream live to the `AudioWorklet` via `port.postMessage`.
- **Page 4 · Harmonics:** 32-harmonic additive bar editor (DFT-synced when switching from Page 6) that writes quantized values back into the same 128-byte buffer.
- **Playable Keyboard & Web MIDI:** Two-octave 12-TET (`440 * 2^((midi - 69) / 12)`) on-screen piano with glissando pointer support, QWERTY mapping, octave shift, **Hold Tone** audition button, and **Web MIDI API** (`navigator.requestMIDIAccess()`) input with device selection.
- **Espace UI & Dark Mode:** Self-hosted `Syncopate`, `Jost`, and `IBM Plex Mono` fonts in `fonts/`, Space Age couture palette (Vinyl White, Cosmocorps Cream, Space Black, Espace Amber, Oxblood, Olive, Cardin Cobalt focus rings), working local-time Espace dial emblem, and automatic `prefers-color-scheme: dark` (*Smoked Acrylic*) support.

## Quick Start

Serve the folder over a local HTTP server (required by browsers for `AudioWorklet` and Web MIDI):

```bash
python -m http.server 8765 --bind 127.0.0.1
```

Then open [http://127.0.0.1:8765](http://127.0.0.1:8765) in Chrome, Edge, or another Web Audio-capable browser.

## Controls

| Action | Input |
|---|---|
| Play white keys | `A S D F G H J K L ;` |
| Play black keys | `W E T Y U O P` |
| Shift octave down / up | `Z` / `X` (or **Oct − / Oct +**) |
| Draw waveform / harmonics | Click and drag inside the editor canvas |
| Zero a single harmonic (Page 4) | Double-click a harmonic bar |
| Audition while editing | **Hold Tone** |
| Release stuck notes | **All Off** (also responds to MIDI CC 120 / 123) |

## Tests

The test suite uses only Node built-ins and a locally installed Chrome or Edge driven headless over the Chrome DevTools Protocol (no npm dependencies to install). It verifies:

- Self-hosted font loading, runtime health, and zero external requests
- Default patch buffers, spectra, tuning, and ADSR envelope
- Bit-exact zero-order-hold playback and low-pass anti-aliasing via `OfflineAudioContext`
- Real mouse waveform drawing on Page 6, Page 4 DFT sync, and live worklet updates
- Tools (*Invert*, *Smooth*, *Clear*), A/B slot morphing, QWERTY/piano input, and *Hold Tone*

Run with:

```bash
npm test
# or
node tests/fairwave.test.mjs
```

Set `CHROME_PATH` to override the browser executable path if needed. Test results and screenshots are written to `tests/output/`.

## Project Structure

```text
Fairwave/
├── index.html              # Self-contained synthesizer (HTML, CSS, JS, inline AudioWorklet)
├── fonts/                  # Self-hosted Syncopate, Jost, and IBM Plex Mono fonts
├── package.json            # Defines `npm test` (no dependencies)
└── tests/
    └── fairwave.test.mjs   # Zero-dependency headless Chrome + DSP test suite
```
