import { fetchData } from "../utils/_fetch.ts";
import type {
  ArchiveContentOptions,
  ArchiveContentResponse,
  ArchiveResponse,
  ArchivedPage,
} from "../types.ts";
import type { WaybackOptions } from "../_providers.ts";
import {
  cdxTarget,
  createContentErrorResponse,
  createContentResponse,
  createSuccessResponse,
  createErrorResponse,
  createFetchOptions,
  mapCdxRows,
  preferSameUrl,
  readPlaybackCapture,
  requestedWindow,
  collapseParam,
  resolveRequestedTimestamp,
  selectCapture,
  unwrapSnapshotUrl,
  toWaybackTimestamp,
  listingPattern,
} from "../utils/index.ts";
import { BaseProvider } from "./base-provider.ts";
import { pageRequest, readPage } from "./_wayback-cursor.ts";

/** One capture as the CDX index describes it. */
interface CdxCapture {
  original: string;
  timestamp: string;
  status?: number;
}

const BASE_URL = "https://web.archive.org";

/**
 * A negative limit asks CDX for the last rows instead of the first, still oldest first.
 * @param options - Request options
 * @returns {string} The `limit` parameter
 */
function waybackLimit(options: Readonly<WaybackOptions>): string {
  const limit = options.limit ?? 1000;
  return options.order === "newest" && limit > 0 ? `-${limit}` : String(limit);
}

function waybackQuery(domain: string, options: Readonly<WaybackOptions>): Record<string, string> {
  const url = listingPattern(domain, options.order);
  const multiplePages = url.endsWith("*") || url.startsWith("*.");
  const params: Record<string, string> = {
    url,
    output: "json",
    fl: "original,timestamp,statuscode,digest,mimetype,length,urlkey",
    ...collapseParam(options.collapse, multiplePages ? "urlkey" : "timestamp:4"),
  };
  if (options.filter !== undefined) params.filter = options.filter;
  return { ...params, ...requestedWindow(options) };
}

/** A resume key only moves forward, so newest first has no next page. */
const NEWEST_CURSOR =
  "A Wayback cursor only continues a listing oldest first with a positive limit: drop order=newest, or drop the cursor";

/** One listing page as CDX answered it. */
interface Listing {
  rows: (readonly string[])[];
  sent: Record<string, string>;
  cursor?: string;
  exhausted?: boolean;
}

/**
 * Fetches one CDX answer.
 * @param query - Query parameters
 * @param options - Request options
 * @returns {Promise<unknown>} The parsed body
 */
async function queryCdx(
  query: Readonly<Record<string, string>>,
  options: Readonly<WaybackOptions>,
): Promise<unknown> {
  const fetchOptions = await createFetchOptions(BASE_URL, query, {
    retries: options.retries,
    signal: options.signal,
    timeout: options.timeout,
  });
  return fetchData("/cdx/search/cdx", fetchOptions);
}

/**
 * Lists one page: through a resume key oldest first, else in one plain query.
 * @param params - CDX query without a limit
 * @param options - Request options
 * @returns {Promise<Listing>} The rows, the query sent, and where the rows stop
 */
async function fetchListing(
  params: Readonly<Record<string, string>>,
  options: Readonly<WaybackOptions>,
): Promise<Listing> {
  const limit = options.limit ?? 1000;
  if (options.order === "newest" || !Number.isSafeInteger(limit) || limit < 1) {
    return fetchPlain(params, options);
  }
  const request = await pageRequest(params, {
    limit,
    ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
  });
  const page = await readPage(await queryCdx(request.params, options), request);
  return { ...page, sent: request.params };
}

/**
 * Lists in one query with no cursor: newest first, or under a limit CDX takes as is.
 * @param params - CDX query without a limit
 * @param options - Request options
 * @returns {Promise<Listing>} The rows and the query sent
 * @throws {Error} When a cursor came along, which this listing can't continue
 */
