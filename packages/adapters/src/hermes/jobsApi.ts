import type { HermesJob } from "@assistant/core/harness-fleet";
import { hermesJobSchema } from "@assistant/core/harness-fleet";
import {
  HermesRevisionConflictError,
  type HermesJobDraft,
} from "./managementAdapter.js";

export interface HermesJobsApiOptions {
  baseUrl: string;
  token: string;
  harnessIdForProfile: (profileId: string) => string;
  /**
   * `api-server` is Hermes' documented Jobs API. `dashboard` is the
   * authenticated profile-multiplexing compatibility surface used by the
   * current desktop host until each profile has its own API-server process.
   */
  surface?: "api-server" | "dashboard";
  fetch?: typeof globalThis.fetch;
}

export class HermesJobsApiAdapter {
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly baseUrl: URL;

  constructor(private readonly options: HermesJobsApiOptions) {
    this.baseUrl = new URL(options.baseUrl);
    if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(this.baseUrl.hostname)) {
      throw new Error("Hermes Jobs API must use a loopback endpoint; remote carriage belongs to OpenRTC.");
    }
    if (!options.token.trim()) throw new Error("Hermes Jobs API token is required.");
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  async list(profileId: string): Promise<HermesJob[]> {
    const value = await this.request<unknown>("GET", this.collectionPath(), profileId);
    const raw = this.options.surface === "api-server"
      ? this.requireJobsEnvelope(value)
      : this.requireJobList(value);
    return raw.map((job) => this.normalize(profileId, job));
  }

  async get(profileId: string, jobId: string): Promise<HermesJob> {
    const value = await this.request("GET", this.jobPath(jobId), profileId);
    return this.normalize(profileId, this.unwrapJob(value));
  }

  async create(profileId: string, draft: HermesJobDraft): Promise<HermesJob> {
    const value = await this.request("POST", this.collectionPath(), profileId, {
      prompt: draft.prompt,
      schedule: draft.schedule,
      name: draft.name,
      // Hermes owns execution and its durable Bot Chat mailbox. Assistant's
      // native conversation adapter projects the resulting companion reply.
      deliver: "bot-chat:assistant-companion",
      // Hermes' dashboard supports atomic paused creation. Creating an
      // active job and pausing it in a second request could let it fire first.
      ...(this.options.surface === "dashboard" && draft.enabled === false ? { paused: true } : {}),
    }, draft.idempotencyKey);
    const created = this.normalize(profileId, this.unwrapJob(value));
    if (draft.enabled === false && this.options.surface !== "dashboard") {
      await this.request("POST", `${this.jobPath(created.jobId)}/pause`, profileId);
    }
    return this.get(profileId, created.jobId);
  }

  async update(profileId: string, jobId: string, expectedRevision: number, patch: Partial<HermesJobDraft>): Promise<HermesJob> {
    await this.assertRevision(profileId, jobId, expectedRevision);
    const updates: Record<string, unknown> = {};
    if (patch.name !== undefined) updates.name = patch.name;
    if (patch.prompt !== undefined) updates.prompt = patch.prompt;
    if (patch.schedule !== undefined) updates.schedule = patch.schedule;
    await this.request(
      this.options.surface === "api-server" ? "PATCH" : "PUT",
      this.jobPath(jobId),
      profileId,
      this.options.surface === "api-server" ? updates : { updates },
    );
    if (patch.enabled !== undefined) {
      await this.request("POST", `${this.jobPath(jobId)}/${patch.enabled ? "resume" : "pause"}`, profileId);
    }
    return this.get(profileId, jobId);
  }

  async delete(profileId: string, jobId: string, expectedRevision: number): Promise<void> {
    await this.assertRevision(profileId, jobId, expectedRevision);
    await this.request("DELETE", this.jobPath(jobId), profileId);
  }

  async pause(profileId: string, jobId: string, expectedRevision: number): Promise<HermesJob> {
    return this.mutateAndRead(profileId, jobId, expectedRevision, "pause");
  }

  async resume(profileId: string, jobId: string, expectedRevision: number): Promise<HermesJob> {
    return this.mutateAndRead(profileId, jobId, expectedRevision, "resume");
  }

  async run(profileId: string, jobId: string, expectedRevision: number): Promise<HermesJob> {
    return this.mutateAndRead(profileId, jobId, expectedRevision, this.options.surface === "api-server" ? "run" : "trigger");
  }

  private async mutateAndRead(profileId: string, jobId: string, expectedRevision: number, action: string): Promise<HermesJob> {
    await this.assertRevision(profileId, jobId, expectedRevision);
    await this.request("POST", `${this.jobPath(jobId)}/${action}`, profileId);
    return this.get(profileId, jobId);
  }

  private async assertRevision(profileId: string, jobId: string, expectedRevision: number): Promise<void> {
    const canonical = await this.get(profileId, jobId);
    if (canonical.revision !== expectedRevision) throw new HermesRevisionConflictError(expectedRevision, canonical.revision);
  }

