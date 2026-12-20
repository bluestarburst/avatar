import { LlamacppEngineAdapter, type HermesModelsCommand, type HermesModelsResult } from "@assistant/adapters/browser";
import { appToastQueue } from "./appToasts.js";
import { externalRuntimeWarnings } from "./runtimeCompatibility.js";
import {
  autoUpdateHermes,
  getHermesStatus,
  getRuntimeInstallations,
  isTauriEnvironment,
  updateManagedOllama,
  type NativeHermesUpdateOutcome,
  type NativeRuntimeInstallation,
} from "./tauriBridge.js";

const LAST_APP_VERSION_KEY = "assistant.desktop.lastAppVersion.v1";
const WARNED_KEY = "assistant.desktop.externalRuntimeWarnings.v1";

export interface BundledRuntimeUpdateResult {
  hermes?: NativeHermesUpdateOutcome | null;
  hermesError?: string;
  llamacppUpdated: boolean;
  ollamaUpdated: boolean;
  warnings: ReturnType<typeof externalRuntimeWarnings>;
}

async function readAppVersion(): Promise<string | null> {
  if (!isTauriEnvironment()) return null;
  try {
    const { getVersion } = await import("@tauri-apps/api/app");
    return await getVersion();
  } catch {
    return null;
  }
}

function ownershipFor(
  installations: readonly NativeRuntimeInstallation[] | null | undefined,
  runtime: "hermes" | "ollama",
): "managed" | "existing" | null {
  const selected = installations?.find((item) => item.runtime === runtime)?.selected;
  if (!selected) return null;
  return selected.ownership === "managed" ? "managed" : "existing";
}

/**
 * After an Avatar app update (and on the regular check), refresh runtimes Avatar
 * owns. External installs are never mutated; known incompatibilities toast once
 * per version until the owner upgrades outside Avatar.
 */
export async function ensureBundledRuntimeUpdates(input: {
  manageModels(command: HermesModelsCommand): Promise<HermesModelsResult>;
  /** When false, skip managed Hermes/Ollama/llama.cpp work (existing-only product builds). */
  allowManagedUpdates?: boolean;
}): Promise<BundledRuntimeUpdateResult> {
  const allowManaged = input.allowManagedUpdates !== false;
  const result: BundledRuntimeUpdateResult = {
    llamacppUpdated: false,
    ollamaUpdated: false,
    warnings: [],
  };

  const appVersion = await readAppVersion();
  const previousVersion = typeof localStorage !== "undefined" ? localStorage.getItem(LAST_APP_VERSION_KEY) : null;
  const appUpdated = Boolean(appVersion && previousVersion && previousVersion !== appVersion);
  if (appVersion && typeof localStorage !== "undefined") {
    localStorage.setItem(LAST_APP_VERSION_KEY, appVersion);
  }

  let installations: NativeRuntimeInstallation[] | null = null;
  if (isTauriEnvironment()) {
    try {
      installations = await getRuntimeInstallations();
    } catch {
      installations = null;
    }
  }
  const hermesOwnership = ownershipFor(installations, "hermes");
  const ollamaOwnership = ownershipFor(installations, "ollama");

  if (allowManaged && hermesOwnership !== "existing") {
    try {
      result.hermes = await autoUpdateHermes();
    } catch (error) {
      // Release-channel blips must not disable an installed agent.
      result.hermesError = error instanceof Error ? error.message : "Hermes update check failed.";
    }
  } else if (hermesOwnership === "existing") {
    result.hermes = {
      checked: false,
      updated: false,
      deferred: false,
      message: "Your existing Hermes installation is externally managed. Avatar will not update or replace it.",
    };
  }

  const status = await getHermesStatus().catch(() => null);
  result.warnings = externalRuntimeWarnings({
    hermes: { ownership: hermesOwnership, version: status?.version },
  });

  if (allowManaged && isTauriEnvironment() && status?.status === "ready" && hermesOwnership !== "existing") {
    try {
      const adapter = new LlamacppEngineAdapter(input.manageModels);
      const { snapshot } = await adapter.read();
      if (snapshot.state === "needs-update") {
        await adapter.update();
        result.llamacppUpdated = true;
      }
    } catch {
      // Best-effort; the llama.cpp card still offers Update.
    }
  } else if (isTauriEnvironment() && status?.status === "ready" && hermesOwnership === "existing") {
    try {
      const engine = await input.manageModels({ operation: "local_runtime_status" });
      result.warnings.push(...externalRuntimeWarnings({
        llamacpp: {
          ownership: "external",
          engineTag: typeof engine.engineTag === "string" ? engine.engineTag : null,
          updateAvailable: Boolean(engine.updateAvailable),
        },
      }));
    } catch {
      /* optional for the warning pass */
    }
  }

  if (allowManaged && isTauriEnvironment() && ollamaOwnership === "managed") {
    try {
      const message = await updateManagedOllama();
      result.ollamaUpdated = Boolean(message);
    } catch {
      /* best-effort */
    }
  }

  publishExternalWarnings(result.warnings, appUpdated || !previousVersion);
  return result;
}

function publishExternalWarnings(
  warnings: ReturnType<typeof externalRuntimeWarnings>,
  force: boolean,
): void {
  if (!warnings.length || typeof localStorage === "undefined") return;
  let seen: Record<string, string> = {};
  try {
    seen = JSON.parse(localStorage.getItem(WARNED_KEY) || "{}") as Record<string, string>;
  } catch {
    seen = {};
  }
  const next = { ...seen };
  for (const warning of warnings) {
    const fingerprint = `${warning.runtime}:${warning.description}`;
    if (!force && next[warning.runtime] === fingerprint) continue;
    next[warning.runtime] = fingerprint;
    appToastQueue.add({
      title: warning.title,
      description: warning.description,
      variant: "danger",
    }, { timeout: 0 });
  }
  localStorage.setItem(WARNED_KEY, JSON.stringify(next));
}
