// @vitest-environment happy-dom
import { useEffect } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountGate, type AccountGateController } from "../src/AccountGate.js";

type Session = { userId: string };
afterEach(cleanup);

describe("AccountGate", () => {
  it.each([{ local: false, embedded: false }, { local: true, embedded: false }, { local: true, embedded: true }])("keeps enrollment optional and supports an embedded account card (%j)", async ({ local, embedded }) => {
    const listeners = new Set<() => void>();
    let snapshot: ReturnType<AccountGateController<Session>["getSnapshot"]> = {
      state: "signed-out",
      account: null,
      session: null,
      error: null,
    };
    const controller: AccountGateController<Session> = {
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getSnapshot: () => snapshot,
      initialize: vi.fn(async () => undefined),
      signIn: vi.fn(async (email) => {
        snapshot = {
          state: "ready",
          account: { uid: "user-1", email, displayName: null },
          session: { userId: "openrtc-user-1" },
          error: null,
        };
        for (const listener of listeners) listener();
      }),
      signInWithProvider: vi.fn(async () => undefined),
      signUp: vi.fn(async () => undefined),
      sendPasswordReset: vi.fn(async () => undefined),
      refreshSession: vi.fn(async () => undefined),
      signOut: vi.fn(async () => undefined),
      deleteAccount: vi.fn(async () => undefined),
    };

    let mounts = 0;
    function Surface({ session, accountControl }: { session?: Session; accountControl?: React.ReactNode }) {
      useEffect(() => { mounts++; }, []);
      return <div>{session ? `Connected as ${session.userId}` : "Local assistant"}{accountControl}</div>;
    }
    render(
      <AccountGate controller={controller} accountControlPlacement="inline" accountControlPresentation={embedded ? "embedded" : "popover"} renderLocal={local ? accountControl => <Surface accountControl={accountControl} /> : undefined}>
        {(session, _account, accountControl) => <Surface session={session} accountControl={accountControl} />}
      </AccountGate>,
    );
    const user = userEvent.setup();
    if (local) {
      expect(screen.getByText("Local assistant")).toBeTruthy();
      if (embedded) {
        expect(screen.getByRole("textbox", { name: "Email" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Account" })).toBeNull();
      } else {
        expect(screen.queryByRole("textbox", { name: "Email" })).toBeNull();
        await user.click(screen.getByRole("button", { name: "Account" }));
      }
    }
    await user.type(screen.getByRole("textbox", { name: "Email" }), "me@example.com");
    await user.type(screen.getByLabelText("Password"), "secret1");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    expect(controller.signIn).toHaveBeenCalledWith("me@example.com", "secret1");
    expect(await screen.findByText("Connected as openrtc-user-1")).toBeTruthy();
    if (embedded) {
      expect(screen.getByText("me@example.com")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Account" })).toBeNull();
    } else expect(screen.getByRole("button", { name: "Account" })).toBeTruthy();
    expect(mounts).toBe(1);
  });

  it("offers Google and Apple without exposing OAuth implementation details", async () => {
    const signedOutSnapshot: ReturnType<AccountGateController<Session>["getSnapshot"]> = {
      state: "signed-out",
      account: null,
      session: null,
      error: null,
    };
    const controller: AccountGateController<Session> = {
      subscribe: () => () => undefined,
      getSnapshot: () => signedOutSnapshot,
      initialize: vi.fn(async () => undefined),
      signIn: vi.fn(async () => undefined),
      signInWithProvider: vi.fn(async () => undefined),
      signUp: vi.fn(async () => undefined),
      sendPasswordReset: vi.fn(async () => undefined),
      refreshSession: vi.fn(async () => undefined),
      signOut: vi.fn(async () => undefined),
      deleteAccount: vi.fn(async () => undefined),
    };
    render(<AccountGate controller={controller}>{() => null}</AccountGate>);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Continue with Google" }));
    await user.click(screen.getByRole("button", { name: "Continue with Apple" }));
    expect(controller.signInWithProvider).toHaveBeenNthCalledWith(1, "google");
    expect(controller.signInWithProvider).toHaveBeenNthCalledWith(2, "apple");
  });

  it("does not mount renderLocal while persisted auth is loading or refreshing", () => {
    const listeners = new Set<() => void>();
    let snapshot: ReturnType<AccountGateController<Session>["getSnapshot"]> = {
      state: "loading",
      account: null,
      session: null,
      error: null,
    };
    const controller: AccountGateController<Session> = {
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getSnapshot: () => snapshot,
      initialize: vi.fn(async () => undefined),
      signIn: vi.fn(async () => undefined),
      signInWithProvider: vi.fn(async () => undefined),
      signUp: vi.fn(async () => undefined),
      sendPasswordReset: vi.fn(async () => undefined),
      refreshSession: vi.fn(async () => undefined),
      signOut: vi.fn(async () => undefined),
      deleteAccount: vi.fn(async () => undefined),
    };
    const renderLocal = vi.fn(() => <div>Local surface</div>);
    render(
      <AccountGate controller={controller} renderLocal={renderLocal}>
        {(session) => <div>Signed in: {session.userId}</div>}
      </AccountGate>,
    );
    expect(renderLocal).not.toHaveBeenCalled();
    expect(screen.getByText("Opening Avatar…")).toBeTruthy();
  });

  it("keeps signed-in children mounted across same-account refreshing and remounts them for another account", () => {
    const listeners = new Set<() => void>();
    const account = { uid: "user-1", email: "me@example.com", displayName: null };
    let snapshot: ReturnType<AccountGateController<Session>["getSnapshot"]> = {
      state: "ready",
      account,
      session: { userId: "openrtc-user-1" },
      error: null,
    };
    const controller: AccountGateController<Session> = {
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getSnapshot: () => snapshot,
      initialize: vi.fn(async () => undefined),
      signIn: vi.fn(async () => undefined),
      signInWithProvider: vi.fn(async () => undefined),
      signUp: vi.fn(async () => undefined),
      sendPasswordReset: vi.fn(async () => undefined),
      refreshSession: vi.fn(async () => undefined),
      signOut: vi.fn(async () => undefined),
      deleteAccount: vi.fn(async () => undefined),
    };
    let mounts = 0;
    function Surface({ session }: { session: Session }) {
      useEffect(() => { mounts += 1; }, []);
      return <div>Signed in: {session.userId}</div>;
    }
    render(
      <AccountGate controller={controller}>
        {(session) => <Surface session={session} />}
      </AccountGate>,
    );
    expect(screen.getByText("Signed in: openrtc-user-1")).toBeTruthy();
    expect(mounts).toBe(1);

    snapshot = { state: "refreshing", account, session: null, error: null };
    for (const listener of listeners) listener();
    expect(screen.getByText("Signed in: openrtc-user-1")).toBeTruthy();
    expect(screen.queryByText("Connecting your devices…")).toBeNull();
    expect(mounts).toBe(1);

    snapshot = {
      state: "ready",
      account: { uid: "user-2", email: "other@example.com", displayName: null },
      session: { userId: "openrtc-user-2" },
      error: null,
    };
    act(() => { for (const listener of listeners) listener(); });
    expect(screen.getByText("Signed in: openrtc-user-2")).toBeTruthy();
    expect(mounts).toBe(2);
  });
});
