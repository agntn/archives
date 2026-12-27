/**
 * Reading the body of one archived capture.
 *
 * `snapshots()` answers which captures exist; these helpers answer what the page
 * said. The two are separate because every provider lists captures through a
 * CDX-shaped index, while the bytes come from a per-provider endpoint whose only
 * shared requirement is that it must not return the archive's own UI: Wayback and
 * Archive-It replay the original response under the `id_` modifier, Common Crawl
 * serves a byte range of a WARC file.
 */

import { sha256 } from "@agntn/hashes";
import { decodeHTML } from "entities/decode";
import { fetchResponse } from "./_fetch.ts";
import type { ArchiveContentOptions, ArchivedContent } from "../types.ts";
import { createFetchOptions, waybackTimestampToISO, withoutDefaultPort } from "./_utils.ts";

/** Bytes read from one archived body when the caller sets no cap. */
export const DEFAULT_MAX_CONTENT_BYTES = 2 * 1024 * 1024;

/** Header block a WARC record may carry before the HTTP response it wraps. */
const WARC_HEADER_SLACK = 16 * 1024;

const WAYBACK_TIMESTAMP_LENGTHS = new Set([4, 6, 8, 10, 12, 14]);
// Anchored at both ends: a prefix match would read `2019-03-01junk` as March 1st
// and send a real lookup for a period the caller never asked about.
const ISO_LIKE_TIMESTAMP =
  /^(\d{4})-(\d{2})(?:-(\d{2})(?:[T ](\d{2})(?::(\d{2})(?::(\d{2}))?)?)?)?$/;
// An ISO instant that names its offset means a different instant than its digits
// read literally, and archives index captures in UTC.
const ZONED_ISO_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}(?::?\d{2})?)$/i;

// A playback URL is `<prefix>/<timestamp><modifier?>/<original>`; the two-letter
// modifiers (`id_`, `if_`, `im_`, …) select which rendition the archive replays.
const PLAYBACK_URL =
  /^https?:\/\/(?:web\.archive\.org\/web|wayback\.archive-it\.org\/\d+)\/(\d{4,14})(?:[a-z]{2}_)?\/(\S+)$/i;
const ARCHIVE_TODAY_URL = /^https?:\/\/archive\.(?:is|today|md|ph|li|vn)\/(\d{4,14})\/(\S+)$/i;
/** Matches nested Memento URLs without mistaking an ordinary dated path for playback. */
const GENERIC_MEMENTO_URL =
  /^https?:\/\/[^/\s]+\/(?:[^/\s]+\/)*(\d{4,14})(?:[a-z]{2}_)?\/(https?:\/\/\S+)$/i;

const CHARSET_PARAMETER = /charset\s*=\s*"?([\w-]+)"?/i;
const META_CHARSET = /<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i;
const HTTP_STATUS_LINE = /^HTTP\/[\d.]+\s+(\d{3})/i;

