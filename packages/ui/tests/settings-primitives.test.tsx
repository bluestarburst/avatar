// @vitest-environment happy-dom
import { useState } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import {
  Dialog,
  SelectControl,
  SettingsFooter,
  SettingsRow,
  SettingsSection,
  ToggleField,
} from "../src/index.js";

afterEach(cleanup);

describe("unified settings primitives", () => {
  it("keeps a Base UI dialog open when picking an option from SelectControl", async () => {
    function SettingsDialogHarness() {
      const [open, setOpen] = useState(true);
      const [theme, setTheme] = useState("system");
      const [enabled, setEnabled] = useState(false);
      return (
        <Dialog.Root open={open} onOpenChange={setOpen}>
          <Dialog.Portal>
            <Dialog.Popup aria-label="Settings dialog">
              <Dialog.Title>Settings</Dialog.Title>
              <SettingsSection title="Preferences" description="Shared desktop and mobile settings.">
                <SettingsRow
                  title="Theme"
                  description="Choose light or dark mode."
                  control={
                    <SelectControl
                      label="Theme"
                      value={theme}
                      options={[
                        { id: "system", label: "System" },
                        { id: "light", label: "Light" },
                        { id: "dark", label: "Dark" },
                      ]}
                      onChange={setTheme}
                    />
                  }
                />
                <ToggleField
                  label="Chat diagnostics"
                  description="Show host and model metrics."
                  selected={enabled}
                  onChange={setEnabled}
                />
                <SettingsFooter status={`Selected: ${theme}`} />
              </SettingsSection>
            </Dialog.Popup>
          </Dialog.Portal>
        </Dialog.Root>
      );
    }

    const user = userEvent.setup();
    render(<SettingsDialogHarness />);

    expect(screen.getByRole("dialog", { name: "Settings" })).toBeTruthy();

    const trigger = screen.getByRole("combobox", { name: "Theme" });
    await user.click(trigger);
    await user.click(await screen.findByRole("option", { name: "Dark" }));

    expect(screen.getByRole("dialog", { name: "Settings" })).toBeTruthy();
    expect(trigger.textContent).toContain("Dark");
    expect(screen.getByText("Selected: dark")).toBeTruthy();

    const toggle = screen.getByRole("switch", { name: "Chat diagnostics" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(toggle.getAttribute("aria-describedby")).toBeTruthy();
    await user.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  });

  it("uses plain flex-wrap layout on SettingsRow", () => {
    const { container } = render(
      <SettingsSection title="Layout check">
        <SettingsRow title="Row" description="Details" control={<span>Value</span>} />
      </SettingsSection>,
    );
    const row = container.querySelector("[data-slot='settings-row']");
    expect(row?.firstElementChild?.className).toContain("flex-wrap");
  });
});
