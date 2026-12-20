// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WelcomeConversation } from "@assistant/beautiful-ui/site/WelcomeConversation";

afterEach(cleanup);

describe("new conversation welcome", () => {
  it("routes a suggestion to the agent command and offers a new set", async () => {
    const user = userEvent.setup();
    const onSuggestion = vi.fn();
    const onOpenTimeline = vi.fn();
    render(<WelcomeConversation
      firstName="Morgan"
      composer={<div>Composer</div>}
      approval={null}
      ready
      onSuggestion={onSuggestion}
      onOpenTimeline={onOpenTimeline}
    />);

    expect(screen.getByText("Hello Morgan.")).toBeTruthy();
    expect(screen.getByText("Composer")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Help me plan my day" }));
    expect(onSuggestion).toHaveBeenCalledWith("Help me plan my day");
    await user.click(screen.getByRole("button", { name: "Shuffle suggestions" }));
    expect(screen.getByRole("button", { name: "Review a plan with me" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Open Avatar timeline →" }));
    expect(onOpenTimeline).toHaveBeenCalledOnce();
  });
});
