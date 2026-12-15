import { formatPatch, structuredPatch } from "diff";
import type {
  ArchiveDiffFormat,
  ArchiveDiffOptions,
  ArchivedContent,
  ArchivedContentDiff,
  ArchivedContentSummary,
} from "./types.ts";
import { htmlToText, isTextualMime } from "./utils/index.ts";

const DEFAULT_CONTEXT = 3;
const DEFAULT_TIMEOUT = 1000;
const DEFAULT_MAX_EDIT_LENGTH = 10_000;
const DIFF_LIMITS = {
  context: { minimum: 0, maximum: 100 },
  timeout: { minimum: 1, maximum: 5000 },
  maxEditLength: { minimum: 0, maximum: 100_000 },
} as const;

type ArchivedContentView = Readonly<Omit<ArchivedContent, "_meta">> & {
  readonly _meta: Readonly<ArchivedContent["_meta"]>;
};

interface ResolvedDiffOptions {
  format: ArchiveDiffFormat;
  context: number;
  timeout: number;
  maxEditLength: number;
}

/**
 * Produces a bounded unified line diff from two captures of the same original URL.
 *
 * The comparison rejects mixed providers and nonchronological captures because a
 * plausible patch with broken provenance is worse evidence than no patch. The
 * default text mode removes markup, scripts and styles; raw mode retains decoded
 * source for route, comment and bundle archaeology.
 *
 * @param before - Earlier archived capture.
 * @param after - Later archived capture.
 * @param options - Rendering, context and complexity bounds.
 * @returns {ArchivedContentDiff} Patch, change counts and identities of both captures.
 * @throws {Error} When provenance, chronology, options or complexity bounds fail.
 */
export function diffArchivedContent(
  before: ArchivedContentView,
  after: ArchivedContentView,
  options: Readonly<ArchiveDiffOptions> = {},
): ArchivedContentDiff {
  const resolved = resolveDiffOptions(options);
  assertComparable(before, after);

  const patch = structuredPatch(
    "before",
    "after",
    renderCapture(before, resolved.format),
    renderCapture(after, resolved.format),
    before.timestamp,
    after.timestamp,
    {
      context: resolved.context,
      timeout: resolved.timeout,
      maxEditLength: resolved.maxEditLength,
      stripTrailingCr: true,
    },
  );
  if (!patch) {
    throw new Error(
      `Archived content diff exceeded its complexity limit (${resolved.timeout} ms or ${resolved.maxEditLength} line edits)`,
    );
  }

  const counts = countChanges(patch.hunks);
  const identical = patch.hunks.length === 0;
  return {
    before: summarizeCapture(before),
    after: summarizeCapture(after),
    patch: identical
      ? ""
      : formatPatch(patch, {
          includeIndex: false,
          includeUnderline: false,
          includeFileHeaders: true,
        }),
    additions: counts.additions,
    deletions: counts.deletions,
    identical,
    partial: before.truncated || after.truncated,
    format: resolved.format,
    context: resolved.context,
  };
}

function resolveDiffOptions(options: Readonly<ArchiveDiffOptions>): ResolvedDiffOptions {
  const format = options.format ?? "text";
  if (format !== "text" && format !== "raw") {
    throw new TypeError(`Unknown diff format "${String(format)}": use text or raw`);
  }
  return {
    format,
    context: boundedInteger("context", options.context ?? DEFAULT_CONTEXT),
    timeout: boundedInteger("timeout", options.timeout ?? DEFAULT_TIMEOUT),
    maxEditLength: boundedInteger(
      "maxEditLength",
      options.maxEditLength ?? DEFAULT_MAX_EDIT_LENGTH,
    ),
  };
}

