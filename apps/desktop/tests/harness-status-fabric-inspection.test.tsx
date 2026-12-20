// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { HarnessStatus } from "../src/components/HarnessStatus.js";
import { initialDesktopUiState } from "../src/uiState.js";

afterEach(cleanup);

it("inspects Fabric only when the user opens Advanced", async () => {
  const user = userEvent.setup();
  const onInspectTools = vi.fn();
  render(<HarnessStatus
    modelReady
    state={{ ...initialDesktopUiState, ollamaStatus: "ready", hermesStatus: "ready" }}
    preparing={false}
    running={false}
    error={false}
    fabricStatus={null}
    tts={{ model: "kitten", voice: "Jasper", speed: 1, autoRead: false, state: { phase: "idle", message: "" } }}
    onModelChange={vi.fn()}
    onPrepare={vi.fn()}
    onTtsModelChange={vi.fn()}
    onTtsVoiceChange={vi.fn()}
    onTtsSpeedChange={vi.fn()}
    onTtsAutoReadChange={vi.fn()}
    onOpenDiagnostics={vi.fn()}
    onInspectTools={onInspectTools}
  />);

  expect(onInspectTools).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Avatar status: Ready" }));
  expect(onInspectTools).not.toHaveBeenCalled();
  await user.click(screen.getByText("Advanced"));
  expect(onInspectTools).toHaveBeenCalledTimes(1);
});
