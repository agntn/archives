import { version } from "../version.ts";
import { withTrailingSlash, withoutProtocol } from "ufo";
import type {
  ArchiveContentResponse,
  ArchiveOptions,
  ArchiveResponse,
  ArchivedContent,
  ArchivedPage,
  CaptureOrder,
  WaybackMetadata,
  ResponseMetadata,
} from "../types.ts";
import { getConfig } from "../config.ts";
import { timeoutMilliseconds, type FetchOptions } from "./_fetch.ts";
import { CAPTURE_ORDERS } from "../tool-contract.ts";

const ALLOWED_WAYBACK_TIMESTAMP_LENGTHS = new Set([4, 6, 8, 10, 12, 14]);

function requirePositiveInteger(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return value;
}

// Utility for parallel processing with concurrency control
export async function processInParallel<T, R>(
  items: readonly T[],
  processFunction: (item: T) => Promise<R>,
  options: Readonly<{ concurrency?: number; batchSize?: number }> = {},
): Promise<R[]> {
  const config = await getConfig();
  const concurrency = requirePositiveInteger(
    options.concurrency ?? config.performance.concurrency ?? 3,
    "concurrency",
  );
  const batchSize = requirePositiveInteger(
    options.batchSize ?? config.performance.batchSize ?? 20,
    "batchSize",
  );

  // Process small datasets directly
  if (items.length <= concurrency) {
    return Promise.all(items.map((item) => processFunction(item)));
  }

  // Process larger datasets with concurrency control
  const results: R[] = [];

  // Process in batches for better memory management
  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize);
    const batchResults = await processBatch(batch, concurrency);
    results.push(...batchResults);
  }

  return results;

  // Helper function to process a batch with concurrency limit
  async function processBatch(batch: readonly T[], limit: number): Promise<R[]> {
    const FAILED = Symbol("failed");
    const batchResults: Array<R | typeof FAILED> = Array.from(
      { length: batch.length },
      () => FAILED,
    );
    const executing: Set<Promise<void>> = new Set();

    for (let idx = 0; idx < batch.length; idx++) {
      const i = idx;
      const promise = processFunction(batch[i])
        .then((result) => {
          batchResults[i] = result;
        })
        .catch((error) => {
          console.error("Parallel processing error:", error);
        })
        .finally(() => {
          executing.delete(promise);
        });

      executing.add(promise);

      if (executing.size >= limit) {
        await Promise.race(executing);
      }
    }

    await Promise.all(executing);

    return batchResults.filter((r): r is R => r !== FAILED);
  }
}

interface WaybackDateParts {
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
  second: string;
}

function waybackDateParts(value: string): WaybackDateParts {
  return {
    year: value.slice(0, 4),
    month: value.length >= 6 ? value.slice(4, 6) : "01",
    day: value.length >= 8 ? value.slice(6, 8) : "01",
    hour: value.length >= 10 ? value.slice(8, 10) : "00",
    minute: value.length >= 12 ? value.slice(10, 12) : "00",
    second: value.length >= 14 ? value.slice(12, 14) : "00",
  };
}

function validWaybackDateParts(parts: Readonly<Record<keyof WaybackDateParts, number>>): boolean {
  return !(
    parts.month < 1 ||
    parts.month > 12 ||
    parts.day < 1 ||
    parts.day > 31 ||
    parts.hour > 23 ||
    parts.minute > 59 ||
    parts.second > 59
  );
}

function sameUtcDate(
  parsed: Readonly<Date>,
  parts: Readonly<Record<keyof WaybackDateParts, number>>,
): boolean {
  return (
    parsed.getUTCFullYear() === parts.year &&
    parsed.getUTCMonth() + 1 === parts.month &&
    parsed.getUTCDate() === parts.day &&
    parsed.getUTCHours() === parts.hour &&
    parsed.getUTCMinutes() === parts.minute &&
    parsed.getUTCSeconds() === parts.second
  );
}

/**
 * Converts a Wayback Machine timestamp to ISO8601 format
 * Supports CDX precisions: YYYY, YYYYMM, YYYYMMDD, YYYYMMDDhh,
 * YYYYMMDDhhmm, YYYYMMDDhhmmss.
 * @param timestamp Wayback timestamp
 * @returns {string} ISO8601 formatted timestamp, or empty string if invalid
 */
