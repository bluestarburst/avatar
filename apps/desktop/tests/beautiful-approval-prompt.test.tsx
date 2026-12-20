// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BeautifulMessage } from "@assistant/beautiful-ui/site/BeautifulMessage";
import { DockedApprovalPrompt } from "@assistant/beautiful-ui/site/BeautifulApprovalPrompt";
import {
  findLatestPendingApprovalPrompt,
  parseApprovalPrompt,
  summarizeApprovalCommand,
  type ApprovalPromptData,
} from "@assistant/beautiful-ui/site/parseApprovalPrompt";
import { ApprovalCenter } from "../src/components/ApprovalCenter.js";

afterEach(cleanup);

const confirmPrompt: ApprovalPromptData = {
  title: "Switch Avatar default model?",
  detail: "Pull and switch the local model binding to gemma4:12b-it-qat.",
  badge: "Model change",
  summary: [
    { label: "Model", value: "gemma4:12b-it-qat", previousValue: "qwen3.5:4b" },
    { label: "Download size", value: "8.1 GB" },
  ],
  approveLabel: "Approve & switch",
  denyLabel: "Keep current",
  approveDraft: "Yes, pull gemma4:12b-it-qat and switch Avatar to it.",
  denyDraft: "Cancel the model switch and keep qwen3.5:4b.",
};

const questionPrompt: ApprovalPromptData = {
  title: "Configure research profile",
  detail: "Choose how Avatar should route research tasks.",
  badge: "Setup choice",
  summary: [{ label: "Profile", value: "researcher" }],
  questions: [
    { q: "Which model tier should Research use?", type: "radio", options: ["Performance", "Default"] },
    { q: "Which extras should be enabled?", type: "check", options: ["Show thinking", "Keep warm"] },
  ],
  approveLabel: "Apply choices",
  denyLabel: "Cancel",
};

