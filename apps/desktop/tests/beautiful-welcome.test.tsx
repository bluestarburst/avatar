// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WelcomeConversation } from "@assistant/beautiful-ui/site/WelcomeConversation";

afterEach(cleanup);

describe("new conversation welcome", () => {
  it("sends a suggestion as soon as it is pressed", async () => {
    const user = userEvent.setup();
    const onSuggestion = vi.fn();
    render(<WelcomeConversation
      firstName="Morgan"
      composer={<div>Composer</div>}
      approval={null}
      ready
      onSuggestion={onSuggestion}
    />);

    expect(screen.getByText("Hi Morgan! What’s up?")).toBeTruthy();
    expect(screen.getByText("Composer")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Plan my day" }));
    expect(onSuggestion).toHaveBeenCalledWith("Plan my day");
  });
});
