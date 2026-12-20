// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BeautifulMessage } from "@assistant/beautiful-ui/site/BeautifulMessage";
import { parseUnifiedDiff } from "@assistant/beautiful-ui/site/parseUnifiedDiff";

afterEach(cleanup);

const patch = [
  "diff --git a/src/main.ts b/src/main.ts",
  "--- a/src/main.ts",
  "+++ b/src/main.ts",
  "@@ -2,2 +2,2 @@",
  " const ready = true;",
  "-const model = 'large';",
  "+const model = 'small';",
].join("\n");

describe("Hermes diff presentation", () => {
  it("renders actual unified-diff lines and file names in Beautiful UI", () => {
    render(<BeautifulMessage
      message={{ id: "assistant-diff", role: "assistant", status: "final", text: `Updated the model:\n\n\`\`\`diff\n${patch}\n\`\`\`` }}
      pending={false}
      speaking={false}
      onSpeak={() => {}}
      onStopSpeaking={() => {}}
    />);

    expect(screen.getByLabelText("src/main.ts code")).toBeTruthy();
    expect(screen.getByText("+1")).toBeTruthy();
    expect(screen.getByText("-1")).toBeTruthy();
    expect(screen.getByLabelText("src/main.ts code").textContent).toContain("const model = 'small';");
    expect(screen.queryByText(/Pistachio|churnBatch|Proposed menu cleanup/)).toBeNull();
  });

  it("keeps malformed and oversized patches as source text", () => {
    expect(parseUnifiedDiff("@@ -1 +1 @@\n+real\n?invalid")).toBeNull();
    expect(parseUnifiedDiff(`@@ -1 +1 @@\n${"+line\n".repeat(401)}`)).toBeNull();
  });
});
