// @vitest-environment happy-dom

import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReplicatedMessageLike, TranscriptItem } from "@assistant/beautiful-ui/site/DivergenceTranscript";
import { agentName } from "@assistant/beautiful-ui/site/AgentMessageMarker";
import { ConversationPanel } from "../src/components/ConversationPanel.js";
import { MainThreadOnly } from "../src/components/WorkerLinks.js";
import { WorkerStage } from "../src/components/WorkerThread.js";
import { collectWorkers } from "../src/components/workerThreads.js";
import { mockTranscriptViewport, renderTranscript } from "./transcriptViewport.js";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

type Projections = Parameters<typeof collectWorkers>[0]["projections"];

const message = (messageId: string, role: "user" | "assistant", text: string, nodeId = messageId) => ({
  kind: "message" as const, key: `msg:${messageId}`,
  message: { messageId, nodeId, role, text, parts: [{ kind: "text", partId: "p0", text }], status: "final" as const,
    createdAt: "2026-11-20T09:00:00.000Z" },
});

// The branch shown by default is this device's; the other one is a click away.
const items: TranscriptItem<ReplicatedMessageLike>[] = [
  message("u1", "user", "First question"),
  message("a1", "assistant", "First answer", "u1"),
  { kind: "divergence", key: "div:1", divergence: { divergenceId: "d1", state: "open", notice: { deviceNames: ["Mac", "Phone"] }, branches: [
    { branchId: "mac", label: "Mac", deviceIds: ["mac"], range: { messageCount: 1 }, items: [message("u-mac", "user", "Asked on the Mac")] },
    { branchId: "phone", label: "Phone", deviceIds: ["phone"], range: { messageCount: 1 }, items: [message("u-phone", "user", "Asked on the phone")] },
  ] } },
];

function worker(taskId: string, state: string, extra: { parentTurnId?: string; profileId?: string; errorCode?: string; approval?: boolean } = {}) {
  const threadId = `assistant-companion:task:${taskId}`;
  return [threadId, {
    conversation: { conversationId: threadId, title: `Task ${taskId}`, latestRunState: state, createdAt: "2026-11-20T10:00:00.000Z",
      ...(extra.parentTurnId ? { task: { taskId, parentThreadId: "assistant-companion", parentTurnId: extra.parentTurnId,
        profileId: extra.profileId, startedByDeviceId: "mac" } } : {}) },
    messages: [], streaming: [],
    runs: [{ runId: `run-${taskId}`, state, errorCode: extra.errorCode ?? null }],
    approvals: extra.approval ? [{ runId: `run-${taskId}`, status: "pending" }] : [],
  }] as const;
}

const rows = () => screen.queryAllByRole("button", { name: /^Open / }).map(row => row.getAttribute("aria-label"));

