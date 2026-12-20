// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BeautifulMessage } from "@assistant/beautiful-ui/site/BeautifulMessage";
import { parseSettingsForm, type SettingsFormData } from "@assistant/beautiful-ui/site/parseSettingsForm";

afterEach(cleanup);

const inspectPayload: SettingsFormData = {
  title: "Avatar runtime status",
  subtitle: "Current configuration on this computer",
  mode: "inspect",
  status: { label: "Healthy", tone: "success" },
  sections: [
    {
      title: "Inference",
      fields: [
        { key: "keep_ready", label: "Keep model ready", kind: "toggle", value: true, previousValue: false },
        { key: "reply_length", label: "Reply length", kind: "segmented", value: "Brief", previousValue: "Normal", options: ["Brief", "Normal", "Detailed"] },
        { key: "temperature", label: "Temperature", kind: "slider", value: 0.7, min: 0, max: 2, step: 0.1 },
        { key: "model_id", label: "Model", kind: "readonly", value: "gemma4:12b-it-qat" },
      ],
    },
  ],
};

const formPayload: SettingsFormData = {
  title: "Avatar preferences",
  subtitle: "Adjust defaults before applying",
  mode: "form",
  submitLabel: "Apply changes",
  draftPrefix: "Please update my Avatar preferences:",
  sections: [
    {
      title: "Conversation",
      fields: [
        { key: "show_thinking", label: "Show thinking", description: "Show collapsible reasoning blocks", kind: "toggle", value: false },
        { key: "reply_length", label: "Reply length", kind: "segmented", value: "Normal", options: ["Brief", "Normal", "Detailed"] },
        { key: "model_config", label: "Model config", kind: "select", value: "Default", options: ["Default", "Performance", "Local Fast"] },
        { key: "max_tokens", label: "Max tokens", kind: "slider", value: 1024, min: 256, max: 4096, step: 128, suffix: " tok" },
        { key: "persona_note", label: "Style note", kind: "text", value: "Concise" },
        { key: "profile_id", label: "Profile ID", kind: "readonly", value: "assistant-companion", tone: "neutral" },
      ],
    },
  ],
};

function renderMessage(content: string, { onDraft, touchFriendly }: { onDraft?: (draft: string) => void; touchFriendly?: boolean } = {}) {
  return render(
    <BeautifulMessage
      message={{ id: "settings-msg", role: "assistant", status: "final", text: `\`\`\`assistant-settings-form\n${content}\n\`\`\`` }}
      pending={false}
      speaking={false}
      onSpeak={() => {}}
      onStopSpeaking={() => {}}
      onRecommendationDraft={onDraft}
      touchFriendly={touchFriendly}
    />,
  );
}

describe("assistant-settings-form rendering and parsing", () => {
  it("renders inspect mode as read-only with status badge and previous -> value change indicators", () => {
    renderMessage(JSON.stringify(inspectPayload));

    expect(screen.getByRole("region", { name: "Avatar runtime status" })).toBeTruthy();
    expect(screen.getByText("Healthy")).toBeTruthy();
    expect(screen.getByText("Off")).toBeTruthy();
    expect(screen.getByText("On")).toBeTruthy();
    expect(screen.getByText("Normal")).toBeTruthy();
    expect(screen.getByText("Brief")).toBeTruthy();
    expect(screen.getByText("gemma4:12b-it-qat")).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByRole("button", { name: /Apply|Add to draft/i })).toBeNull();
  });

  it("tracks form edits, resets cleanly, and sends a reviewed draft without mutating state", async () => {
    const user = userEvent.setup();
    const onDraft = vi.fn();
    renderMessage(JSON.stringify(formPayload), { onDraft, touchFriendly: true });

    expect(screen.queryByText(/modified/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "Reset" })).toBeNull();

    const toggle = screen.getByRole("switch", { name: "Show thinking" });
    expect(toggle.className).toContain("min-h-11");
    await user.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("Modified")).toBeTruthy();

    await user.click(screen.getByRole("tab", { name: "Brief" }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Model config" }), "Performance");
    fireEvent.change(screen.getByRole("slider", { name: "Max tokens" }), { target: { value: "2048" } });

    const styleNote = screen.getByRole("textbox", { name: "Style note" });
    await user.clear(styleNote);
    await user.type(styleNote, "Direct and calm");

    expect(screen.getByText("5 modified")).toBeTruthy();

    // Verify Reset restores all values
    await user.click(screen.getByRole("button", { name: "Reset" }));
    expect(screen.queryByText(/modified/i)).toBeNull();
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect((styleNote as HTMLInputElement).value).toBe("Concise");

    // Edit two fields and submit to draft
    expect(screen.getByText("Changes take effect only after you send the draft.")).toBeTruthy();
    await user.click(toggle);
    await user.click(screen.getByRole("tab", { name: "Detailed" }));
    await user.click(screen.getByRole("button", { name: "Apply changes" }));

    expect(onDraft).toHaveBeenCalledExactlyOnceWith(
      "Please update my Avatar preferences:\n- Show thinking: On\n- Reply length: Detailed",
    );
    expect(screen.getByText("Added to draft. Review and send when ready.")).toBeTruthy();
  });

  it("rejects malformed or out-of-bounds schemas and falls back to a regular code block", () => {
    expect(parseSettingsForm("{bad json")).toBeNull();
    expect(parseSettingsForm(JSON.stringify({ ...formPayload, mode: "execute" }))).toBeNull();
    expect(parseSettingsForm(JSON.stringify({ ...formPayload, sections: [] }))).toBeNull();
    expect(parseSettingsForm(JSON.stringify({
      ...formPayload,
      sections: [{
        fields: [
          { key: "dup", label: "First", kind: "toggle", value: true },
          { key: "dup", label: "Second", kind: "toggle", value: false },
        ],
      }],
    }))).toBeNull();
    expect(parseSettingsForm(JSON.stringify({
      ...formPayload,
      sections: [{
        fields: [{ key: "bad_slider", label: "Temp", kind: "slider", value: 5, min: 0, max: 2, step: 0.1 }],
      }],
    }))).toBeNull();
    expect(parseSettingsForm(JSON.stringify({
      ...formPayload,
      sections: [{
        fields: [{ key: "bad_select", label: "Mode", kind: "select", value: "Missing", options: ["A", "B"] }],
      }],
    }))).toBeNull();

    // More than 24 fields total is rejected
    const tooManyFields = Array.from({ length: 25 }, (_, i) => ({
      key: `f_${i}`,
      label: `Field ${i}`,
      kind: "toggle" as const,
      value: false,
    }));
    expect(parseSettingsForm(JSON.stringify({ ...formPayload, sections: [{ fields: tooManyFields }] }))).toBeNull();

    renderMessage("{broken-settings-json}");
    expect(screen.getByLabelText("assistant-settings-form code").textContent).toContain("{broken-settings-json}");
  });
});
