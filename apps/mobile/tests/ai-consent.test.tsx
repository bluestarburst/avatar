// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { AiConsentGate } from "../src/AiConsent.js";

beforeEach(() => localStorage.clear());
afterEach(cleanup);

const gate = (accountId: string) => <AiConsentGate accountId={accountId} accountControl={<button>Delete account</button>}>
  {(controls) => <div><p>Conversation</p>{controls}</div>}
</AiConsentGate>;

it("keeps the app closed until the person agrees, with account deletion still reachable", () => {
  render(gate("a"));
  expect(screen.queryByText("Conversation")).toBeNull();
  expect(screen.getByRole("button", { name: "Delete account" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Allow and continue" }));
  expect(screen.getByText("Conversation")).toBeTruthy();
  cleanup();
  render(gate("a"));
  expect(screen.getByText("Conversation")).toBeTruthy();
});

it("asks each account separately", () => {
  const view = render(gate("a"));
  fireEvent.click(screen.getByRole("button", { name: "Allow and continue" }));
  view.rerender(gate("b"));
  expect(screen.queryByText("Conversation")).toBeNull();
});

it("closes the app again when permission is turned off", () => {
  render(gate("a"));
  fireEvent.click(screen.getByRole("button", { name: "Allow and continue" }));
  fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
  expect(screen.queryByText("Conversation")).toBeNull();
  cleanup();
  render(gate("a"));
  expect(screen.queryByText("Conversation")).toBeNull();
});
