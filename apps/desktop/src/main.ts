export interface DesktopFeature {
  id: string;
  label: string;
  risk: "low" | "medium" | "high" | "critical";
  requiresApproval: boolean;
}

export const desktopFeatures: DesktopFeature[] = [
  { id: "filesystem.roots", label: "Approved filesystem roots", risk: "medium", requiresApproval: true },
  { id: "notification.create", label: "Desktop notifications", risk: "medium", requiresApproval: true },
  { id: "browser.use", label: "Open Browser Use adapter", risk: "high", requiresApproval: true },
  { id: "computer.use", label: "Open Computer Use adapter", risk: "critical", requiresApproval: true },
  { id: "model.ollama", label: "Ollama discovery", risk: "low", requiresApproval: false },
  { id: "model.local-endpoint", label: "Custom local model endpoint", risk: "medium", requiresApproval: true },
  { id: "model.byo-cloud", label: "Bring your own cloud API key", risk: "high", requiresApproval: true },
  { id: "audit.log", label: "Local audit log", risk: "low", requiresApproval: false },
  { id: "automation.editor", label: "Automation editor", risk: "medium", requiresApproval: true }
];

export function desktopOnboardingChecklist() {
  return desktopFeatures.map((feature) => ({
    featureId: feature.id,
    required: feature.risk !== "low",
    approval: feature.requiresApproval ? "ask" : "allow"
  }));
}

export * from "./llmSetup.js";
export * from "./desktopApp.js";
