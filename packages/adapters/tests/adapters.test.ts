import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OpenBrowserUseAdapter, nodeCommandRunner, type CommandRunner } from "../src/index.js";

describe("iFurySt browser automation adapter", () => {
  it("wraps open-browser-use tabs, navigation, and action plans", async () => {
    const runner: CommandRunner = async (_command, args) => {
      if (args.join(" ").includes("tabs list")) {
        return { stdout: JSON.stringify([{ id: "tab-1", title: "Docs", url: "https://example.com" }]), stderr: "", exitCode: 0 };
      }
      if (args.includes("navigate")) {
        return { stdout: JSON.stringify({ ok: true }), stderr: "", exitCode: 0 };
      }
      return { stdout: JSON.stringify({ id: "plan-1", steps: [{ action: "click", target: "button" }] }), stderr: "", exitCode: 0 };
    };
    const adapter = new OpenBrowserUseAdapter(runner);

    await expect(adapter.listTabs()).resolves.toMatchObject([{ id: "tab-1" }]);
    await expect(adapter.navigate("tab-1", "https://openrtc.app")).resolves.toEqual({ ok: true });
    await expect(adapter.actionPlan("Open docs")).resolves.toMatchObject({ id: "plan-1" });
  });

  it("reports missing open-browser-use extension or native host setup", async () => {
    const adapter = new OpenBrowserUseAdapter(async () => ({
      stdout: "",
      stderr: "Missing Chrome extension and Native host setup",
      exitCode: 1
    }));

    await expect(adapter.doctor()).resolves.toMatchObject({
      ok: false,
      missingSetup: ["Chrome extension", "Native host"]
    });
  });

  it("exercises the adapter across a real child-process CLI boundary", async () => {
    const dir = await mkdtemp(join(tmpdir(), "assistant-adapter-cli-"));
    const script = join(dir, "fake-cli.mjs");
    await writeFile(
      script,
      `
const [, , requestedCommand, ...args] = process.argv;
const text = args.join(" ");
if (requestedCommand === "open-browser-use" && text.includes("tabs list")) {
  console.log(JSON.stringify([{ id: "tab-1", title: "Example", url: "https://example.com" }]));
  process.exit(0);
}
if (requestedCommand === "open-browser-use" && text.includes("navigate")) {
  console.log(JSON.stringify({ ok: true }));
  process.exit(0);
}
console.error("unexpected command", requestedCommand, text);
process.exit(2);
`,
      "utf8"
    );
    try {
      const realProcessRunner: CommandRunner = (command, args) => nodeCommandRunner(process.execPath, [script, command, ...args]);
      const browser = new OpenBrowserUseAdapter(realProcessRunner);

      await expect(browser.listTabs()).resolves.toMatchObject([{ id: "tab-1" }]);
      await expect(browser.navigate("tab-1", "https://openrtc.app")).resolves.toEqual({ ok: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
