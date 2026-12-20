import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseApprovalPrompt } from "@assistant/beautiful-ui/site/parseApprovalPrompt";
import { parseSettingsForm } from "@assistant/beautiful-ui/site/parseSettingsForm";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TAURI_SRC = path.resolve(__dirname, "..", "src-tauri", "src");

function extractFencedBlocks(markdown: string, language: string): string[] {
  const blocks: string[] = [];
  const fence = /```([^\r\n]*)\r?\n([\s\S]*?)```/g;
  for (const match of markdown.matchAll(fence)) {
    if ((match[1] ?? "").trim() === language) {
      blocks.push((match[2] ?? "").trim());
    }
  }
  return blocks;
}

describe("bundled Hermes skill BeautifulUI block schemas", () => {
  const skillFiles = [
    {
      name: "assistant_rich_presentation_skill.md",
      minSettingsForms: 2,
      minApprovals: 2,
    },
    {
      name: "assistant_self_config_skill.md",
      minSettingsForms: 2,
      minApprovals: 1,
    },
  ];

  for (const file of skillFiles) {
    const content = readFileSync(path.join(TAURI_SRC, file.name), "utf8");

    it(`parses every assistant-settings-form example in ${file.name}`, () => {
      const blocks = extractFencedBlocks(content, "assistant-settings-form");
      expect(blocks.length).toBeGreaterThanOrEqual(file.minSettingsForms);
      for (const [index, block] of blocks.entries()) {
        const parsed = parseSettingsForm(block);
        expect(parsed, `${file.name} assistant-settings-form #${index + 1} failed to parse`).not.toBeNull();
      }
    });

    it(`parses every assistant-approval example in ${file.name}`, () => {
      const blocks = extractFencedBlocks(content, "assistant-approval");
      expect(blocks.length).toBeGreaterThanOrEqual(file.minApprovals);
      for (const [index, block] of blocks.entries()) {
        const parsed = parseApprovalPrompt(block);
        expect(parsed, `${file.name} assistant-approval #${index + 1} failed to parse`).not.toBeNull();
      }
    });
  }

  it("covers both settings modes and all six field kinds in assistant_rich_presentation_skill.md", () => {
    const content = readFileSync(path.join(TAURI_SRC, "assistant_rich_presentation_skill.md"), "utf8");
    const forms = extractFencedBlocks(content, "assistant-settings-form")
      .map((block) => parseSettingsForm(block))
      .filter((parsed): parsed is NonNullable<typeof parsed> => parsed !== null);

    const modes = new Set(forms.map((form) => form.mode));
    expect(modes).toEqual(new Set(["inspect", "form"]));

    const kinds = new Set(
      forms.flatMap((form) => form.sections.flatMap((section) => section.fields.map((field) => field.kind))),
    );
    expect(kinds).toEqual(new Set(["toggle", "segmented", "select", "slider", "text", "readonly"]));
  });

  it("covers both binary confirmation and multi-choice questions in assistant_rich_presentation_skill.md", () => {
    const content = readFileSync(path.join(TAURI_SRC, "assistant_rich_presentation_skill.md"), "utf8");
    const prompts = extractFencedBlocks(content, "assistant-approval")
      .map((block) => parseApprovalPrompt(block))
      .filter((parsed): parsed is NonNullable<typeof parsed> => parsed !== null);

    expect(prompts.some((prompt) => !prompt.questions || prompt.questions.length === 0)).toBe(true);
    const questionTypes = new Set(
      prompts.flatMap((prompt) => (prompt.questions ?? []).map((question) => question.type)),
    );
    expect(questionTypes).toEqual(new Set(["radio", "check"]));
  });
});