describe("assistant-approval cards and avatar live approval summaries", () => {
  it("renders assistant-approval blocks as a clean summary card in chat history and falls back on invalid JSON", () => {
    render(
      <BeautifulMessage
        message={{
          id: "m-approval",
          role: "assistant",
          status: "final",
          text: `Here is the proposed change:\n\n\`\`\`assistant-approval\n${JSON.stringify(confirmPrompt)}\n\`\`\``,
        }}
        pending={false}
        speaking={false}
        onSpeak={() => {}}
        onStopSpeaking={() => {}}
      />,
    );

    expect(screen.getByRole("region", { name: "Switch Avatar default model?" })).toBeTruthy();
    expect(screen.getByText("Model change")).toBeTruthy();
    expect(screen.getByText("qwen3.5:4b")).toBeTruthy();
    expect(screen.getByText("gemma4:12b-it-qat")).toBeTruthy();
    expect(screen.queryByText(/approveDraft/)).toBeNull();

    cleanup();
    expect(parseApprovalPrompt("{invalid")).toBeNull();
    expect(parseApprovalPrompt(JSON.stringify({ ...questionPrompt, questions: [{ q: "Only one", type: "radio", options: ["Single"] }] }))).toBeNull();

    render(
      <BeautifulMessage
        message={{ id: "m-bad", role: "assistant", status: "final", text: "```assistant-approval\n{not-json}\n```" }}
        pending={false}
        speaking={false}
        onSpeak={() => {}}
        onStopSpeaking={() => {}}
      />,
    );
    expect(screen.getByLabelText("assistant-approval code").textContent).toContain("{not-json}");
  });

  it("summarizes avatar commands clearly on liveApproval cards while keeping the full raw command", () => {
    expect(summarizeApprovalCommand("avatar models pull gemma4:12b-it-qat")).toEqual({
      badge: "Model download",
      summary: [
        { label: "Action", value: "Pull model" },
        { label: "Model", value: "gemma4:12b-it-qat" },
      ],
    });
    expect(summarizeApprovalCommand("avatar config snapshot restore snap-2026-12-06")).toEqual({
      badge: "Config restore",
      summary: [
        { label: "Action", value: "Restore config snapshot" },
        { label: "Snapshot", value: "snap-2026-12-06" },
      ],
    });
    expect(summarizeApprovalCommand("avatar profiles put assistant-companion --model-config performance --reply-length brief")).toEqual({
      badge: "Profile update",
      summary: [
        { label: "Action", value: "Update profile" },
        { label: "Profile", value: "assistant-companion" },
        { label: "Model config", value: "performance" },
        { label: "Reply length", value: "brief" },
      ],
    });
    expect(summarizeApprovalCommand('bash -lc "avatar model-configs put performance --provider ollama --model gemma4:12b"')).toEqual({
      badge: "Model config",
      summary: [
        { label: "Action", value: "Update model config" },
        { label: "Config", value: "performance" },
        { label: "Provider", value: "ollama" },
        { label: "Model", value: "gemma4:12b" },
      ],
    });
    expect(summarizeApprovalCommand("avatar config apply --profile assistant-companion --key reply_length --value brief")).toEqual({
      badge: "Config change",
      summary: [
        { label: "Action", value: "Apply configuration" },
        { label: "Profile", value: "assistant-companion" },
        { label: "Setting", value: "reply_length" },
        { label: "Value", value: "brief" },
      ],
    });

    expect(summarizeApprovalCommand("ASSISTANT_CTL_CALLER=agent C:\\Avatar\\avatar.exe models pull qwen3.5:4b")?.badge).toBe("Model download");
    expect(summarizeApprovalCommand("cd ~/Avatar && avatar config snapshot restore snap-1")?.badge).toBe("Config restore");
    expect(summarizeApprovalCommand("ls ~/Avatar")).toEqual(summarizeApprovalCommand("ls ~/Documents"));

    const command = "avatar models pull gemma4:12b-it-qat";
    render(
      <ApprovalCenter
        approvals={[{ id: "ctl-1", title: "Run avatar", detail: "Download local model", command }]}
        onDecision={() => {}}
      />,
    );

    expect(screen.getByText("Model download")).toBeTruthy();
    expect(screen.getByText("Pull model")).toBeTruthy();
    expect(screen.getByText("gemma4:12b-it-qat")).toBeTruthy();
    expect(screen.getByLabelText("Command awaiting approval").textContent).toBe(command);
  });

  it("submits structured multi-question answers (including custom text) and confirm-only decisions", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn();
    const onDismiss = vi.fn();

    render(<DockedApprovalPrompt prompt={confirmPrompt} onRespond={onRespond} onDismiss={onDismiss} />);
    await user.click(screen.getByRole("button", { name: "Approve & switch" }));
    expect(onRespond).toHaveBeenCalledExactlyOnceWith("Yes, pull gemma4:12b-it-qat and switch Avatar to it.");

    cleanup();
    onRespond.mockClear();

    render(<DockedApprovalPrompt prompt={questionPrompt} onRespond={onRespond} onDismiss={onDismiss} />);
    expect(screen.getByText("Configure research profile")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Performance" }));
    await user.click(screen.getByRole("button", { name: "Continue" }));

    await user.click(screen.getByRole("button", { name: "Show thinking" }));
    await user.type(screen.getByRole("textbox", { name: "Custom answer" }), "Web search");
    await user.click(screen.getByRole("button", { name: "Apply choices" }));

    expect(onRespond).toHaveBeenCalledExactlyOnceWith(
      "Configure research profile:\n- Which model tier should Research use?: Performance\n- Which extras should be enabled?: Show thinking, Web search",
    );
  });

  it("only surfaces a pending approval prompt for the latest settled assistant message", () => {
    const block = `\`\`\`assistant-approval\n${JSON.stringify(confirmPrompt)}\n\`\`\``;
    expect(findLatestPendingApprovalPrompt([
      { id: "u1", role: "user", text: "Change model", status: "final" },
      { id: "a1", role: "assistant", text: block, status: "streaming" },
    ])).toBeNull();

    expect(findLatestPendingApprovalPrompt([
      { id: "u1", role: "user", text: "Change model", status: "final" },
      { id: "a1", role: "assistant", text: block, status: "final" },
    ])).toEqual({ messageId: "a1", prompt: confirmPrompt });

    expect(findLatestPendingApprovalPrompt([
      { id: "u1", role: "user", text: "Change model", status: "final" },
      { id: "a1", role: "assistant", text: block, status: "final" },
      { id: "u2", role: "user", text: "Approved", status: "final" },
    ])).toBeNull();
  });
});