export function waybackTimestampToISO(timestamp: string): string {
  const value = timestamp.trim();

  if (!/^\d+$/.test(value)) {
    return "";
  }

  if (!ALLOWED_WAYBACK_TIMESTAMP_LENGTHS.has(value.length)) {
    return "";
  }

  const parts = waybackDateParts(value);
  const numbers = {
    year: Number.parseInt(parts.year, 10),
    month: Number.parseInt(parts.month, 10),
    day: Number.parseInt(parts.day, 10),
    hour: Number.parseInt(parts.hour, 10),
    minute: Number.parseInt(parts.minute, 10),
    second: Number.parseInt(parts.second, 10),
  };
  if (!validWaybackDateParts(numbers)) return "";

  const iso = `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}Z`;
  const parsed = new Date(
    Date.UTC(
      numbers.year,
      numbers.month - 1,
      numbers.day,
      numbers.hour,
      numbers.minute,
      numbers.second,
    ),
  );
  return sameUtcDate(parsed, numbers) ? iso : "";
}

/** A real URL scheme; ufo's `hasProtocol` also accepts `host:port`, which would lose the host. */
const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//iu;

/** `host:80` or `host:443` in front of the path, with the HTTP(S) scheme when one is written. */
const DEFAULT_PORT = /^(?:(https?):\/\/)?[^/?#:]+:(80|443)(?=[/?#]|$)/iu;

/**
 * Drops `:80` from HTTP or a bare host and `:443` from HTTPS; any other port names another site.
 * @param url - URL or bare host, possibly with a port
 * @returns {string} The URL without a default port
 */
export function withoutDefaultPort(url: string): string {
  const match = DEFAULT_PORT.exec(url);
  if (!match) return url;
  const [authority, scheme, port] = match;
  const defaultPort = scheme?.toLowerCase() === "https" ? "443" : "80";
  if (port !== defaultPort) return url;
  return url.slice(0, authority.length - port.length - 1) + url.slice(authority.length);
}

/**
 * Normalizes a domain string for search queries
 * @param domain The domain or URL to normalize
 * @param appendWildcard Whether a bare host should use prefix matching
 * @returns {string} Normalized domain string
 */
export function normalizeDomain(domain: string, appendWildcard = true): string {
  // Only the scheme says which port is the default, so the port goes before it does.
  const portless = withoutDefaultPort(domain);
  const normalizedDomain = SCHEME.test(portless) ? withoutProtocol(portless) : portless;

  // Create URL pattern for search if requested
  if (!appendWildcard || domain.includes("*")) {
    return normalizedDomain;
  }

  const suffixStart = normalizedDomain.search(/[/?#]/);
  const isBareHost = suffixStart === -1 || /^\/+$/u.test(normalizedDomain.slice(suffixStart));

  return isBareHost ? withTrailingSlash(normalizedDomain) + "*" : normalizedDomain;
}

/** `host:port` up front, which the CDX server's `surt` reads as a scheme when none is written. */
const PORTED_HOST = /^[^/?#:*]+:\d+(?=[/?#]|$)/u;

/**
 * The CDX `url` for a target; a ported host keeps its scheme, or `surt` reads the host as one.
 * @param target - Domain or URL
 * @param appendWildcard - Whether a bare host should use prefix matching
 * @returns {string} The value for the index's `url` parameter
 */
export function cdxTarget(target: string, appendWildcard = true): string {
  const normalized = normalizeDomain(target, appendWildcard);
  if (!PORTED_HOST.test(normalized)) return normalized;
  return `${SCHEME.exec(target)?.[0] ?? "http://"}${normalized}`;
}

/**
 * Quotes a value for an error, also escaping the C1, bidi and line separators JSON keeps.
 *
 * @param value - Value the caller sent
 * @returns {string} The value as a JSON string with those characters as escapes
 */
export function quote(value: string): string {
  return JSON.stringify(value).replaceAll(
    /[\u007F-\u009F\p{Cf}\p{Zl}\p{Zp}]/gu,
    (char) => `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`,
  );
}

/**
 * Whether a value from outside TypeScript names an order.
 * @param value - Value to check
 * @returns {boolean} True for `newest` and `oldest`
 */
export function isCaptureOrder(value: string): value is CaptureOrder {
  const orders: readonly CaptureOrder[] = CAPTURE_ORDERS;
  return orders.some((order) => order === value);
}

/**
 * Refuses an order a domain or wildcard can't keep: its CDX index runs by URL, then by time.
 * @param target - Domain or URL, as `snapshots()` got it
 * @param order - Requested order, if any
 */
export function assertOrder(target: string, order: string | undefined): void {
  if (order === undefined) return;
  if (!isCaptureOrder(order)) {
    throw new TypeError(`Unknown order ${quote(order)}. Available: ${CAPTURE_ORDERS.join(", ")}.`);
  }
  if (pattern(target, order).includes("*")) {
    throw new TypeError(
      `order needs a page URL: ${quote(target)} lists every page under it, sorted by URL rather than by time. Write the page with its scheme (https://example.com/ for a home page), or drop order and narrow the domain with from and to.`,
    );
  }
}

/**
 * The index pattern for a listing, so a provider called directly refuses what `snapshots()` does.
 * @param target - Domain or URL, as `snapshots()` got it
 * @param order - Requested order, if any
 * @returns {string} The pattern for the index's `url` parameter
 */
export function listingPattern(target: string, order: CaptureOrder | undefined): string {
  assertOrder(target, order);
  return pattern(target, order);
}

/**
 * The pattern, unchecked; ordered, a URL with its scheme means that one page alone.
 * @param target - Domain or URL
 * @param order - Requested order, if any
 * @returns {string} The pattern for the index's `url` parameter
 */
function pattern(target: string, order: CaptureOrder | undefined): string {
  return cdxTarget(target, !(order && SCHEME.test(target.trim())));
}

/** A day of clock skew is ordinary; the years ahead some timemaps list are not. */
const MAX_CAPTURE_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

/**
 * The latest stamp a real capture can carry right now; anything later is a clock error.
 * @returns {number} Milliseconds since the epoch
 */
export function latestPossibleCapture(): number {
  return Date.now() + MAX_CAPTURE_CLOCK_SKEW_MS;
}

/**
 * Sorts pages by capture time; captures of the same second keep the archive's order.
 * @param pages - Pages to sort
 * @param order - Which end comes first
 * @returns {ArchivedPage[]} A sorted copy
 */
export function orderPages(pages: readonly ArchivedPage[], order: CaptureOrder): ArchivedPage[] {
  const sign = order === "newest" ? -1 : 1;
  return pages.toSorted((a, b) => sign * (captureTime(a.timestamp) - captureTime(b.timestamp)));
}

/**
 * The pywb `sort=reverse` parameter, which turns one URL's index newest first.
 * @param order - Requested order, if any
 * @returns {Record<string, string>} The parameter, or nothing when the index's own order serves
 */
export function reverseSortQuery(order: CaptureOrder | undefined): Record<string, string> {
  return order === "newest" ? { sort: "reverse" } : {};
}

/**
 * An unparseable stamp sorts as the epoch rather than turning the comparator into NaN.
 * @param timestamp - A capture's ISO timestamp
 * @returns {number} Milliseconds since the epoch
 */
function captureTime(timestamp: string): number {
  return Date.parse(timestamp) || 0;
}

/**
 * Creates a standardized success response object
 * @param pages Array of archived pages
 * @param source Source identifier for the provider
 * @param metadata Additional metadata to include
 * @returns {ArchiveResponse} Standardized ArchiveResponse object
 */
export function createSuccessResponse(
  pages: readonly ArchivedPage[],
  source: string,
  metadata: Readonly<Record<string, unknown>> = {},
): ArchiveResponse {
  return {
    success: true,
    pages: pages.map((page) => ({
      ...page,
      _meta: { ...page._meta, provider: source },
    })),
    _meta: {
      source,
      provider: source,
      ...metadata,
    } as ResponseMetadata,
  };
}

/**
 * Creates a standardized response object signalling that the provider does
 * not implement the requested operation. Use when the operation is outside
 * the provider's API surface (e.g. WebCite has no list-by-domain endpoint),
 * not when the operation failed at runtime.
 *
 * @param reason - Human-readable explanation of why the operation is unsupported.
 * @param source - Provider slug (mirrored to `_meta.source` and `_meta.provider`).
 * @param metadata - Extra fields merged into `_meta`.

 *
 * @returns {ArchiveResponse} The operation result.
 */
export function createUnsupportedResponse(
  reason: string,
  source: string,
  metadata: Readonly<Record<string, unknown>> = {},
): ArchiveResponse {
  return {
    success: false,
    pages: [],
    unsupported: true,
    unsupportedReason: reason,
    _meta: {
      source,
      provider: source,
      ...metadata,
    } as ResponseMetadata,
  };
}

/**
 * Creates a standardized error response object
 * @param error Error object, message, or unknown value
 * @param source Source identifier for the provider
 * @param metadata Additional metadata to include
 * @returns {ArchiveResponse} Standardized ArchiveResponse error object
 */
export function createErrorResponse(
  error: unknown,
  source: string,
  metadata: Readonly<Record<string, unknown>> = {},
): ArchiveResponse {
  return {
    success: false,
    pages: [],
    error: toErrorMessage(error),
    _meta: {
      source,
      provider: source,
      errorDetails: error,
      errorName: error instanceof Error ? error.name : "UnknownError",
      ...metadata,
    } as ResponseMetadata,
  };
}

const MAX_CAUSE_DEPTH = 8;

/**
 * Reduces a thrown value of unknown shape to one message, causes included.
 *
 * @param error - Error.
 * @returns {string} The resulting string.
 */
export function toErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return typeof error === "string" ? error : String(error);

  let message = error.message;
  for (const cause of causeChain(error)) {
    const part = describeCause(cause);
    if (part && !message.includes(part)) message = message ? `${message}: ${part}` : part;
  }
  return message;
}

/**
 * Walks `error.cause`, where `fetch failed` keeps its DNS, TLS or connect reason.
 *
 * @param error - Error.
 * @yields {unknown} Each cause once, outermost first.
 */
function* causeChain(error: Readonly<Error>): Generator<unknown> {
  const seen = new Set<unknown>([error]);
  let cause = error.cause;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && cause !== undefined && !seen.has(cause); depth++) {
    seen.add(cause);
    yield cause;
    cause = cause instanceof Error ? cause.cause : undefined;
  }
}

/**
 * Renders one cause as `CODE: message`, leaving out a code the message names.
 *
 * @param cause - Cause.
 * @returns {string} The resulting string.
 */
function describeCause(cause: unknown): string {
  if (!(cause instanceof Error)) return String(cause);
  const text =
    cause.message ||
    (cause instanceof AggregateError
      ? cause.errors
          .map((inner: unknown) => (inner instanceof Error ? inner.message : String(inner)))
          .join("; ")
      : "");
  const { code } = cause as { code?: unknown };
  if (typeof code !== "string" || text.includes(code)) return text;
  return text ? `${code}: ${text}` : code;
}

/**
 * Whether a thrown request error is an archive's way of saying the URL was
 * never captured. Some indexes answer 404 with a fixed message instead of an
 * empty list, so a missing page would otherwise read as an outage. Only the
 * archive's own wording counts: every other 404 keeps meaning failure.
 *
 * @param error - Error thrown by the request.
 * @param marker - Text the archive puts in its no-capture body.
 * @returns {boolean} True for a 404 whose body carries the marker.
 */
export function isNoCaptureError(error: unknown, marker: string): boolean {
  if (!error || typeof error !== "object") return false;
  const { status, statusCode, data } = error as {
    status?: unknown;
    statusCode?: unknown;
    data?: unknown;
  };
  if (status !== 404 && statusCode !== 404) return false;
  const body = typeof data === "string" ? data : data ? JSON.stringify(data) : "";
  return body.includes(marker);
}

/**
 * Creates a standardized success response for a read archived body.
 *
 * @param content - The capture that was read
 * @param source - Provider slug (mirrored to `_meta.source` and `_meta.provider`)
 * @param metadata - Extra fields merged into `_meta`

 *
 * @returns {ArchiveContentResponse} The operation result.
 */
export function createContentResponse(
  content: ArchivedContent,
  source: string,
  metadata: Readonly<Record<string, unknown>> = {},
): ArchiveContentResponse {
  return {
    success: true,
    content,
    _meta: {
      source,
      provider: source,
      ...metadata,
    } as ResponseMetadata,
  };
}

/**
 * Creates a content response signalling that the provider has no endpoint
 * returning archived page bodies. Use for a structural gap in the provider's
 * API surface, not for a body that failed to load.
 *
 * @param reason - Human-readable explanation of why the operation is unsupported
 * @param source - Provider slug
 * @param metadata - Extra fields merged into `_meta`

 *
 * @returns {ArchiveContentResponse} The operation result.
 */
export function createUnsupportedContentResponse(
  reason: string,
  source: string,
  metadata: Readonly<Record<string, unknown>> = {},
): ArchiveContentResponse {
  return {
    success: false,
    unsupported: true,
    unsupportedReason: reason,
    _meta: {
      source,
      provider: source,
      ...metadata,
    } as ResponseMetadata,
  };
}

/**
 * Creates a standardized error response for a body that could not be read.
 *
 * @param error - Error object, message, or unknown value
 * @param source - Provider slug
 * @param metadata - Extra fields merged into `_meta`

 *
 * @returns {ArchiveContentResponse} The operation result.
 */
export function createContentErrorResponse(
  error: unknown,
  source: string,
  metadata: Readonly<Record<string, unknown>> = {},
): ArchiveContentResponse {
  return {
    success: false,
    error: toErrorMessage(error),
    _meta: {
      source,
      provider: source,
      errorDetails: error,
      errorName: error instanceof Error ? error.name : "UnknownError",
      ...metadata,
    } as ResponseMetadata,
  };
}

interface ExpectedFailure {
  /** Tells an answer, like a "no captures" 404, from a failure. Answers stay out of the log. */
  isExpectedFailure?: (failure: Readonly<{ status: number; data: string }>) => boolean;
}

/**
 * Request options every archive call starts from; a bad timeout fails here, before any request.
 *
 * @param baseURL Base URL for the API
 * @param params Query parameters
 * @param options Request options, plus the shared archive options they come from
 * @returns {Promise<FetchOptions>} Options for `fetchData` or `fetchResponse`
 */
export async function createFetchOptions(
  baseURL: string,
  params: Readonly<Record<string, unknown>> = {},
  options: Readonly<FetchOptions & ArchiveOptions & ExpectedFailure> = {},
): Promise<FetchOptions> {
  const config = await getConfig();
  const timeout = options.timeout ?? config.performance.timeout;
  timeoutMilliseconds(timeout);

  return {
    method: "GET",
    baseURL,
    params,
    retry: options.retry ?? options.retries ?? config.performance.retries,
    retryDelay: options.retryDelay ?? 300,
    retryStatusCodes: options.retryStatusCodes,
    onResponseError: ({ method, url, status, data }) => {
      if (options.isExpectedFailure?.({ status, data })) return;
      console.error(`[fetch error] ${method} ${url} failed with status ${status}`);
    },
    signal: options.signal,
    redirect: options.redirect,
    responseType: options.responseType,
    timeout,
    headers: withUserAgent(options.headers),
  };
}

/** How every request introduces itself; the Wayback CDX API answers 400 to a request without one. */
export const USER_AGENT = `@agntn/archives/${version} (+https://github.com/agntn/archives)`;

/**
 * Adds the package User-Agent to a header set unless the caller chose one.
 *
 * Node and browsers send a default User-Agent; Cloudflare Workers and other
 * fetch runtimes send none, and some archives refuse such requests outright.
 * Caller keys keep their spelling, so a provider's `Authorization` stays as written.
 *
 * @param headers - Headers the caller already set
 * @returns {Record<string, string>} The same headers with a User-Agent guaranteed
 */
export function withUserAgent(
  headers?: Readonly<Record<string, string>> | Headers,
): Record<string, string> {
  const merged: Record<string, string> = {};
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      merged[key] = value;
    });
  } else if (headers) {
    Object.assign(merged, headers);
  }
  if (!Object.keys(merged).some((key) => key.toLowerCase() === "user-agent")) {
    merged["user-agent"] = USER_AGENT;
  }
  return merged;
}

