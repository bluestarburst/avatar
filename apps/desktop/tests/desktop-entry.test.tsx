// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { act } from "@testing-library/react";
import type { Root } from "react-dom/client";
import type { DesktopAppProps } from "../src/ui.js";

const harness = vi.hoisted(() => ({
  root: null as Root | null,
  initialized: 0,
  disposed: 0,
  authConfig: null as unknown,
  runtimeConfig: undefined as unknown,
  receivedExtension: undefined as unknown,
  receivedObserver: undefined as unknown,
  session: { principalId: "synthetic-entry-user" },
  createRoot: vi.fn(),
  loadConfig: vi.fn(),
  authController: vi.fn(function () {}),
  providerBridge: vi.fn(() => ({ id: "synthetic-provider" })),
}));
vi.mock("react-dom/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-dom/client")>();
  return { ...actual, createRoot: (container: Parameters<typeof actual.createRoot>[0]) => {
    harness.createRoot(container);
    harness.root = actual.createRoot(container);
    return harness.root;
  } };
});
vi.mock("../src/ui.js", async () => {
  const { useEffect } = await import("react");
  return { DesktopApp: (props: DesktopAppProps) => {
    harness.receivedExtension = props.renderPresentation;
    harness.receivedObserver = props.observeOwner;
    useEffect(() => { harness.initialized++; return () => { harness.disposed++; }; }, []);
    return <section aria-label="Shared desktop">Shared engine</section>;
  } };
});
vi.mock("@assistant/core/auth", () => ({
  assistantFirebaseAuthConfigFromEnv: () => harness.authConfig,
  assistantOpenRtcSessionFromRuntimeAuth: () => harness.session,
  FirebaseAssistantAuthController: harness.authController,
}));
vi.mock("@assistant/ui", () => ({
  AccountGate: ({ children }: { children: (session: unknown, account: unknown, control: ReactNode) => ReactNode }) => children(harness.session, {}, <button>Account</button>),
}));
vi.mock("../src/e2e.js", () => ({ loadDesktopE2eRuntimeConfig: () => { harness.loadConfig(); return Promise.resolve(harness.runtimeConfig); } }));
vi.mock("../src/providerAuth.js", () => ({ createDesktopProviderAuthBridge: harness.providerBridge }));

beforeEach(() => {
  vi.clearAllMocks();
  harness.initialized = 0;
  harness.disposed = 0;
  harness.authConfig = null;
  harness.runtimeConfig = undefined;
  harness.receivedExtension = undefined;
  harness.receivedObserver = undefined;
  document.body.innerHTML = '<main id="app"></main>';
});
afterEach(async () => {
  if (harness.root) await act(async () => harness.root?.unmount());
  harness.root = null;
  document.body.innerHTML = "";
});

async function enter(props: Pick<DesktopAppProps, "renderPresentation" | "observeOwner"> = {}) {
  const { mountDesktopApp } = await import("../src/desktopEntry.js");
  await act(async () => {
    await mountDesktopApp(document.querySelector<HTMLElement>("#app"), props);
  });
}

describe("baseline desktop entrypoint", () => {
  it("mounts an auth-only surface without the desktop host and disables E2E override loading", async () => {
    harness.authConfig = { appFirebase: { projectId: "synthetic-project" } };
    harness.runtimeConfig = { openRtcAuth: { assertion: "synthetic-only" } };
    const { mountDesktopAuthenticatedSurface } = await import("../src/desktopAuthEntry.js");
    await act(async () => {
      await mountDesktopAuthenticatedSurface(document.querySelector("#app"),
        (_session, accountControl) => <section aria-label="Receiver">{accountControl}</section>,
        { allowE2EAuth: false });
    });
    expect(harness.loadConfig).not.toHaveBeenCalled();
    expect(harness.authController).toHaveBeenCalledTimes(1);
    expect(harness.createRoot).toHaveBeenCalledTimes(1);
    expect(harness.initialized).toBe(0);
    expect(document.querySelector('[aria-label="Receiver"]')).toBeTruthy();
    expect(document.body.textContent).toContain("Account");
  });

  it("passes an optional observer to the same single authenticated owner", async () => {
    harness.authConfig = { appFirebase: { projectId: "synthetic-project" } };
    const observeOwner = { expectedAccountEmail: "approved@example.test", onObservation: vi.fn() };
    await enter({ observeOwner });
    expect(harness.receivedObserver).toBe(observeOwner);
    expect(harness.authController).toHaveBeenCalledTimes(1);
    expect(harness.initialized).toBe(1);
  });

  it("imports the mount helper without configuring auth or initializing a root", async () => {
    vi.resetModules();
    const entry = await import("../src/desktopEntry.js");
    expect(typeof entry.mountDesktopApp).toBe("function");
    expect(harness.loadConfig).not.toHaveBeenCalled();
    expect(harness.createRoot).not.toHaveBeenCalled();
    expect(harness.authController).not.toHaveBeenCalled();
    expect(harness.initialized).toBe(0);
  });
  it("mounts one E2E-authenticated shared component and disposes it once", async () => {
    harness.runtimeConfig = { openRtcAuth: { userId: "synthetic-entry-user", assertion: "synthetic-only" } };
    await enter();
    await import("../src/desktopEntry.js");
    expect(harness.createRoot).toHaveBeenCalledTimes(1);
    expect(harness.loadConfig).toHaveBeenCalledTimes(1);
    expect(harness.initialized).toBe(1);
    expect(harness.authController).not.toHaveBeenCalled();
    expect(document.querySelector('[aria-label="Shared desktop"]')).toBeTruthy();
    await act(async () => harness.root?.unmount());
    harness.root = null;
    expect(harness.disposed).toBe(1);
  });

  it("starts the local owner when account configuration is unavailable", async () => {
    await enter();
    expect(document.querySelector('[aria-label="Shared desktop"]')).toBeTruthy();
    expect(harness.initialized).toBe(1);
    expect(harness.authController).not.toHaveBeenCalled();
    expect(harness.createRoot).toHaveBeenCalledTimes(1);
  });

  it("retains the configured account gate and existing provider bridge", async () => {
    harness.authConfig = { appFirebase: { projectId: "synthetic-project" }, assertionProviderId: "synthetic" };
    const renderPresentation = vi.fn(() => null);
    await enter({ renderPresentation });
    expect(harness.receivedExtension).toBe(renderPresentation);
    expect(harness.authController).toHaveBeenCalledTimes(1);
    expect(harness.providerBridge).toHaveBeenCalledExactlyOnceWith({ projectId: "synthetic-project", configuredOrigin: undefined });
    expect(harness.authController).toHaveBeenCalledWith(expect.objectContaining({ providerAuth: { id: "synthetic-provider" } }));
    expect(harness.createRoot).toHaveBeenCalledTimes(1);
    expect(harness.initialized).toBe(1);
  });

  it("does nothing when there is no app container", async () => {
    document.body.innerHTML = "";
    await enter();
    expect(harness.loadConfig).not.toHaveBeenCalled();
    expect(harness.createRoot).not.toHaveBeenCalled();
    expect(harness.initialized).toBe(0);
  });
});
