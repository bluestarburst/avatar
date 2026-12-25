import { beforeEach, expect, it, vi } from "vitest";
import { handleInferenceChannelMessage } from "../src/inferenceChannelHost.js";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
beforeEach(() => { invoke.mockReset().mockResolvedValue({ status: 200, body: "{}" }); });

const request = { type: "inference.request", version: 1, requestId: "r1", method: "POST", path: "/inference/v1/chat/completions", body: "{}" };

it("marks work nobody waits for, so a computer in use can decline it", async () => {
  await handleInferenceChannelMessage({ ...request, headers: { "x-avatar-work": "background" } }, "mac");
  await handleInferenceChannelMessage(request, "mac");
  expect(invoke.mock.calls.map(([, input]) => [input.senderDeviceId, input.request.background])).toEqual([["mac", true], ["mac", false]]);
});