  private normalize(profileId: string, value: unknown): HermesJob {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Hermes Jobs API returned an invalid job.");
    const raw = value as Record<string, unknown>;
    const jobId = requiredString(raw.id, "job id");
    const now = new Date().toISOString();
    const schedule = normalizeSchedule(raw);
    const skills = normalizeSkills(raw.skills, raw.skill);
    const script = optionalString(raw.script);
    const digest = JSON.stringify({
      name: raw.name, prompt: raw.prompt, skills, script, no_agent: raw.no_agent,
      schedule: raw.schedule, enabled: raw.enabled,
      next_run_at: raw.next_run_at, last_run_at: raw.last_run_at, updated_at: raw.updated_at,
    });
    // Hermes does not expose a revision. Use a deterministic canonical-state
    // token so optimistic concurrency remains valid across Assistant restarts.
    const revision = stableRevision(digest);
    return hermesJobSchema.parse({
      jobId,
      harnessId: this.options.harnessIdForProfile(profileId),
      name: optionalString(raw.name) ?? jobId,
      prompt: typeof raw.prompt === "string" ? raw.prompt.trim() : "",
      skills,
      script,
      noAgent: raw.no_agent === true,
      schedule,
      enabled: raw.enabled !== false,
      revision,
      createdAt: normalizeDate(raw.created_at, now),
      updatedAt: normalizeDate(raw.updated_at, normalizeDate(raw.created_at, now)),
      nextRunAt: optionalDate(raw.next_run_at),
      lastRunAt: optionalDate(raw.last_run_at),
    });
  }

  private collectionPath(): string {
    return this.options.surface === "api-server" ? "/api/jobs" : "/api/cron/jobs";
  }

  private jobPath(jobId: string): string {
    return `${this.collectionPath()}/${encodeURIComponent(jobId)}`;
  }

  private requireJobList(value: unknown): unknown[] {
    if (!Array.isArray(value)) throw new Error("Hermes Jobs API returned an invalid job list.");
    return value;
  }

  private requireJobsEnvelope(value: unknown): unknown[] {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Hermes Jobs API returned an invalid jobs envelope.");
    }
    return this.requireJobList((value as Record<string, unknown>).jobs);
  }

  private unwrapJob(value: unknown): unknown {
    if (this.options.surface !== "api-server") return value;
    if (!value || typeof value !== "object" || Array.isArray(value) || !("job" in value)) {
      throw new Error("Hermes Jobs API returned an invalid job envelope.");
    }
    return (value as Record<string, unknown>).job;
  }

  private async request<T = unknown>(method: string, path: string, profileId: string, body?: unknown, idempotencyKey?: string): Promise<T> {
    const url = new URL(path, this.baseUrl);
    if (this.options.surface !== "api-server") url.searchParams.set("profile", profileId);
    const response = await this.fetchImpl(url, {
      method,
      headers: {
        authorization: `Bearer ${this.options.token}`,
        ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`Hermes Jobs API ${method} ${path} failed (${response.status}): ${detail.slice(0, 512)}`);
    }
    if (response.status === 204) return undefined as T;
    return await response.json() as T;
  }
}

function stableRevision(value: string): number {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(value)) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return Number(hash % BigInt(Number.MAX_SAFE_INTEGER));
}

function requiredString(value: unknown, label: string): string {
  const result = optionalString(value);
  if (!result) throw new Error(`Hermes Jobs API response is missing ${label}.`);
  return result;
}
function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
function normalizeSkills(values: unknown, fallback: unknown): string[] | undefined {
  const source = Array.isArray(values) ? values : optionalString(fallback) ? [fallback] : [];
  const skills = source.filter((value): value is string => typeof value === "string")
    .map((value) => value.trim()).filter(Boolean).slice(0, 32);
  return skills.length ? skills : undefined;
}
function optionalDate(value: unknown): string | undefined {
  const text = optionalString(value);
  if (!text) return undefined;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}
function normalizeDate(value: unknown, fallback: string): string { return optionalDate(value) ?? fallback; }
function classifySchedule(schedule: string): "cron" | "interval" | "once" {
  if (/^(every\s+|\d+\s*(s|m|h|d)$)/i.test(schedule)) return "interval";
  if (/^at\s+/i.test(schedule) || !schedule.includes(" ")) return "once";
  return "cron";
}

function normalizeSchedule(raw: Record<string, unknown>): { kind: "cron" | "interval" | "once"; expression: string; timezone?: string } {
  const source = raw.schedule;
  if (typeof source === "string") {
    const expression = requiredString(source, "job schedule");
    return { kind: classifySchedule(expression), expression, timezone: optionalString(raw.timezone) };
  }
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    throw new Error("Hermes Jobs API response is missing job schedule.");
  }
  const schedule = source as Record<string, unknown>;
  const kind = schedule.kind;
  if (kind !== "cron" && kind !== "interval" && kind !== "once") {
    throw new Error("Hermes Jobs API returned an unsupported job schedule.");
  }
  const expression = optionalString(raw.schedule_display)
    ?? optionalString(schedule.display)
    ?? optionalString(schedule.expr)
    ?? optionalString(schedule.run_at)
    ?? (typeof schedule.minutes === "number" && schedule.minutes > 0 ? `every ${schedule.minutes}m` : undefined);
  if (!expression) throw new Error("Hermes Jobs API response is missing job schedule.");
  return { kind, expression, timezone: optionalString(raw.timezone) ?? optionalString(schedule.timezone) };
}
