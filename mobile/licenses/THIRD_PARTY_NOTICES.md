# Voice engine third-party notices

The voice engine is local to the phone. Recorded audio is passed to the embedded
speech model on device and is not uploaded. The model files are not bundled with
the app. They may be downloaded only after an explicit setup action in the app.

The readable notice bundled with the app is `ios/VoiceNotices.txt` (resource name
`VoiceNotices`, extension `txt`). It contains the license texts below and the
model attribution.

## Hex

- Source: `https://github.com/anomalyco/hex`
- Commit: `5b2432571b98d95959639aa44f48d0ae03657668`
- License: MIT, copyright (c) 2026 Christopher Langton. Full text in
  `Hex-LICENSE.txt`.
- Files used as source: `ios/HEXMobile/ParakeetTranscriber.swift`,
  `ios/HEXMobile/AudioBackend.swift`, `ios/HEXShared/ParakeetLoadGuard.swift`,
  `ios/HEXShared/SpeechModelStore.swift`.
- Adaptations in chad: one English Parakeet v2 transcriber without language or
  engine selection; one on-demand recorder using AVAudioRecorder with mixed
  playback and built-in microphone preference; no keyboard, settings, Bluetooth
  dictation, voice isolation, keep-warm microphone or Apple speech fallback.
  Serialization, cancellation generations and the UI seam were added locally.

## FluidAudio

- Source: `https://github.com/FluidInference/FluidAudio`
- Version: `v0.18.5`, commit `84f3724aa6fd7b53cb90360270acdf0276665fb4`
- License: Apache License 2.0. Full text in `FluidAudio-LICENSE.txt`.
- Package use: exact version `0.18.5` with Swift package traits `[]` on the
  Swift 6.2 manifest. The verified manifest conditions the NeMo text processing
  binary and TTS G2P resources behind their respective traits, so neither is
  enabled. The app uses only the Parakeet ASR APIs.
- The package default logger was configured by chad before model use to drop
  debug and lower messages and stop console mirroring.

## Model weights

- Repository: `FluidInference/parakeet-tdt-0.6b-v2-coreml`
- Model card: `https://huggingface.co/FluidInference/parakeet-tdt-0.6b-v2-coreml`
- Revision: `ee09c569f73759e6d44c9bd16766f477b2b36d39`, pinned for downloads and loads through FluidAudio's `ModelRegistry.revisionOverrides`. FluidAudio v0.18.5 defaults this repository to `main`; the app overrides it before any model operation.
- License: Creative Commons Attribution 4.0 International (`cc-by-4.0`), as
  declared in the model card metadata and README. Full legal text is in
  `VoiceNotices.txt`.
- Attribution: Parakeet TDT 0.6B V2 CoreML by the FluidInference team, based on
  NVIDIA's Parakeet TDT model.
- Weights are not part of the app or repository. They are downloaded from the
  model repository only after the person explicitly allows setup.
