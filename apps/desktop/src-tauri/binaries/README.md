# Desktop Sidecar Binaries

This directory holds generated Tauri sidecar binaries. Do not commit the
platform executables.

Run this from `assistant/` before packaging desktop builds:

```bash
pnpm hermes:bootstrap-sidecars
pnpm fabric:bootstrap-sidecar
```

The script downloads pinned `uv` and `ripgrep` (`rg`) releases, verifies their
SHA-256 checksums, and writes `uv-$TARGET_TRIPLE` / `rg-$TARGET_TRIPLE` (or
`.exe` on Windows), matching the `bundle.externalBin` entries in
`tauri.conf.json`.

The Fabric bootstrap builds the root workspace's pinned `fabric/` submodule
and writes `fabric-$TARGET_TRIPLE` beside the Hermes sidecars. In an isolated
Assistant checkout, pass `--fabric-root=/absolute/path/to/fabric` after the
script name. The bootstrap checks that the binary supports the authenticated
admin and MCP proxy surfaces and owner-only managed credential store Assistant
needs. Rebuild this sidecar when the
Fabric source changes; Tauri does not update an existing binary automatically.
Release CI must replace this source-build lane with checksummed, signed Fabric
release assets.
