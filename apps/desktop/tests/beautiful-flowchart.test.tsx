// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BeautifulMessage } from "@assistant/beautiful-ui/site/BeautifulMessage";
import { parseFlowchart } from "@assistant/beautiful-ui/site/parseFlowchart";

afterEach(cleanup);

function renderReply(content: string, status: "final" | "streaming" = "final") {
  return render(<BeautifulMessage
    message={{ id: "assistant-flowchart", role: "assistant", status, text: `Here is the process:\n\n\`\`\`assistant-flowchart\n${content}\n\`\`\`` }}
    pending={status === "streaming"}
    speaking={false}
    onSpeak={() => {}}
    onStopSpeaking={() => {}}
  />);
}

describe("Hermes flowchart presentation", () => {
  it("renders supplied steps without sample content or editable controls", () => {
    renderReply(JSON.stringify({ title: "Release flow", steps: [
      { title: "Inspect", detail: "Read the current revision.", kind: "Review" },
      { title: "Build", detail: "Compile the signed app." },
    ] }));
    expect(screen.getByText("Release flow")).toBeTruthy();
    expect(screen.getByText("Read the current revision.")).toBeTruthy();
    expect(screen.getByText("Compile the signed app.")).toBeTruthy();
    expect(screen.queryByText("New order created")).toBeNull();
    expect(screen.queryByRole("button", { name: "Inspect" })).toBeNull();
  });

  it("leaves invalid and streaming blocks as text", () => {
    expect(parseFlowchart(JSON.stringify({ title: "Too short", steps: [{ title: "One", detail: "Only one" }] }))).toBeNull();
    expect(parseFlowchart(JSON.stringify({ title: "Bad", steps: [{ title: "One", detail: "Fine" }, { title: "Two", detail: "" }] }))).toBeNull();
    renderReply("{not-json}");
    expect(screen.getByLabelText("assistant-flowchart code").textContent).toContain("{not-json}");
    cleanup();
    renderReply(JSON.stringify({ title: "Flow", steps: [{ title: "One", detail: "First" }, { title: "Two", detail: "Second" }] }), "streaming");
    expect(screen.queryByText("First")).toBeNull();
  });
});