describe("worker links in the transcript", () => {
  it("puts each worker once at the turn that started it, on that turn's branch, with its outcome", async () => {
    const user = userEvent.setup();
    const projections = Object.fromEntries([
      worker("papers", "running", { parentTurnId: "u1", profileId: "researcher", approval: true }),
      worker("build", "interrupted", { parentTurnId: "u1", profileId: "builder", errorCode: "worker_outcome" }),
      worker("phone", "error", { parentTurnId: "u-phone" }),
      worker("legacy", "complete"),
    ]) as unknown as Projections;
    const workers = collectWorkers({ parentId: "assistant-companion", projections });
    mockTranscriptViewport();

    renderTranscript(<ConversationPanel messages={[]} streaming={false} onSpeak={() => undefined} onStopSpeaking={() => undefined}
      transcript={{ items, viewingDeviceId: "mac" }} workers={workers} />);

    await screen.findByRole("button", { name: /Task build/ });
    // The unlinked task falls by its time, after the last row, never inside a branch.
    expect(rows()).toEqual([
      "Open Builder: Task build, No final confirmation",
      "Open Research: Task papers, Needs approval",
      "Open Worker: Task legacy, Finished, start point unknown",
    ]);
    // The linked rows follow the answer to their turn, not just any message.
    const answer = screen.getByText("First answer");
    const first = screen.getByRole("button", { name: /Task build/ });
    expect(answer.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(first.compareDocumentPosition(screen.getByText("Asked on the Mac")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await user.click(screen.getByRole("radio", { name: /Phone/ }));
    expect(screen.getByRole("button", { name: "Open Worker: Task phone, Failed" })).toBeTruthy();
  });

  it("follows a worker's live reply and keeps pending decisions reachable while it is shown", async () => {
    const user = userEvent.setup();
    const [threadId, base] = worker("papers", "running", { parentTurnId: "u1" });
    const stage = (reply: string) => {
      const projections = { [threadId]: { ...base,
        messages: [{ messageId: "result", role: "assistant", status: "streaming", text: "", parts: [], messageOrdinal: "1" }],
        streaming: [{ messageId: "result", runId: "run-papers", text: reply, parts: [] }] } } as unknown as Projections;
      const workers = collectWorkers({ parentId: "assistant-companion", projections });
      const decision = <button type="button">Allow once</button>;
      return <WorkerStage conversationId="assistant-companion" workers={workers} projections={projections} replication={undefined} approval={decision}>
        <MainThreadOnly>{decision}</MainThreadOnly>
        <ConversationPanel messages={[{ id: "u1", role: "user", text: "First question" }]} streaming={false} workers={workers}
          onSpeak={() => undefined} onStopSpeaking={() => undefined} />
      </WorkerStage>;
    };
    mockTranscriptViewport();
    const view = renderTranscript(stage("Reading the first paper"));

    await user.click(await screen.findByRole("button", { name: /Task papers, Working/ }));
    expect(await screen.findByText("Reading the first paper")).toBeTruthy();
    view.rerender(stage("Reading the second paper"));
    expect(await screen.findByText("Reading the second paper")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Allow once" })).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Back to conversation" }));
    expect(screen.getAllByRole("button", { name: "Allow once" })).toHaveLength(1);
  });

  it("marks a message to other agents where it was sent, instead of its receipt, report or a second link", async () => {
    const user = userEvent.setup();
    const sent = (ordinal: number, deliveryId: string, profileId: string) => ({ kind: "tool", partId: `call-${ordinal}`,
      messageId: "a1", ordinal, status: "final", toolCallId: `call-${ordinal}`, toolId: "message_agent", title: "message_agent",
      toolStatus: "succeeded", summary: "",
      // What the Hermes ACP hook records: identities only.
      resultText: JSON.stringify({ messageAgent: [{ profileId, deliveryId }] }) });
    const said = (ordinal: number, text: string) => ({ kind: "text", partId: `text-${ordinal}`, messageId: "a1", ordinal, status: "final", text });
    const row = (messageId: string, role: "user" | "assistant" | "system", text: string, parts: unknown[] = [said(0, text)]) => ({
      kind: "message" as const, key: `msg:${messageId}`,
      message: { messageId, nodeId: "u1", role, text, parts, status: "final" as const, createdAt: "2026-11-20T09:00:00.000Z" },
    });
    const [researchId, research] = worker("papers", "complete", { parentTurnId: "u1", profileId: "researcher" });
    const [buildId, build] = worker("build", "running", { parentTurnId: "u1", profileId: "builder" });
    const [otherId, other] = worker("delegated", "complete", { parentTurnId: "u1" });
    const projections = {
      builder: { conversation: { conversationId: "builder", title: "Builder" }, messages: [], streaming: [], runs: [], approvals: [] },
      [researchId]: { ...research, runs: [{ runId: "bot:dm-research", state: "complete" }] },
      [buildId]: { ...build, runs: [{ runId: "bot:dm-build", state: "running" }] },
      [otherId]: other,
    } as unknown as Projections;
    const transcript = { viewingDeviceId: "mac", items: [
      row("u0", "user", "Earlier question"),
      row("u1", "user", "Ask the others"),
      row("a1", "assistant", "They are on it.", [said(0, "Asking now."), sent(1, "dm-research", "researcher"),
        sent(2, "dm-build", "builder"), said(3, "They are on it.")]),
      row("task-report:papers", "system", "Task papers: finished\n\nThe whole worker finding"),
    ] as unknown as TranscriptItem<ReplicatedMessageLike>[] };
    const workers = collectWorkers({ parentId: "assistant-companion", projections });
    mockTranscriptViewport();
    const view = renderTranscript(<WorkerStage conversationId="assistant-companion" workers={workers} projections={projections}
      replication={undefined} approval={null}>
      <ConversationPanel messages={[]} streaming={false} onSpeak={() => undefined} onStopSpeaking={() => undefined}
        transcript={transcript} workers={workers} />
    </WorkerStage>);

    const marker = await screen.findByRole("group", { name: "Agent messages" });
    expect(marker.textContent).toBe("MessagedResearchFinishedandBuilderWorking");
    // Without a worker record, as inside a worker's own thread, built-in handles still read as their names.
    expect([agentName("@assistant-companion"), agentName("researcher")]).toEqual(["Avatar", "Research"]);
    const follows = (first: Node, second: Node) => Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(follows(screen.getByText("Asking now."), marker)).toBe(true);
    expect(follows(marker, screen.getByText("They are on it."))).toBe(true);
    expect(view.container.textContent).not.toMatch(/dm-research|messageAgent|message_agent|whole worker finding|tool call/);
    // Marked workers are not linked again; one started another way still is.
    expect(rows()).toEqual([
      "Open Research: Task papers, Finished",
      "Open Builder: Task build, Working",
      "Open Worker: Task delegated, Finished",
    ]);

    await user.click(screen.getByRole("button", { name: "Open Research: Task papers, Finished" }));
    expect(await screen.findByRole("region", { name: "Research thread: Task papers" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Back to conversation" }));
    expect(screen.getByRole("group", { name: "Agent messages" })).toBeTruthy();
  });

  it("shows only the workers of the open thread", () => {
    const [nestedId, nested] = worker("papers", "running", { parentTurnId: "u1" });
    const projections = Object.fromEntries([worker("papers", "running", { parentTurnId: "u1" }),
      [`${nestedId}:task:relay`, { ...nested, conversation: { ...nested.conversation, conversationId: `${nestedId}:task:relay`,
        task: { taskId: "relay", parentThreadId: nestedId, parentTurnId: null, startedByDeviceId: "mac" } } }]]) as unknown as Projections;
    expect(collectWorkers({ parentId: "assistant-coder", projections })).toEqual([]);
    expect(collectWorkers({ parentId: "assistant-companion", projections }).map(link => link.threadId)).toEqual([nestedId]);
    expect(collectWorkers({ parentId: nestedId, projections }).map(link => link.threadId)).toEqual([`${nestedId}:task:relay`]);
  });

  it("opens a worker that another worker asked, and goes back the way it came", async () => {
    const user = userEvent.setup();
    const researchId = "assistant-companion:task:papers";
    const relayId = `${researchId}:task:relay`;
    // A worker's call as Hermes saved it: its raw receipt, or its refusal.
    const asked = (ordinal: number, target: string, result: object) => ({ kind: "tool", partId: `call-${ordinal}`, messageId: "result",
      ordinal, status: "final", toolCallId: `call-${ordinal}`, toolId: "message_agent", title: "message_agent", toolStatus: "succeeded",
      summary: "", inputText: JSON.stringify({ target }), resultText: JSON.stringify(result) });
    const thread = (threadId: string, parentThreadId: string, taskId: string, profileId: string, deliveryId: string, parts: unknown[]) => ({
      conversation: { conversationId: threadId, title: `Task ${taskId}`, latestRunState: "complete", createdAt: "2026-11-20T10:00:00.000Z",
        task: { taskId, parentThreadId, parentTurnId: "u1", profileId, startedByDeviceId: "mac" } },
      messages: [{ messageId: "result", role: "assistant", status: "final", text: `${taskId} done`, parts, messageOrdinal: "1" }],
      streaming: [], runs: [{ runId: `bot:${deliveryId}`, state: "complete", errorCode: null }], approvals: [] });
    const projections = {
      [researchId]: thread(researchId, "assistant-companion", "papers", "researcher", "dm-research", [
        asked(0, "@researcher", { error: "You can't message yourself. Pick a teammate from the roster.", reason: "unknown" }),
        asked(1, "@hermes", { status: "queued", delivery_id: "dm-relay", to: "@hermes", avatar_profile_id: "default" }),
      ]),
      [relayId]: thread(relayId, researchId, "relay", "default", "dm-relay", []),
    } as unknown as Projections;
    const workers = collectWorkers({ parentId: "assistant-companion", projections });
    mockTranscriptViewport();
    renderTranscript(<WorkerStage conversationId="assistant-companion" workers={workers} projections={projections} replication={undefined} approval={null}>
      <ConversationPanel messages={[{ id: "u1", role: "user", text: "Research this" }]} streaming={false} workers={workers}
        onSpeak={() => undefined} onStopSpeaking={() => undefined} />
    </WorkerStage>);

    await user.click(await screen.findByRole("button", { name: "Open Research: Task papers, Finished" }));
    const research = await screen.findByRole("region", { name: "Research thread: Task papers" });
    const marker = within(research).getByRole("group", { name: "Agent messages" });
    expect(marker.textContent).toBe("MessagedResearchNot deliveredandExecutionFinished");
    await user.click(within(marker).getByRole("button", { name: "Open Execution: Task relay, Finished" }));
    expect(await screen.findByRole("region", { name: "Execution thread: Task relay" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Back to Research" }));
    expect(await screen.findByRole("region", { name: "Research thread: Task papers" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Back to conversation" }));
    expect(screen.queryByRole("region", { name: /thread:/ })).toBeNull();
  });
});
