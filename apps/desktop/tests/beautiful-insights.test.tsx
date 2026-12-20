// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { BeautifulMessage } from "@assistant/beautiful-ui/site/BeautifulMessage";
import { parseInsights } from "@assistant/beautiful-ui/site/parseInsights";

afterEach(cleanup);

function renderReply(content: string, status: "final" | "streaming" = "final") {
  return render(<BeautifulMessage
    message={{ id: "assistant-insights", role: "assistant", status, text: `Measured results:\n\n\`\`\`assistant-insights\n${content}\n\`\`\`` }}
    pending={status === "streaming"}
    speaking={false}
    onSpeak={() => {}}
    onStopSpeaking={() => {}}
  />);
}

describe("Hermes insight presentation", () => {
  it("presents only supplied values and lets the reader browse pages", async () => {
    const content = JSON.stringify({
      title: "Run insights",
      items: [
        { summary: "The first run was slower.", metricLabel: "Latency", metricValue: "520 ms", points: [520, 480, 420] },
        { summary: "The second run completed.", metricLabel: "Tokens", metricValue: "86", detail: "Measured locally" },
      ],
    });
    renderReply(content);
    expect(screen.getByText("Run insights")).toBeTruthy();
    expect(screen.getByText("520 ms")).toBeTruthy();
    expect(screen.getByRole("img", { name: /Latency trend across 3 supplied values/ })).toBeTruthy();
    expect(screen.queryByText("Should I rebalance flavors?")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Next insight" }));
    expect(screen.getByText("86")).toBeTruthy();
    expect(screen.getByText("Measured locally")).toBeTruthy();
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("keeps malformed and incomplete data visible as source", () => {
    expect(parseInsights(JSON.stringify({ title: "x", items: [{ summary: "x", metricLabel: "y", metricValue: "z", points: [1] }] }))).toBeNull();
    expect(parseInsights(JSON.stringify({ title: "x", items: [{ summary: "x", metricLabel: "y", metricValue: "z", points: [1, "2"] }] }))).toBeNull();
    renderReply("{not-json}");
    expect(screen.getByLabelText("assistant-insights code").textContent).toContain("{not-json}");
  });

  it("waits until the fenced block is complete before rendering the carousel", () => {
    renderReply(JSON.stringify({ title: "Run insights", items: [{ summary: "Done", metricLabel: "Tokens", metricValue: "86" }] }), "streaming");
    expect(screen.queryByRole("button", { name: "Next insight" })).toBeNull();
  });
});
