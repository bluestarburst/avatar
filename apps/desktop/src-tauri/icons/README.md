# Shared Assistant and Avatar icons

`original.svg` preserves the supplied artwork. `source.svg` retains its cat paths and transforms, with a square opaque background and no decorative filter layers. The cat reaches the right and bottom edges of the icon canvas.

`tray.svg` is the separate monochrome silhouette: no background, shadow, or outline; the eyes are transparent cutouts. `tray.png` is the 64px raster used by the overlay plugin, rendered as a template on macOS for light/dark menu bars.

```sh
node scripts/generate-app-icons.mjs
```

This generates assets only, not an app build. Assistant and Avatar share `icon.png`, `icon.ico`, and `icon.icns`. The script also refreshes mobile, favicon, and touch-icon assets. `source.png` is a legacy raster reference and is no longer the generation input.
