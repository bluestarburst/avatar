// @vitest-environment happy-dom

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatDiagnosticsBar } from "@assistant/ui";
import { useLiveReplyDiagnostics } from "../src/liveReplyDiagnostics.js";

type Props = Parameters<typeof useLiveReplyDiagnostics>[0];

function Bar(props: Props) {
  return <ChatDiagnosticsBar profileName="Avatar" hostName="WINDOWS-HOST" engineModel="avatar-llama · old" reply={useLiveReplyDiagnostics(props)} />;
}

const started = "2026-12-13T12:00:00.000Z";
const run = { runId: "r1", state: "running", startedAt: started };
const stream = (text: string) => ({ runId: "r1", startedAt: started, text, parts: [{ kind: "text", text }] });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(started));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("live reply diagnostics", () => {
  it("names the run's chosen device before the first token, then shows live speed as tokens arrive", () => {
    const routes = { r1: "MacBook Pro · avatar-llama · GSQ" };
    const view = render(<Bar runs={[run]} streaming={[]} routes={routes} />);
    const bar = () => screen.getByRole("status", { name: "Chat diagnostics" }).textContent;
    expect(bar()).toContain("MacBook Pro · avatar-llama · GSQ");
    expect(bar()).not.toContain("WINDOWS-HOST");
    expect(bar()).toContain("starting…");

    act(() => { vi.advanceTimersByTime(500); });
    view.rerender(<Bar runs={[run]} streaming={[stream("x".repeat(40))]} routes={routes} />);
    act(() => { vi.advanceTimersByTime(1000); });
    // 400 more characters in one second: about 100 tokens per second.
    view.rerender(<Bar runs={[run]} streaming={[stream("x".repeat(440))]} routes={routes} />);
    expect(bar()).toMatch(/~100\.0 tok\/s/);
  });

  it("updates on its own while a reply streams, without waiting for the reply to finish", () => {
    const view = render(<Bar runs={[run]} streaming={[stream("x".repeat(400))]} routes={{}} fallbackRoute="MacBook Pro · avatar-llama · GSQ" />);
    const bar = () => screen.getByRole("status", { name: "Chat diagnostics" }).textContent;
    expect(bar()).toContain("MacBook Pro · avatar-llama · GSQ");
    act(() => { vi.advanceTimersByTime(1000); });
    view.rerender(<Bar runs={[run]} streaming={[stream("x".repeat(400))]} routes={{}} fallbackRoute="MacBook Pro · avatar-llama · GSQ" />);
    // No new text for a second: the trailing-window speed gives way to the reply's average.
    expect(bar()).toMatch(/~100\.0 tok\/s/);
  });

  it("steps aside when no run is open, so the finished reply's own figures show", () => {
    render(<Bar runs={[{ ...run, state: "complete" }]} streaming={[]} routes={{}} />);
    expect(screen.getByRole("status", { name: "Chat diagnostics" }).textContent).toBe("Avatar·WINDOWS-HOST·avatar-llama · old");
  });
});
