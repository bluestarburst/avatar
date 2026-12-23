import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AssistantConfig } from "@assistant/core";
import type { HarnessAdapter } from "@assistant/adapters";
import {
  DesktopAssistantApp,
  desktopFeatures,
  desktopLlmSetupView,
  desktopOnboardingChecklist,
  hermesProviderSettings,
  localModelOptions,
  recommendStarterModel
} from "../src/main.js";
import { initialDesktopUiState } from "../src/uiState.js";

describe("desktop app shell", () => {
  it("exposes robust desktop host features with approvals for sensitive tools", () => {
    expect(desktopFeatures.map((feature) => feature.id)).toEqual(
      expect.arrayContaining(["browser.use", "computer.use", "model.ollama", "model.byo-cloud", "automation.editor"])
    );
    expect(desktopOnboardingChecklist()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ featureId: "computer.use", approval: "ask" }),
        expect.objectContaining({ featureId: "model.ollama", approval: "allow" })
      ])
    );
  });

  it("keeps Tauri desktop config aligned with Assistant identity and notification support", async () => {
    const index = await readFile(join(process.cwd(), "index.html"), "utf8");
    const packageJson = JSON.parse(await readFile(join(process.cwd(), "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    const config = JSON.parse(await readFile(join(process.cwd(), "src-tauri", "tauri.conf.json"), "utf8")) as {
      identifier: string;
      productName: string;
      app: { windows: Array<{ title: string; width: number; height: number }> };
      bundle: { externalBin?: string[] };
    };
    const workspacePackageJson = JSON.parse(await readFile(join(process.cwd(), "..", "..", "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    const cargo = await readFile(join(process.cwd(), "src-tauri", "Cargo.toml"), "utf8");
    const rust = await readFile(join(process.cwd(), "src-tauri", "src", "lib.rs"), "utf8");
    const hermesBackend = await readFile(join(process.cwd(), "src-tauri", "src", "hermes_backend.rs"), "utf8");
    const desktopUi = await readFile(join(process.cwd(), "src", "ui.tsx"), "utf8");
    const tauriBridge = await readFile(join(process.cwd(), "src", "tauriBridge.ts"), "utf8");
    const capability = await readFile(join(process.cwd(), "src-tauri", "capabilities", "desktop-main.json"), "utf8");
    const buildCommands = await readFile(join(process.cwd(), "src-tauri", "build_commands.rs"), "utf8");
    const viteConfig = await readFile(join(process.cwd(), "vite.config.ts"), "utf8");
    const meshHost = await readFile(join(process.cwd(), "src", "meshHost.ts"), "utf8");
    const sidecarBootstrap = await readFile(join(process.cwd(), "..", "..", "scripts", "bootstrap-hermes-sidecars.mjs"), "utf8");
    const fabricBootstrap = await readFile(join(process.cwd(), "..", "..", "scripts", "bootstrap-fabric-sidecar.mjs"), "utf8");
    const nativeDebugLauncher = await readFile(join(process.cwd(), "..", "..", "scripts", "desktop-native-debug.mjs"), "utf8");
    const pairingIdentity = await readFile(join(process.cwd(), "src-tauri", "src", "pairing_identity.rs"), "utf8");

    expect(index).toContain("/src/bootstrap.ts");
    expect(config.identifier).toBe("app.openrtc.avatar.desktop");
    expect(config.productName).toBe("Avatar");
    expect(config.app.windows[0]).toMatchObject({ title: "Avatar", width: 1180, height: 760 });
    expect(config.bundle.externalBin).toContain("binaries/uv");
    expect(config.bundle.externalBin).toContain("binaries/rg");
    expect(config.bundle.externalBin).toContain("binaries/fabric");
    expect(workspacePackageJson.scripts).toHaveProperty("hermes:bootstrap-sidecars");
    expect(workspacePackageJson.scripts).toHaveProperty("fabric:bootstrap-sidecar");
    expect(cargo).toContain("tauri-plugin-notification");
    expect(cargo).toContain("openrtc-tauri-plugin");
    expect(capability).toContain("openrtc-tauri-plugin:default");
    // The engine cards and Auto set up drive Avatar llama.cpp from the main window.
    expect(buildCommands).toContain("\"assistant_desktop_fast_llama\"");
    expect(buildCommands).toContain("\"assistant_desktop_strata\"");
    expect(capability).toContain("\"allow-assistant-desktop-fast-llama\"");
    expect(capability).toContain("\"allow-assistant-desktop-strata\"");
    expect(buildCommands).toContain("assistant_desktop_dispatch_trace");
    expect(capability).toContain("allow-assistant-desktop-dispatch-trace");
    expect(rust).toContain("assistant_desktop_dispatch_trace,");
    expect(rust).toContain("mod hermes_backend;");
    expect(rust).toContain("mod llm_backend;");
    expect(rust).not.toContain("hermes_backend::chat");
    expect(rust).toContain("assistant_desktop_harness_create_session");
    expect(rust).toContain("assistant_desktop_harness_respond_permission");
    expect(rust).toContain("assistant_desktop_harness_memory");
    expect(rust).not.toContain("assistant_desktop_hermes_chat");
    expect(rust).toContain("tauri::async_runtime::spawn_blocking");
    expect(rust).not.toContain("openjarvis_backend");
    expect(rust).not.toContain("llm_backend::chat");
    expect(rust).toContain("openrtc_tauri_plugin::OpenRtcTauriConfig::from_env()");
    expect(rust).toContain('option_env!("ASSISTANT_OPENRTC_API_KEY")');
    expect(rust).toContain("openrtc_tauri_plugin::OpenRtcTauriState::new(openrtc_config)");
    expect(rust).toContain("openrtc_tauri_plugin::init_with_state(openrtc_plugin_state)");
    expect(hermesBackend).toContain('const HERMES_UV_VERSION: &str = "0.12.18"');
    expect(hermesBackend).toContain("BaseDirectory::Resource");
    expect(hermesBackend).toContain("choose_uv_path");
    expect(hermesBackend).toContain('sidecar_file_name("binaries/uv", target_triple())');
    expect(hermesBackend).toContain('sidecar_file_name("binaries/rg", target_triple())');
    expect(hermesBackend).toContain("install_bundled_rg");
    expect(hermesBackend).toContain("write_provider_config");
    expect(hermesBackend).toContain('include_str!("hermes_memory_bridge.py")');
    expect(hermesBackend).toContain('"provider": "holographic"');
    expect(hermesBackend).toContain('"auto_extract": false');
    expect(hermesBackend).toContain(
      '"mcpServers": fabric_mcp_servers(fabric_command, fabric_mcp_args, fabric_secret_dir)',
    );
    expect(hermesBackend).toContain('command_stdout(command, &["mcp", "--help"])');
    // Baseline daemon arguments are checked by the native Fabric contract test.
    // Composed shells legitimately supply their isolated proxy bind address.
    expect(hermesBackend).toContain('bundled_sidecar_candidates(app, "fabric")');
    expect(hermesBackend).toContain("run_harness_actor");
    expect(hermesBackend).toContain('"no-key-required"');
    expect(desktopUi).toContain(
      "[Assistant][Conversation workspace] operation failed; see local diagnostics.",
    );
    expect(desktopUi).not.toContain(
      'console.error("[Assistant][Conversation workspace]", error)',
    );
    expect(tauriBridge).toContain('invoke<NativeHermesStatus>("assistant_desktop_hermes_install", { selectedModel })');
    expect(tauriBridge).not.toContain("assistant_desktop_hermes_chat");
    expect(tauriBridge).not.toContain("migrate_session_host");
    expect(sidecarBootstrap).toContain("0.12.18");
    expect(sidecarBootstrap).toContain("15.1.0");
    expect(sidecarBootstrap).toContain("cf40e0c6a202190ccd9e0406dcfdd5b2d6668a9a5c779b17948963df32aafe5b");
    expect(sidecarBootstrap).toContain("uv-x86_64-pc-windows-msvc.zip");
    expect(sidecarBootstrap).toContain("ripgrep-15.1.0-x86_64-unknown-linux-musl.tar.gz");
    expect(sidecarBootstrap).toContain("1c9297be4a084eea7ecaedf93eb03d058d6faae29bbc57ecdaf5063921491599");
    expect(fabricBootstrap).toContain('"fabric-cli"');
    expect(fabricBootstrap).toContain('resolve(assistantRoot, "..", "fabric")');
    expect(nativeDebugLauncher).toContain("ASSISTANT_DEV_CREDENTIAL_DIR");
    expect(pairingIdentity).toContain("cfg(not(debug_assertions))");
    expect(pairingIdentity).toContain("0o600");
    expect(rust).not.toContain("use ollama_rs");
    expect(rust).not.toContain("openrtc_load_iroh_secret");
    expect(rust).not.toContain("openrtc_save_iroh_secret");
    expect(packageJson.dependencies).toHaveProperty("@assistant/core");
    expect(packageJson.dependencies).not.toHaveProperty("openrtc");
    expect(packageJson.dependencies).not.toHaveProperty("openrtc-tauri");
    expect(viteConfig).toContain(
      "{ find: /^@assistant\\/core\\/browser$/, replacement: coreBrowserEntry }",
    );
    expect(viteConfig).toContain(
      "{ find: /^@assistant\\/core\\/conversation$/, replacement: coreConversationEntry }",
    );
    expect(viteConfig).toContain(
      "{ find: /^@assistant\\/ui$/, replacement: uiEntry }",
    );
    expect(viteConfig).toContain("packages/core/src/browser.ts");
    expect(meshHost).toContain("createAssistantBrowserOpenRtcControlPlane");
    expect(meshHost).toContain("Fabric owns those planes and is attached to Hermes through MCP");
    expect(meshHost).toContain("assistantBrowserOpenRtcConfigFromEnv({");
    expect(meshHost).toContain("VITE_OPENRTC_API_KEY: import.meta.env.VITE_OPENRTC_API_KEY");
    expect(meshHost).not.toContain("env: import.meta.env");
    expect(meshHost).not.toContain("new BrowserOpenRtcControlPlane");
    expect(meshHost).not.toContain("openrtc-assistant.desktop.deviceId");
  });

  it("keeps the desktop UI surface to devices, model selection, and chat readiness", () => {
    expect(initialDesktopUiState.selectedModel).toBe("qwen3.5:0.8b");
    expect(initialDesktopUiState.models.find((model) => model.id === "qwen3.5:0.8b")?.recommended).toBe(true);
    expect(recommendStarterModel(8 * 1024 ** 3)).toBe("qwen3.5:0.8b");
    expect(recommendStarterModel(20 * 1024 ** 3)).toBe("qwen3.5:0.8b");
    expect(recommendStarterModel(40 * 1024 ** 3)).toBe("qwen3.5:0.8b");
    expect(localModelOptions(16 * 1024 ** 3)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "qwen3.5:0.8b", minimumMemoryGb: 4, recommended: true }),
        expect.objectContaining({ id: "qwen3.5:4b", label: "Qwen3.5 4B", recommended: false }),
        expect.objectContaining({ id: "qwen3.8:27b", recommended: false }),
        expect.objectContaining({ id: "qwen4:35b-a3b", label: "Qwen4 35B-A3B", recommended: false }),
      ])
    );
    expect(desktopLlmSetupView({
      state: "missing",
      provider: "ollama",
      endpoint: "http://127.0.0.1:11434",
      installed: false,
      serverReachable: false,
      installedModels: [],
      recommendedModel: "qwen3.5:2b",
      selectedModel: "qwen3.5:2b",
      installCommand: ["brew", "install", "ollama"],
      notes: []
    })).toMatchObject({
      primaryAction: "install",
      status: "Ollama is not installed."
    });
  });

  it("maps the selected Ollama model into Hermes provider settings without persisting keys", () => {
    expect(hermesProviderSettings(testConfig(), "qwen3.5:9b", "http://127.0.0.1:11434")).toMatchObject({
      provider: "ollama",
      model: "qwen3.5:9b",
      baseUrl: "http://127.0.0.1:11434/v1"
    });
    expect(hermesProviderSettings(testConfig(), "local-model", "http://127.0.0.1:1234", "lmstudio")).toMatchObject({
      provider: "lmstudio",
      model: "local-model",
      baseUrl: "http://127.0.0.1:1234/v1"
    });
    expect(hermesProviderSettings({
      ...testConfig(),
      llm: {
        preferred: "auto",
        localProvider: "lmstudio",
        cloudProvider: "bring-your-own-key",
        hermes: {
          provider: "openrouter",
          model: "nous-hermes",
          baseUrl: "https://openrouter.ai/api/v1",
          apiKeyEnv: "OPENROUTER_API_KEY",
          contextLength: 131072
        }
      }
    })).toMatchObject({
      provider: "openrouter",
      model: "nous-hermes",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKeyEnv: "OPENROUTER_API_KEY",
      contextLength: 131072
    });
  });

  it("starts the injected harness without advertising a second Assistant tool catalog", async () => {
    const progress: string[] = [];
    const prompt = vi.fn(async function* (sessionId: string, input: { text: string; requestId: string }) {
      yield { kind: "complete" as const, sessionId, requestId: input.requestId, text: `Hermes handled: ${input.text}` };
    });
    const stop = vi.fn(async () => undefined);
    const harnessAdapter = {
      metadata: {
        id: "hermes",
        name: "Hermes",
        hosting: "desktop",
        capabilities: {
          sessions: true,
          sessionLoad: true,
          streaming: true,
          cancellation: true,
          permissions: true,
          toolBroker: true,
          crashRecovery: true
        }
      },
      doctor: vi.fn(async () => ({ ready: true, installed: true, version: "0.19.0", message: "Hermes ready", missingSetup: [] })),
      diagnostics: vi.fn(async () => ({ healthy: true, running: true, recoverable: true, details: {} })),
      async *install() {},
      start: vi.fn(async () => undefined),
      recover: vi.fn(async () => undefined),
      configureToolBroker: vi.fn(async () => undefined),
      listSessions: vi.fn(async () => []),
      createSession: vi.fn(async () => "sess-desktop"),
      loadSession: vi.fn(async (sessionId: string) => ({ sessionId })),
      prompt,
      cancel: vi.fn(async () => undefined),
      respondToPermission: vi.fn(async () => undefined),
      stop
    } as HarnessAdapter;
    const app = new DesktopAssistantApp(testConfig(), {
      harnessAdapter,
      onHarnessEvent: (event) => event.kind === "install" && progress.push(event.message)
    });

    await app.start({ ensureHermes: true });
    const view = app.view();
    const reply = await app.sendMessage("hello");

    expect(view.hermes).toMatchObject({ ready: true, status: "ready" });
    expect(progress).toEqual([]);
    expect(view.connectedDevices).toEqual([]);
    expect(reply.text).toBe("Hermes handled: hello");
    expect(prompt).toHaveBeenCalledWith("sess-desktop", expect.objectContaining({ text: "hello" }), expect.any(AbortSignal));
    await app.stop();
    expect(stop).toHaveBeenCalled();
  });

  it("renders conversation navigation, runtime controls, and the chat shell", async () => {
    const ui = await readFile(join(process.cwd(), "src", "ui.tsx"), "utf8");
    const bootstrap = await readFile(join(process.cwd(), "src", "bootstrap.ts"), "utf8");
    const components = await readSourceTree(join(process.cwd(), "src", "components"));
    const meshHost = await readFile(join(process.cwd(), "src", "meshHost.ts"), "utf8");
    expect(components).toContain("Devices");
    expect(components).toContain("Local LLM");
    expect(components).toContain("Virtuoso");
    expect(ui).toContain("createDesktopMeshHostFromEnv");
    expect(ui).toContain("runtime: meshHost.runtime");
    expect(ui).toContain("useSyncExternalStore");
    expect(ui).toContain("meshHost?.subscribe");
    expect(ui).toContain("meshHost?.getSnapshot");
    expect(ui).not.toContain("meshHost.onSnapshot(");
    expect(meshHost).toContain("this.plane.subscribe");
    expect(meshHost).toContain("this.plane.getSnapshot");
    expect(meshHost).not.toContain("this.plane.onSnapshot");
    expect(meshHost).not.toContain("readonly subscribe = (listener: () => void): (() => void) => this.onSnapshot(() => listener())");
    expect(bootstrap).toContain('import "./design/desktop.css"');
    expect(ui).not.toContain('import "@assistant/ui/theme.css"');
    expect(components).toContain("pinnedRef.current");
    expect(ui).not.toContain("desktopMeshConfigFromEnv");
    expect(ui).not.toContain('runtime: "native"');
    // The account API uses automationId for Hermes jobs. Guard the standalone shell term.
    expect(ui).not.toMatch(/\bautomation\b/i);
    expect(ui).not.toContain("billing");
  });

  it("keeps raw OpenRTC package wiring out of desktop app source", async () => {
    const sources = await readSourceTree(join(process.cwd(), "src"));

    expect(sources).not.toMatch(/from\s+["']openrtc(?:\/[^"']*)?["']/);
    expect(sources).not.toMatch(/import\(\s*["']openrtc(?:\/[^"']*)?["']\s*\)/);
    expect(sources).not.toMatch(/from\s+["']openrtc-tauri["']/);
    expect(sources).not.toMatch(/import\(\s*["']openrtc-tauri["']\s*\)/);
    expect(sources).not.toContain("new BrowserOpenRtcControlPlane");
    expect(sources).not.toContain("OpenRTC.native(");
    expect(sources).not.toContain("OpenRTC(");
    expect(sources).toContain('from "@assistant/core/browser"');
  });

});

function testConfig(): AssistantConfig {
  return {
    deviceId: "desktop-hermes-test",
    displayName: "Desktop Hermes Test",
    openrtc: {
      apiKey: "pk_test_assistant",
      credentialSource: "env",
      transport: "in-memory"
    },
    policy: {
      allowShell: false,
      allowFilesystemRoots: [],
      allowCamera: "deny",
      allowMicrophone: "deny",
      allowComputerUse: "deny",
      allowBrowserUse: "deny",
      requireHumanApprovalFor: []
    },
    llm: {
      preferred: "local",
      localProvider: "ollama"
    }
  };
}

async function readSourceTree(root: string): Promise<string> {
  const entries = await readdir(root, { withFileTypes: true });
  const chunks: string[] = [];
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      chunks.push(await readSourceTree(path));
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      chunks.push(await readFile(path, "utf8"));
    }
  }
  return chunks.join("\n");
}

it("allows the main window every native command the desktop app calls", async () => {
  const root = join(process.cwd(), "src-tauri");
  const capability = JSON.parse(await readFile(join(root, "capabilities/desktop-main.json"), "utf8"));
  const declared = [...(await readFile(join(root, "build_commands.rs"), "utf8")).matchAll(/"(assistant_\w+)"/g)].map(match => match[1]!);
  const source = await readSourceTree(join(process.cwd(), "src"));
  const called = declared.filter(command => source.includes(`"${command}"`));
  expect(called.length).toBeGreaterThan(50);
  expect(called.filter(command => !capability.permissions.includes("allow-" + command.replaceAll("_", "-")))).toEqual([]);
});

it("allows enrolled inference in the shipped desktop main window", async () => {
  const root = join(process.cwd(), "src-tauri");
  const capability = JSON.parse(await readFile(join(root, "capabilities/desktop-main.json"), "utf8"));
  expect(capability.windows).toContain("main");
  expect(capability.platforms).toEqual(expect.arrayContaining(["macOS", "windows", "linux"]));
  const commands = await readFile(join(root, "build_commands.rs"), "utf8");
  for (const suffix of ["hosting_status", "hosting_configure", "proxy", "client"]) {
    const command = "assistant_desktop_inference_" + suffix;
    expect(commands).toContain(`"${command}"`);
    expect(capability.permissions).toContain("allow-" + command.replaceAll("_", "-"));
  }
});