async function fetchPlain(
  params: Readonly<Record<string, string>>,
  options: Readonly<WaybackOptions>,
): Promise<Listing> {
  if (options.cursor !== undefined) throw new Error(NEWEST_CURSOR);
  const sent = { ...params, limit: waybackLimit(options) };
  const response = await queryCdx(sent, options);
  const rows = Array.isArray(response) ? (response as string[][]).slice(1) : [];
  return { rows: options.order === "newest" ? rows.toReversed() : rows, sent };
}

/**
 * Wayback Machine archive provider.
 */
export class WaybackProvider extends BaseProvider<WaybackOptions> {
  readonly name = "Internet Archive Wayback Machine";
  readonly slug = "wayback";

  /** CDX narrows a listing to `from` and `to` itself, so a window keeps the limit. */
  readonly appliesWindow = true;

  /** CDX lookups took 11 to 57 s in September 2026, past the ten second default. */
  protected override readonly defaultTimeout = 60_000;

  /**
   * Fetch archived snapshots from the Internet Archive Wayback Machine.
   *
   * The window bounds are normalized here too, not only in `Archive.snapshots`:
   * the provider is a public export, and CDX does not read a raw ISO date as an
   * instant.

   *
   * @param domain - Domain.
   * @param reqOptions - Req Options.
   * @returns {Promise<ArchiveResponse>} A promise resolving to the operation result.
   */
  async snapshots(
    domain: string,
    reqOptions: Readonly<WaybackOptions> = {},
  ): Promise<ArchiveResponse> {
    try {
      const options = await this.resolveOptions(reqOptions);
      const params = waybackQuery(domain, options);
      const { rows, sent, cursor, exhausted } = await fetchListing(params, options);
      const pages: ArchivedPage[] = await mapCdxRows(rows, `${BASE_URL}/web`, {
        batchSize: options.batchSize,
      });

      return createSuccessResponse(pages, "wayback", {
        queryParams: sent,
        ...(cursor === undefined ? {} : { cursor }),
        ...(exhausted === undefined ? {} : { exhausted }),
      });
    } catch (error) {
      return createErrorResponse(error, "wayback");
    }
  }

  /**
   * Read the body of one archived capture from the Wayback Machine.
   *
   * Two steps, because the archive answers them at different endpoints: CDX says
   * which capture exists at the requested instant, and the playback endpoint
   * replays that capture's original bytes. A full URL with a full timestamp
   * already names its capture, so the replay still runs when CDX is down and
   * `_meta.selection` reads `pinned`.

   *
   * @param url - Url.
   * @param reqOptions - Req Options.
   * @returns {Promise<ArchiveContentResponse>} A promise resolving to the operation result.
   */
  override async content(
    url: string,
    reqOptions: Readonly<Partial<WaybackOptions> & ArchiveContentOptions> = {},
  ): Promise<ArchiveContentResponse> {
    try {
      const options = await this.resolveContentOptions(reqOptions);
      const target = cdxTarget(url, false);
      if (target.includes("*")) {
        throw new Error("Reading archived content requires one exact URL, not a wildcard pattern");
      }

      const wanted = resolveRequestedTimestamp(options.timestamp);
      let captures: CdxCapture[];
      try {
        captures = await this.findCaptures(target, wanted, options);
      } catch (error) {
        return await this.readPinned(pinnedCapture(url, wanted), error, options);
      }

      const capture = selectCapture(
        preferSameUrl(captures, url, (candidate) => candidate.original),
        wanted,
      );
      if (!capture) {
        return createContentErrorResponse(
          `No Wayback capture for ${target}${wanted ? ` near ${wanted}` : ""}`,
          "wayback",
          { requestedTimestamp: wanted || undefined },
        );
      }

      const content = await readPlaybackCapture({
        baseURL: BASE_URL,
        prefix: "/web",
        original: capture.original,
        stamp: capture.timestamp,
        provider: "wayback",
        captureStatus: capture.status,
        options,
      });

      return createContentResponse(content, "wayback", {
        requestedTimestamp: wanted || undefined,
      });
    } catch (error) {
      return createContentErrorResponse(error, "wayback");
    }
  }

