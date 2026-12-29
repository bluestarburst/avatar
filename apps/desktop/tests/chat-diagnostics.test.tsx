// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BeautifulMessage, latestReplyDiagnostics } from "@assistant/beautiful-ui/site/BeautifulMessage";
import {
  DEFAULT_AGENT_ID,
  type ModelConfig,
  type ProfileTemplate,
} from "@assistant/core/conversation";
import {
  getChatDiagnosticsPreference,
  setChatDiagnosticsPreference,
  subscribeChatDiagnostics,
} from "../src/appearance.js";
import { AppearanceSettings } from "../src/components/AppearanceSettings.js";
import { ChatDiagnosticsBar, resolveChatDiagnostics } from "@assistant/ui";

beforeEach(() => {
  localStorage.clear();
  setChatDiagnosticsPreference(false);
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  setChatDiagnosticsPreference(false);
});

describe("Chat diagnostics settings and UI", () => {
  it("toggles the Chat diagnostics preference from AppearanceSettings and persists it", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeChatDiagnostics(listener);

    render(<AppearanceSettings />);
    const toggle = screen.getByRole("switch", { name: "Show reply details" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(getChatDiagnosticsPreference()).toBe(false);

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(getChatDiagnosticsPreference()).toBe(true);
    expect(localStorage.getItem("assistant.chatDiagnostics")).toBe("1");
    expect(listener).toHaveBeenCalledTimes(1);

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(getChatDiagnosticsPreference()).toBe(false);
    expect(localStorage.getItem("assistant.chatDiagnostics")).toBe("0");
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("hides message diagnostics when disabled and shows tok/s, host, and engine/model when enabled", () => {
    const baseMessage = {
      id: "msg-1",
      role: "assistant" as const,
      text: "Hello from Hermes",
      status: "final" as const,
      route: "WINDOWS-HOST · ollama · qwen3.5:4b",
      executorDeviceName: "WINDOWS-HOST",
      metrics: { tokensPerSecond: 38.4, outputTokens: 96, durationMs: 2500 },
    };

    const { container, rerender } = render(
      <BeautifulMessage
        message={baseMessage}
        pending={false}
        speaking={false}
        onSpeak={() => undefined}
        onStopSpeaking={() => undefined}
        showDiagnostics={false}
      />,
    );
    expect(container.querySelector("[data-slot='message-diagnostics']")).toBeNull();

    rerender(
      <BeautifulMessage
        message={baseMessage}
        pending={false}
        speaking={false}
        onSpeak={() => undefined}
        onStopSpeaking={() => undefined}
        showDiagnostics={true}
      />,
    );
    const strip = container.querySelector("[data-slot='message-diagnostics']");
    expect(strip).not.toBeNull();
    expect(strip?.textContent).toContain("38.4 tok/s");
    expect(strip?.textContent).toContain("WINDOWS-HOST · ollama · qwen3.5:4b");
    expect(strip?.querySelector("[title]")?.getAttribute("title")).toBe("96 tokens · 2.5s");

    rerender(
      <BeautifulMessage
        message={{
          ...baseMessage,
          route: "anthropic · claude-sonnet-4",
          executorDeviceName: "WINDOWS-HOST",
        }}
        pending={false}
        speaking={false}
        onSpeak={() => undefined}
        onStopSpeaking={() => undefined}
        showDiagnostics={true}
      />,
    );
    expect(container.querySelector("[data-slot='message-diagnostics']")?.textContent).toContain(
      "WINDOWS-HOST · anthropic · claude-sonnet-4",
    );
  });

  it("resolves and renders active profile, computer host name, and engine/model in ChatDiagnosticsBar", () => {
    const profiles = new Map<string, ProfileTemplate>([
      [DEFAULT_AGENT_ID, {
        templateId: DEFAULT_AGENT_ID,
        displayName: "Avatar",
        description: "",
        instructions: "",
        protected: true,
        spawnDeviceIds: [],
        modelConfigId: "default",
        startingTemplate: "general",
      }],
      ["researcher", {
        templateId: "researcher",
        displayName: "Researcher",
        description: "",
        instructions: "",
        protected: false,
        spawnDeviceIds: ["dev-workstation"],
        modelConfigId: "cloud-research",
        startingTemplate: "research",
      }],
    ]);
    const configs = new Map<string, ModelConfig>([
      ["default", {
        configId: "default",
        name: "Default",
        entries: [{ kind: "local", deviceId: "dev-local", engine: "ollama", model: "qwen3.5:4b" }],
      }],
      ["cloud-research", {
        configId: "cloud-research",
        name: "Cloud Research",
        entries: [{ kind: "cloud", provider: "anthropic", model: "claude-sonnet-4" }],
      }],
    ]);
    const deviceNames = new Map([
      ["dev-local", "WINDOWS-HOST"],
      ["dev-workstation", "Studio-Linux"],
    ]);

    const mainDiagnostics = resolveChatDiagnostics({
      profileId: DEFAULT_AGENT_ID,
      profileTemplates: profiles,
      modelConfigs: configs,
      localDeviceId: "dev-local",
      localDisplayName: "WINDOWS-HOST",
      connectedDeviceIds: new Set(["dev-workstation"]),
      deviceName: id => deviceNames.get(id),
    });
    expect(mainDiagnostics).toEqual({
      profileName: "Avatar",
      hostName: "WINDOWS-HOST",
      engineModel: "ollama · qwen3.5:4b",
    });

    const researcherDiagnostics = resolveChatDiagnostics({
      profileId: "researcher",
      profileTemplates: profiles,
      modelConfigs: configs,
      localDeviceId: "dev-local",
      localDisplayName: "WINDOWS-HOST",
      connectedDeviceIds: new Set(["dev-workstation"]),
      deviceName: id => deviceNames.get(id),
    });
    expect(researcherDiagnostics).toEqual({
      profileName: "Researcher",
      hostName: "Studio-Linux",
      engineModel: "anthropic · claude-sonnet-4",
    });

    render(<ChatDiagnosticsBar {...researcherDiagnostics} />);
    const bar = screen.getByRole("status", { name: "Chat diagnostics" });
    expect(bar.textContent).toContain("Researcher");
    expect(bar.textContent).toContain("Studio-Linux");
    expect(bar.textContent).toContain("anthropic · claude-sonnet-4");
    expect(bar.textContent).not.toContain("dev-workstation");
  });

  it("shows where the newest reply actually ran and how fast, beside the composer", () => {
    const reply = latestReplyDiagnostics([
      { id: "a1", role: "assistant", text: "Earlier", route: "WINDOWS-HOST · llamacpp · Qwen4-35B", metrics: { tokensPerSecond: 5.1 } },
      { id: "a2", role: "assistant", text: "Newest", route: "WINDOWS-HOST · llamacpp · Qwen3.5-4B", metrics: { tokensPerSecond: 272.6, outputTokens: 40 } },
      { id: "u3", role: "user", text: "Thanks" },
    ]);
    render(<ChatDiagnosticsBar profileName="Avatar" hostName="WINDOWS-HOST" engineModel="llamacpp · Qwen4-35B" reply={reply} />);
    // The configured model is what would run; the reply's route is what did.
    expect(screen.getByRole("status", { name: "Chat diagnostics" }).textContent)
      .toBe("Avatar·WINDOWS-HOST · llamacpp · Qwen3.5-4B·272.6 tok/s");
    expect(screen.getByText("272.6 tok/s").getAttribute("title")).toBe("40 tokens");
  });
});
