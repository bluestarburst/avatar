// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import ThinkingState from "@assistant/beautiful-ui/primitives/ThinkingState";

afterEach(cleanup);

describe("Beautiful UI live thinking", () => {
  it("shows the upstream dot loader until reasoning text arrives, then a Thinking disclosure that closes when final", () => {
    const { container, rerender } = render(
      <ThinkingState live={{ text: "", status: "pending" }} />,
    );

    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Thinking");
    expect(status.querySelectorAll("[style*='pixel-on']")).toHaveLength(9);
    expect(status.querySelector("[style*='shimmer-text']")).toBeTruthy();
    expect(container.querySelector("details, summary")).toBeNull();

    rerender(<ThinkingState live={{ text: "Checking the plan", status: "streaming" }} />);
    expect(screen.getByText("Checking the plan")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
    expect(container.querySelector("summary")?.textContent).toBe("Thinking");
    expect(container.querySelector("details")?.hasAttribute("open")).toBe(true);

    rerender(<ThinkingState live={{ text: "Checked the plan", status: "final" }} />);
    expect(screen.getByText("Checked the plan")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
    expect(container.querySelector("details")?.hasAttribute("open")).toBe(false);
  });
});
