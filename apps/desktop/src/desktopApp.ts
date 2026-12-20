import {
  loadConfig,
  type AssistantConfig,
  type DeviceRecord
} from "@assistant/core";
import {
  type HarnessAdapter,
  type HarnessEvent,
  type HermesProviderSettings,
} from "@assistant/adapters";
import { randomUUID } from "node:crypto";
import {
  desktopLlmSetupView,
  ensureDesktopLlmReady,
  inspectDesktopLlmSetup,
  recommendStarterModel,
  type DesktopLlmSetupState
} from "./llmSetup.js";
import { openAiCompatibleBaseUrl, type LocalEngineKind } from "./localEngineProbe.js";
import { desktopModelCatalog } from "./uiState.js";

export const HERMES_MIN_CONTEXT_LENGTH = 65_536;

export interface DesktopModelOption {
  id: string;
  label: string;
  recommended: boolean;
  minimumMemoryGb: number;
}

export interface DesktopChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  deviceId?: string;
  at: string;
}

export interface SimpleDesktopView {
  connectedDevices: DeviceRecord[];
  modelOptions: DesktopModelOption[];
  selectedModel: string;
  llm: ReturnType<typeof desktopLlmSetupView>;
  hermes: {
    ready: boolean;
    status: "disabled" | "installing" | "ready" | "error";
    lastMessage?: string;
  };
  messages: DesktopChatMessage[];
}

export interface DesktopAssistantAppOptions {
  harnessAdapter?: HarnessAdapter;
  onHarnessEvent?: (event: HarnessEvent) => void;
}

export class DesktopAssistantApp {
  private setup?: DesktopLlmSetupState;
  private harnessAdapter?: HarnessAdapter;
  private harnessSessionId?: string;
  private hermesReady = false;
  private hermesStatus: SimpleDesktopView["hermes"]["status"] = "disabled";
  private hermesLastMessage?: string;
  private readonly messages: DesktopChatMessage[] = [];

  constructor(
    private readonly config: AssistantConfig,
    private readonly options: DesktopAssistantAppOptions = {}
  ) {
    this.harnessAdapter = options.harnessAdapter;
  }

  static async fromConfig(configPath?: string, options: DesktopAssistantAppOptions = {}): Promise<DesktopAssistantApp> {
    return new DesktopAssistantApp(await loadConfig(configPath), options);
  }

  async start(options: { ensureLlm?: boolean; ensureHermes?: boolean; model?: string } = {}): Promise<void> {
    this.setup = options.ensureLlm
      ? await ensureDesktopLlmReady({ installIfMissing: true, pullModel: true, model: options.model })
      : await inspectDesktopLlmSetup({ model: options.model });
    if (options.ensureHermes) {
      await this.ensureHermesReady();
    }
  }

  async stop(): Promise<void> {
    await this.harnessAdapter?.stop();
    this.hermesReady = false;
    this.harnessSessionId = undefined;
  }

  async changeModel(model: string, options: { pullModel?: boolean } = {}): Promise<void> {
    this.setup = await ensureDesktopLlmReady({ installIfMissing: false, pullModel: options.pullModel !== false, model });
  }

  view(): SimpleDesktopView {
    const setup = this.setup ?? {
      state: "missing" as const,
      provider: "ollama" as const,
      endpoint: process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434",
      installed: false,
      serverReachable: false,
      installedModels: [],
      recommendedModel: recommendStarterModel(),
      selectedModel: recommendStarterModel(),
      installCommand: [],
      notes: []
    };
    return {
      // The shipping OpenRTC presence projection lives in DesktopMeshHost.
      // This local harness facade intentionally owns no second mesh runtime.
      connectedDevices: [],
      modelOptions: localModelOptions(),
      selectedModel: setup.selectedModel,
      llm: desktopLlmSetupView(setup),
      hermes: {
        ready: this.hermesReady,
        status: this.hermesStatus,
        lastMessage: this.hermesLastMessage
      },
      messages: [...this.messages]
    };
  }

  async sendMessage(text: string): Promise<DesktopChatMessage> {
    if (!this.harnessAdapter || !this.harnessSessionId || !this.hermesReady) {
      throw new Error("The Hermes harness has not been started.");
    }
    this.messages.push({
      id: randomUUID(),
      role: "user",
      text,
      deviceId: this.config.deviceId,
      at: new Date().toISOString()
    });
    const requestId = randomUUID();
    const controller = new AbortController();
    let reply = "";
    for await (const event of this.harnessAdapter.prompt(
      this.harnessSessionId,
      { text, requestId },
      controller.signal
    )) {
      this.options.onHarnessEvent?.(event);
      if (event.kind === "message" || event.kind === "complete") {
        reply += event.text;
      }
    }
    const message: DesktopChatMessage = {
      id: randomUUID(),
      role: "assistant",
      text: reply.trim() || "Hermes returned an empty response.",
      deviceId: this.config.deviceId,
      at: new Date().toISOString()
    };
    this.messages.push(message);
    return message;
  }

  private async ensureHermesReady(): Promise<void> {
    const harness = this.harnessAdapter;
    if (!harness) {
      throw new Error("A platform HarnessAdapter is required; desktop production uses the Tauri Rust adapter.");
    }
    this.hermesStatus = "installing";

    let doctor = await harness.doctor();
    if (!doctor.ready) {
      const controller = new AbortController();
      for await (const event of harness.install(controller.signal)) {
        this.options.onHarnessEvent?.(event);
        if (event.kind === "install") {
          this.hermesLastMessage = event.message;
        }
      }
      doctor = await harness.doctor();
    }
    if (!doctor.ready) {
      this.hermesStatus = "error";
      this.hermesLastMessage = doctor.message;
      throw new Error(doctor.message);
    }
    await harness.start();
    this.harnessSessionId = await harness.createSession({});
    this.hermesReady = true;
    this.hermesStatus = "ready";
    this.hermesLastMessage = `Hermes ${doctor.version ?? "unknown"} is ready.`;
  }
}

export function hermesProviderSettings(
  config: AssistantConfig,
  selectedModel?: string,
  endpoint?: string,
  detected?: LocalEngineKind,
): HermesProviderSettings {
  const hermes = config.llm.hermes ?? {};
  const provider = hermes.provider
    ?? (detected && detected !== "ollama" ? detected : config.llm.localProvider === "lmstudio" ? "lmstudio" : "ollama");
  const baseUrl = hermes.baseUrl ?? openAiCompatibleBaseUrl(endpoint ?? process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434");
  return {
    provider,
    model: hermes.model ?? selectedModel,
    baseUrl,
    apiKey: hermes.apiKey,
    apiKeyEnv: hermes.apiKeyEnv,
    apiMode: hermes.apiMode,
    // Hermes needs >=64K context; Ollama defaults num_ctx to ~4K unless told.
    contextLength: hermes.contextLength ?? HERMES_MIN_CONTEXT_LENGTH,
    ollamaNumCtx: hermes.ollamaNumCtx ?? HERMES_MIN_CONTEXT_LENGTH,
    maxTokens: hermes.maxTokens
  };
}

export function localModelOptions(memoryBytes = process.env.OPENRTC_ASSISTANT_TEST_MEMORY_BYTES
  ? Number(process.env.OPENRTC_ASSISTANT_TEST_MEMORY_BYTES)
  : undefined): DesktopModelOption[] {
  const recommended = recommendStarterModel(memoryBytes);
  // The 0.8B default is independent of system RAM; larger models are opt-in.
  return desktopModelCatalog.map((option) => ({ ...option, recommended: option.id === recommended }));
}
