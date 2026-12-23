# Third-party notices

Retain original notices when redistributing source or binaries. The root MIT license does not relicense third-party material.

- [UI provenance](docs/ui-component-provenance.md), [T3 Code](packages/ui/LICENSE.T3-CODE), [desktop design](apps/desktop/src/design/LICENSE.t3code), [AI Elements](packages/ui/LICENSE.AI-ELEMENTS) and [Beautiful UI](packages/beautiful-ui/src/LICENSE).
- [Vendored mobile browser plugin](apps/mobile/vendor/tauri-plugin-in-app-browser/LICENSE).
- [Bundled agent resources](apps/desktop/src-tauri/resources/agent-skills/external-agent-resources) include individual LICENSE and NOTICE files. Retain them with the skills.
- Provider marks in [brandPaths.ts](apps/desktop/src/components/brandPaths.ts) come from [Lobe Icons](https://github.com/lobehub/lobe-icons) (MIT, Copyright (c) 2023 LobeHub). The marks are trademarks of their owners and only identify the services Avatar connects to.
- Motion assets by Shiny / Mate Engine are separately supplied. [Provenance and permission record](experiments/avatar-feasibility/src/assets/mate/credits.json). Check applicable redistribution rights before reusing assets in forks.
- Hermes, OpenRTC, Tauri, llama.cpp, uv, ripgrep, speech engines, fonts and other dependencies retain their upstream terms. Model weights, voices and user-imported avatars have individual terms. Check those terms before distribution.

## On-demand downloads

Avatar does not ship a default language model, speech weights or a character VRM. Model selection and speech setup fetch assets from upstream services such as Hugging Face or a configured model provider. Users can also supply their own files. Review each model card and any access conditions before downloading or using a model. Keep caches out of installers and release archives. Runtime libraries, native sidecars and motion assets are separate distribution items.

## Speech distribution review

The Pocket TTS integration uses [pocket-tts-onnx](https://github.com/thewh1teagle/pocket-tts-onnx) by thewh1teagle (CC BY 4.0) and [Pocket TTS](https://github.com/kyutai-labs/pocket-tts) by Kyutai. The dependency tree includes [eSpeak NG](https://github.com/espeak-ng/espeak-ng) (GPL-3.0-or-later). Review source availability, notices and license obligations for the exact distribution before shipping a combined binary. The MIT grant does not replace those terms.

## OpenRTC 3.4.0

Required Notice: Copyright (c) 2026 Bryant Hargreaves and OpenRTC contributors.

The published OpenRTC runtime and Tauri SDK include the [PolyForm Shield License 1.0.0](apps/avatar-web/public/licenses/openrtc.txt). The file-transfer package refers to OpenRTC's repository license. These dependencies are separate from Avatar's MIT-licensed source. Review the terms for permitted uses and distribution.
