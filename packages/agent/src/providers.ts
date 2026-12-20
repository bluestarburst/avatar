import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ModelProviderConfig, ModelProviderKind } from "./types.js";

const execFileAsync = promisify(execFile);

export interface ProviderSelection {
  provider?: ModelProviderConfig;
  reason: string;
}

export async function detectLocalModelProviders(env: NodeJS.ProcessEnv = process.env): Promise<ModelProviderConfig[]> {
  const providers: ModelProviderConfig[] = [
    {
      id: "ollama",
      kind: "ollama",
      label: "Ollama",
      endpoint: env.OLLAMA_HOST ?? "http://127.0.0.1:11434",
      available: await commandExists("ollama")
    }
  ];

  if (env.ASSISTANT_LOCAL_MODEL_ENDPOINT) {
    providers.push({
      id: "local-endpoint",
      kind: "local-endpoint",
      label: "Local model endpoint",
      endpoint: env.ASSISTANT_LOCAL_MODEL_ENDPOINT,
      available: true
    });
  }

  if (env.ASSISTANT_BYO_API_KEY_REF) {
    providers.push({
      id: "byo-cloud",
      kind: "byo-cloud",
      label: "Bring your own cloud key",
      apiKeyRef: env.ASSISTANT_BYO_API_KEY_REF,
      available: true
    });
  }

  return providers;
}

export function selectModelProvider(
  providers: ModelProviderConfig[],
  preference: ModelProviderKind[]
): ProviderSelection {
  for (const kind of preference) {
    const provider = providers.find((candidate) => candidate.kind === kind && candidate.available);
    if (provider) {
      return { provider, reason: `Selected first available preferred provider: ${kind}.` };
    }
  }
  return { reason: "No preferred model provider is available." };
}

async function commandExists(command: string): Promise<boolean> {
  const lookup = process.platform === "win32" ? "where" : "which";
  try {
    await execFileAsync(lookup, [command], { timeout: 1000 });
    return true;
  } catch {
    return false;
  }
}
