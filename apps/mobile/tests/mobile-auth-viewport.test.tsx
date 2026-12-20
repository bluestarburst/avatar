// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { AccountGate } from "@assistant/ui";
import { MobileAuthViewport } from "../src/MobileAuthViewport.js";

it("keeps sign-in and entered credentials in the keyboard viewport before a client exists", async () => {
  const prior = Object.getOwnPropertyDescriptor(window, "visualViewport");
  const viewport = Object.assign(new EventTarget(), {
    height: window.innerHeight, offsetTop: 0, pageTop: 0,
  });
  Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
  const signedOut = { state: "signed-out" as const, account: null, session: null, error: null };
  const controller = {
    subscribe: () => () => {}, getSnapshot: () => signedOut,
    initialize: vi.fn(async () => {}), signIn: vi.fn(async () => {}),
    signInWithProvider: vi.fn(async () => {}), signUp: vi.fn(async () => {}),
    sendPasswordReset: vi.fn(async () => {}), refreshSession: vi.fn(async () => {}),
    signOut: vi.fn(async () => {}), deleteAccount: vi.fn(async () => {}),
  };
  const client = vi.fn(() => <div>Connected chat</div>);
  try {
    const user = userEvent.setup();
    const { container } = render(<AccountGate controller={controller}
      renderSignedOut={(surface) => <MobileAuthViewport>{surface}</MobileAuthViewport>}>
      {client}
    </AccountGate>);
    await user.type(screen.getByRole("textbox", { name: "Email" }), "qa@example.invalid");
    act(() => {
      viewport.height = window.innerHeight - 300;
      viewport.pageTop = 42;
      viewport.dispatchEvent(new Event("resize"));
    });
    const shell = container.querySelector<HTMLElement>(".mobile-app-viewport")!;
    expect(shell.style.getPropertyValue("--mobile-visible-height")).toBe(`${viewport.height}px`);
    expect(shell.style.getPropertyValue("--mobile-visible-top")).toBe("42px");
    expect((screen.getByRole("textbox", { name: "Email" }) as HTMLInputElement).value).toBe("qa@example.invalid");
    expect(screen.getByRole("button", { name: "Sign in", exact: true })).toBeTruthy();
    expect(client).not.toHaveBeenCalled();
  } finally {
    cleanup();
    if (prior) Object.defineProperty(window, "visualViewport", prior);
    else Reflect.deleteProperty(window, "visualViewport");
  }
});
