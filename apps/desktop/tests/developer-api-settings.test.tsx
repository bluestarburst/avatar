// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DeveloperApiSettings } from "../src/components/DeveloperApiSettings.js";
import type { DeveloperApiSettings as ApiSettings, DeveloperApiStatus } from "../src/tauriBridge.js";

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));
afterEach(() => { cleanup(); native.invoke.mockReset(); Reflect.deleteProperty(window, "__TAURI_INTERNALS__"); });

const base: ApiSettings = { enabled: false, port: 0, models: [], agents: [], maxConcurrent: 2, maxBodyBytes: 262144, maxRequestSeconds: 300, allowedOrigins: [], publicUrl: null };
const status = (settings: Partial<ApiSettings> = {}, extra: Partial<DeveloperApiStatus["snapshot"] & object> = {}, top: Partial<DeveloperApiStatus> = {}): DeveloperApiStatus => ({
  available: true, unavailableReason: null, listenError: null, availableModels: ["qwen3.5:0.8b", "gemma4:e4b"], availableAgents: [], responsesQualified: false,
  snapshot: { settings: { ...base, ...settings }, keys: [], listeningUrl: null, activeRequests: 0, acceptedRequests: 0, rejectedRequests: 0, lastUsed: {}, ...extra },
  ...top,
});
function tauri() { Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true }); }

it("is off by default, offers no agent toggle without a qualified Hermes API, and never calls the gateway to enable itself", async () => {
  tauri();
  native.invoke.mockResolvedValue(status());
  render(<DeveloperApiSettings />);
  expect((await screen.findByRole("switch", { name: "Let other apps use my models" })).getAttribute("aria-checked")).toBe("false");
  expect(screen.queryByText("Available agents")).toBeNull();
  expect(screen.queryByText("Shared models")).toBeNull();
  expect(screen.queryByText("Connect an app")).toBeNull();
  expect(native.invoke.mock.calls.map(call => call[0])).toEqual([...Array(3).fill("assistant_desktop_t3_hermes"), "assistant_desktop_developer_api_status"]);
});

it.each(["Hermes", "OpenCode", "Pi"])("connects %s independently of HTTP model sharing", async name => {
  tauri();
  native.invoke.mockImplementation(async (command, args) =>
    command === "assistant_desktop_t3_hermes" ? args?.enabled ?? false : status());
  render(<DeveloperApiSettings />);
  await userEvent.click(await screen.findByRole("switch", { name }));
  await waitFor(() => expect(native.invoke).toHaveBeenCalledWith("assistant_desktop_t3_hermes", { agent: name.toLowerCase(), enabled: true }));
  expect(screen.getByRole("switch", { name: "Let other apps use my models" }).getAttribute("aria-checked")).toBe("false");
});

it("shares only explicitly chosen models by saving the whole settings document", async () => {
  tauri();
  native.invoke.mockImplementation(async (command: string, args?: { settings?: ApiSettings }) =>
    command === "assistant_desktop_developer_api_configure" ? status(args!.settings) : status({ enabled: true }));
  render(<DeveloperApiSettings />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("checkbox", { name: "qwen3.5:0.8b" }));
  await waitFor(() => expect(native.invoke).toHaveBeenCalledWith("assistant_desktop_developer_api_configure", { settings: { ...base, enabled: true, models: ["qwen3.5:0.8b"] } }));
});