/** What Wayback and pywb replay put in front of each header the origin sent. */
const ORIGIN_HEADER_PREFIX = "x-archive-orig-";
const HEADER_NAME = /^[\w!#$%&'*+.^`|~-]{1,64}$/;
/** Origin headers kept from one capture; the rest are dropped. */
const MAX_ORIGIN_HEADERS = 64;
/** Longest origin header value kept; `Last-Modified` and `ETag` fit many times over. */
const MAX_ORIGIN_HEADER_VALUE = 256;

/**
 * Effective byte cap for one content request.
 *
 * @param options - Options.
 * @returns {number} The resulting number.
 */
export function resolveMaxBytes(options: Readonly<ArchiveContentOptions> = {}): number {
  const requested = options.maxBytes;
  if (typeof requested !== "number" || !Number.isFinite(requested)) {
    return DEFAULT_MAX_CONTENT_BYTES;
  }
  return Math.max(1, Math.floor(requested));
}

/**
 * Normalizes a caller-supplied instant to the digits a CDX `to=` bound takes.
 *
 * Partial stamps stay partial: CDX reads `to=2019` as "through the end of 2019",
 * so padding it to `20190101000000` would silently ask for the opposite window.
 *
 * @param value - Wayback-style digits or an ISO 8601 date
 * @returns {string} Validated timestamp digits, or an empty string when unusable
 */
export function toWaybackTimestamp(value: string): string {
  const raw = value.trim();
  if (!raw) return "";

  const digits = /^\d+$/.test(raw) ? raw : isoToWaybackDigits(raw);
  if (!WAYBACK_TIMESTAMP_LENGTHS.has(digits.length)) return "";

  return waybackTimestampToISO(digits) ? digits : "";
}

function isoToWaybackDigits(value: string): string {
  const trimmed = value.trim();

  const zoned = ZONED_ISO_TIMESTAMP.exec(trimmed);
  if (zoned) {
    const [, year, month, day, hour, minute, second = "00", offset] = zoned;
    // `Date` rolls February 30th forward to March 2nd rather than refusing it,
    // so the literal fields are checked as a stamp of their own first.
    if (!waybackTimestampToISO(`${year}${month}${day}${hour}${minute}${second}`)) return "";

    // `-05` is a valid ISO 8601 offset that `Date` refuses; the minutes it wants
    // are the ones the format leaves implicit.
    const parsable = /^[+-]\d{2}$/.test(offset) ? `${trimmed}:00` : trimmed;
    const instant = new Date(parsable);
    if (Number.isNaN(instant.getTime())) return "";
    return instant.toISOString().replaceAll(/\D/g, "").slice(0, 14);
  }

  const match = ISO_LIKE_TIMESTAMP.exec(trimmed);
  if (!match) return "";
  return match
    .slice(1)
    .filter((part): part is string => part !== undefined)
    .join("");
}

/**
 * Validates a caller-supplied instant before it reaches a provider's index query.
 *
 * @param timestamp - Requested capture time, or nothing for the newest capture
 * @param name - Which option the value came from, for the error message
 * @returns {string} Validated timestamp digits, empty when none was requested
 * @throws {Error} When the value is not a timestamp any archive could act on
 */
export function resolveRequestedTimestamp(
  timestamp: string | undefined,
  name = "timestamp",
): string {
  if (timestamp === undefined || timestamp.trim() === "") return "";

  const normalized = toWaybackTimestamp(timestamp);
  if (!normalized) {
    throw new Error(
      `Invalid ${name} "${timestamp}": use archive digits (YYYY to YYYYMMDDhhmmss) or an ISO 8601 date`,
    );
  }

  return normalized;
}

/**
 * Pads a possibly partial timestamp to the upper edge of the period it names,
 * so `2019` compares as the last instant of 2019 rather than its first.

 *
 * @param timestamp - Timestamp.
 * @returns {string} The resulting string.
 */
export function timestampUpperBound(timestamp: string): string {
  return timestamp.length >= 14 ? timestamp : timestamp + "9".repeat(14 - timestamp.length);
}

/**
 * Pads a possibly partial timestamp to the lower edge of the period it names.
 * The counterpart of {@link timestampUpperBound}, for the `from` side of a window.

 *
 * @param timestamp - Timestamp.
 * @returns {string} The resulting string.
 */
export function timestampLowerBound(timestamp: string): string {
  return timestamp.length >= 14 ? timestamp : timestamp + "0".repeat(14 - timestamp.length);
}

/**
 * Refuses a window that ends before it starts, so no archive gets asked for one.
 *
 * @param from - Normalized lower edge, empty when the window is open there
 * @param to - Normalized upper edge, empty when the window is open there
 * @throws {Error} When `from` names a later period than `to`
 */
export function assertWindowOrder(from: string, to: string): void {
  if (from && to && timestampLowerBound(from) > timestampUpperBound(to)) {
    throw new Error(`Window is inverted: from "${from}" is later than to "${to}"`);
  }
}

/**
 * Splits an archive playback URL back into the original URL and capture stamp.
 *
 * `snapshots()` prints playback URLs, so they are what a caller holds when it
 * asks to read one. Left wrapped, the archive gets searched for a capture *of
 * itself*, and that query answers with something, which is worse than failing.
 *
 * @param input - Any URL, archived or not
 * @returns {{ url: string; timestamp?: string }} The original URL, plus the capture timestamp when the input carried one
 */
export function unwrapSnapshotUrl(input: string): { url: string; timestamp?: string } {
  const raw = input.trim();
  const match =
    PLAYBACK_URL.exec(raw) ?? ARCHIVE_TODAY_URL.exec(raw) ?? GENERIC_MEMENTO_URL.exec(raw);
  if (!match) return { url: raw };

  const [, stamp, original] = match;
  return { url: original, timestamp: stamp };
}

/**
 * Names why a target cannot be read, when it points at where a capture is stored
 * rather than at a page.
 *
 * `snapshots()` prints one of these for Common Crawl, and the documented flow
 * invites a caller to hand a snapshot URL straight back. Left alone, the archives
 * get searched for a copy of the WARC file itself and answer, confidently, that
 * no capture exists.
 *
 * @param url - Target as the caller supplied it

 *
 * @returns {string | undefined} The operation result.
 */
export function unreadableTargetReason(url: string): string | undefined {
  if (/^https?:\/\/data\.commoncrawl\.org\//i.test(url.trim())) {
    return "A Common Crawl snapshot URL names the WARC file a capture is stored in, not a page. Pass the original URL, with provider=commoncrawl to stay on that crawl.";
  }
  return undefined;
}

/**
 * Narrows candidates to the captures actually recorded under the requested URL.
 *
 * A CDX index matches on a canonicalized key, so asking for `example.com` also
 * returns captures of `http://sample@example.com/`. The archive considers them
 * the same page; a caller does not, and replaying one reports a URL that was
 * never asked about. They stay as a fallback for when nothing matches exactly.
 * Captures spelled like the request come first, whatever order the index listed them in.
 *
 * @param captures - Candidates from the index
 * @param target - URL the caller asked for
 * @param urlOf - Reads the URL a candidate was recorded under

 *
 * @returns {T[]} The resulting values.
 */
export function preferSameUrl<T>(
  captures: readonly T[],
  target: string,
  urlOf: (capture: T) => string,
): T[] {
  const wanted = canonicalUrlKey(target);
  const sameUrl = captures.filter((capture) => canonicalUrlKey(urlOf(capture)) === wanted);
  if (sameUrl.length === 0) return [...captures];

  // A CDX key drops the scheme too, so the index answers a request for the HTTPS
  // page with the HTTP captures beside it. Narrow to the scheme the caller wrote,
  // and only when they wrote one; a site that was only ever archived over HTTP
  // still answers a request that asks for HTTPS.
  const wantedScheme = schemeOf(target);
  const sameScheme = wantedScheme
    ? sameUrl.filter((capture) => schemeOf(urlOf(capture)) === wantedScheme)
    : [];
  const narrowed = sameScheme.length > 0 ? sameScheme : sameUrl;

  const spelled = spelledUrlKey(target);
  const isSpelled = (capture: T) => spelledUrlKey(urlOf(capture)) === spelled;
  return narrowed.toSorted((a, b) => Number(isSpelled(b)) - Number(isSpelled(a)));
}

function schemeOf(value: string): string {
  return /^(https?):\/\//i.exec(value.trim())?.[1].toLowerCase() ?? "";
}

/* Reduces a URL to the differences that matter when comparing two spellings of it. */
function canonicalUrlKey(value: string): string {
  return (
    spelledUrlKey(withoutDefaultPort(value.trim()))
      // Archives canonicalize `www.` away, so a capture under it answers a request
      // without it; a userinfo prefix is left in place, being a different URL.
      .replace(/^www\./, "")
      .replace(/\/+$/, "")
  );
}

/* A URL as written, minus its scheme, its case and the slash after a bare host. */
function spelledUrlKey(value: string): string {
  const key = value
    .trim()
    .replace(/^[a-z][\w+.-]*:\/\//i, "")
    .toLowerCase();
  return key.indexOf("/") === key.length - 1 ? key.slice(0, -1) : key;
}

/**
 * Picks the capture a `timestamp` request means: the newest one at or before it,
 * or, when the archive only holds later captures, the oldest one after it.
 * Without a requested timestamp the newest capture wins.
 * Captures sharing a timestamp keep the order `preferSameUrl` gave them.
 *
 * @param captures - Candidates carrying Wayback-style timestamp digits
 * @param timestamp - Validated timestamp digits, possibly partial

 *
 * @returns {T | undefined} The operation result.
 */
export function selectCapture<T extends { timestamp: string; status?: number }>(
  captures: readonly T[],
  timestamp?: string,
): T | undefined {
  if (captures.length === 0) return undefined;

  const ordered = captures.toSorted((a, b) => compareTimestamps(a.timestamp, b.timestamp));
  const newestFirst = captures.toSorted((a, b) => compareTimestamps(b.timestamp, a.timestamp));
  if (!timestamp) return pickPreferred(newestFirst);

  // A request that names the instant exactly names one capture, and it outranks
  // the preference for a successful one: a playback URL for a 404 asks for that
  // 404, not for the working page before it.
  const exact = ordered.find((capture) => capture.timestamp === timestamp);
  if (exact) return exact;

  const bound = timestampUpperBound(timestamp);
  const atOrBefore = newestFirst.filter(
    (capture) => compareTimestamps(capture.timestamp, bound) <= 0,
  );

  // Closest means closest in whichever direction the archive can answer: newest
  // first while reading at or before the request, oldest first when everything
  // it holds came later.
  return atOrBefore.length > 0 ? pickPreferred(atOrBefore) : pickPreferred(ordered);
}

/*
 * Takes the first candidate that recorded a successful response, and the most
 * preferred one when none did.
 *
 * Replaying a 404 or a redirect capture returns the stub the archive recorded
 * for it, not the page the caller asked for.
 *
 * @param preferred - Candidates, most preferred first
 */
function pickPreferred<T extends { status?: number }>(preferred: readonly T[]): T | undefined {
  return (
    preferred.find((capture) => capture.status === undefined || isOkStatus(capture.status)) ??
    preferred[0]
  );
}

/* Orders timestamp digits chronologically, with a partial stamp before what it prefixes. */
function compareTimestamps(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function isOkStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

/** What one archived body read produced. */
export interface FetchedBody {
  text: string;
  /** The bytes behind `text`, after transfer and content encodings are undone. */
  data: Uint8Array;
  bytes: number;
  sha256: string;
  truncated: boolean;
  mime?: string;
  status: number;
  /** URL the archive finally served, after any redirect. */
  url: string;
  /** Capture date from the `Memento-Datetime` header, when the archive sends one. */
  capturedAt?: string;
  /** Destination the archived site named in a redirect response, kept as data and never visited. */
  redirect?: string;
  /** Headers the origin sent, as the replay kept them. */
  originHeaders: Readonly<Record<string, string>>;
}

/** A read without `originHeaders` came from an archive that replays no origin response. */
type CapturedBodyRead = Readonly<Pick<FetchedBody, "text" | "data" | "bytes" | "sha256">> & {
  readonly truncated: boolean;
  readonly originHeaders?: Readonly<Record<string, string>>;
};
type CapturedBody = Pick<
  ArchivedContent,
  "content" | "bytes" | "sha256" | "truncated" | "body" | "originHeaders"
>;

/** Optional validation for each URL in a playback redirect chain. */
export interface FetchBodyPolicy {
  assertURL(url: URL): void;
  maxRedirects?: number;
  /** Return the redirect response itself when its destination fails validation. */
  returnRejectedRedirect?: boolean;
}

type FetchBodyOptions = Readonly<ArchiveContentOptions> & {
  readonly headers?: Readonly<Record<string, string>>;
};

type PlaybackCaptureRequest = Readonly<{
  baseURL: string;
  prefix: string;
  original: string;
  stamp: string;
  provider: string;
  captureStatus?: number;
  options: Readonly<ArchiveContentOptions>;
  meta?: Readonly<Record<string, unknown>>;
  policy?: Readonly<FetchBodyPolicy>;
}>;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** Longest archived redirect destination kept; the header is a hint, not a copy of the response. */
const MAX_REDIRECT_LENGTH = 2048;
const RAW_CAPTURE_PATH = /^\d{4,14}id_\/https?:\/\//iu;

function rawPlaybackPolicy(baseURL: string, prefix: string): FetchBodyPolicy {
  const origin = new URL(baseURL).origin;
  const pathPrefix = `${prefix.replace(/\/$/u, "")}/`;

  return {
    assertURL(url: URL) {
      const capturePath = url.pathname.startsWith(pathPrefix)
        ? url.pathname.slice(pathPrefix.length)
        : "";
      if (
        url.origin !== origin ||
        url.username ||
        url.password ||
        !RAW_CAPTURE_PATH.test(capturePath)
      ) {
        throw new Error("Archive playback left its raw capture endpoint");
      }
    },
    // A redirect outside the playback endpoint is the response the archived
    // site sent. Return that historical stub instead of visiting it today.
    returnRejectedRedirect: true,
  };
}

/* Converts one final raw response into the bounded body contract. */
async function decodeFetchedResponse(
  response: Readonly<Response>,
  maxBytes: number,
  fallbackURL: string,
): Promise<FetchedBody> {
  const contentType = headerValue(response.headers, "content-type");
  const { bytes, truncated } =
    maxBytes > 0 ? await readCappedBytes(response.body, maxBytes) : await unreadBody(response);
  const { status } = response;
  const location = REDIRECT_STATUSES.has(status) ? headerValue(response.headers, "location") : "";

  return {
    text: decodeBytes(bytes, charsetOf(contentType, bytes)),
    data: bytes,
    bytes: bytes.byteLength,
    sha256: digestArchivedBody(bytes),
    truncated,
    mime: baseMime(contentType),
    status,
    url: response.url || fallbackURL,
    capturedAt: parseMementoDatetime(headerValue(response.headers, "memento-datetime")),
    ...(location ? { redirect: location.slice(0, MAX_REDIRECT_LENGTH) } : {}),
    originHeaders: replayedOriginHeaders(response.headers),
  };
}

async function fetchPlaybackResponse(
  baseURL: string,
  path: string,
  options: FetchBodyOptions,
): Promise<Response> {
  const fetchOptions = await createFetchOptions(
    baseURL,
    {},
    {
      redirect: "manual",
      retries: options.retries,
      signal: options.signal,
      timeout: options.timeout,
      ...(options.headers ? { headers: options.headers } : {}),
    },
  );
  return fetchResponse(path, fetchOptions);
}

async function cancelResponseBody(response: Readonly<Response>): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

/* Drops a body nobody asked for, so a read for headers never downloads the page. */
async function unreadBody(
  response: Readonly<Response>,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  await cancelResponseBody(response);
  return { bytes: new Uint8Array(0), truncated: true };
}

function redirectDestination(response: Readonly<Response>, current: URL): URL {
  const location = headerValue(response.headers, "location");
  if (!location) throw new Error("Archive playback redirected without a Location header");
  return new URL(location, current);
}

/**
 * Without a redirect policy, the redirect itself is the capture.
 *
 * @param request - Archive origin, path and policy to check before each request
 * @param options - Byte cap, timeout, retries and headers
 * @returns {Promise<FetchedBody>} The bounded body and its replay headers.
 */
export async function fetchBody(
  request: {
    readonly baseURL: string;
    readonly path: string;
    readonly policy?: Readonly<FetchBodyPolicy> | undefined;
  },
  options: FetchBodyOptions = {},
): Promise<FetchedBody> {
  const { baseURL, path, policy } = request;
  const maxBytes = options.originHeaders === "only" ? 0 : resolveMaxBytes(options);
  if (!policy) {
    const response = await fetchPlaybackResponse(baseURL, path, options);
    return decodeFetchedResponse(response, maxBytes, `${baseURL}${path}`);
  }
  return fetchPolicyBody(new URL(path, baseURL), policy, { options, maxBytes });
}

async function fetchPolicyBody(
  initial: URL,
  policy: Readonly<FetchBodyPolicy>,
  read: Readonly<{ options: FetchBodyOptions; maxBytes: number }>,
): Promise<FetchedBody> {
  const { options, maxBytes } = read;
  const maxRedirects = policy.maxRedirects ?? 5;
  let current = initial;
  for (let redirectCount = 0; ; redirectCount++) {
    policy.assertURL(current);
    const response = await fetchPlaybackResponse(
      current.origin,
      `${current.pathname}${current.search}`,
      options,
    );
    if (!REDIRECT_STATUSES.has(response.status)) {
      return decodeFetchedResponse(response, maxBytes, current.href);
    }
    if (redirectCount >= maxRedirects) {
      await cancelResponseBody(response);
      throw new Error(`Archive playback exceeded ${maxRedirects} redirects`);
    }

    let destination: URL;
    try {
      destination = redirectDestination(response, current);
      policy.assertURL(destination);
    } catch (error) {
      if (policy.returnRejectedRedirect) {
        return decodeFetchedResponse(response, maxBytes, current.href);
      }
      await cancelResponseBody(response);
      throw error;
    }
    await cancelResponseBody(response);
    current = destination;
  }
}

/**
 * A redirect names the served capture in its URL, pywb's silent swap only in `Memento-Datetime`.
 * @param url - Final URL of the playback answer
 * @param capturedAt - Its `Memento-Datetime`, when the archive sent one
 * @param stamp - Capture stamp that was requested
 * @returns {string} The stamp of the capture that was served.
 */
function servedCaptureStamp(url: string, capturedAt: string | undefined, stamp: string): string {
  const urlStamp = unwrapSnapshotUrl(url).timestamp;
  if (urlStamp && urlStamp !== stamp) return urlStamp;
  return toWaybackTimestamp(capturedAt ?? "") || urlStamp || stamp;
}

/**
 * Reads one capture from a Wayback-style playback endpoint.
 *
 * The `id_` modifier is the whole point: without it the archive returns the
 * capture wrapped in its own toolbar and rewrites every link in the page, so the
 * caller reads the archive's rendition instead of what the site served.
 *
 * @param params - Playback location, the capture to replay, and the read options

 *
 * @returns {Promise<ArchivedContent>} A promise resolving to the operation result.
 */
export async function readPlaybackCapture(
  params: PlaybackCaptureRequest,
): Promise<ArchivedContent> {
  const { baseURL, prefix, original, stamp, provider, options } = params;
  const capturedRedirect =
    params.captureStatus !== undefined && REDIRECT_STATUSES.has(params.captureStatus);
  const policy = capturedRedirect
    ? undefined
    : (params.policy ?? rawPlaybackPolicy(baseURL, prefix));
  const body = await fetchBody(
    { baseURL, path: `${prefix}/${stamp}id_/${original}`, policy },
    options,
  );

  const servedStamp = servedCaptureStamp(body.url, body.capturedAt, stamp);
  // `waybackTimestampToISO` reports an unusable stamp as an empty string, so the
  // fallbacks chain on truthiness rather than on nullishness.
  const timestamp =
    body.capturedAt || waybackTimestampToISO(servedStamp) || waybackTimestampToISO(stamp);

  return {
    url: original,
    timestamp,
    snapshot: `${baseURL}${prefix}/${servedStamp}/${original}`,
    ...(body.mime ? { mime: body.mime } : {}),
    ...capturedBody(body, options),
    _meta: {
      timestamp: servedStamp,
      status: body.status,
      provider,
      rawSnapshot: body.url,
      ...(body.redirect ? { location: body.redirect } : {}),
      ...params.meta,
    },
  };
}

/** Compressions a stored capture can carry, spelled the way `Content-Encoding` spells them. */
export type ContentCompression = "gzip" | "zlib" | "deflate" | "br" | "zstd";

/**
 * Decompresses one member up to `maxBytes`, reading at most `maxInput` compressed bytes.
 * The prefix read doubles until it decodes past the cap, so a capped read stops downloading early.
 *
 * @param source - Compressed payload, as a stream or as bytes
 * @param maxBytes - Cap on the decompressed size
 * @param options - Compression format and how many compressed bytes to read
 * @throws {Error} When the payload is not a valid stream of `format`
 * @returns {Promise<{ bytes: Uint8Array; truncated: boolean }>} The capped bytes.
 */
export async function decompress(
  source: unknown,
  maxBytes: number,
  options: { readonly format?: ContentCompression; readonly maxInput?: number } = {},
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const { format = "gzip", maxInput = Number.POSITIVE_INFINITY } = options;
  const payload = new PayloadReader(source);
  try {
    let want = Math.min(maxInput, Math.max(maxBytes, 1));
    for (;;) {
      const head = await payload.fill(want);
      if (payload.done || want >= maxInput) return await decodeCapped(format, head, maxBytes);

      const early = await decodeCompressed(format, head, { limit: maxBytes + 1, partial: true });
      if (early.byteLength > maxBytes)
        return { bytes: early.subarray(0, maxBytes), truncated: true };
      want = Math.min(maxInput, want * 2);
    }
  } finally {
    await payload.close();
  }
}

/**
 * Decodes a whole member, reporting output past `maxBytes` as a truncated prefix.
 *
 * @param format - The stream to decode
 * @param bytes - The compressed bytes
 * @param maxBytes - Cap on the decoded size
 * @returns {Promise<{ bytes: Uint8Array; truncated: boolean }>} The capped bytes.
 */
async function decodeCapped(
  format: ContentCompression,
  bytes: Uint8Array,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  try {
    return {
      bytes: await decodeCompressed(format, bytes, { limit: maxBytes, partial: false }),
      truncated: false,
    };
  } catch (error) {
    const prefix = limitPrefix(error);
    if (prefix) return { bytes: prefix, truncated: true };
    throw error;
  }
}

/** Reads a compressed payload in steps, so a prefix can be tried before the rest arrives. */
class PayloadReader {
  /** Whether the payload has no more bytes to give. */
  done = false;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly chunks: Uint8Array[] = [];
  private held = 0;

  /** @param source - Compressed payload, as a stream or as bytes */
  constructor(source: unknown) {
    this.reader = toByteStream(source).getReader();
  }

  /**
   * Reads until `count` bytes are held or the payload ends.
   *
   * @param count - Bytes wanted
   * @returns {Promise<Uint8Array>} The first `count` bytes held, or all of them when fewer.
   */
  async fill(count: number): Promise<Uint8Array> {
    while (!this.done && this.held < count) {
      const { done, value } = await this.reader.read();
      if (done) this.done = true;
      else this.keep(value);
    }
    const bytes = concatBytes(this.chunks);
    return bytes.byteLength > count ? bytes.subarray(0, count) : bytes;
  }

  /** @returns {Promise<void>} Resolves once the rest of the payload is dropped. */
  async close(): Promise<void> {
    await this.reader.cancel().catch(() => undefined);
  }

  private keep(chunk: Uint8Array): void {
    this.chunks.push(chunk);
    this.held += chunk.byteLength;
  }
}

/**
 * Presents bytes or a stream as one stream, wrapping bytes without a copy.
 *
 * @param source - Compressed payload, as a stream or as bytes
 * @returns {ReadableStream<Uint8Array>} The payload as a stream.
 */
function toByteStream(source: unknown): ReadableStream<Uint8Array> {
  if (isReadableStream(source) || source instanceof Uint8Array || source instanceof ArrayBuffer) {
    const body = new Response(source as BodyInit).body;
    if (body) return body;
  }
  throw new Error("Archive returned a record body this client cannot read");
}

/**
 * Undoes the `Content-Encoding` a capture was served with.
 *
 * A WARC record holds the response as it travelled, so a page sent compressed is
 * stored compressed. Decoding it as text without this produces bytes that look
 * like a broken charset and read like nothing at all.
 *
 * @param body - Body as stored, framing already removed
 * @param encoding - The response's `Content-Encoding`
 * @param maxBytes - Cap on the decoded size
 * @throws {Error} For an encoding this client cannot undo, rather than returning noise
 * @returns {Promise<{ bytes: Uint8Array; truncated: boolean }>} The capped body.
 */
export async function decodeContentEncoding(
  body: Uint8Array,
  encoding: string | undefined,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const format = encoding?.trim().toLowerCase() ?? "";
  if (!format || format === "identity") return { bytes: body, truncated: false };

  const compression = contentCompression(format, body);
  if (!compression) {
    throw new Error(`The capture is ${format}-encoded, which this client cannot decode`);
  }

  // A member cut short by the read cap cannot reach the decoder as an error:
  // decompression only expands, so a compressed prefix already past this cap
  // decodes past it too and the cap ends the read cleanly. An error here is a
  // corrupt member, and it belongs to the caller.
  return decompress(body, maxBytes, { format: compression });
}

/**
 * Maps a `Content-Encoding` to its stream. Raw deflate sent as `deflate` is told by its header.
 *
 * @param format - The encoding, lowercased
 * @param body - The encoded body
 * @returns {ContentCompression | undefined} The stream, or `undefined` when it can't be decoded.
 */
function contentCompression(
  format: string,
  body: ArrayLike<number>,
): ContentCompression | undefined {
  if (format === "gzip" || format === "x-gzip") return "gzip";
  if (format === "deflate") return hasZlibHeader(body) ? "zlib" : "deflate";
  if (format === "br" || format === "zstd") return format;
  return undefined;
}

/**
 * RFC 1950 header: method 8, a window of at most 32 KiB, and a check that divides by 31.
 *
 * @param body - The encoded body
 * @returns {boolean} Whether `body` opens like a zlib stream.
 */
function hasZlibHeader(body: ArrayLike<number>): boolean {
  if (body.length < 2) return false;
  const cmf = body[0] ?? 0;
  const flg = body[1] ?? 0;
  return (cmf & 0x0f) === 8 && cmf >> 4 <= 7 && ((cmf << 8) | flg) % 31 === 0;
}

/**
 * Decodes through the matching subpath, loaded on first use so gzip never pulls in brotli.
 *
 * @param format - The stream to decode
 * @param bytes - The compressed bytes
 * @param options - Output cap and whether a partial result is useful
 * @returns {Promise<Uint8Array>} The decoded bytes.
 */
async function decodeCompressed(
  format: ContentCompression,
  bytes: Uint8Array,
  options: { readonly limit: number; readonly partial: boolean },
): Promise<Uint8Array> {
  if (format === "br") {
    const { brotli } = await import("@agntn/compressions/brotli");
    return brotli.decompress(bytes, options).bytes;
  }
  if (format === "zstd") {
    const { zstd } = await import("@agntn/compressions/zstd");
    return zstd.decompress(bytes, options).bytes;
  }
  const { deflate } = await import("@agntn/compressions/deflate");
  const container = format === "deflate" ? "raw" : format;
  return deflate.decompress(bytes, { container, ...options }).bytes;
}

/**
 * The prefix written before `LimitError`, matched by name: only the package root exports it.
 *
 * @param error - What the decoder threw
 * @returns {Uint8Array | undefined} The first `limit` bytes, or `undefined` for any other error.
 */
function limitPrefix(error: unknown): Uint8Array | undefined {
  if (!(error instanceof Error) || error.name !== "LimitError") return undefined;
  const partial = "partial" in error ? error.partial : undefined;
  return partial instanceof Uint8Array ? partial : undefined;
}

/**
 * Reassembles a body that was sent with `Transfer-Encoding: chunked`.
 *
 * The framing travelled with the response, so the size lines sit inside the
 * stored bytes and would otherwise be read as part of the page.

 *
 * @param body - Body.
 * @returns {Uint8Array} The operation result.
 */
export function dechunkHttpBody(body: Uint8Array): Uint8Array {
  const chunks: Uint8Array[] = [];
  let cursor = 0;

  while (cursor < body.length) {
    const lineEnd = indexOfCrlf(body, cursor);
    if (lineEnd === undefined) break;

    const header = decodeBytes(body.subarray(cursor, lineEnd), "utf-8");
    const size = Number.parseInt(header.split(";")[0].trim(), 16);
    if (!Number.isInteger(size) || size <= 0) break;

    const start = lineEnd + 2;
    const end = Math.min(start + size, body.length);
    chunks.push(body.subarray(start, end));
    cursor = end + 2;
  }

  return concatBytes(chunks);
}

function indexOfCrlf(bytes: Uint8Array, from: number): number | undefined {
  for (let index = from; index < bytes.length - 1; index++) {
    if (bytes[index] === 13 && bytes[index + 1] === 10) return index;
  }
  return undefined;
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Keeps a bounded, lowercase copy of header pairs; a repeated name joins its values.
 *
 * @param entries - Name and value pairs as the archive gave them
 * @returns {Record<string, string>} The headers kept
 */
function keptHeaders(entries: readonly (readonly [string, string])[]): Record<string, string> {
  const kept = new Map<string, string>();
  for (const [rawName, rawValue] of entries) {
    const name = rawName.trim().toLowerCase();
    const prior = kept.get(name);
    const full = prior === undefined && kept.size >= MAX_ORIGIN_HEADERS;
    if (full || !HEADER_NAME.test(name)) continue;
    const value = prior === undefined ? rawValue.trim() : `${prior}, ${rawValue.trim()}`;
    kept.set(name, cutHeaderValue(value));
  }
  return Object.fromEntries(kept);
}

/* Cuts a value at the cap and marks the cut, so a clipped CSP never reads as the whole one. */
function cutHeaderValue(value: string): string {
  if (value.length <= MAX_ORIGIN_HEADER_VALUE) return value;
  const end = MAX_ORIGIN_HEADER_VALUE - 1;
  const splitsPair = /^[\uDC00-\uDFFF]$/.test(value.slice(end, end + 1));
  return `${value.slice(0, splitsPair ? end - 1 : end)}…`;
}

/* The `x-archive-orig-*` headers of a replay answer, prefix off. */
function replayedOriginHeaders(headers: Readonly<Headers>): Record<string, string> {
  const entries: Array<[string, string]> = [];
  for (const [name, value] of headers.entries()) {
    if (name.startsWith(ORIGIN_HEADER_PREFIX)) {
      entries.push([name.slice(ORIGIN_HEADER_PREFIX.length), value]);
    }
  }
  return keptHeaders(entries);
}

/**
 * Reads every header of a WARC record's HTTP block, kept as the origin sent it.
 *
 * @param headers - Status line and header lines
 * @returns {Record<string, string>} The headers kept
 */
export function parseOriginHeaders(headers: string): Record<string, string> {
  const lines = headers.split(/\r?\n/).slice(1);
  return keptHeaders(
    lines.map((line) => {
      const colon = /^\S/.test(line) ? line.indexOf(":") : -1;
      return colon > 0 ? [line.slice(0, colon), line.slice(colon + 1)] : ["", ""];
    }),
  );
}

/**
 * Splits a WARC response record into its HTTP header block and body.
 *
 * A record is the WARC headers, a blank line, the HTTP status line and headers,
 * another blank line, and then the bytes the server sent.
 *
 * @param record - One decompressed WARC record

 *
 * @returns {{ httpHeaders: string; body: Uint8Array } | undefined} The operation result.
 */
export function splitWarcRecord(
  record: Uint8Array,
): { httpHeaders: string; body: Uint8Array } | undefined {
  const warcHeaderEnd = indexOfBlankLine(record, 0);
  if (!warcHeaderEnd) return undefined;

  const httpHeaderEnd = indexOfBlankLine(record, warcHeaderEnd.end);
  if (!httpHeaderEnd) return undefined;

  return {
    httpHeaders: decodeBytes(record.subarray(warcHeaderEnd.end, httpHeaderEnd.start), "utf-8"),
    body: record.subarray(httpHeaderEnd.end),
  };
}

/** What an archived HTTP response says about itself. */
export interface HttpHead {
  status?: number;
  contentType?: string;
  contentEncoding?: string;
  transferEncoding?: string;
}

/**
 * Reads the status line and the headers that decide how to read the body.
 *
 * @param headers - Headers.
 * @returns {HttpHead} The operation result.
 */
export function parseHttpHeaders(headers: string): HttpHead {
  const lines = headers.split(/\r?\n/);
  const statusMatch = HTTP_STATUS_LINE.exec(lines[0] ?? "");
  const header = (name: string): string | undefined => {
    const pattern = new RegExp(`^${name}\\s*:`, "i");
    const line = lines.find((candidate) => pattern.test(candidate));
    return line?.split(":").slice(1).join(":").trim() || undefined;
  };

  const contentType = header("content-type");
  const contentEncoding = header("content-encoding");
  const transferEncoding = header("transfer-encoding");

  return {
    ...(statusMatch ? { status: Number.parseInt(statusMatch[1], 10) } : {}),
    ...(contentType ? { contentType } : {}),
    ...(contentEncoding ? { contentEncoding } : {}),
    ...(transferEncoding ? { transferEncoding } : {}),
  };
}

/**
 * Slack to add to a byte cap so a record's headers do not eat the caller's budget.
 *
 * @param maxBytes - Max Bytes.
 * @returns {number} The resulting number.
 */
export function withHeaderSlack(maxBytes: number): number {
  return maxBytes + WARC_HEADER_SLACK;
}

/**
 * `name=page.html` doesn't turn plain text into HTML.
 *
 * @param contentType - Content type as reported by the archive.
 * @returns {string | undefined} Lowercase media type without parameters, if present.
 */
export function baseMime(contentType: string | undefined): string | undefined {
  if (!contentType) return undefined;
  const end = contentType.indexOf(";");
  const mime = (end < 0 ? contentType : contentType.slice(0, end)).trim().toLowerCase();
  return mime || undefined;
}

const TEXTUAL_APPLICATION_MIMES = new Set([
  "application/json",
  "application/xml",
  "application/xhtml+xml",
  "application/javascript",
  "application/x-javascript",
  "application/ecmascript",
]);

/**
 * No content type? Give the decoded body the benefit of the doubt.
 *
 * @param contentType - Content type as reported by the archive.
 * @returns {boolean} Whether to read the body as text.
 */
export function isTextualMime(contentType: string | undefined): boolean {
  if (!contentType) return true;
  const mime = baseMime(contentType);
  if (!mime) return false;
  return (
    mime.startsWith("text/") ||
    mime.endsWith("+xml") ||
    mime.endsWith("+json") ||
    TEXTUAL_APPLICATION_MIMES.has(mime)
  );
}

/**
 * Only guess from the page when the content type is missing.
 *
 * @param capture - Capture before any slicing.
 * @returns {boolean} Whether text mode should strip markup.
 */
export function isMarkup(capture: Readonly<Pick<ArchivedContent, "mime" | "content">>): boolean {
  const mime = baseMime(capture.mime);
  if (mime) return mime.includes("html") || mime.includes("xml");
  return /^\s*<(?:!doctype|html|\?xml)/i.test(capture.content.slice(0, 200));
}

interface HtmlChunk {
  text: string;
  cursor: number;
}

function commentChunk(lower: string, open: number): HtmlChunk | undefined {
  const end = lower.indexOf("-->", open + 4);
  return end === -1 ? undefined : { text: " ", cursor: end + 3 };
}

function opensMarkupAt(lower: string, open: number): boolean {
  const value = lower.codePointAt(open + 1) ?? Number.NaN;
  return (value >= 97 && value <= 122) || value === 47 || value === 33 || value === 63;
}

function noiseTagChunk(lower: string, tag: Readonly<TagName>, open: number): HtmlChunk | undefined {
  const closeStart = indexOfClosingTag(lower, tag.name, open + tag.name.length + 1);
  if (closeStart === -1) return undefined;
  const closeEnd = indexOfTagEnd(lower, closeStart);
  return closeEnd === -1 ? undefined : { text: " ", cursor: closeEnd + 1 };
}

function markupChunk(lower: string, open: number): HtmlChunk | undefined {
  if (!opensMarkupAt(lower, open)) return { text: "<", cursor: open + 1 };
  const tag = readTagName(lower, open);
  if (!tag.closing && NOISE_TAGS.has(tag.name)) return noiseTagChunk(lower, tag, open);
  const tagEnd = indexOfTagEnd(lower, open);
  return tagEnd === -1 ? undefined : { text: endsLine(tag) ? "\n" : " ", cursor: tagEnd + 1 };
}

/**
 * Reduces an archived HTML document to the text a reader would see.
 *
 * Deliberately lossy: scripts, styles and markup carry none of the answer a caller
 * asked for, and they are most of the bytes. Character references go through the
 * full HTML table, because a page from 1999 spells `ä` as `&auml;` and `’` as `&#146;`.
 *
 * One forward scan rather than a chain of `replace()` calls, because every
 * unterminated-construct pattern that job needs (`<!--…-->`, `<script>…</script>`,
 * `<[^>]*>`) backtracks quadratically over an input that never terminates them,
 * and an archived page is an input an attacker picks. Measured before the
 * rewrite: 128 KiB of bare `<` took 9.8 seconds of one CPU. An unterminated
 * construct is treated as markup cut off by truncation, not reader-visible text.
 *
 * @param html - Archived markup

 *
 * @returns {string} The resulting string.
 */
export function htmlToText(html: string): string {
  // Searches run against an ASCII-lowered copy so tag names match whatever case
  // the document used; `[A-Z]` preserves length, so the indices still address the
  // original and slices come out unchanged.
  const lower = html.replaceAll(/[A-Z]/g, (letter) => letter.toLowerCase());
  const parts: string[] = [];
  let cursor = 0;

  while (cursor < html.length) {
    const open = lower.indexOf("<", cursor);
    if (open === -1) {
      parts.push(html.slice(cursor));
      break;
    }
    parts.push(html.slice(cursor, open));

    const chunk = lower.startsWith("<!--", open)
      ? commentChunk(lower, open)
      : markupChunk(lower, open);
    if (!chunk) break;
    parts.push(chunk.text);
    cursor = chunk.cursor;
  }

  return decodeHTML(parts.join(""))
    .split("\n")
    .map((line) => line.replaceAll(/[^\S\n]+/g, " ").trim())
    .join("\n")
    .replaceAll(/\n{3,}/g, "\n\n")
    .trim();
}

/** Elements whose contents are markup machinery rather than anything a reader sees. */
const NOISE_TAGS = new Set(["script", "style", "noscript", "template", "svg"]);
/** Closing these ends a line of text; so does the opening of the void ones below. */
const BLOCK_TAGS = new Set([
  "p",
  "div",
  "section",
  "article",
  "header",
  "footer",
  "li",
  "tr",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "pre",
]);
const BREAK_TAGS = new Set(["br", "hr", "tr"]);

interface TagName {
  name: string;
  closing: boolean;
}

/* Reads the element name at a `<` position, lowercased and without its slash. */
function readTagName(lower: string, open: number): TagName {
  let index = open + 1;
  const closing = lower[index] === "/";
  if (closing) index++;

  const start = index;
  while (index < lower.length && isNameByte(lower.codePointAt(index) ?? Number.NaN)) index++;

  return { name: lower.slice(start, index), closing };
}

/*
 * Finds where a tag ends, ignoring a `>` inside a quoted attribute value.
 *
 * `<div title="1 > 0">` is valid markup, and stopping at the first `>` leaks the
 * rest of the attribute into the text as if it were the page.
 */
function indexOfTagEnd(source: string, open: number): number {
  let quote = "";

  for (let index = open + 1; index < source.length; index++) {
    const char = source[index];
    if (quote) {
      if (char === quote) quote = "";
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ">") return index;
  }

  return -1;
}

/*
 * Finds the closing tag for one element name.
 *
 * The name has to end where the match ends: `</scripture>` inside a script is
 * not the end of that script, and treating it as one resumes reading in the
 * middle of the source and emits the rest of it as text.
 */
function indexOfClosingTag(lower: string, name: string, from: number): number {
  let cursor = from;

  while (cursor < lower.length) {
    const found = lower.indexOf(`</${name}`, cursor);
    if (found === -1) return -1;

    const after = lower.codePointAt(found + name.length + 2) ?? Number.NaN;
    // End of input, `>`, `/` or whitespace all close the name.
    if (Number.isNaN(after) || after === 62 || after === 47 || after <= 32) return found;
    cursor = found + 1;
  }

  return -1;
}

function isNameByte(code: number): boolean {
  // a-z (the copy is already lowered) or 0-9
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
}

function endsLine(tag: Readonly<TagName>): boolean {
  return tag.closing ? BLOCK_TAGS.has(tag.name) : BREAK_TAGS.has(tag.name);
}

/**
 * Decodes archived bytes with the capture's declared character set, falling back
 * to the one the document declares about itself.
 *
 * @param bytes - Body of the archived response
 * @param contentType - Content type the archive recorded for it

 *
 * @returns {string} The resulting string.
 */
export function decodeArchivedBody(bytes: Uint8Array, contentType?: string): string {
  return decodeBytes(bytes, charsetOf(contentType, bytes));
}

/**
 * Hex SHA-256 of an archived body, so two reads can be compared without the text.
 *
 * @param bytes - Body bytes, after transfer and content encodings are undone
 * @returns {string} Lowercase hex digest
 */
export function digestArchivedBody(bytes: Uint8Array): string {
  return sha256(bytes).toHex();
}

/**
 * The `body` field of a capture, filled only when the read asked for it.
 *
 * @param bytes - Body bytes the digest was taken from
 * @param options - Read options, whose `body` flag decides
 * @returns {{ body?: Uint8Array }} An object to spread into `ArchivedContent`
 */
export function requestedBody(
  bytes: Uint8Array,
  options: Readonly<ArchiveContentOptions>,
): { body?: Uint8Array } {
  return options.body ? { body: bytes } : {};
}

/**
 * Body and header fields of a capture, as the read asked for them.
 *
 * @param read - What the archive returned
 * @param options - Read options; `originHeaders: "only"` leaves the body fields empty
 * @returns {CapturedBody} Fields to spread into `ArchivedContent`
 */
export function capturedBody(
  read: CapturedBodyRead,
  options: Readonly<ArchiveContentOptions>,
): CapturedBody {
  if (!options.originHeaders) return readBody(read, options);
  const kept = read.originHeaders ? { originHeaders: read.originHeaders } : {};
  if (options.originHeaders === "only") return { content: "", bytes: 0, truncated: true, ...kept };
  return { ...readBody(read, options), ...kept };
}

function readBody(read: CapturedBodyRead, options: Readonly<ArchiveContentOptions>): CapturedBody {
  return {
    content: read.text,
    bytes: read.bytes,
    sha256: read.sha256,
    truncated: read.truncated,
    ...requestedBody(read.data, options),
  };
}

/* Picks the character set to decode with: the declared one, then the document's own. */
function charsetOf(contentType: string | undefined, bytes: Uint8Array): string | undefined {
  const declared = contentType ? CHARSET_PARAMETER.exec(contentType)?.[1] : undefined;
  if (declared) return declared;

  // Captures from before UTF-8 won routinely declare their encoding only in a
  // <meta> tag, and decoding those as UTF-8 mangles every accented character.
  const head = decodeBytes(bytes.subarray(0, 4096), "windows-1252");
  return META_CHARSET.exec(head)?.[1];
}

function decodeBytes(bytes: Uint8Array, charset?: string): string {
  if (charset) {
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch {
      /* An unknown label falls through to UTF-8. */
    }
  }
  return new TextDecoder("utf-8").decode(bytes);
}

function parseMementoDatetime(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return undefined;
  // Second precision, like every other timestamp this library reports: archives
  // record captures to the second, and a field that sometimes carries
  // milliseconds is a field callers have to normalize themselves.
  return parsed.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/* Reads a header from either a `Headers` instance or a plain record. */
function headerValue(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== "object") return undefined;

  const getter = (headers as { get?: unknown }).get;
  if (typeof getter === "function") {
    const value = (getter as (key: string) => string | null).call(headers, name);
    return value ?? undefined;
  }

  const record = headers as Record<string, unknown>;
  const key = Object.keys(record).find((candidate) => candidate.toLowerCase() === name);
  const value = key === undefined ? undefined : record[key];
  return typeof value === "string" ? value : undefined;
}

/*
 * Reads at most `maxBytes` of a body.
 *
 * A stream is the normal case; the buffer and string branches keep the helper
 * usable against hosts (and test doubles) that hand back an already-read body.
 */
async function readCappedBytes(
  data: unknown,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (typeof data === "string") {
    return sliceBytes(new TextEncoder().encode(data), maxBytes);
  }
  if (data instanceof Uint8Array) {
    return sliceBytes(data, maxBytes);
  }
  if (data instanceof ArrayBuffer) {
    return sliceBytes(new Uint8Array(data), maxBytes);
  }
  if (isReadableStream(data)) {
    return readStream(data, maxBytes);
  }
  if (data === undefined || data === null) {
    return { bytes: new Uint8Array(0), truncated: false };
  }
  throw new Error("Archive returned a body in a form this client cannot read");
}

function sliceBytes(
  bytes: Uint8Array,
  maxBytes: number,
): { bytes: Uint8Array; truncated: boolean } {
  return bytes.byteLength <= maxBytes
    ? { bytes, truncated: false }
    : { bytes: bytes.subarray(0, maxBytes), truncated: true };
}

function isReadableStream(value: unknown): value is ReadableStream<Uint8Array> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as ReadableStream<Uint8Array>).getReader === "function"
  );
}

async function readStream(
  stream: Readonly<ReadableStream<Uint8Array>>,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        truncated = true;
        break;
      }

      chunks.push(value);
      total += value.byteLength;
    }

    // A body that ends exactly on the cap is complete; one with a further chunk
    // waiting is not, and only a read tells the two apart.
    if (!truncated && total >= maxBytes) {
      const { done } = await reader.read();
      truncated = !done;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  return { bytes: concatBytes(chunks), truncated };
}

/* Locates the blank line separating a header block from what follows it. */
function indexOfBlankLine(
  bytes: Uint8Array,
  from: number,
): { start: number; end: number } | undefined {
  for (let index = from; index < bytes.length - 1; index++) {
    if (bytes[index] !== 10) continue; // \n

    if (bytes[index + 1] === 10) {
      return { start: index, end: index + 2 };
    }
    if (bytes[index + 1] === 13 && bytes[index + 2] === 10) {
      return { start: index - (bytes[index - 1] === 13 ? 1 : 0), end: index + 3 };
    }
  }
  return undefined;
}
