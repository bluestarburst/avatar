// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MobileApprovalCenter } from "../src/MobileApp.js";

afterEach(cleanup);

it("shows every waiting request and answers only the one that was tapped", async () => {
  const request = (id: string) => ({ permissionRequestId: id, title: `Request ${id}`, description: "", command: `rm ${id}` });
  const onDecision = vi.fn().mockRejectedValueOnce(new Error("This approval is no longer available."));
  render(<MobileApprovalCenter approvals={[request("a"), request("b")]} onDecision={onDecision} />);
  const [first, second] = screen.getAllByRole("region", { name: "Approval request" }) as [HTMLElement, HTMLElement];
  expect(first.textContent).toContain("rm a");
  fireEvent.click(within(second).getByRole("button", { name: /deny/i }));
  expect(onDecision).toHaveBeenCalledExactlyOnceWith("b", "deny_once");
  expect((await within(second).findByRole("alert")).textContent).toContain("no longer available");
  expect(within(first).queryByRole("alert")).toBeNull();
});
