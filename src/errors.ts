/** `error.message` for an Error, else `String(error)`. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const DEFAULT_MAX_DEPTH = 5;
const LINK_SEPARATOR = " ← ";

function firstLine(text: string): string {
  return text.split(/\r?\n/, 1)[0]!.trim();
}

function linkOf(value: unknown): string {
  if (value instanceof Error) {
    return firstLine(value.message) || value.constructor.name;
  }
  return firstLine(String(value));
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
      const members = current.errors.map((member) => walk(member, remaining, new Set(seen)));
      link += ` [${members.join("; ")}]`;
    }
    links.push(link);
    if (!(current instanceof Error) || current.cause === undefined) break;
    current = current.cause;
  }
  return links.join(LINK_SEPARATOR);
}

/**
 * One line describing an error: the first line of each message along the
 * `cause` chain (outermost first, joined with " ← "), AggregateError members
 * in brackets. Capped at `maxDepth` links; cycles are cut.
 */
export function describeError(error: unknown, opts: { maxDepth?: number } = {}): string {
  return walk(error, opts.maxDepth ?? DEFAULT_MAX_DEPTH, new Set());
}
