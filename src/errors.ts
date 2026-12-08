import { inspect } from "node:util";

/** `error.message` for an Error, else `String(error)`. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const DEFAULT_MAX_DEPTH = 5;
const LINK_SEPARATOR = " ← ";

/** String(value), or a visible marker when the value cannot be printed. */
function printable(value: unknown): string {
  try {
    return String(value);
  } catch {
    return `[unprintable ${typeof value}]`;
  }
}

/**
 * The most characters one link of `describeError` keeps (then "…"). drizzle's
 * first line is `Failed query: <the whole SQL>`, often longer than a job row's
 * 500-character `error`; unclipped, it would push the pg error at the chain's
 * tail out of the row.
 */
export const DESCRIBE_LINK_MAX_CHARS = 160;

function firstLine(text: string): string {
  return text.split(/\r?\n/, 1)[0]!.trim();
}

/** `text` cut to `max` characters, the cut marked with "…". */
function clipTo(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** The message of a thrown value, guarded so describing it cannot throw. */
function safeMessage(error: unknown): string {
  try {
    return error instanceof Error ? printable(error.message) : printable(error);
  } catch {
    return "[unprintable error]";
  }
}

function linkOf(value: unknown): string {
  if (value instanceof Error) {
    let message: string;
    try {
      message = firstLine(printable(value.message));
    } catch {
      message = "[unreadable message]";
    }
    if (message) return message;
    try {
      return value.constructor.name || "Error";
    } catch {
      return "Error";
    }
  }
  return firstLine(printable(value));
}

function walk(start: unknown, maxDepth: number, maxLinkChars: number, seen: Set<unknown>): string {
  const links: string[] = [];
  let current: unknown = start;
  for (;;) {
    if (typeof current === "object" && current !== null) {
      if (seen.has(current)) {
        links.push("(cycle)");
        break;
      }
      seen.add(current);
    }
    if (links.length >= maxDepth) {
      links.push("…");
      break;
    }
    let link = clipTo(linkOf(current), maxLinkChars);
    if (current instanceof AggregateError) {
      const remaining = maxDepth - links.length;
      try {
        const members = Array.from(current.errors, (member) => walk(member, remaining, maxLinkChars, new Set(seen)));
        link += ` [${members.join("; ")}]`;
      } catch (membersError) {
        link += ` [members unreadable: ${clipTo(firstLine(safeMessage(membersError)), maxLinkChars)}]`;
      }
    }
    links.push(link);
    if (!(current instanceof Error)) break;
    let next: unknown;
    try {
      next = current.cause;
    } catch (causeError) {
      links.push(`[cause unreadable: ${clipTo(firstLine(safeMessage(causeError)), maxLinkChars)}]`);
      break;
    }
    if (next === undefined) break;
    current = next;
  }
  return links.join(LINK_SEPARATOR);
}

/**
 * One line describing an error: the first line of each message along the
 * `cause` chain (outermost first, joined with " ← "), AggregateError members
 * in brackets. Capped at `maxDepth` links; cycles are cut. Each link is clipped
 * to `DESCRIBE_LINK_MAX_CHARS` (then "…") so a bounded column keeps the chain's
 * tail, where the root cause is; `clipLinks: false` keeps every link whole, for
 * a boot refusal, whose sentence is the operator's fix and lands in no column.
 * Never throws: values that cannot be read or printed appear as bracketed
 * markers.
 */
export function describeError(error: unknown, opts: { maxDepth?: number; clipLinks?: boolean } = {}): string {
  const maxLinkChars = opts.clipLinks === false ? Number.POSITIVE_INFINITY : DESCRIBE_LINK_MAX_CHARS;
  return walk(error, opts.maxDepth ?? DEFAULT_MAX_DEPTH, maxLinkChars, new Set());
}

/** How deep an operator's failure log follows `cause` and `errors`. */
const INSPECT_DEPTH = 5;

/**
 * The operator's detail of a thrown value: `util.inspect`, so every `[cause]`
 * and `[errors]` member shows with its stack. For log lines only — a client
 * never reads this (internal causes stay inside the process).
 */
export function detailOf(error: unknown): string {
  try {
    return inspect(error, { depth: INSPECT_DEPTH });
  } catch (inspectError) {
    // A value that cannot be inspected must not stop the log line or the settle that follows it.
    return `[uninspectable ${typeof error}: ${describeError(inspectError)}]`;
  }
}
