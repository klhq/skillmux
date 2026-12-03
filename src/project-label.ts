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

/** Which input supplied a recorded project label. */
export type ProjectSource = "connection" | "argument";

/** The HTTP header that labels every call on a connection with its project. */
export const PROJECT_HEADER = "x-skillmux-project";
/** The same header as a client writes it. */
export const PROJECT_HEADER_NAME = "X-Skillmux-Project";
/** The variable that labels every call to a stdio server with its project. */
export const PROJECT_ENV = "SKILLMUX_PROJECT";

/**
 * Picks the label to record. A label set on the connection (a header, the URL, or the stdio
 * server's environment) is configuration, so it wins over the argument a model chose to send.
 */
export function chooseProjectLabel(
  connection: string | undefined,
  argument: string | undefined,
): { project: string; project_source: ProjectSource } | null {
  const fromConnection = normalizeProjectLabel(connection);
  if (fromConnection) return { project: fromConnection, project_source: "connection" };
  const fromArgument = normalizeProjectLabel(argument);
  return fromArgument ? { project: fromArgument, project_source: "argument" } : null;
}

/**
 * The label an HTTP request carries: the X-Skillmux-Project header, else a `project` query
 * parameter. A header that leaves no usable label does not hide the parameter.
 */
export function projectFromRequest(request: Request | undefined): string | undefined {
  if (!request) return undefined;
  const header = request.headers.get(PROJECT_HEADER);
  const query = new URL(request.url).searchParams.get("project");
  for (const value of [header === null ? null : utf8HeaderValue(header), query]) {
    const label = normalizeProjectLabel(value);
    if (label) return label;
  }
  return undefined;
}

/**
 * Header values arrive with each byte as one character, so a UTF-8 name such as "專案" reads as
 * mojibake. Bytes that form valid UTF-8 are decoded as such; anything else is kept as it came.
 */
function utf8HeaderValue(value: string): string {
  if (!/[\u0080-\u00ff]/.test(value) || /[^\u0000-\u00ff]/.test(value)) return value;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(value, (c) => c.charCodeAt(0)));
  } catch {
    return value;
  }
}
