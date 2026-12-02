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

function firstLine(text: string): string {
  return text.split(/\r?\n/, 1)[0]!.trim();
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

function walk(start: unknown, maxDepth: number, seen: Set<unknown>): string {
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
    let link = linkOf(current);
    if (current instanceof AggregateError) {
      const remaining = maxDepth - links.length;
      try {
        const members = Array.from(current.errors, (member) => walk(member, remaining, new Set(seen)));
        link += ` [${members.join("; ")}]`;
      } catch (membersError) {
        link += ` [members unreadable: ${firstLine(safeMessage(membersError))}]`;
      }
    }
    links.push(link);
    if (!(current instanceof Error)) break;
    let next: unknown;
    try {
      next = current.cause;
    } catch (causeError) {
      links.push(`[cause unreadable: ${firstLine(safeMessage(causeError))}]`);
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
 * in brackets. Capped at `maxDepth` links; cycles are cut. Never throws:
 * values that cannot be read or printed appear as bracketed markers.
 */
export function describeError(error: unknown, opts: { maxDepth?: number } = {}): string {
  return walk(error, opts.maxDepth ?? DEFAULT_MAX_DEPTH, new Set());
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