function boundedInteger(name: keyof typeof DIFF_LIMITS, value: number): number {
  const { minimum, maximum } = DIFF_LIMITS[name];
  if (!Number.isInteger(value)) throw new TypeError(`${name} must be a whole number`);
  if (value < minimum || value > maximum) {
    throw new RangeError(`${name} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

function assertComparable(before: ArchivedContentView, after: ArchivedContentView): void {
  assertSameSource(before, after);
  assertChronological(before.timestamp, after.timestamp);
}

function assertSameSource(before: ArchivedContentView, after: ArchivedContentView): void {
  const beforeUrl = canonicalUrl(before.url);
  const afterUrl = canonicalUrl(after.url);
  if (beforeUrl !== afterUrl) {
    const hint =
      compareOriginalUrls(beforeUrl, afterUrl) === "scheme"
        ? "Only the scheme differs: read both captures from one of these two URLs"
        : "Pass the full URL of the page so both reads resolve to one record";
    throw new Error(
      `Cannot diff captures of different original URLs: ${pair(JSON.stringify(beforeUrl), JSON.stringify(afterUrl))}. ${hint}`,
    );
  }
  assertTextual(before, after);

  const beforeProvider = captureProvider(before);
  const afterProvider = captureProvider(after);
  if (!beforeProvider || !afterProvider) {
    throw new Error("Cannot diff captures without provider provenance");
  }
  if (beforeProvider !== afterProvider) {
    throw new Error(
      `Cannot diff captures from different providers: ${pair(beforeProvider, afterProvider)}`,
    );
  }
  if (beforeProvider === "memento") assertSameMementoArchive(before, after);
}

function assertTextual(before: ArchivedContentView, after: ArchivedContentView): void {
  if (!isTextualMime(before.mime) || !isTextualMime(after.mime)) {
    throw new TypeError(
      `Cannot diff archived bodies that are not textual: ${pair(before.mime ?? "unknown", after.mime ?? "unknown")}`,
    );
  }
}

function assertSameMementoArchive(before: ArchivedContentView, after: ArchivedContentView): void {
  const beforeArchive = captureArchive(before);
  const afterArchive = captureArchive(after);
  if (!beforeArchive || !afterArchive) {
    throw new Error("Cannot diff Memento captures without underlying archive provenance");
  }
  if (beforeArchive !== afterArchive) {
    throw new Error(
      `Cannot diff Memento captures from different underlying archives: ${pair(beforeArchive, afterArchive)}`,
    );
  }
}

function pair(before: string, after: string): string {
  return `before is ${before}, after is ${after}`;
}

function assertChronological(before: string, after: string): void {
  const beforeTime = Date.parse(before);
  const afterTime = Date.parse(after);
  if (!Number.isFinite(beforeTime) || !Number.isFinite(afterTime)) {
    throw new TypeError("Cannot diff captures with an invalid archived timestamp");
  }
  if (beforeTime >= afterTime) {
    throw new Error("The before capture is not earlier than the after capture");
  }
}

function canonicalUrl(value: string): string {
  try {
    const url = new URL(value);
    url.hash = "";
    return url.href;
  } catch {
    return value.trim();
  }
}

/**
 * Tells one page recorded under both HTTP and HTTPS from two different pages.
 *
 * @param left - One original URL.
 * @param right - The other original URL.
 * @returns {"same" | "scheme" | "different"} `scheme` when only HTTP against HTTPS sets them apart.
 */
export function compareOriginalUrls(left: string, right: string): "same" | "scheme" | "different" {
  if (canonicalUrl(left) === canonicalUrl(right)) return "same";
  const leftRest = withoutWebScheme(left);
  return leftRest !== undefined && leftRest === withoutWebScheme(right) ? "scheme" : "different";
}

function withoutWebScheme(value: string): string | undefined {
  if (!URL.canParse(value)) return undefined;
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  url.hash = "";
  return url.href.slice(url.protocol.length);
}

function captureProvider(capture: ArchivedContentView): string | undefined {
  const provider = capture._meta.provider;
  return typeof provider === "string" && provider ? provider : undefined;
}

function captureArchive(capture: ArchivedContentView): string | undefined {
  const archive = capture._meta.archive;
  return typeof archive === "string" && archive ? archive : undefined;
}

function renderCapture(capture: ArchivedContentView, format: ArchiveDiffFormat): string {
  return format === "text" && isMarkup(capture) ? htmlToText(capture.content) : capture.content;
}

function isMarkup(capture: ArchivedContentView): boolean {
  if (capture.mime) return capture.mime.includes("html") || capture.mime.includes("xml");
  return /^\s*<(?:!doctype|html|\?xml)/i.test(capture.content.slice(0, 200));
}

function summarizeCapture(capture: ArchivedContentView): ArchivedContentSummary {
  const provider = captureProvider(capture);
  if (!provider) throw new Error("Cannot summarize a capture without provider provenance");
  const archive = captureArchive(capture);
  return {
    url: capture.url,
    timestamp: capture.timestamp,
    snapshot: capture.snapshot,
    ...(capture.mime ? { mime: capture.mime } : {}),
    bytes: capture.bytes,
    truncated: capture.truncated,
    provider,
    ...(archive ? { archive } : {}),
    ...(capture._meta.selection ? { selection: capture._meta.selection } : {}),
  };
}

function countChanges(hunks: readonly Readonly<{ lines: readonly string[] }>[]): {
  additions: number;
  deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith("+")) additions++;
      if (line.startsWith("-")) deletions++;
    }
  }
  return { additions, deletions };
}
