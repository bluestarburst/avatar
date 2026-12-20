export type AgentMode = "on-demand" | "scheduled" | "continuous";

export type MemoryKind = "conversation" | "task" | "skill" | "trace" | "device" | "automation";

export type ModelProviderKind = "ollama" | "local-endpoint" | "byo-cloud";

export interface AgentSpec {
  id: string;
  name: string;
  mode: AgentMode;
  intelligence: {
    providerPreference: ModelProviderKind[];
    model?: string;
  };
  engine: {
    maxToolCalls: number;
    allowCloudFallback: boolean;
  };
  tools: string[];
  memory: {
    enabledKinds: MemoryKind[];
    retrievalLimit: number;
  };
  learning: {
    recordTraces: boolean;
    allowSpecSuggestions: boolean;
  };
}

export interface MemoryRecord {
  id: string;
  kind: MemoryKind;
  title: string;
  body: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface SkillManifest {
  id: string;
  name: string;
  source: string;
  standard: "agentskills.io" | "assistant-native";
  description: string;
  tools: string[];
  version: string;
}

export interface LearningTrace {
  id: string;
  agentId: string;
  mode: AgentMode;
  input: string;
  selectedProvider?: string;
  toolCalls: string[];
  costHint: "local" | "cloud" | "mixed";
  latencyMs: number;
  createdAt: string;
}

export interface ModelProviderConfig {
  id: string;
  kind: ModelProviderKind;
  label: string;
  endpoint?: string;
  model?: string;
  apiKeyRef?: string;
  available: boolean;
}
