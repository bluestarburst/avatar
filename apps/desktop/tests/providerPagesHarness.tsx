import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

/** Opens a provider's card and its Advanced section, where the full model list is. */
export async function openProvider(name: string): Promise<HTMLElement> {
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: new RegExp(`^${name.replace(/[.]/g, "\\.")}`) }));
  await user.click(within(screen.getByRole("group", { name: `${name} settings` })).getByRole("button", { name: "Advanced" }));
  return screen.getByRole("group", { name: `${name} advanced settings` });
}

export const backToProviders = () => userEvent.setup().click(screen.getByRole("button", { name: "All providers" }));
