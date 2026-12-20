import { execFile, spawn } from "node:child_process";
import { totalmem } from "node:os";
import { promisify } from "node:util";
import { detectLocalEngines, type LocalEngineKind } from "./localEngineProbe.js";

const execFileAsync = promisify(execFile);

export type OllamaInstallState = "available" | "missing" | "installing" | "ready" | "manual-action-required";

export interface DesktopLlmSetupState {
  state: OllamaInstallState;
  provider: LocalEngineKind;
  endpoint: string;
  installed: boolean;
  serverReachable: boolean;
  installedModels: string[];
  recommendedModel: string;
  selectedModel: string;
  installCommand: string[];
  notes: string[];
}

export interface DesktopLlmInstallOptions {
  installIfMissing?: boolean;
  pullModel?: boolean;
  model?: string;
  env?: NodeJS.ProcessEnv;
}

export async function inspectDesktopLlmSetup(options: DesktopLlmInstallOptions = {}): Promise<DesktopLlmSetupState> {
  const env = options.env ?? process.env;
  const detected = await detectLocalEngines({ env });
  const engine = detected.find((candidate) => candidate.models.length > 0) ?? detected[0];
  if (engine) {
    const selectedModel = options.model && engine.models.includes(options.model)
      ? options.model
      : engine.models[0] ?? recommendStarterModel();
    return {
      state: engine.models.length > 0 ? "ready" : "available",
      provider: engine.kind,
      endpoint: engine.endpoint,
      installed: true,
      serverReachable: true,
      installedModels: [...engine.models],
      recommendedModel: recommendStarterModel(),
      selectedModel,
      installCommand: [],
      notes: [`Using ${engine.name} at ${engine.endpoint}. No endpoint was entered by hand.`]
    };
  }
  const endpoint = env.OLLAMA_HOST ?? "http://127.0.0.1:11434";
  const installed = await commandExists("ollama");
  const serverReachable = installed ? await canReachOllama(endpoint) : false;
  const installedModels = serverReachable ? await listOllamaModels(endpoint) : [];
  const recommendedModel = recommendStarterModel();
  const selectedModel = options.model ?? env.OPENRTC_ASSISTANT_OLLAMA_MODEL ?? recommendedModel;

  return {
    state: installed && installedModels.includes(selectedModel) ? "ready" : installed ? "available" : "missing",
    provider: "ollama",
    endpoint,
    installed,
    serverReachable,
    installedModels,
    recommendedModel,
    selectedModel,
    installCommand: installCommandForPlatform(),
    notes: [
      "Prepare Ollama only for model install, pull, health, and Hermes inference.",
      `Recommended starter model for this machine: ${recommendedModel}.`
    ]
  };
}

export async function ensureDesktopLlmReady(options: DesktopLlmInstallOptions = {}): Promise<DesktopLlmSetupState> {
  const before = await inspectDesktopLlmSetup(options);
  if (before.serverReachable && before.provider !== "ollama") return before;
  if (before.state === "ready") return before;
  if (!before.installed) {
    if (!options.installIfMissing) {
      return before;
    }
    await installOllama();
  }

  const endpoint = (options.env ?? process.env).OLLAMA_HOST ?? "http://127.0.0.1:11434";
  if (!await canReachOllama(endpoint)) {
    startOllamaServer();
    await waitForOllama(endpoint);
  }

  const selectedModel = options.model ?? before.selectedModel;
  if (options.pullModel !== false && !(await listOllamaModels(endpoint)).includes(selectedModel)) {
    await execFileAsync("ollama", ["pull", selectedModel], { timeout: 30 * 60_000 });
  }

  return inspectDesktopLlmSetup({ ...options, model: selectedModel });
}

export function desktopLlmSetupView(state: DesktopLlmSetupState): {
  title: string;
  status: string;
  primaryAction: "install" | "pull-model" | "start" | "ready";
  details: string[];
} {
  if (!state.installed) {
    return {
      title: "Local LLM",
      status: state.provider === "ollama" ? "Ollama is not installed." : `${engineLabel(state.provider)} is not running.`,
      primaryAction: "install",
      details: [`Installer: ${state.installCommand.join(" ")}`, ...state.notes]
    };
  }
  if (!state.serverReachable) {
    return {
      title: "Local LLM",
      status: state.provider === "ollama"
        ? "Ollama is installed but not serving yet."
        : `${engineLabel(state.provider)} is not serving yet.`,
      primaryAction: "start",
      details: [`Endpoint: ${state.endpoint}`, ...state.notes]
    };
  }
  if (!state.installedModels.includes(state.selectedModel)) {
    return {
      title: "Local LLM",
      status: `${state.selectedModel} is not pulled yet.`,
      primaryAction: "pull-model",
      details: [`Available models: ${state.installedModels.join(", ") || "none"}`, ...state.notes]
    };
  }
  return {
    title: "Local LLM",
    status: `${state.selectedModel} is ready on ${state.endpoint}.`,
    primaryAction: "ready",
    details: [`Hosts assistant.conversation.v1 over a protected OpenRTC channel.`, ...state.notes]
  };
}

// Default to the smallest local model on every host. Larger models remain
// available as explicit choices in the UI.
export function recommendStarterModel(_memoryBytes = totalmem()): string {
  return "qwen3.5:0.8b";
}

function engineLabel(kind: LocalEngineKind): string {
  switch (kind) {
    case "ollama": return "Ollama";
    case "llamacpp": return "llama.cpp";
    case "lmstudio": return "LM Studio";
    case "hermes": return "Hermes";
    case "openai": return "OpenAI-compatible server";
  }
}

async function commandExists(command: string): Promise<boolean> {
  const lookup = process.platform === "win32" ? "where" : "which";
  try {
    await execFileAsync(lookup, [command], { timeout: 1500 });
    return true;
  } catch {
    return false;
  }
}

async function canReachOllama(endpoint: string): Promise<boolean> {
  try {
    const response = await fetch(`${endpoint.replace(/\/$/, "")}/api/tags`, { signal: AbortSignal.timeout(1500) });
    return response.ok;
  } catch {
    return false;
  }
}

async function listOllamaModels(endpoint: string): Promise<string[]> {
  try {
    const response = await fetch(`${endpoint.replace(/\/$/, "")}/api/tags`, { signal: AbortSignal.timeout(2500) });
    if (!response.ok) {
      return [];
    }
    const body = await response.json() as { models?: Array<{ name?: string; model?: string }> };
    return (body.models ?? [])
      .map((model) => model.model ?? model.name)
      .filter((name): name is string => Boolean(name));
  } catch {
    return [];
  }
}

async function installOllama(): Promise<void> {
  const command = installCommandForPlatform();
  if (!command.length) {
    throw new Error("No automatic Ollama installer is configured for this platform.");
  }
  await execFileAsync(command[0], command.slice(1), { timeout: 15 * 60_000 });
}

function installCommandForPlatform(): string[] {
  if (process.platform === "darwin") {
    return ["brew", "install", "ollama"];
  }
  if (process.platform === "linux") {
    return ["sh", "-c", "curl -fsSL https://ollama.com/install.sh | sh"];
  }
  if (process.platform === "win32") {
    return ["winget", "install", "--id", "Ollama.Ollama", "--accept-package-agreements", "--accept-source-agreements"];
  }
  return [];
}

function startOllamaServer(): void {
  const child = spawn("ollama", ["serve"], {
    detached: true,
    stdio: "ignore"
  });
  child.unref();
}

async function waitForOllama(endpoint: string): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 30_000) {
    if (await canReachOllama(endpoint)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Ollama did not become reachable at ${endpoint}`);
}
