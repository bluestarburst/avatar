import { expect, it } from "vitest";
import { connectionBadgeVariant, connectionStatusLabel, primaryProviderRecovery, providerRecoveryMessage } from "../src/providerRecovery.js";
import type { AssistantTeamConfiguration } from "@assistant/core/harness-fleet";

const nous = { version: 1 as const, provider: "nous", connectionId: "nous", model: "fixture" };
const configuration: AssistantTeamConfiguration = {
  version: 2, feature: "hermes_bot_team_v1", enabled: false,
  assignments: { conversation: nous, planning: nous, workers: nous, vision: nous },
  goalMaxTurns: 20, fallbacks: {}, automaticRemoteFallback: false,
};

it("prefers structured providerRecovery from Hermes status", () => {
  const recovery = primaryProviderRecovery({
    configuration,
    connections: [{ id: "nous", provider: "nous", name: "Nous Portal", authentication: "oauth", configured: false, health: "expired", models: [], reason: "ignored" }],
    providerRecovery: [{ purpose: "conversation", connectionId: "nous", provider: "nous", name: "Nous Portal", health: "expired", reason: "Nous Portal sign-in expired — Sign in again", nextAction: "Sign in again" }],
  });
  expect(recovery?.reason).toBe("Nous Portal sign-in expired — Sign in again");
  expect(providerRecoveryMessage(recovery!)).toContain("Sign in again");
});

it("derives recovery from an expired assigned connection when providerRecovery is absent", () => {
  const recovery = primaryProviderRecovery({
    configuration,
    connections: [
      { id: "ollama", provider: "ollama", name: "Ollama", authentication: "local", configured: true, health: "signed_in", models: [] },
      { id: "nous", provider: "nous", name: "Nous Portal", authentication: "oauth", configured: false, health: "expired", models: [], reason: "Nous Portal sign-in expired — Sign in again", nextAction: "Sign in again" },
    ],
  });
  expect(recovery?.connectionId).toBe("nous");
  expect(connectionStatusLabel({ health: "expired", configured: false, authentication: "oauth" })).toBe("Expired");
  expect(connectionBadgeVariant({ health: "expired", configured: false })).toBe("error");
});
