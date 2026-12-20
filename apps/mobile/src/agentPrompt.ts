import { selectHostFromProfilePriority } from "@assistant/core/conversation";
import {
  agentExecutorDeviceId,
  type HistoryReplication,
  type ModelConfig,
  type ProfileTemplate,
} from "@assistant/core/conversation";

/** What a phone or web client needs to send one prompt to a conversation. */
export interface AgentPromptInput {
  /** The conversation: an agent's main thread is `thread:<agentId>`, so this is the agent id. */
  conversationId: string;
  text: string;
  parents: string[];
  nodeId: string;
  runId: string;
  authorDeviceId: string;
  /** The enrolled host, used when neither the agent nor its model config picks another computer. */
  enrolledHostDeviceId: string;
  enrolledHostEpoch: string;
  /** The agent this conversation is, when it is one. */
  agent?: ProfileTemplate;
  /** The agent's shared model config, when replicated to this device. */
  modelConfig?: ModelConfig;
  /** Currently connected peer device IDs on OpenRTC. */
  connectedDeviceIds?: ReadonlySet<string>;
  nowMs: number;
}

/**
 * The replicated turn for one prompt. It names the agent's preferred computer
 * or, when unassigned, the first reachable computer from the
 * agent's shared model config, falling back to the enrolled host.
 */
export function agentPromptSubmission(input: AgentPromptInput): Parameters<HistoryReplication["submitTurn"]>[0] {
  const { hostDeviceId } = selectHostFromProfilePriority({
    candidates: Array.from(input.connectedDeviceIds ?? [], deviceId => ({ deviceId })),
    currentHostDeviceId: input.enrolledHostDeviceId,
    agent: input.agent,
    modelConfig: input.modelConfig,
  });
  // Offline turns retain their intended executor until replication resumes.
  const executorDeviceId = hostDeviceId ?? (input.agent
    ? agentExecutorDeviceId(input.agent, input.enrolledHostDeviceId)
    : input.enrolledHostDeviceId);
  return {
    executorDeviceId,
    turn: {
      kind: "turn", conversationId: input.conversationId, nodeId: input.nodeId, parents: input.parents,
      authorDeviceId: input.authorDeviceId, role: "user",
      authoredHlc: { wallMs: input.nowMs, counter: 0, deviceId: input.authorDeviceId },
      runId: input.runId,
      // Only fence with the enrolled host's epoch when that host is the executor;
      // turns routed to another enrolled desktop carry null so it admits them cleanly.
      expectedExecutorEpoch: executorDeviceId === input.enrolledHostDeviceId ? input.enrolledHostEpoch : null,
      text: input.text, admission: "sequenced",
    },
  };
}
