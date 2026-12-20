import * as React from "react";
import { Bot, CalendarClock, MessageCircle, MonitorSmartphone, MoreHorizontal, MoveRight, Pencil, Settings, Trash2 } from "lucide-react";
import { hermesJobHasNonPromptSource, type HarnessDescriptor, type HermesJob, type JobMigration } from "@assistant/core/harness-fleet";
import { ActionPopover, Badge, Button } from "./components.js";
import { cn } from "./lib/utils.js";

export type AssistantPrimaryView = "chat" | "tasks" | "devices" | "settings";

const destinations = [
  { id: "chat", label: "Chat", icon: MessageCircle },
  { id: "tasks", label: "Tasks", icon: CalendarClock },
  { id: "devices", label: "Devices", icon: MonitorSmartphone },
  { id: "settings", label: "Settings", icon: Settings },
] as const;

export function AssistantPrimaryNavigation({
  value,
  onValueChange,
  compact = false,
  showChat = true,
  className,
}: {
  value: AssistantPrimaryView;
  onValueChange(value: AssistantPrimaryView): void;
  compact?: boolean;
  showChat?: boolean;
  className?: string;
}) {
  return (
    <nav className={cn(`grid ${showChat ? "grid-cols-4" : "grid-cols-3"} gap-1`, className)} aria-label="Avatar sections">
      {destinations.filter(({ id }) => showChat || id !== "chat").map(({ id, label, icon: Icon }) => (
        <Button
          key={id}
          type="button"
          variant={value === id ? "secondary" : "ghost"}
          size={compact ? "icon" : "sm"}
          className={cn(!compact && "min-w-0 flex-col gap-1 px-1 text-[11px]")}
          aria-label={label}
          aria-current={value === id ? "page" : undefined}
          title={compact ? label : undefined}
          onClick={() => onValueChange(id)}
        >
          <Icon className="size-4" aria-hidden="true" />
          {!compact ? <span>{label}</span> : null}
        </Button>
      ))}
    </nav>
  );
}

export function HermesHarnessPicker({
  harnesses,
  selectedHarnessId,
  onSelect,
}: {
  harnesses: HarnessDescriptor[];
  selectedHarnessId?: string;
  onSelect(harnessId: string): void;
}) {
  if (!harnesses.length) {
    return <p className="rounded-2xl bg-secondary/55 p-4 text-sm text-muted-foreground">No Hermes harness is available.</p>;
  }
  const selected = harnesses.find((harness) => harness.harnessId === selectedHarnessId);
  const profileLabels: Record<string, string> = {
    default: "General",
    "assistant-coder": "Coding",
    "assistant-researcher": "Research",
    "assistant-companion": "Avatar",
  };
  return (
    <div className="grid min-w-0 gap-2" aria-label="Hermes harness">
      <div className="flex min-w-0 flex-wrap gap-2">
      {harnesses.map((harness) => (
        <Button
          key={harness.harnessId}
          type="button"
          variant={selectedHarnessId === harness.harnessId ? "secondary" : "outline"}
          size="sm"
          className="h-auto max-w-full min-w-0 whitespace-normal py-2 text-left"
          aria-pressed={selectedHarnessId === harness.harnessId}
          onClick={() => onSelect(harness.harnessId)}
        >
          <Bot className="size-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 [overflow-wrap:anywhere]">{profileLabels[harness.profileId] ?? harness.displayName}</span>
          <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", harness.status === "ready" ? "bg-emerald-500" : "bg-secondary-foreground/50")} />
        </Button>
      ))}
      </div>
      {selected ? <p className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">{selected.displayName} · {selected.status}</p> : null}
    </div>
  );
}

export function HermesTaskList({
  jobs,
  busy = false,
  onRun,
  onPause,
  onResume,
  onEdit,
  onDelete,
  moveTargets = [],
  migrations = [],
  onMove,
}: {
  jobs: HermesJob[];
  busy?: boolean;
  onRun(job: HermesJob): void;
  onPause(job: HermesJob): void;
  onResume(job: HermesJob): void;
  onEdit?(job: HermesJob): void;
  onDelete?(job: HermesJob): void;
  moveTargets?: HarnessDescriptor[];
  migrations?: JobMigration[];
  onMove?(job: HermesJob, target: HarnessDescriptor): void;
}) {
  if (!jobs.length) {
    return (
      <div className="rounded-[var(--radius-panel)] border border-border/70 bg-card p-6 text-center shadow-[var(--shadow-soft)]">
        <CalendarClock className="mx-auto size-6 text-muted-foreground" aria-hidden="true" />
        <p className="mt-2 text-sm font-medium">No scheduled tasks</p>
        <p className="mt-1 text-sm text-muted-foreground">Create a task on this Hermes harness to run it on the host.</p>
      </div>
    );
  }
  return (
    <div className="grid gap-3">
      {jobs.map((job) => (
        <article key={job.jobId} className="rounded-[var(--radius-panel)] border border-border/70 bg-card p-4 shadow-[var(--shadow-soft)]">
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <h3 className="truncate font-medium">{job.name}</h3>
                <Badge>{migrations.some((migration) => migration.sourceJobId === job.jobId && !["committed", "rolled_back"].includes(migration.state))
                  ? "Moving"
                  : job.enabled ? "On" : "Paused"}</Badge>
              </div>
              <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">
                {job.prompt || (job.noAgent && job.script ? `Script · ${job.script}` : job.skills?.length ? `Skills · ${job.skills.join(", ")}` : job.script ? `Agent script · ${job.script}` : "No instructions")}
              </p>
              <p className="mt-2 text-xs text-muted-foreground">{job.schedule.expression}</p>
            </div>
            <div className="flex gap-1">
              <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => onRun(job)}>Run</Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => job.enabled ? onPause(job) : onResume(job)}
              >
                {job.enabled ? "Pause" : "Resume"}
              </Button>
              {onEdit || onDelete || (onMove && moveTargets.some((target) => target.harnessId !== job.harnessId)) ? (
                <ActionPopover label={`More actions for ${job.name}`} trigger={<MoreHorizontal className="size-4" aria-hidden="true" />}>
                  <div className="grid gap-1">
                    {onEdit ? (
                      <Button type="button" size="sm" variant="ghost" className="w-full justify-start" disabled={busy} onClick={() => onEdit(job)}>
                        <Pencil className="size-4" aria-hidden="true" />
                        Edit
                      </Button>
                    ) : null}
                    {onDelete ? (
                      <Button type="button" size="sm" variant="ghost" className="w-full justify-start text-destructive" disabled={busy} onClick={() => onDelete(job)}>
                        <Trash2 className="size-4" aria-hidden="true" />
                        Delete
                      </Button>
                    ) : null}
                    {onMove && moveTargets.some((target) => target.harnessId !== job.harnessId) ? (
                      <p className="px-2 pb-1 pt-2 text-xs font-medium text-muted-foreground">
                        {hermesJobHasNonPromptSource(job) ? "Skill and script tasks stay on this host." : "Move to"}
                      </p>
                    ) : null}
                    {onMove && !hermesJobHasNonPromptSource(job) ? moveTargets.filter((target) => target.harnessId !== job.harnessId).map((target) => (
                      <Button
                        key={target.harnessId}
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="w-full justify-start"
                        disabled={busy || target.status !== "ready"}
                        onClick={() => onMove(job, target)}
                      >
                        <MoveRight className="size-4" aria-hidden="true" />
                        {target.displayName}
                      </Button>
                    )) : null}
                  </div>
                </ActionPopover>
              ) : null}
            </div>
          </div>
        </article>
      ))}
    </div>
  );
}
