// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

const effects = vi.hoisted(() => ({
  createRoot: vi.fn(() => ({ render: vi.fn() })),
  invoke: vi.fn(async () => undefined),
  loadConfig: vi.fn(async () => undefined),
}));
vi.mock("react-dom/client", () => ({ createRoot: effects.createRoot }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: effects.invoke }));
vi.mock("../src/e2e.js", () => ({ loadDesktopE2eRuntimeConfig: effects.loadConfig, isE2eEnabled: () => false, emitE2eEvent: vi.fn() }));
afterEach(() => { document.body.innerHTML = ""; vi.clearAllMocks(); });

// The first import transforms the whole desktop UI graph, which can exceed the
// default 5s timeout on a cold or busy machine.
it("imports the shared component with an app container present without mounting or native startup", { timeout: 120_000 }, async () => {
  document.body.innerHTML = '<main id="app"></main>';
  const component = await import("../src/ui.js");
  expect(typeof component.DesktopApp).toBe("function");
  expect(document.querySelector("#app")?.childNodes).toHaveLength(0);
  expect(effects.createRoot).not.toHaveBeenCalled();
  expect(effects.loadConfig).not.toHaveBeenCalled();
  expect(effects.invoke).not.toHaveBeenCalled();
});
