import { randomUUID } from "node:crypto";
import type { AgentSpec, LearningTrace, ModelProviderConfig } from "./types.js";
import { selectModelProvider } from "./providers.js";

export interface AgentRunResult {
  mode: AgentSpec["mode"];
  provider?: ModelProviderConfig;
  trace?: LearningTrace;
  nextRunAt?: string;
}

export function runAgentMode(
  spec: AgentSpec,
  input: string,
  providers: ModelProviderConfig[],
  now = new Date()
): AgentRunResult {
  const selection = selectModelProvider(providers, spec.intelligence.providerPreference);
  const trace: LearningTrace | undefined = spec.learning.recordTraces
    ? {
        id: randomUUID(),
        agentId: spec.id,
        mode: spec.mode,
        input,
        selectedProvider: selection.provider?.id,
        toolCalls: [],
        costHint: selection.provider?.kind === "byo-cloud" ? "cloud" : "local",
        latencyMs: 0,
        createdAt: now.toISOString()
      }
    : undefined;

  return {
    mode: spec.mode,
    provider: selection.provider,
    trace,
    nextRunAt: spec.mode === "scheduled" ? new Date(now.getTime() + 60 * 60 * 1000).toISOString() : undefined
  };
}
