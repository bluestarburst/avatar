import type { ProfileBackgroundPurpose, ProfileTemplatePutEvent, ProfileTemplateRemovedEvent } from "@assistant/core/conversation";

/** What native setup needs to reconcile one background profile's Hermes cron job here. */
export interface BackgroundProfileJob {
  profileId: ProfileBackgroundPurpose;
  /** Run here: enabled, owned by this desktop, and its Hermes profile exists. Otherwise the job is paused. */
  active: boolean;
  idleSeconds: number;
  intervalMinutes: number;
}

/**
 * Every background profile with a Hermes profile on this desktop. A profile
 * owned elsewhere or switched off is still listed (inactive) so its
 * local job is paused rather than left running beside the new owner's.
 * `withoutLocalModel` names profiles that could only run on a paid online
 * service here; they pause too.
 */
export function backgroundProfileJobs(
  templates: readonly (ProfileTemplatePutEvent | ProfileTemplateRemovedEvent)[],
  localDeviceId: string,
  localProfileIds: readonly string[],
  withoutLocalModel: ReadonlySet<string> = new Set(),
): BackgroundProfileJob[] {
  const local = new Set(localProfileIds);
  const jobs: BackgroundProfileJob[] = [];
  for (const row of templates) {
    if (row.kind !== "profile_template_put" || !row.template.background) continue;
    const { background } = row.template;
    if (!local.has(background.purpose)) continue;
    jobs.push({
      profileId: background.purpose,
      active: background.enabled && background.ownerDeviceId === localDeviceId && !withoutLocalModel.has(background.purpose),
      idleSeconds: background.idleSeconds,
      intervalMinutes: background.intervalMinutes,
    });
  }
  return jobs.sort((left, right) => left.profileId.localeCompare(right.profileId));
}
