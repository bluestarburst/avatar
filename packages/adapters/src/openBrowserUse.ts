import { parseJsonOutput, type CommandRunner } from "./commandRunner.js";

export interface BrowserTab {
  id: string;
  title: string;
  url: string;
}

export interface BrowserActionPlan {
  id: string;
  steps: Array<{ action: string; target?: string; value?: string }>;
}

export interface BrowserUseDoctor {
  ok: boolean;
  missingSetup: string[];
  message: string;
}

export class OpenBrowserUseAdapter {
  constructor(
    private readonly run: CommandRunner,
    private readonly command = "open-browser-use"
  ) {}

  async listTabs(): Promise<BrowserTab[]> {
    return parseJsonOutput<BrowserTab[]>(await this.run(this.command, ["tabs", "list", "--json"]), "open-browser-use tabs");
  }

  async navigate(tabId: string, url: string): Promise<{ ok: boolean }> {
    return parseJsonOutput<{ ok: boolean }>(
      await this.run(this.command, ["tabs", "navigate", "--tab", tabId, "--url", url, "--json"]),
      "open-browser-use navigate"
    );
  }

  async actionPlan(goal: string): Promise<BrowserActionPlan> {
    return parseJsonOutput<BrowserActionPlan>(
      await this.run(this.command, ["plan", "--goal", goal, "--json"]),
      "open-browser-use action plan"
    );
  }

  async doctor(): Promise<BrowserUseDoctor> {
    const result = await this.run(this.command, ["doctor", "--json"]);
    if (result.exitCode === 0) {
      return parseJsonOutput<BrowserUseDoctor>(result, "open-browser-use doctor");
    }
    const output = result.stderr || result.stdout;
    return {
      ok: false,
      missingSetup: ["Chrome extension", "Native host"].filter((item) => output.toLowerCase().includes(item.toLowerCase())),
      message: output || "open-browser-use doctor failed"
    };
  }
}
