import { getEnvKind } from "@/lib/env-accent";
import type { SecretVersion } from "@/lib/types";

export function versionRetentionPolicy(environment: string) {
  if (getEnvKind(environment) === "prod") return { keep: 2, days: 30 };
  if (environment.trim().toLowerCase() === "dev") return { keep: 2, days: 15 };
  return { keep: 1, days: 5 };
}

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
