import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { AssistantConfig } from "./types.js";

export async function loadConfig(configPath?: string): Promise<AssistantConfig> {
  loadDotEnv();
  if (!configPath) {
    return defaultConfig();
  }

  const raw = await readFile(resolve(configPath), "utf8");
  return normalizeConfig(JSON.parse(raw) as AssistantConfig);
}

/**
 * Load the nearest `.env` (walking up from cwd) into process.env without
 * overriding variables that are already set. Keeps OpenRTC credentials out of
 * config files and shell profiles; no dotenv dependency.
 */
export function loadDotEnv(startDir: string = process.cwd()): void {
  let dir = resolve(startDir);
  for (;;) {
    try {
      const raw = readFileSync(join(dir, ".env"), "utf8");
      for (const line of raw.split("\n")) {
        const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
        if (!match) {
          continue;
        }
        const [, key, rawValue] = match;
        if (process.env[key] !== undefined) {
          continue;
        }
        process.env[key] = rawValue.replace(/^(['"])(.*)\1$/, "$2");
      }
      return;
    } catch {
      const parent = dirname(dir);
      if (parent === dir) {
        return;
      }
      dir = parent;
    }
  }
}

export function normalizeConfig(config: AssistantConfig): AssistantConfig {
  return {
    ...config,
    policy: {
      ...config.policy,
      allowFilesystemRoots: config.policy.allowFilesystemRoots.map(expandHome)
    }
  };
}

function defaultConfig(): AssistantConfig {
  return normalizeConfig({
    deviceId: process.env.OPENRTC_ASSISTANT_DEVICE_ID ?? "local-dev",
    displayName: process.env.OPENRTC_ASSISTANT_DISPLAY_NAME ?? "Local Dev",
    openrtc: {
      apiKey: process.env.OPENRTC_API_KEY,
      credentialSource: "env"
    },
    policy: {
      allowShell: false,
      allowFilesystemRoots: ["~/assistant-shared"],
      allowCamera: "ask",
      allowMicrophone: "ask",
      allowComputerUse: "ask",
      allowBrowserUse: "ask",
      requireHumanApprovalFor: [
        "shell.exec",
        "filesystem.write",
        "computer.use",
        "camera.stream",
        "microphone.stream"
      ]
    },
    llm: {
      preferred: "auto",
      localProvider: "ollama",
      cloudProvider: "bring-your-own-key",
      hermes: {
        provider: process.env.HERMES_INFERENCE_PROVIDER ?? "ollama",
        model: process.env.HERMES_MODEL,
        baseUrl: process.env.HERMES_BASE_URL,
        apiKeyEnv: process.env.HERMES_API_KEY_ENV
      }
    }
  });
}

function expandHome(path: string): string {
  if (path === "~") {
    return homedir();
  }
  if (path.startsWith("~/")) {
    return resolve(homedir(), path.slice(2));
  }
  return resolve(path);
}
