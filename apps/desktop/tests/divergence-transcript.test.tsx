// @vitest-environment happy-dom

import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TranscriptItems,
  useDivergenceSelection,
  type ReplicatedMessageLike,
  type TranscriptItem,
} from "@assistant/beautiful-ui/site/DivergenceTranscript";
import single from "../../../packages/core/tests/fixtures/replicated-transcript/single.json";
import diverged from "../../../packages/core/tests/fixtures/replicated-transcript/diverged.json";
import converged from "../../../packages/core/tests/fixtures/replicated-transcript/converged.json";

afterEach(cleanup);

type Item = TranscriptItem<ReplicatedMessageLike>;
const items = (fixture: unknown) => (fixture as { items: Item[] }).items;

function Harness({ fixture, viewingDeviceId, onAskAgain }: {
  fixture: unknown;
  viewingDeviceId?: string;
  onAskAgain?(message: ReplicatedMessageLike): void;
}) {
  const selection = useDivergenceSelection(viewingDeviceId);
  return <TranscriptItems
    items={items(fixture)}
    selection={selection}
    renderMessage={(message) => <p data-testid="message">{message.text}</p>}
    onAskAgain={onAskAgain}
  />;
}

const shown = () => screen.queryAllByTestId("message").map((node) => node.textContent ?? "");

describe("divergence transcript", () => {
  it("renders a single-branch conversation as plain messages with no notice", () => {
    render(<Harness fixture={single} />);
    expect(shown()).toHaveLength(4);
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(screen.queryByText(/continued separately/)).toBeNull();
  });

  it("names the diverged devices from the projection and offers one option per branch", () => {
    render(<Harness fixture={diverged} />);
    expect(screen.getByText("This conversation continued separately on Mac Studio, iPhone and ThinkPad.")).toBeTruthy();
    const options = within(screen.getByRole("radiogroup", { name: /version of the conversation/i })).getAllByRole("radio");
    expect(options.map((option) => option.querySelector("span")?.textContent)).toEqual(["Mac Studio", "iPhone + ThinkPad"]);
    expect(options.map((option) => option.getAttribute("aria-checked"))).toEqual(["true", "false"]);
  });

  it("defaults to the viewing device's own branch and switches branches", async () => {
    const user = userEvent.setup();
    render(<Harness fixture={diverged} viewingDeviceId="dev-thinkpad" />);
    expect(screen.getByRole("radio", { name: /iPhone \+ ThinkPad/ }).getAttribute("aria-checked")).toBe("true");
    expect(shown().some((text) => text.startsWith("Two-day version"))).toBe(true);
    expect(shown().some((text) => text.startsWith("Add a food tour"))).toBe(false);

    await user.click(screen.getByRole("radio", { name: /Mac Studio/ }));
    expect(shown().some((text) => text.startsWith("Add a food tour"))).toBe(true);
    expect(shown().some((text) => text.startsWith("Two-day version"))).toBe(false);
    // The common history above the notice never changes.
    expect(shown()[0]).toMatch(/^Plan a three-day trip/);
  });

  it("falls back to the first branch for a device that wrote in neither", () => {
    render(<Harness fixture={diverged} viewingDeviceId="dev-unrelated" />);
    expect(screen.getByRole("radio", { name: /Mac Studio/ }).getAttribute("aria-checked")).toBe("true");
  });

  it("switches with the keyboard using roving focus", async () => {
    const user = userEvent.setup();
    render(<Harness fixture={diverged} />);
    const [first, second] = screen.getAllByRole("radio");
    expect(first!.getAttribute("tabindex")).toBe("0");
    expect(second!.getAttribute("tabindex")).toBe("-1");
    first!.focus();
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(second);
    expect(second!.getAttribute("aria-checked")).toBe("true");
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(first);
    await user.keyboard("{End}");
    expect(document.activeElement).toBe(second);
    await user.keyboard("{Home}");
    expect(document.activeElement).toBe(first);
  });

  it("keeps the notice and every branch after convergence, with one continuation below", async () => {
    const user = userEvent.setup();
    render(<Harness fixture={converged} viewingDeviceId="dev-iphone" />);
    const section = screen.getByRole("region", { name: /Conversation as continued on iPhone \+ ThinkPad/ });
    const notice = screen.getByText(/continued separately/).closest("section")!;
    expect(notice.getAttribute("data-divergence-state")).toBe("rejoined");
    // The continuation renders once, after the divergence.
    const all = shown();
    expect(all.filter((text) => text.startsWith("Go with the two-day plan"))).toHaveLength(1);
    expect(all.at(-2)).toMatch(/^Go with the two-day plan/);
    expect(section.compareDocumentPosition(screen.getAllByTestId("message").at(-1)!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await user.click(screen.getByRole("radio", { name: /Mac Studio/ }));
    expect(shown().some((text) => text.startsWith("Add a food tour"))).toBe(true);
  });

  it("keeps the chosen branch when the divergence moves from open to rejoined", async () => {
    const user = userEvent.setup();
    const view = render(<Harness fixture={diverged} viewingDeviceId="dev-iphone" />);
    await user.click(screen.getByRole("radio", { name: /Mac Studio/ }));
    view.rerender(<Harness fixture={converged} viewingDeviceId="dev-iphone" />);
    expect(screen.getByRole("radio", { name: /Mac Studio/ }).getAttribute("aria-checked")).toBe("true");
  });

  it("shows Not run with Ask again on an overtaken prompt", async () => {
    const user = userEvent.setup();
    const onAskAgain = vi.fn();
    const overtaken = structuredClone(diverged) as { items: Item[] };
    const division = overtaken.items.find((item) => item.kind === "divergence");
    if (division?.kind !== "divergence") throw new Error("fixture has no divergence");
    const prompt = division.divergence.branches[1]!.items[0]!;
    if (prompt.kind !== "message") throw new Error("fixture branch must start with a message");
    prompt.message.runState = "not_run_diverged";

    render(<Harness fixture={overtaken} viewingDeviceId="dev-iphone" onAskAgain={onAskAgain} />);
    expect(screen.getByText("Not run")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Ask again" }));
    expect(onAskAgain).toHaveBeenCalledTimes(1);
    expect(onAskAgain.mock.calls[0]![0].messageId).toBe(prompt.message.messageId);
  });
});
