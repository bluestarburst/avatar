import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantConfig } from "../src/types.js";

export function testConfig(deviceId: string): AssistantConfig {
  return {
    deviceId,
    displayName: `Test ${deviceId}`,
    openrtc: {
      apiKey: "pk_test_assistant",
      credentialSource: "env"
    },
    policy: {
      allowShell: false,
      allowFilesystemRoots: [join(tmpdir(), "openrtc-assistant-tests")],
      allowCamera: "ask",
      allowMicrophone: "ask",
      allowComputerUse: "ask",
      allowBrowserUse: "ask",
      requireHumanApprovalFor: []
    },
    llm: {
      preferred: "auto",
      localProvider: "ollama",
      cloudProvider: "test"
    }
  };
}

export async function waitFor<T>(read: () => T | undefined, label: string): Promise<T> {
  const timeoutAt = Date.now() + 1_000;
  while (Date.now() < timeoutAt) {
    const value = read();
    if (value !== undefined) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}
