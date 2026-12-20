import { z } from "zod";
import { createHarnessId, deviceIdSchema, harnessIdSchema, profileIdSchema } from "./identities.js";

/** Credentials remain in Hermes on the owning host. This is a nonsecret reference. */
export const hermesModelReferenceSchema = z.object({
  version: z.literal(1),
  provider: z.string().min(1).max(80),
  model: z.string().min(1).max(160),
  connectionId: z.string().min(1).max(80),
}).strict();
export type HermesModelReference = z.infer<typeof hermesModelReferenceSchema>;
export type AssistantModelPurpose = "conversation" | "planning" | "workers" | "vision" | "coding" | "research";

/** Nonsecret execution target pairing a durable device ID with a Hermes model reference. */
export const roleExecutionTargetSchema = z.object({
  deviceId: deviceIdSchema,
  model: hermesModelReferenceSchema,
}).strict();
export type RoleExecutionTarget = z.infer<typeof roleExecutionTargetSchema>;

/** Explicit per-profile primary and optional user-configured backup execution route. */
export const profileRoleRouteSchema = z.object({
  primary: roleExecutionTargetSchema,
  backup: roleExecutionTargetSchema.optional(),
  /**
   * Explicit opt-in that lets a controller's tool-less on-device model be this
   * profile's primary. Only lightweight, tool-free conversation profiles may
   * set it; without it a tool-less target can only be an offline backup.
   */
  toollessPrimary: z.literal("lightweight_conversation").optional(),
}).strict();
export type ProfileRoleRoute = z.infer<typeof profileRoleRouteSchema>;

/** Nonsecret per-profile routing configuration persisted on the host. */
export const roleRoutingConfigurationSchema = z.object({
  version: z.literal(1),
  profiles: z.record(profileIdSchema, profileRoleRouteSchema),
}).strict();
export type RoleRoutingConfiguration = z.infer<typeof roleRoutingConfigurationSchema>;

export interface AssistantTeamConfiguration {
  version: 2;
  feature: "hermes_bot_team_v1";
  enabled: boolean;
  assignments: Record<"conversation" | "planning" | "workers" | "vision", HermesModelReference>
    & Partial<Record<"coding" | "research", HermesModelReference>>;
  /** Auxiliary models follow the owning profile unless explicitly overridden. */
  modelInheritance?: Partial<Record<"planning" | "vision", boolean>>;
  goalMaxTurns: number;
  /** Native, ordered inference fallback is opt-in. Empty by default. */
  fallbacks: Partial<Record<AssistantModelPurpose, HermesModelReference[]>>;
  automaticRemoteFallback: false;
}

/** Role targets remain stable when a model or Hermes release changes. */
export const assistantRoleBindingSchema = z.object({
  role: z.enum(["companion", "worker", "coordinator", "coder", "researcher"]),
  owningDeviceId: deviceIdSchema,
  harnessId: harnessIdSchema,
  profileId: profileIdSchema,
  model: z.string().min(1).max(160),
  provider: z.string().min(1).max(80),
  modelReference: hermesModelReferenceSchema.optional(),
}).strict();
export type AssistantRoleBinding = z.infer<typeof assistantRoleBindingSchema>;

export interface AssistantRoleBindings {
  version: 1 | 2;
  enabled: boolean;
  handoff: "local_profile_message_v1";
  automaticRemoteFallback: false;
  companion: AssistantRoleBinding;
  worker: AssistantRoleBinding;
  specialists?: { coder: AssistantRoleBinding; researcher: AssistantRoleBinding };
}

export function managedAssistantRoleBindings(deviceId: string, companionEnabled: boolean, configuration: AssistantTeamConfiguration): AssistantRoleBindings {
  const binding = (role: AssistantRoleBinding["role"], profileId: string, ref: HermesModelReference) => assistantRoleBindingSchema.parse({
    role, profileId, model: ref.model, provider: ref.provider, modelReference: ref,
    owningDeviceId: deviceId, harnessId: createHarnessId(deviceId, profileId),
  });
  return { version: 2, enabled: companionEnabled, handoff: "local_profile_message_v1", automaticRemoteFallback: false,
    companion: binding("companion", "assistant-companion", configuration.assignments.conversation),
    worker: binding("worker", "default", configuration.assignments.workers) };
}

export function localAssistantRoleBindings(deviceId: string, configuration: {
  enabled: boolean; companionModel: string; workerModel: string;
}): AssistantRoleBindings {
  const binding = (role: AssistantRoleBinding["role"], profileId: string, model: string) => assistantRoleBindingSchema.parse({
    role, profileId, model, provider: "ollama", owningDeviceId: deviceId, harnessId: createHarnessId(deviceId, profileId),
  });
  return { version: 1, enabled: configuration.enabled, handoff: "local_profile_message_v1", automaticRemoteFallback: false,
    companion: binding("companion", "assistant-companion", configuration.companionModel),
    worker: binding("worker", "default", configuration.workerModel) };
}
