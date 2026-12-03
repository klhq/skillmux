/** Longest project label kept; longer ones are cut. */
export const PROJECT_LABEL_MAX = 64;

/**
 * Turns what an agent sent as `project` into a stable label, or null when nothing usable is left.
 * A path keeps only its last segment, so the audit log never stores a directory layout. Case,
 * spaces and underscores are folded, so "Billing_API" and "billing-api" count as one project.
 */
export function normalizeProjectLabel(raw: string | undefined | null): string | null {
  if (typeof raw !== "string") return null;
  const segments = raw.trim().split(/[\\/]+/).filter((segment) => segment.length > 0);
  const last = segments[segments.length - 1] ?? "";
  const label = last
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9.-]/g, "")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, PROJECT_LABEL_MAX)
    .replace(/[-.]+$/, "");
  return label.length > 0 ? label : null;
}
