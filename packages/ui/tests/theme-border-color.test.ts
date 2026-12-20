import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const srcDir = resolve(fileURLToPath(new URL("../src", import.meta.url)));

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function splitTopLevelLayers(rawCss: string): {
  layers: Map<string, string[]>;
  unlayered: string;
} {
  const css = stripComments(rawCss);
  const layers = new Map<string, string[]>();
  let unlayered = "";
  let index = 0;

  while (index < css.length) {
    const match = css.slice(index).match(/@layer\s+([a-zA-Z0-9_-]+)\s*\{/);
    if (!match || match.index === undefined) {
      unlayered += css.slice(index);
      break;
    }

    const blockStart = index + match.index;
    unlayered += css.slice(index, blockStart);

    const layerName = match[1];
    let cursor = blockStart + match[0].length;
    let depth = 1;
    const bodyStart = cursor;

    while (cursor < css.length && depth > 0) {
      const ch = css[cursor];
      if (ch === "{") depth += 1;
      else if (ch === "}") depth -= 1;
      cursor += 1;
    }

    const body = css.slice(bodyStart, cursor - 1);
    const existing = layers.get(layerName) ?? [];
    existing.push(body);
    layers.set(layerName, existing);
    index = cursor;
  }

  return { layers, unlayered };
}

describe("theme and settings border-color layering", () => {
  it("keeps the universal border-color reset inside @layer base in theme.css", async () => {
    const css = await readFile(resolve(srcDir, "theme.css"), "utf8");
    const { layers, unlayered } = splitTopLevelLayers(css);
    const baseLayer = (layers.get("base") ?? []).join("\n");

    expect(baseLayer).toMatch(/\*\s*\{[^}]*border-color\s*:\s*var\(--border\)/s);
    expect(unlayered).not.toMatch(/\*\s*\{[^}]*border-color\s*:/s);
    expect(unlayered).not.toMatch(/\bborder-color\s*:/);
  });

  it("keeps settings border-color styling layered in settings-layout.css without the unlayered border-color workaround", async () => {
    const css = await readFile(resolve(srcDir, "settings-layout.css"), "utf8");
    const { layers, unlayered } = splitTopLevelLayers(css);
    const componentsLayer = (layers.get("components") ?? []).join("\n");

    // No unlayered border-color overrides remain from the PR #136 workaround.
    expect(unlayered).not.toMatch(/border(?:-(?:top|right|bottom|left))?-color\s*:/);
    expect(css).not.toContain("--settings-border");

    // Disabled mobile primary buttons still clear their border color in @layer components.
    expect(componentsLayer).toMatch(
      /\.mobile-app-document\s+:is\(\.assistant-settings-panel,\s*\.settings-section\)\s+\.button\.button--primary:is\(:disabled,\s*\[aria-disabled="true"\]\)\s*\{[^}]*border-color\s*:\s*transparent/s,
    );

    // Unlayered overrides remain only for unlayered global focus/sizing rules.
    expect(unlayered).toMatch(/:focus-visible\s*\{[^}]*outline-color\s*:\s*var\(--ring\)/s);
    expect(unlayered).toMatch(/\.button\.button--icon-only\s*\{[^}]*min-height\s*:\s*2\.75rem/s);

    // No container queries remain in settings-layout.css (PR #254 WebView2 flex-wrap fix).
    expect(css).not.toMatch(/@container\b/);
    expect(css).not.toMatch(/\bcontainer\s*:/);
  });
});