  /*
   * A full timestamp on a full URL names one capture, so an index that cannot
   * answer is not needed to read it, provided the archive serves that very
   * stamp. Anything less precise, or a substituted capture, still needs the
   * index to choose, and its failure stays the answer.
   */
  private async readPinned(
    pinned: PinnedCapture | undefined,
    indexError: unknown,
    options: Readonly<ArchiveContentOptions>,
  ): Promise<ArchiveContentResponse> {
    if (!pinned || options.signal?.aborted) throw indexError;

    const content = await readPlaybackCapture({
      baseURL: BASE_URL,
      prefix: "/web",
      original: pinned.original,
      stamp: pinned.stamp,
      provider: "wayback",
      options,
      meta: { selection: "pinned" },
    });
    // The archive redirects a stamp it never captured, or a URL it keeps under
    // another spelling, to the nearest capture it holds. Choosing that capture is
    // the index's job, so a replay that moved leaves the index failure as the answer.
    const { rawSnapshot } = content._meta;
    const served = unwrapSnapshotUrl(typeof rawSnapshot === "string" ? rawSnapshot : "");
    if (served.timestamp && (served.timestamp !== pinned.stamp || served.url !== pinned.original)) {
      throw indexError;
    }

    return createContentResponse(content, "wayback", { requestedTimestamp: pinned.stamp });
  }

  /**
   * Lists the captures worth considering for one URL.
   *
   * `limit=-5` asks CDX for the newest few rather than the oldest, which is what
   * an unqualified request means; the second query runs only when the archive
   * holds nothing at or before the requested instant, and finds the closest
   * capture after it.

   *
   * @param target - Target.
   * @param wanted - Wanted.
   * @param options - Options.
   * @returns {Promise<CdxCapture[]>} A promise resolving to the operation result.
   */
  private async findCaptures(
    target: string,
    wanted: string,
    options: Readonly<Partial<WaybackOptions> & ArchiveContentOptions>,
  ): Promise<CdxCapture[]> {
    const params: Record<string, string> = {
      url: target,
      output: "json",
      fl: "original,timestamp,statuscode",
      limit: "-5",
    };
    if (options.filter !== undefined) params.filter = options.filter;
    if (wanted) params.to = wanted;

    const captures = await this.queryCaptures(params, options);
    if (captures.length > 0 || !wanted) return captures;

    // Without dropping `to`, the second query asks for the window that just came
    // back empty and the later capture is never found.
    const { to: _bounded, ...unbounded } = params;
    return this.queryCaptures({ ...unbounded, from: wanted, limit: "5" }, options);
  }

  private async queryCaptures(
    params: Readonly<Record<string, string>>,
    options: Readonly<ArchiveContentOptions>,
  ): Promise<CdxCapture[]> {
    const fetchOptions = await createFetchOptions(BASE_URL, params, {
      retries: options.retries,
      signal: options.signal,
      timeout: options.timeout,
    });

    type WaybackResponse = [string[], ...string[][]];
    const response = (await fetchData("/cdx/search/cdx", fetchOptions)) as WaybackResponse;
    if (!Array.isArray(response) || response.length <= 1) return [];

    const captures: CdxCapture[] = [];
    for (const [original, timestamp, statuscode] of response.slice(1)) {
      const stamp = toWaybackTimestamp(timestamp ?? "");
      if (!stamp || !original) continue;

      const status = Number.parseInt(statuscode ?? "", 10);
      captures.push({
        original,
        timestamp: stamp,
        ...(Number.isFinite(status) ? { status } : {}),
      });
    }

    return captures;
  }
}

interface PinnedCapture {
  readonly original: string;
  readonly stamp: string;
}

/* The capture a full URL and a full 14-digit timestamp name without the index. */
function pinnedCapture(url: string, wanted: string): PinnedCapture | undefined {
  const original = url.trim();
  if (!/^\d{14}$/u.test(wanted) || !/^https?:\/\//iu.test(original)) return undefined;
  return { original, stamp: wanted };
}

export default function wayback(initOptions: Readonly<WaybackOptions> = {}): WaybackProvider {
  return new WaybackProvider(initOptions);
}