it("shows a new key once, then lists it without its secret and can revoke it", async () => {
  tauri();
  const key = { id: "k1", name: "Cursor", models: ["qwen3.5:0.8b"], agents: [], requestsPerMinute: 60, maxConcurrent: 1, expiresAt: 4_000_000_000, revoked: false, createdAt: 1, allowApprovals: false };
  const enabled = status({ enabled: true, models: ["qwen3.5:0.8b"] }, { listeningUrl: "http://127.0.0.1:18434", keys: [key] });
  native.invoke.mockImplementation(async (command: string) => {
    if (command === "assistant_desktop_developer_api_issue_key") return { key, secret: "sk-assistant-secret-value" };
    if (command === "assistant_desktop_developer_api_revoke_key") return status({ enabled: true, models: ["qwen3.5:0.8b"] }, { listeningUrl: "http://127.0.0.1:18434", keys: [{ ...key, revoked: true }] });
    return enabled;
  });
  render(<DeveloperApiSettings />);
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText("Key name"), "Cursor");
  const [modelBox] = screen.getAllByRole("checkbox", { name: "qwen3.5:0.8b" }).slice(-1);
  await user.click(modelBox!);
  await user.click(screen.getByRole("button", { name: "Create key" }));
  expect((await screen.findByTestId("developer-api-secret")).textContent).toBe("sk-assistant-secret-value");
  const issued = native.invoke.mock.calls.find(call => call[0] === "assistant_desktop_developer_api_issue_key")![1].args;
  expect(issued).toMatchObject({ name: "Cursor", models: ["qwen3.5:0.8b"], agents: [], allowApprovals: false, requestsPerMinute: 60, maxConcurrent: 1 });
  expect(screen.getByText("http://127.0.0.1:18434/inference/v1")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "I saved it" }));
  expect(screen.queryByTestId("developer-api-secret")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Revoke Cursor" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Revoke Cursor" })).toBeNull());
});

it("reports a busy port and an unavailable runtime instead of pretending to listen", async () => {
  tauri();
  native.invoke.mockResolvedValue(status({ enabled: true }, {}, { listenError: "Developer API port is unavailable; choose another port." }));
  render(<DeveloperApiSettings />);
  expect((await screen.findByRole("alert")).textContent).toContain("port is unavailable");
  expect(screen.getByText("Not running")).toBeTruthy();
  cleanup();
  native.invoke.mockResolvedValue({ ...status(), available: false, unavailableReason: "Only a loopback Ollama endpoint can be shared.", snapshot: null });
  render(<DeveloperApiSettings />);
  expect((await screen.findByRole("alert")).textContent).toContain("loopback Ollama");
});

it("labels an operator-supplied URL as unverified and bases examples on it", async () => {
  tauri();
  native.invoke.mockResolvedValue(status({ enabled: true, models: ["qwen3.5:0.8b"], publicUrl: "https://api.example.com" }, { listeningUrl: "http://127.0.0.1:18434" }));
  render(<DeveloperApiSettings />);
  expect(await screen.findByText(/unverified until a client outside this computer connects/)).toBeTruthy();
  expect(screen.getByText("https://api.example.com/inference")).toBeTruthy();
});

it("selects an enrolled OpenCode host and can clear it while offline", async () => {
  tauri();
  native.invoke.mockImplementation(async (command, args) => {
    if (command === "assistant_desktop_inference_client") return args.deviceId || null;
    return command === "assistant_desktop_t3_hermes" ? false : status();
  });
  const view = render(<DeveloperApiSettings hosts={[{ deviceId: "remote", displayName: "Office PC" }]} />);
  await waitFor(() => expect(native.invoke).toHaveBeenCalledWith("assistant_desktop_inference_client", { deviceId: undefined }));
  await userEvent.click(await screen.findByText("Office PC"));
  await waitFor(() => expect(native.invoke).toHaveBeenCalledWith("assistant_desktop_inference_client", { deviceId: "remote" }));
  view.rerender(<DeveloperApiSettings hosts={[]} />);
  await userEvent.click(await screen.findByText("Selected host is offline"));
  await waitFor(() => expect(native.invoke).toHaveBeenCalledWith("assistant_desktop_inference_client", { deviceId: "" }));
});

it("keeps an issued key revocable while the external API is off", async () => {
  tauri();
  const key = { id: "k1", name: "Cursor", models: ["qwen3.5:0.8b"], agents: [], requestsPerMinute: 60, maxConcurrent: 1, expiresAt: 4_000_000_000, revoked: false, createdAt: 1, allowApprovals: false };
  native.invoke.mockImplementation(async (command: string) => status({}, { keys: [{ ...key, revoked: command === "assistant_desktop_developer_api_revoke_key" }] }));
  render(<DeveloperApiSettings />);
  await userEvent.click(await screen.findByRole("button", { name: "Revoke Cursor" }));
  await waitFor(() => expect(native.invoke.mock.calls.map(call => call[0])).toContain("assistant_desktop_developer_api_revoke_key"));
});
