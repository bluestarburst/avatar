// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BeautifulMessage } from "@assistant/beautiful-ui/site/BeautifulMessage";
import { parseDiffTable } from "@assistant/beautiful-ui/site/parseDiffTable";

afterEach(cleanup);

const proposal = {
  title: "Project roster changes",
  columns: ["Name", "Status", "Owner"],
  rows: [
    { kind: "remove", cells: ["Legacy sync", "Retired", "Team A"] },
    { kind: "add", cells: ["New sync", "Planned", "Team B"] },
    { kind: "context", cells: ["Audit", "Current", "Team C"] },
  ],
};

function message(text: string) {
  return <BeautifulMessage
    message={{ id: "assistant-table-diff", role: "assistant", status: "final", text }}
    pending={false}
    speaking={false}
    onSpeak={() => {}}
    onStopSpeaking={() => {}}
  />;
}

describe("Hermes tabular diff presentation", () => {
  it("renders actual proposed rows without demo data or an Apply action", () => {
    render(message(`Roster proposal:\n\n\`\`\`assistant-diff-table\n${JSON.stringify(proposal)}\n\`\`\``));
    const region = screen.getByRole("region", { name: "Project roster changes diff table" });
    expect(region.textContent).toContain("Legacy sync");
    expect(region.textContent).toContain("New sync");
    expect(region.textContent).toContain("1 removal · 1 addition · Proposal only");
    expect(region.textContent).not.toMatch(/Pistachio|Rocky Road|Bubblegum/);
    expect(screen.queryByRole("button", { name: /Apply/ })).toBeNull();
  });

  it("leaves invalid and oversized proposals visible as source text", () => {
    expect(parseDiffTable(JSON.stringify({ ...proposal, rows: [] }))).toBeNull();
    expect(parseDiffTable(JSON.stringify({ ...proposal, rows: [{ kind: "context", cells: ["Only", "", ""] }] }))).toBeNull();
    expect(parseDiffTable(JSON.stringify({ ...proposal, rows: Array(41).fill(proposal.rows[0]) }))).toBeNull();
    render(message('```assistant-diff-table\n{"title":"Invalid","columns":[]}\n```'));
    expect(screen.queryByRole("region", { name: /diff table/ })).toBeNull();
    expect(screen.getByLabelText("assistant-diff-table code").textContent).toContain('"title":"Invalid"');
  });
});
