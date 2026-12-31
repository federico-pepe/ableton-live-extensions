# Ableton Live Extensions Experiments

![Ableton Live Extensions](/images/Ableton-Extensions.png)

🖥️ [Watch my introductory video on YouTube](https://www.youtube.com/watch?v=_izRiBGngGI)

*Break what's expected. Make Live your own.* 

Extensions are a new way to enhance Live's capabilities with powerful tools that can speed up your workflow by automating repetitive tasks, sparkle or scramble new ideas and even more.

This repository is a collection of some of the extensions I've developed for you to try out, explore and edit. Most of them are just tests designed to check out the SDK's capabilities.

You can read more about Ableton Extensions here:

* [Ableton.com](https://www.ableton.com/en/live/extensions)
* [Extension SDK](https://ableton.github.io/extensions-sdk)
* [Join Ableton's Discord](https://discord.gg/ableton) to discuss about extensions

## Requirements

* Ableton Live Suite 12.4.5 beta

## Disclaimer

I built most of these extensions with the help of *Claude Code* handling most of the heavy lifting on the code side. If that makes you uneasy or you're not on board with that approach, no worries at all. Either way, thanks a lot for taking the time to check it out.

A big thank you to **Rain** and **Jackie** for helping me building the **Bird Game** extension and make it look so good. Thank you Glau [@glaurossi](https://github.com/glaurossi) for making **Doom** compatible with Windows. **Freesound Sampler** is developed in collaboration with feedback from Frederic Font Corbera [@ffont](https://github.com/ffont) the Freesound lead developer.

---

# Extensions

| Name | Version | Description | Download | Source |
|---|---|---|---|---|
| Arrangement Helper | 0.0.8 | Builds structured arrangements with named, colored sections on a MIDI track. *⚠️ Please read the current known limitations in the extension's README file.* | [⬇️ Download](download/Arrangement-Helper-0.0.8.ablx) | [🏗️ Source](extensions/arrangement-helper) |
| Audio to MIDI ✨ | 1.1.2 | The evolution of Basic Pitch: converts audio clips to MIDI with a choice of models (Basic Pitch, Dettato, MuScriptor), one right-click entry per model, one MIDI track per recognized instrument. Models run locally; all but Basic Pitch download on first use. *⚠️ MuScriptor weights are non-commercial (CC BY-NC 4.0). Tested on macOS only.* | [⬇️ Download](download/Audio-to-MIDI-1.1.2.ablx) | [🏗️ Source](extensions/audio-to-midi-improved) |
| Basic Pitch | 1.0.3 | Converts audio clips to MIDI using Spotify's Basic Pitch neural network, fully offline (macOS & Windows) | [⬇️ Download](download/Basic-Pitch-1.0.3.ablx) | [🏗️ Source](extensions/spotify-basic-pitch) |
| Bird Game | 1.1.0 | A just-for-fun game inspired by Flappy Bird that turns your run into a MIDI clip (macOS & Windows) | [⬇️ Download](download/bird-game-1.1.0.ablx) | [🏗️ Source](extensions/bird-game) |
| Chord Progression Helper | 0.5.1 | Builds chord progressions from any key and writes them as a MIDI clip | [⬇️ Download](download/Chord-Progression-Helper-0.5.1.ablx) | [🏗️ Source](extensions/chord-progression-helper) |
| Chord Voicing Helper | 1.0.2 | Detects chords in a MIDI clip and lets you apply and preview voicing strategies | [⬇️ Download](download/Chord-Voicing-Helper-1.0.2.ablx) | [🏗️ Source](extensions/chord-voicings-helper) |
| ChromaFlux | 0.0.7 | Randomizes Instrument Rack parameters with configurable mode and intensity | [⬇️ Download](download/ChromaFlux-0.0.7.ablx) | [🏗️ Source](extensions/chroma-flux) |
| Doom | 1.0.0 | Runs the original DOOM Shareware (1993) fully offline inside Ableton Live (macOS & Windows) | [⬇️ Download](download/Doom-1.0.0.ablx) | [🏗️ Source](extensions/doom) |
| Duplicate Track | 0.0.7 | Duplicates a track without copying its clips | [⬇️ Download](download/Duplicate-Track-0.0.7.ablx) | [🏗️ Source](extensions/duplicate-track) |
| Freesound Sampler ✨ | 1.3.0 | Searches Freesound.org and downloads sounds directly into your tracks or straight into a Simpler | [⬇️ Download](download/Freesound-Sampler-1.3.0.ablx) | [🏗️ Source](extensions/freesound-sampler) |
| Session to Arrangement Bridge | 0.0.9 | Transfers all Session View clips into Arrangement View with full fidelity. *⚠️ Please read the current known limitations in the extension's README file.* | [⬇️ Download](download/Session-to-Arrangement-Bridge-0.0.9.ablx) | [🏗️ Source](extensions/session-arrangement-bridge) |
| Snake | 0.0.7 | Play Snake inside Live and turn your gameplay into a MIDI clip | [⬇️ Download](download/Snake-0.0.7.ablx) | [🏗️ Source](extensions/snake) |
| Track Creator | 0.0.6 | Creates multiple audio or MIDI tracks at once from a simple dialog | [⬇️ Download](download/Track-Creator-0.0.6.ablx) | [🏗️ Source](extensions/track-creator) |
| Transpose Clips | 0.1.0 | Transposes every MIDI clip in the Live Set by a chosen number of semitones | [⬇️ Download](download/Transpose-Clips-0.1.0.ablx) | [🏗️ Source](extensions/transposer) |

✨ *Most recently updated*

---

# Changelog

## December 31, 2026

### Audio to MIDI 1.1.2
- **Memory is freed after each conversion** — Models could keep several GB of RAM until Live was restarted. They are now released when a conversion finishes, fails or is cancelled. Memory use is still high while Dettato runs
- **Better Dettato notes** — Dettato's evidence repairer now removes wrong notes, corrects timing and adds missed notes. It downloads on first use (about 20 MB)
- **Cleaner model input** — Audio for Dettato and MuScriptor is resampled with a higher-quality filter

### Freesound Sampler 1.3.0
- **Search history** — Click **History** to see your latest 15 searches, filters included, and repeat one with a click. **Clear history** empties the list

## December 21, 2026

### SDK 1.0.0-beta.2
- **All extensions** now build against SDK and CLI 1.0.0-beta.2 (requires Node.js 24.14.1 or later for local builds)

### Freesound Sampler 1.2.0
- **Load into Simpler** — Right-click a **Simpler** device, choose **Find samples**, and the sound you pick replaces the sample loaded in that Simpler

### Session to Arrangement Bridge 0.0.9
- **Correct clip lengths** — Picks up the SDK fix for `Clip.duration` on Session View clips, so transferred clips get the right length

## December 10, 2026

### Audio to MIDI 1.0.1
- **Evolution of Basic Pitch** — Basic Pitch is now one of five models in the new Audio to MIDI extension (the original Basic Pitch extension stays available)
- **New models** — Dettato, Dettato + Instruments and MuScriptor (Small and Medium), all run locally with ONNX Runtime
- **One right-click entry per model** — "Audio to MIDI: Basic Pitch", "Audio to MIDI: Dettato + Instruments", and so on; no picker dialog
- **Instrument tracks** — Each MIDI track is named after the recognized instrument (Drums, Trumpet, Electric Piano, ...)
- **Model downloads** — Dettato and MuScriptor models download on first use and are checked against SHA-256 hashes. The package is about 75 MB because it bundles ONNX Runtime

## June 28, 2026

### Basic Pitch 1.0.3
- **Indeterminate progress bar** — During transcription the progress bar now animates in indeterminate mode instead of freezing. TF.js CPU inference is synchronous and blocks Node's single thread, so a fixed percentage could not update until inference finished.

## June 15, 2026

### Freesound Sampler 1.1.3
- **Inspire Me** — Click **Inspire Me** to pick a random search term and instantly discover unexpected sounds
- **OAuth login** - Improved workflow. Removed API Key field.

## June 12, 2026

### Freesound Sampler 1.0.0
- **OAuth login** — Log in with your Freesound account directly from the extension; no manual API key needed
- **Original quality downloads** — When logged in, sounds are downloaded in their original format (WAV, FLAC, AIFF, …) instead of MP3 previews
- **Attribution helper** — The Attributions view lists imported sounds with a one-click copy for crediting creators
- **Advanced search filters** — Filter by timbre descriptors (brightness, warmth, roughness, etc.), key, BPM, duration, license, and more

## June 9, 2026

### Bird Game 1.1.0
- **Windows support** — Now runs on both macOS and Windows

### Doom 1.0.0
- **Windows support** — Now runs on both macOS and Windows (thanks to Glau [@glaurossi](https://github.com/glaurossi))
- **Fully offline** — All game assets bundled; no internet connection required

## June 7, 2026

### Basic Pitch 1.0.0
- **Windows support** — Full cross-platform support (macOS & Windows) thanks to [@jwfeniello](https://github.com/jwfeniello)
- **Bundled model** — ML model runs entirely locally; no data leaves your machine
- **Stability fixes** — Fixed host crash and handling of compressed audio samples

## June 1, 2026

### Initial public release
- **Bird Game 1.0.0** — Flappy Bird-inspired game that turns your run into a MIDI clip
- **Doom** — Original DOOM Shareware (1993) running inside Ableton Live, migrated to the new SDK
- **Arrangement Helper**, **Basic Pitch**, **Chord Progression Helper**, **Chord Voicing Helper**, **ChromaFlux**, **Duplicate Track**, **Freesound Sampler**, **Session to Arrangement Bridge**, **Snake**, **Track Creator**, **Transpose Clips** — first public versions