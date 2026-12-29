// @vitest-environment happy-dom
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { Palette } from "lucide-react";
import { afterEach, describe, expect, it } from "vitest";
import { SettingsLayout, SettingsRow, SettingsSection } from "../src/design/index.js";
import { ProviderGrid, ProviderPages, ProviderStatement } from "../src/settings/ProviderPages.js";

afterEach(cleanup);

const repo = resolve(import.meta.dirname, "../../..");
const css = readFileSync(join(repo, "packages/ui/src/design.css"), "utf8");

/** The rem size of an element's `text-*` step in the desktop type scale. */
function size(element: HTMLElement): number {
  const sizes = [...element.classList].flatMap(name => {
    const step = /^text-([\w-]+)$/.exec(name)?.[1];
    const rem = step && new RegExp(`--text-${step}: ([\\d.]+)rem;`).exec(css)?.[1];
    return rem ? [Number(rem)] : [];
  });
  expect(sizes, element.outerHTML).toHaveLength(1);
  return sizes[0]!;
}

function sources(dir: string): string[] {
  return readdirSync(join(repo, dir), { withFileTypes: true, recursive: true })
    .filter(entry => entry.isFile() && entry.name.endsWith(".tsx"))
    .map(entry => join(entry.parentPath, entry.name));
}

describe("settings headings", () => {
  it("steps down in size from the page title to the rows, on one left edge", () => {
    render(<SettingsLayout onClose={() => undefined} sections={[{
      id: "ai", title: "Page", group: "g", icon: Palette, content: <ProviderPages>
        <ProviderStatement title="Feature" />
        <ProviderGrid title="Shelf" description="d">{null}</ProviderGrid>
        <SettingsSection title="Section"><SettingsRow title="Row" /></SettingsSection>
      </ProviderPages>,
    }]} />);
    const heading = (name: string) => screen.getByRole("heading", { name });
    const [page, feature, shelf, section, row] = ["Page", "Feature", "Shelf", "Section", "Row"].map(heading) as HTMLElement[];
    expect(size(page!)).toBeGreaterThan(size(feature!));
    expect(size(feature!)).toBeGreaterThan(size(section!));
    expect(size(shelf!)).toBe(size(section!));
    expect(size(section!)).toBeGreaterThan(size(row!));

    const column = page!.parentElement!;
    for (const title of [page!, feature!, shelf!, section!]) {
      for (let node = title; node !== column; node = node.parentElement!) {
        expect(node.className, "headings take no side padding or margin").not.toMatch(/(?:^|\s)-?[pm][xsl]-/);
      }
    }
  });

  it("leaves heading sizes to SettingsHeading in every settings file", () => {
    // Whole-app shells and the sign-in and consent screens only mount settings; settings.tsx defines the levels.
    const exempt = /[\\/](?:AccountGate|AiConsent|MobileApp|settings|desktop[\\/]src[\\/]ui)\.tsx$/;
    const files = ["apps/desktop/src", "apps/mobile/src", "packages/ui/src"].flatMap(sources)
      .filter(file => !exempt.test(file))
      .map(file => ({ file, text: readFileSync(file, "utf8") }))
      .filter(({ file, text }) => /src[\\/]settings[\\/]/.test(file) || /\bSettings(?:Section|Row|Heading)\b/.test(text));
    expect(files.length).toBeGreaterThan(20);
    const offenders = files.flatMap(({ file, text }) =>
      (text.match(/<h[12]\b[^>]*>|\btext-(?:base|lg|\d?xl|display|\[[\d.]+(?:px|rem|em)\])(?![\w-])/g) ?? [])
        .map(found => `${file.slice(repo.length + 1)}: ${found}`));
    expect(offenders).toEqual([]);
  });
});
