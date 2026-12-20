/**
 * This computer's native owner refuses a profile write that overlaps another one.
 * Writes queue, so each starts when the one before it finishes. Nothing here
 * sleeps, fakes a timer or sends a refused write again.
 */
import { describe, expect, it } from "vitest";
import type { HermesModelsCommand, HermesModelsResult } from "@assistant/adapters/browser";
import type { ProfileTemplate } from "@assistant/core/conversation";
import { saveProfileModel } from "../src/settings/applyModelRoute.js";
import { applyProfilePreferences, createNativeProfileOps } from "../src/settings/profilesClient.js";

const profile = (profileId: string) => ({
  profileId, displayName: profileId, description: "", instructions: "",
  revision: `sha256:${"a".repeat(64)}`, protected: false, gatewayRunning: false,
});

/** A native owner that answers busy while a call is in flight, and holds each call until the test releases it. */
function busyOwner() {
  const sent: string[] = [];
  const refused: string[] = [];
  let release: ((result?: Partial<HermesModelsResult>) => void) | undefined;
  const manageModels = (command: HermesModelsCommand): Promise<HermesModelsResult> => {
    const call = `${command.operation} ${"profileId" in command ? command.profileId : ""}`;
    if (release) {
      refused.push(call);
      return Promise.resolve({ status: "busy" } as HermesModelsResult);
    }
    sent.push(call);
    return new Promise(resolve => {
      release = result => {
        release = undefined;
        resolve({ status: "ok", changed: true, profile: profile("profileId" in command ? String(command.profileId) : ""), ...result } as HermesModelsResult);
      };
    });
  };
  /** Finish calls one by one until nothing else is sent. */
  const drain = async (results: Record<string, Partial<HermesModelsResult>> = {}) => {
    for (;;) {
      for (let turn = 0; turn < 50 && !release; turn += 1) await Promise.resolve();
      if (!release) return;
      release(results[sent.at(-1)!]);
    }
  };
  return { owner: { manageModels }, sent, refused, drain };
}

const management = (owner: ReturnType<typeof busyOwner>["owner"]) => ({
  modelStatus: async () => ({ profileRevision: "r1" }) as never,
  configureModel: async (profileId: string) => {
    const result = await owner.manageModels({ operation: "profile_model_configure", profileId } as HermesModelsCommand);
    if (result.status !== "ok") throw new Error("busy");
    return result as never;
  },
});

describe("profile write queue", () => {
  it("queues overlapping profile writes so none of them meets a busy owner", async () => {
    const native = busyOwner();
    const ops = createNativeProfileOps(native.owner, management(native.owner));
    const writes = Promise.all([
      ops.create("research", "Research", "research"),
      ops.update("coder", profile("coder").revision, { displayName: "Coder" }),
      applyProfilePreferences(native.owner, { templateId: "vision", showThinking: true } as ProfileTemplate),
      saveProfileModel(management(native.owner), "writer", { kind: "cloud", provider: "anthropic", model: "claude-sonnet-5-5" }),
      ops.remove("old", profile("old").revision),
    ]);
    await native.drain();
    await writes;
    expect(native.refused).toEqual([]);
    expect(native.sent).toEqual([
      "profile_create research", "profile_save research",
      "profile_read coder", "profile_save coder",
      "profile_preferences vision", "profile_preferences vision",
      "profile_model_configure writer",
      "profile_read old", "profile_delete old",
    ]);
  });

  it("starts the next write when the one before it fails", async () => {
    const native = busyOwner();
    const ops = createNativeProfileOps(native.owner, management(native.owner));
    const first = expect(ops.create("research", "research", "research")).rejects.toThrow("Hermes refused");
    const second = ops.create("coder", "coder", "coding");
    await native.drain({ "profile_create research": { status: "unavailable", reason: "Hermes refused" } });
    await first;
    await second;
    expect(native.sent).toEqual(["profile_create research", "profile_create coder"]);
  });
});
