// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BeautifulMessage } from "@assistant/beautiful-ui/site/BeautifulMessage";
import { parseFineTune } from "@assistant/beautiful-ui/site/parseFineTune";

afterEach(cleanup);

const proposal = {
  title: "Profile card",
  optionLabel: "Density",
  fields: [
    { key: "width", label: "Width", value: 320, min: 160, max: 640, step: 8, suffix: "px" },
    { key: "radius", label: "Radius", value: 16, min: 0, max: 40, step: 2, suffix: "px" },
  ],
  options: ["Compact", "Comfortable"],
};

function reply(content: string, onDraft?: (draft: string) => void) {
  return render(<BeautifulMessage
    message={{ id: "design", role: "assistant", status: "final", text: `\`\`\`assistant-fine-tune\n${content}\n\`\`\`` }}
    pending={false}
    speaking={false}
    onSpeak={() => {}}
    onStopSpeaking={() => {}}
    onRecommendationDraft={onDraft}
  />);
}

describe("Hermes design fine-tune presentation", () => {
  it("uses the supplied properties and adds only a reviewed draft", async () => {
    const user = userEvent.setup();
    const onDraft = vi.fn();
    reply(JSON.stringify(proposal), onDraft);
    expect(screen.getByText("Profile card")).toBeTruthy();
    expect(screen.queryByText("Flavor card")).toBeNull();
    const apply = screen.getByRole("button", { name: "Add settings to draft" });
    expect(apply.hasAttribute("disabled")).toBe(true);
    await user.click(screen.getByRole("button", { name: "grid layout" }));
    await user.click(screen.getByRole("button", { name: "Choose Density" }));
    await user.click(screen.getByRole("button", { name: "Compact" }));
    await user.clear(screen.getByRole("textbox", { name: "Width value" }));
    await user.type(screen.getByRole("textbox", { name: "Width value" }), "500");
    await user.tab();
    await user.click(apply);
    expect(onDraft).toHaveBeenCalledExactlyOnceWith(
      "Please use these settings for Profile card: grid layout; Width 500px; Radius 16px; density Compact.",
    );
  });

  it("falls back to source text for invalid or unsafe data", () => {
    expect(parseFineTune(JSON.stringify({ ...proposal, fields: [proposal.fields[0]] }))).toBeNull();
    expect(parseFineTune(JSON.stringify({ ...proposal, fields: [proposal.fields[0], { ...proposal.fields[1], key: "width" }] }))).toBeNull();
    expect(parseFineTune(JSON.stringify({ ...proposal, fields: [proposal.fields[0], { ...proposal.fields[1], value: -1 }] }))).toBeNull();
    expect(parseFineTune(JSON.stringify({ ...proposal, title: "Bad\nTitle" }))).toBeNull();
    reply("{not-json}");
    expect(screen.getByLabelText("assistant-fine-tune code").textContent).toContain("{not-json}");
  });
});
