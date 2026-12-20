import { StatusPill } from "../atoms/StatusPill.js";
import { ValuePill } from "../atoms/ValuePill.js";
import ApprovalCard, { ApprovalSummaryList } from "../primitives/ApprovalCard.js";
import {
  formatApprovalPromptAnswers,
  formatApprovalPromptDecision,
  type ApprovalPromptData,
} from "./parseApprovalPrompt.js";

/** Compact in-history summary card for an `assistant-approval` fenced block (never raw JSON). */
export function BeautifulApprovalSummary({ data }: { data: ApprovalPromptData }) {
  const badge = data.badge ?? (data.questions?.length ? "Input requested" : "Confirmation");
  return (
    <section
      aria-label={data.title}
      className="w-full overflow-hidden rounded-card bg-surface shadow-card"
    >
      <div className="primitive-card-bar flex flex-wrap items-start justify-between gap-2.5 border-b border-line">
        <div className="min-w-0 flex-1">
          <h3 className="text-[13.5px] font-medium leading-snug text-ink">{data.title}</h3>
          {data.detail ? (
            <p className="mt-0.5 text-[12px] leading-snug text-ink-2">{data.detail}</p>
          ) : null}
        </div>
        <StatusPill tone={data.questions?.length ? "accent" : "orange"} className="shrink-0 text-[11.5px]">
          {badge}
        </StatusPill>
      </div>

      <div className="primitive-card-pad flex flex-col gap-2.5">
        {data.summary && data.summary.length > 0 ? <ApprovalSummaryList summary={data.summary} /> : null}
        {data.questions && data.questions.length > 0 ? (
          <ol className="flex flex-col gap-2">
            {data.questions.map((question, index) => (
              <li key={`${question.q}-${index}`} className="flex flex-col gap-1">
                <p className="text-[12.5px] font-medium text-ink">
                  {data.questions!.length > 1 ? `${index + 1}. ` : ""}
                  {question.q}
                </p>
                <div className="flex flex-wrap gap-1">
                  {question.options.map((option) => (
                    <ValuePill key={option} tone="neutral">
                      {option}
                    </ValuePill>
                  ))}
                </div>
              </li>
            ))}
          </ol>
        ) : !data.summary?.length ? (
          <p className="text-[12px] text-ink-3">
            {data.approveLabel ?? "Approve & continue"} / {data.denyLabel ?? "Cancel"}
          </p>
        ) : null}
      </div>
    </section>
  );
}

/** Interactive composer-docked approval or multi-choice card driven by the latest assistant message. */
export function DockedApprovalPrompt({
  prompt,
  onRespond,
  onDismiss,
  touchFriendly = false,
}: {
  prompt: ApprovalPromptData;
  onRespond: (responseText: string) => void | Promise<void>;
  onDismiss: () => void;
  touchFriendly?: boolean;
}) {
  if (prompt.questions && prompt.questions.length > 0) {
    return (
      <div className="mx-auto mb-2 w-full max-w-[720px]">
        <ApprovalCard
          fullWidth
          resettable={false}
          touchFriendly={touchFriendly}
          header={{
            title: prompt.title,
            detail: prompt.detail,
            badge: prompt.badge ?? "Input needed",
            summary: prompt.summary,
          }}
          questions={prompt.questions}
          labels={{
            send: prompt.approveLabel ?? "Send",
            skip: prompt.denyLabel ?? "Skip",
          }}
          onSubmitted={(answers, custom) => {
            void onRespond(formatApprovalPromptAnswers(prompt, answers, custom));
          }}
          onDismiss={onDismiss}
        />
      </div>
    );
  }

  return (
    <div className="mx-auto mb-2 w-full max-w-[720px]">
      <ApprovalCard
        liveApproval={{
          title: prompt.title,
          detail: prompt.detail ?? "",
          badge: prompt.badge ?? "Approval required",
          summary: prompt.summary,
          approveLabel: prompt.approveLabel ?? "Approve & continue",
          denyLabel: prompt.denyLabel ?? "Cancel",
          onAllow: () => {
            void onRespond(formatApprovalPromptDecision(prompt, "approve"));
          },
          onDeny: () => {
            void onRespond(formatApprovalPromptDecision(prompt, "deny"));
          },
          onDismiss,
          touchFriendly,
        }}
      />
    </div>
  );
}