/**
 * Merges initial options with request options, preferring request options
 * @param initOptions Initial options provided during provider creation
 * @param reqOptions Request-specific options
 * @returns {Promise<T>} Merged options object
 */
export async function mergeOptions<T extends ArchiveOptions>(
  initOptions: Partial<T> = {},
  reqOptions: Partial<T> = {},
): Promise<T> {
  const config = await getConfig();
  const defaultOptions = {
    concurrency: config.performance.concurrency,
    batchSize: config.performance.batchSize,
    timeout: config.performance.timeout,
    retries: config.performance.retries,
  };

  // Create merged options with all properties preserved
  const merged = {
    ...defaultOptions,
    ...initOptions,
    ...reqOptions,
  } as T;

  requirePositiveInteger(merged.concurrency ?? config.performance.concurrency ?? 3, "concurrency");
  requirePositiveInteger(merged.batchSize ?? config.performance.batchSize ?? 20, "batchSize");

  return merged;
}

/**
 * Maps CDX server API response rows to ArchivedPage objects.
 * @param dataRows Array of rows from CDX API, excluding header.
 * @param snapshotBaseUrl Base URL for snapshot (including path segment).
 * @param options Batch size and the provider to credit for each capture.
 * @returns {Promise<ArchivedPage[]>} Array of ArchivedPage objects.
 */
