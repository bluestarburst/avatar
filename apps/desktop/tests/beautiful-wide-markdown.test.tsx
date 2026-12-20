// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { BeautifulMessage } from "@assistant/beautiful-ui/site/BeautifulMessage";

afterEach(cleanup);

it("scrolls a wide Markdown table inside the text column", () => {
  const header = Array.from({ length: 12 }, (_, index) => `Column ${index + 1}`);
  const text = `Results:\n\n| ${header.join(" | ")} |\n|${header.map(() => "---").join("|")}|\n| ${header.map(() => "value").join(" | ")} |`;
  render(<BeautifulMessage
    message={{ id: "assistant-wide", role: "assistant", status: "final", text }}
    pending={false}
    speaking={false}
    onSpeak={() => {}}
    onStopSpeaking={() => {}}
  />);
  const region = screen.getByRole("region", { name: "Table, scroll horizontally" });
  expect(region.className).toContain("overflow-x-auto");
  expect(region.className).toContain("max-w-full");
  expect(region.querySelector("table")?.querySelectorAll("th")).toHaveLength(12);
});
