import { expect, it } from "vitest";
import { staleTaskKey } from "../src/staleTask.js";

it("only lets the owner dismiss an old offline delegation from local idle checks", () => {
  const row = { conversation: { task: { startedByDeviceId: "old" } }, streaming: [], approvals: [] };
  const run = { requestedByDeviceId: "old", startedAt: new Date(0).toISOString(), state: "running", runId: "bot:a", conversationId: "task" };
  const key = (changes = {}, activity = {}, online: string[] = [], local = "new") =>
    staleTaskKey({ ...row, ...activity } as any, { ...run, ...changes } as any, local, new Set(online), 90000000);
  expect(key()).toBeTruthy();
  expect(key({ runId: "bot:b" })).not.toEqual(key());
  expect(key({}, {}, ["old"])).toBeUndefined();
  expect(key({}, {}, [], "old")).toBeUndefined();
  for (const change of [{ state: "queued" }, { runId: "human" }, { startedAt: new Date(89999999).toISOString() }, { requestedByDeviceId: "other" }]) {
    expect(key(change)).toBeUndefined();
  }
  expect(key({}, { streaming: [{}] })).toBeUndefined();
  expect(key({}, { approvals: [{ status: "pending" }] })).toBeUndefined();
  expect(key({}, { approvals: [{ status: "applied" }] })).toBeDefined();
});