export async function mapCdxRows(
  dataRows: readonly (readonly string[])[],
  snapshotBaseUrl: string,
  options: {
    readonly providerSlug?: string;
    readonly batchSize?: ArchiveOptions["batchSize"];
  } = {},
): Promise<ArchivedPage[]> {
  const { providerSlug = "wayback" } = options;
  const config = await getConfig();

  const batchSize = requirePositiveInteger(
    options.batchSize ?? config.performance.batchSize ?? 20,
    "batchSize",
  );

  // For small datasets, process directly without batching
  if (dataRows.length <= batchSize) {
    return dataRows
      .map((row) => rowToArchivedPage(row))
      .filter((page): page is ArchivedPage => page !== undefined);
  }

  // For larger datasets, process in batches for better memory usage
  const results: ArchivedPage[] = [];

  for (let i = 0; i < dataRows.length; i += batchSize) {
    const batch = dataRows.slice(i, i + batchSize);
    results.push(
      ...batch
        .map((row) => rowToArchivedPage(row))
        .filter((page): page is ArchivedPage => page !== undefined),
    );
  }

  return results;

  // Helper function to convert a row to an ArchivedPage
  function rowToArchivedPage([rawUrl, rawTimestamp, rawStatus, ...optional]: readonly string[]):
    | ArchivedPage
    | undefined {
    const originalUrl = rawUrl ?? "";
    const timestampRaw = rawTimestamp ?? "";
    const isoTimestamp = waybackTimestampToISO(timestampRaw);
    if (!isoTimestamp) return undefined;

    const snapUrl = `${snapshotBaseUrl}/${timestampRaw}/${originalUrl}`;
    return {
      url: originalUrl,
      timestamp: isoTimestamp,
      snapshot: snapUrl,
      _meta: {
        timestamp: timestampRaw,
        status: Number.parseInt(rawStatus ?? "0", 10),
        provider: providerSlug,
        ...optionalCdxFields(optional),
      } as WaybackMetadata,
    };
  }
}

/**
 * Digest, MIME type and length columns, minus the `-` CDX writes for an unknown value.
 * @param columns - The row cells after `statuscode`.
 * @returns {Pick<WaybackMetadata, "digest" | "mime" | "length">} The fields the row knows.
 */
function optionalCdxFields(
  columns: readonly string[],
): Pick<WaybackMetadata, "digest" | "mime" | "length"> {
  const [digest, mime, length] = columns;
  const known = (value: string | undefined): value is string =>
    value !== undefined && value !== "" && value !== "-";
  return {
    ...(known(digest) ? { digest } : {}),
    ...(known(mime) ? { mime } : {}),
    ...(known(length) ? { length } : {}),
  };
}
