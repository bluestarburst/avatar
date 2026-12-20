/** Stable, host-safe agent id: a readable slug plus a random suffix so names never collide. */
export function newProfileId(displayName: string, random: () => string = () => crypto.randomUUID().slice(0, 6)): string {
  const slug = displayName.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "profile";
  return `${slug}-${random()}`;
}
