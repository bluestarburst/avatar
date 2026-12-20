import { describe, expect, it, vi } from "vitest";
import { retryUntilReady } from "../src/retryUntilReady.js";

describe("retryUntilReady", () => {
  it("retries after a startup failure instead of reusing the rejection", async () => {
    const attempt = vi.fn()
      .mockRejectedValueOnce("Assistant setup is running. Wait for it to finish before changing installations.")
      .mockResolvedValueOnce(["default"]);
    const ready = retryUntilReady(attempt);

    await expect(ready()).rejects.toBe("Assistant setup is running. Wait for it to finish before changing installations.");
    await expect(ready()).resolves.toEqual(["default"]);
    await expect(ready()).resolves.toEqual(["default"]);
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it("shares one in-flight attempt between concurrent callers", async () => {
    let finish!: (value: string) => void;
    const attempt = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
    const ready = retryUntilReady(attempt);

    const first = ready();
    const second = ready();
    await Promise.resolve();
    finish("ready");

    await expect(Promise.all([first, second])).resolves.toEqual(["ready", "ready"]);
    expect(attempt).toHaveBeenCalledTimes(1);
  });
});
