// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationHeader } from "@assistant/ui";
import IceCreamHarness, { ChatTabs } from "@assistant/beautiful-ui/site/IceCreamHarness";

afterEach(cleanup);

describe("Beautiful UI desktop chat tabs", () => {
  it("keeps real conversations selectable and routes close and new actions", async () => {
    const user = userEvent.setup();
    const onSelectTab = vi.fn();
    const onCloseTab = vi.fn();
    const onNewTab = vi.fn();
    render(<>
      <ConversationHeader title="Chats" navigation={<ChatTabs
        tabs={[{ id: "chat-a", title: "First chat" }, { id: "chat-b", title: "Second chat" }]}
        activeTabId="chat-a"
        onSelectTab={onSelectTab}
        onCloseTab={onCloseTab}
        onNewTab={onNewTab}
      />} actions={<button>Status</button>} />
      <IceCreamHarness approval={null} composer={<div>Composer</div>}><div>Transcript</div></IceCreamHarness>
    </>);

    expect(screen.getByRole("banner").contains(screen.getByRole("tablist", { name: "Open chats" }))).toBe(true);
    expect(screen.getByRole("tab", { name: "First chat" }).getAttribute("aria-selected")).toBe("true");
    await user.click(screen.getByRole("tab", { name: "Second chat" }));
    await user.click(screen.getByRole("button", { name: "Close First chat tab" }));
    await user.click(screen.getByRole("button", { name: "New chat tab" }));
    expect(onSelectTab).toHaveBeenCalledWith("chat-b");
    expect(onCloseTab).toHaveBeenCalledWith("chat-a");
    expect(onNewTab).toHaveBeenCalledOnce();
  });
});
