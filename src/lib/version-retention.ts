import type { SecretVersion } from "@/lib/types";

/** Keep current even after a rollback; do not extend existing removal dates. */
export function retentionCandidates(versions: SecretVersion[], currentId: string, keep: number) {
  const active = versions.filter((v) => v.status === "ACTIVE")
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id));
  const protectedIds = new Set([currentId]);
  for (const version of active) {
    if (protectedIds.size >= keep) break;
    protectedIds.add(version.id);
  }
  return active.filter((v) => !protectedIds.has(v.id));
}
