// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { BeautifulMessage } from "@assistant/beautiful-ui/site/BeautifulMessage";
import { parseFilterTable } from "@assistant/beautiful-ui/site/parseFilterTable";

afterEach(cleanup);

const table = JSON.stringify({
  columns: { task: "Work", date: "Due", status: "Progress", owner: "Person" },
  rows: [
    { task: "Review release notes", date: "Friday", status: "todo", owner: "Morgan" },
    { task: "Ship client fix", date: "Today", status: "done", owner: "Morgan" },
  ],
});

function renderReply(content: string) {
  return render(<BeautifulMessage
    message={{ id: "assistant-table", role: "assistant", status: "final", text: `Here is the plan:\n\n\`\`\`assistant-filter-table\n${content}\n\`\`\`` }}
    pending={false}
    speaking={false}
    onSpeak={() => {}}
    onStopSpeaking={() => {}}
  />);
}

describe("Hermes task table presentation", () => {
  it("renders only agent-authored rows and derives filter counts", async () => {
    const user = userEvent.setup();
    renderReply(table);
    expect(screen.getByText("Review release notes")).toBeTruthy();
    expect(screen.getByText("Ship client fix")).toBeTruthy();
    expect(screen.getByText("Work")).toBeTruthy();
    expect(screen.getByRole("button", { name: "All 2" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "To do 1" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Completed 1" })).toBeTruthy();
    expect(screen.queryByText("Restock mango sorbet")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Completed 1" }));
    expect(screen.getByRole("button", { name: "Completed 1" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("leaves invalid and excessive data visible as source", () => {
    expect(parseFilterTable(JSON.stringify({ columns: { task: "Task", date: "Due", status: "State", owner: "Owner" }, rows: [{ task: "Unsafe", date: "Now", status: "succeeded", owner: "Me" }] }))).toBeNull();
    expect(parseFilterTable(JSON.stringify({ columns: { task: "Task", date: "Due", status: "State", owner: "Owner" }, rows: Array.from({ length: 51 }, () => ({ task: "Task", date: "Now", status: "todo", owner: "Me" })) }))).toBeNull();
    renderReply("{not-json}");
    expect(screen.getByLabelText("assistant-filter-table code").textContent).toContain("{not-json}");
  });
});
