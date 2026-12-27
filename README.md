# Avatar

Avatar runs a Hermes assistant on your desktop. Chat with a local model, connect your own provider, or control the desktop from an enrolled phone or browser. Conversation history lives on your devices. Hosted connections use OpenRTC.

## Try it

Download an [official build](https://github.com/bluestarburst/openrtc-assistant-releases/releases). For local use, continue without signing in, select a [model](docs/local-models.md) and start a conversation. Hosted model providers can receive your prompts. Only enroll devices you trust.

## Local or online

Avatar picks and sets up a local model that leaves room for your other apps. Every part can be changed in **Settings → AI providers**, where you can also connect Claude, ChatGPT, Gemini, OpenRouter and other online services. The desktop character, personality and curiosity are optional and off until you turn them on in **Settings → Character**.

## Model downloads

Model weights are downloaded when a model or voice is selected or set up. Use a local model you already have or choose a download from the catalog. Initial setup may require network access and several GB of storage. Direct downloads contact the upstream host. Review its model card, terms and access requirements. [Third-party notices](THIRD_PARTY_NOTICES.md) explain which runtimes the app ships.

## Build from source

Install Node 22.13 or newer, pnpm 11.7.0, Rust and the [Tauri platform prerequisites](https://v2.tauri.app/start/prerequisites/). Use a fresh checkout and close other Avatar desktop hosts before launching.

```sh
pnpm install --frozen-lockfile
pnpm run setup
pnpm build:packages
pnpm hermes:bootstrap-sidecars
pnpm debug:desktop:native
```

Setup copies public settings once. No company secrets, private service checkout or developer account are required. The first setup downloads runtime dependencies. The development app has its own data directory. It can sign into your real account. Enroll it as a separate device. Official builds also include [Fabric](https://github.com/bluestarburst/fabric), which adds extra tools. The debug build runs without it.

Use `pnpm dev:mobile` for the mobile frontend or `pnpm --filter @assistant/avatar-web dev` for the site. Hosted browser sign-in requires a registered origin.

## Explore

- [Configuration and cross-device testing](docs/environment.md)
- [Architecture](ARCHITECTURE.md) and [developer API](docs/developer-api.md)
- [CLI](docs/avatar-cli.md) and [contributing](CONTRIBUTING.md)
- [Security](SECURITY.md) and [community standards](CODE_OF_CONDUCT.md)

Avatar-owned code is [MIT licensed](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md) and [branding](TRADEMARKS.md). Infrastructure, signing and hosted services are maintained separately.
