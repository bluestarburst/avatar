// @vitest-environment happy-dom

import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { BeautifulMessage } from "@assistant/beautiful-ui/site/BeautifulMessage";
import { parseRecordsTable } from "@assistant/beautiful-ui/site/parseRecordsTable";

afterEach(cleanup);

const recordset = JSON.stringify({
  title: "Matching files",
  columns: ["Name", "Location", "Modified"],
  rows: [
    ["zebra.txt", "Documents", "2026-09-24"],
    ["alpha.md", "Projects", "2026-09-23"],
  ],
});

function renderReply(content: string) {
  return render(<BeautifulMessage
    message={{ id: "records", role: "assistant", status: "final", text: `\`\`\`assistant-records-table\n${content}\n\`\`\`` }}
    pending={false}
    speaking={false}
    onSpeak={() => {}}
    onStopSpeaking={() => {}}
  />);
}

describe("Hermes records presentation", () => {
  it("renders only supplied cells and sorts locally", async () => {
    const user = userEvent.setup();
    renderReply(recordset);
    const table = screen.getByRole("table");
    expect(within(table).getByText("zebra.txt")).toBeTruthy();
    expect(within(table).getByText("alpha.md")).toBeTruthy();
    expect(screen.queryByText("Aurora Scoops — Reykjavík")).toBeNull();
    expect(screen.queryByRole("button", { name: "New property" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Name" }));
    const rows = within(table).getAllByRole("row");
    expect(rows[1]?.textContent).toContain("alpha.md");
    expect(rows[2]?.textContent).toContain("zebra.txt");
  });

  it("rejects oversized, malformed, or executable cell data as structured output", () => {
    expect(parseRecordsTable(JSON.stringify({ title: "A", columns: ["One"], rows: [["x"]] }))).toBeNull();
    expect(parseRecordsTable(JSON.stringify({ title: "A", columns: ["One", "Two"], rows: [["x"]] }))).toBeNull();
    expect(parseRecordsTable(JSON.stringify({ title: "A", columns: ["One", "Two"], rows: [["x", { formula: "=RUN()" }]] }))).toBeNull();
    expect(parseRecordsTable(JSON.stringify({ title: "A", columns: ["One", "Two"], rows: Array.from({ length: 101 }, () => ["x", "y"]) }))).toBeNull();
    renderReply("{not-json}");
    expect(screen.getByLabelText("assistant-records-table code").textContent).toContain("{not-json}");
  });
});
