// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  ConversationWorkspaceRepositoryError,
} from "@assistant/core/conversation";
import { ConversationStateNotice } from "@assistant/ui";
import { workspaceMutationNotice } from "../src/workspaceMutationNotice.js";

afterEach(cleanup);

describe("desktop workspace mutation notices", () => {
  it.each([
    [
      new ConversationWorkspaceRepositoryError(
        "conflict",
        "revision conflict at /Users/private/conversations.sqlite prompt=secret",
      ),
      "conflict",
      /changed on another device/i,
    ],
    [
      new ConversationWorkspaceRepositoryError(
        "snapshot_required",
        "cursor gap includes private prompt text",
      ),
      "reset",
      /history changed and must be refreshed/i,
    ],
    [
      new Error(
        "SQLITE_IOERR /Users/private/conversations.sqlite prompt=private-content",
      ),
      "failure",
      /conversation change could not be saved/i,
    ],
  ] as const)("renders only a fixed safe notice for %s", (error, state, expected) => {
    const notice = workspaceMutationNotice(error);
    render(
      <ConversationStateNotice
        state={state}
        description={notice.description}
      />,
    );

    expect(notice.state).toBe(state);
    expect(screen.getByText(notice.description)).toBeTruthy();
    expect(screen.getAllByText(expected).length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain("/Users/private");
    expect(document.body.textContent).not.toContain("secret");
    expect(document.body.textContent).not.toContain("private-content");
  });

  it.each([
    ["create", /could not be created/i],
    ["load", /could not be loaded/i],
    ["send", /could not be queued/i],
    ["cancel", /could not be cancelled/i],
  ] as const)("uses fixed %s failure text without reflecting diagnostics", (operation, expected) => {
    const raw =
      "SQLITE_IOERR /Users/private/conversations.sqlite prompt=private-content";
    const notice = workspaceMutationNotice(new Error(raw), operation);
    expect(notice).toMatchObject({
      state: "failure",
      description: expect.stringMatching(expected),
    });
    expect(notice.description).not.toContain(raw);
    expect(notice.description).not.toContain("/Users/private");
    expect(notice.description).not.toContain("private-content");
  });
});
