/** Settings projection only; native Hermes management owns provider configuration. */
export interface HermesProviderSettings {
  provider?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  apiMode?: "chat_completions" | "codex_responses" | "anthropic_messages";
  contextLength?: number;
  ollamaNumCtx?: number;
  maxTokens?: number;
  env?: Record<string, string | undefined>;
}
