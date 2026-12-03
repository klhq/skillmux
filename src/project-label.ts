/** Longest project label kept; longer ones are cut. */
export const PROJECT_LABEL_MAX = 64;

/**
 * Turns what an agent sent as `project` into a stable label, or null when nothing usable is left.
 * A path keeps only its last segment, so the audit log never stores a directory layout. Case,
 * spaces and underscores are folded, so "Billing_API" and "billing-api" count as one project.
 * Letters and digits of any script survive, as do "+" and "#", so "c++" and "c#" stay apart.
 * The value is never rejected: an optional label must not fail the call it rides on.
 */
export function normalizeProjectLabel(raw: string | undefined | null): string | null {
  if (typeof raw !== "string") return null;
  const segments = raw.trim().split(/[\\/]+/).filter((segment) => segment.length > 0);
  const last = segments[segments.length - 1] ?? "";
  const label = last
    .normalize("NFC")
    .toLowerCase()
    .replace(/[\s_]+/gu, "-")
    .replace(/[^\p{L}\p{N}\p{M}.+#-]/gu, "")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  const cut = [...label].slice(0, PROJECT_LABEL_MAX).join("").replace(/[-.]+$/, "");
  return cut.length > 0 ? cut : null;
}
