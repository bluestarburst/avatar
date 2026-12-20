import type { ApprovalChoice } from "@assistant/core/conversation";
import ApprovalCard from "@assistant/beautiful-ui/primitives/ApprovalCard";
import type { ApprovalSummaryRow } from "@assistant/beautiful-ui/site/parseApprovalPrompt";
import { useRef, useState } from "react";

export interface PendingApproval {
  id: string;
  title: string;
  detail: string;
  command?: string | null;
  badge?: string;
  summary?: ApprovalSummaryRow[];
  /** The session and permanent choices Hermes offered for this request. */
  allowSession?: boolean;
  allowAlways?: boolean;
  /** The option a harness request offers for one use. */
  optionId?: string;
  kind?: "harness" | "fabric" | "workspace" | "self-config";
  approvalSubjectDigest?: string;
  decisionRecorded?: boolean;
  savedChoice?: ApprovalChoice;
}

type DecisionHandler = (id: string, choice: ApprovalChoice) => void | Promise<void>;

function ApprovalItem({ approval, onDecision, onApprovalSettings }: { approval: PendingApproval; onDecision: DecisionHandler; onApprovalSettings?(): void }) {
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function submit(choice: ApprovalChoice, retry = false) {
    if (inFlight.current || (approval.decisionRecorded && (!retry || approval.savedChoice !== choice))) return;
    inFlight.current = true;
    setPending(true);
    setError("");
    try {
      await onDecision(approval.id, choice);
    } catch {
      setError("The permission decision has not been confirmed.");
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }
  return (
    <div className="mx-auto max-w-[720px]">
      <ApprovalCard liveApproval={{ title: approval.title, detail: approval.detail, command: approval.command,
        badge: approval.badge, summary: approval.summary,
        onAllowSession: approval.allowSession ? () => void submit("allow_session") : undefined,
        onAllowAlways: approval.allowAlways ? () => void submit("allow_always") : undefined,
        onApprovalSettings: approval.kind === "workspace" ? onApprovalSettings : undefined,
        busy: pending || approval.decisionRecorded,
        onAllow: () => void submit("allow_once"), onDeny: () => void submit("deny_once"),
        onRetry: approval.decisionRecorded && approval.savedChoice !== undefined
          ? () => void submit(approval.savedChoice!, true) : undefined, retrying: pending }} />
      {approval.decisionRecorded && !error
        ? <p role="status" className="mt-2 text-sm text-muted-foreground">Decision saved. Waiting for confirmation.</p> : null}
      {error ? <p role="alert" className="mt-2 text-sm text-destructive-foreground">{error}</p> : null}
    </div>
  );
}

export function ApprovalCenter({ approvals, onDecision, onApprovalSettings }: { approvals: PendingApproval[]; onDecision: DecisionHandler; onApprovalSettings?(): void }) {
  if (approvals.length === 0) return null;
  return (
    <section className="mb-2 space-y-2" aria-label="Approval center">
      {approvals.map((approval) => <ApprovalItem key={approval.id} approval={approval} onDecision={onDecision} onApprovalSettings={onApprovalSettings} />)}
    </section>
  );
}
