// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { CompactSelect } from "../src/components/HarnessStatus.js";

afterEach(cleanup);

it("opens a HeroUI model menu and reports the selected value", async () => {
  const user = userEvent.setup();
  const onChange = vi.fn();
  render(<CompactSelect
    label="Local LLM"
    value="small"
    options={[{ value: "small", label: "Small" }, { value: "large", label: "Large" }]}
    onChange={onChange}
  />);

  await user.click(screen.getByRole("button", { name: /Local LLM/u }));
  await user.click(await screen.findByRole("option", { name: "Large" }));
  expect(onChange).toHaveBeenCalledWith("large");
});
