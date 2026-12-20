import { z } from "zod";

const stableId = (label: string) => z.string()
  .trim()
  .min(1, `${label} is required.`)
  .max(128, `${label} is too long.`)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, `${label} contains unsupported characters.`);

export const harnessIdSchema = stableId("Harness id");
export const profileIdSchema = stableId("Profile id");
export const deviceIdSchema = stableId("Device id");
export const authorityEpochSchema = stableId("Authority epoch");
export const commandIdSchema = stableId("Command id");
export const messageIdSchema = stableId("Message id");
export const eventIdSchema = stableId("Event id");
export const jobIdSchema = stableId("Job id");
export const runIdSchema = stableId("Run id");
export const migrationIdSchema = stableId("Migration id");
export const cursorSchema = z.string().trim().min(1).max(256);
export const revisionSchema = z.number().int().nonnegative();

export type HarnessId = z.infer<typeof harnessIdSchema>;
export type ProfileId = z.infer<typeof profileIdSchema>;
export type AuthorityEpoch = z.infer<typeof authorityEpochSchema>;

export function createHarnessId(deviceId: string, profileId: string): HarnessId {
  return harnessIdSchema.parse(`hermes:${deviceIdSchema.parse(deviceId)}:${profileIdSchema.parse(profileId)}`);
}
