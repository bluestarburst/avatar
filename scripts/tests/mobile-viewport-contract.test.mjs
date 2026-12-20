import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const assistantRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));

test("mobile owns one dynamic viewport without disabling accessible zoom", async () => {
  const [document, theme, app, mobileCss] = await Promise.all([
    readFile(resolve(assistantRoot, "apps", "mobile", "index.html"), "utf8"),
    readFile(resolve(assistantRoot, "packages", "ui", "src", "theme.css"), "utf8"),
    readFile(resolve(assistantRoot, "apps", "mobile", "src", "MobileApp.tsx"), "utf8"),
    readFile(resolve(assistantRoot, "apps", "mobile", "src", "mobile.css"), "utf8"),
  ]);

  assert.match(document, /class="mobile-app-document"/u);
  assert.match(document, /width=device-width/u);
  assert.match(document, /initial-scale=1\.0/u);
  assert.doesNotMatch(document, /(?:maximum-scale|minimum-scale|user-scalable=no)/u);
  assert.match(document, /viewport-fit=cover/u);

  assert.match(
    theme,
    /\.mobile-app-document #app\s*\{[^}]*height: 100%;[^}]*overflow: hidden;/su,
  );
  assert.match(
    theme,
    /\.mobile-app-viewport\s*\{[^}]*height: 100vh;[^}]*overflow: hidden;[^}]*touch-action: pan-y;/su,
  );
  assert.match(
    theme,
    /@supports \(height: 100dvh\)\s*\{[^}]*height: 100dvh;[^}]*max-height: 100dvh;/su,
  );
  assert.match(
    theme,
    /\.safe-area-shell\s*\{[^}]*padding-top: env\(safe-area-inset-top\);[^}]*padding-bottom: env\(safe-area-inset-bottom\);/su,
  );
  // The rendered root and transcript own the class/scrolling contract in
  // mobile-ui.test.tsx. Class ordering in JSX is not viewport behavior.
  assert.match(mobileCss, /\.mobile-beautiful-header\s*\{[^}]*padding-top: calc\(env\(safe-area-inset-top, 0px\) \+ 6px\);/su);
  assert.match(mobileCss, /\.mobile-main-stage section\[aria-label="Avatar chat"\] > div:last-child\s*\{[^}]*padding-bottom: calc\(max\(env\(safe-area-inset-bottom, 0px\), 12px\) - 6px\);/su);
  assert.match(mobileCss, /\[data-keyboard-open="true"\] \.mobile-main-stage section\[aria-label="Avatar chat"\] > div:last-child\s*\{[^}]*padding-bottom: 6px;/su);
  assert.doesNotMatch(app, /\bh-svh\b/u);
});
