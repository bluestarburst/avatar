// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BeautifulMessage } from "@assistant/beautiful-ui/site/BeautifulMessage";
import { parseRecommendation } from "@assistant/beautiful-ui/site/parseRecommendation";

afterEach(cleanup);

const recommendation = JSON.stringify({
  title: "How should we handle the old chat?",
  options: [
    { title: "Keep it", detail: "Leave the conversation in the sidebar.", draft: "Keep this conversation." },
    { title: "Archive it", detail: "Move it out of recent chats.", draft: "Please archive this conversation." },
  ],
});

function renderReply(content: string, onRecommendationDraft?: (draft: string) => void | Promise<void>) {
  return render(<BeautifulMessage
    message={{ id: "assistant-recommendation", role: "assistant", status: "final", text: `Suggestion:\n\n\`\`\`assistant-recommendation\n${content}\n\`\`\`` }}
    pending={false}
    speaking={false}
    onSpeak={() => {}}
    onStopSpeaking={() => {}}
    onRecommendationDraft={onRecommendationDraft}
  />);
}

describe("Hermes recommendation presentation", () => {
  it("renders agent-authored options and adds only the selected reply to the draft", async () => {
    const user = userEvent.setup();
    const onRecommendationDraft = vi.fn();
    renderReply(recommendation, onRecommendationDraft);

    expect(screen.getByText("How should we handle the old chat?")).toBeTruthy();
    expect(screen.getByText("Leave the conversation in the sidebar.")).toBeTruthy();
    expect(screen.queryByText("High confidence")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Alternatives" }));
    await user.click(screen.getByRole("button", { name: /Archive it/ }));
    expect(screen.getByText("Move it out of recent chats.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Add to draft" }));
    expect(onRecommendationDraft).toHaveBeenCalledExactlyOnceWith("Please archive this conversation.");
    expect(screen.getByRole("button", { name: "Added to draft" }).hasAttribute("disabled")).toBe(true);
  });

  it("shows a failure without claiming the draft was updated", async () => {
    const user = userEvent.setup();
    renderReply(recommendation, () => { throw new Error("storage unavailable"); });
    await user.click(screen.getByRole("button", { name: "Add to draft" }));
    expect(screen.getByRole("alert").textContent).toContain("Could not add");
    expect(screen.getByRole("button", { name: "Add to draft" }).hasAttribute("disabled")).toBe(false);
  });

  it("keeps untrusted or incomplete recommendations as source text", () => {
    expect(parseRecommendation(JSON.stringify({ title: "Action", options: [{ title: "Run", detail: "Executes", draft: "" }] }))).toBeNull();
    expect(parseRecommendation(JSON.stringify({ title: "Too many", options: Array.from({ length: 5 }, () => ({ title: "Choice", detail: "Detail", draft: "Reply" })) }))).toBeNull();
    renderReply("{not-json}");
    expect(screen.getByLabelText("assistant-recommendation code").textContent).toContain("{not-json}");
  });

  it("shows the suggestion read-only when no composer is available", () => {
    renderReply(recommendation);
    expect(screen.getByText("Leave the conversation in the sidebar.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add to draft" })).toBeNull();
  });

  it("does not turn user-authored text into a draft action", () => {
    render(<BeautifulMessage
      message={{ id: "user-recommendation", role: "user", status: "final", text: `\`\`\`assistant-recommendation\n${recommendation}\n\`\`\`` }}
      pending={false}
      speaking={false}
      onSpeak={() => {}}
      onStopSpeaking={() => {}}
      onRecommendationDraft={vi.fn()}
    />);
    expect(screen.getByText("How should we handle the old chat?")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add to draft" })).toBeNull();
  });
});
