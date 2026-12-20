// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BeautifulMessage } from "@assistant/beautiful-ui/site/BeautifulMessage";
import { parseContextCards } from "@assistant/beautiful-ui/site/parseContextCards";
import ContextCards from "@assistant/beautiful-ui/primitives/ContextCards";

afterEach(cleanup);

function renderReply(content: string) {
  return render(<BeautifulMessage
    message={{ id: "context", role: "assistant", status: "final", text: `\`\`\`assistant-context-cards\n${content}\n\`\`\`` }}
    pending={false}
    speaking={false}
    onSpeak={() => {}}
    onStopSpeaking={() => {}}
  />);
}

describe("Hermes source context presentation", () => {
  it("shows only supplied excerpts and safe source links", () => {
    renderReply(JSON.stringify({
      title: "Sources consulted",
      chunks: [
        { title: "Runtime rule", excerpt: "Hermes owns the agent loop.", source: "Architecture guide", kind: "file" },
        { title: "API reference", excerpt: "The endpoint returns a status.", source: "Reference page", kind: "web", url: "https://example.com/reference" },
      ],
    }));
    expect(screen.getByText("Sources consulted")).toBeTruthy();
    expect(screen.getByText("Hermes owns the agent loop.")).toBeTruthy();
    expect(screen.getByText("The endpoint returns a status.")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Reference page/ }).getAttribute("href")).toBe("https://example.com/reference");
    expect(screen.queryByText("Vendor onboarding rule")).toBeNull();
  });

  it("keeps malformed or unsafe blocks as visible source text", () => {
    const unsafe = JSON.stringify({
      title: "Sources",
      chunks: [{ title: "Script", excerpt: "Text", source: "Page", kind: "web", url: "javascript:alert(1)" }],
    });
    expect(parseContextCards(unsafe)).toBeNull();
    expect(parseContextCards(JSON.stringify({ title: "Sources", chunks: [] }))).toBeNull();
    expect(parseContextCards(JSON.stringify({ title: "Sources", chunks: Array.from({ length: 9 }, () => ({ title: "A", excerpt: "B", source: "C", kind: "file" })) }))).toBeNull();
    renderReply(unsafe);
    expect(screen.getByLabelText("assistant-context-cards code").textContent).toContain("javascript:alert(1)");
    expect(screen.queryByRole("link", { name: /Page/ })).toBeNull();
  });

  it("does not turn a directly supplied unsafe source into a link", () => {
    render(<ContextCards chunks={[{
      title: "Tool source",
      chars: "12 characters",
      body: "Actual text",
      source: "Untrusted page",
      badge: "WEB",
      tone: "bg-accent",
      href: "javascript:alert(1)",
    }]} labels={{ header: "Source", count: "1" }} />);
    expect(screen.getByText("Untrusted page")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Untrusted page/ })).toBeNull();
  });
});
