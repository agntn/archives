import { fetchData } from "../utils/_fetch.ts";
import type {
  ArchiveContentOptions,
  ArchiveContentResponse,
  ArchiveResponse,
  ArchivedPage,
  ArchiveTodayMetadata,
} from "../types.ts";
import type { ArchiveTodayOptions } from "../_providers.ts";
import {
  createSuccessResponse,
  createErrorResponse,
  createContentErrorResponse,
  createContentResponse,
  fetchBody,
  isNoCaptureError,
  latestPossibleCapture,
  normalizeDomain,
  preferSameUrl,
  capturedBody,
  resolveRequestedTimestamp,
  selectCapture,
  waybackTimestampToISO,
  withUserAgent,
  orderPages,
} from "../utils/index.ts";
import { BaseProvider } from "./base-provider.ts";

interface ArchiveTodayCapture {
  url: string;
  snapshot: string;
  timestamp: string;
}

/** What the timemap answers, as a 404, for a URL Archive.today never captured. */
const NO_MEMENTOS = "no Mementos for the requested URI";
const ARCHIVE_TODAY_HOST = /^archive\.(?:fo|is|li|md|ph|today|vn)$/iu;
const ARCHIVE_TODAY_CAPTURE_PATH = /^\/\d{8,14}\/[^/]/u;
const ARCHIVE_TODAY_PLAYBACK_POLICY = {
  assertURL(url: URL) {
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username ||
      url.password ||
      !ARCHIVE_TODAY_HOST.test(url.hostname) ||
      !ARCHIVE_TODAY_CAPTURE_PATH.test(url.pathname)
    ) {
      throw new Error("Archive.today playback left its capture endpoint");
    }
  },
} as const;

function selectArchiveTodayCapture(
  pages: readonly ArchivedPage[],
  requestedUrl: string,
  wanted: string,
): ArchiveTodayCapture | undefined {
  const captures = pages.map((page) => ({
    url: page.url,
    snapshot: page.snapshot,
    timestamp: (page._meta as ArchiveTodayMetadata).hash,
  }));
  return selectCapture(
    preferSameUrl(captures, requestedUrl, (candidate) => candidate.url),
    wanted,
  );
}

function missingCaptureResponse(target: string, wanted: string): ArchiveContentResponse {
  const near = wanted ? ` near ${wanted}` : "";
  return createContentErrorResponse(
    `No Archive.today capture for ${target}${near}`,
    "archive-today",
    { requestedTimestamp: wanted || undefined },
  );
}

function isTimemap(body: string): boolean {
  return (
    /^\s*<https?:\/\/[^<>]+>;/iu.test(body) &&
    /(?:^|,)\s*<https?:\/\/[^<>]+>;\s*rel="(?:original|timemap)"/iu.test(body)
  );
}

function archiveTodayPage(
  match: readonly string[],
  target: string,
  position: number,
): ArchivedPage | undefined {
  const [, snapshotUrl, timestamp, origUrl, datetime] = match;
  if (!origUrl.includes(target)) return undefined;
  try {
    const parsedDate = new Date(datetime);
    const isoTimestamp = Number.isNaN(parsedDate.getTime())
      ? waybackTimestampToISO(timestamp)
      : parsedDate.toISOString();
    if (!isoTimestamp) return undefined;
    const originalUrl = origUrl.includes("://") ? origUrl : `https://${origUrl}`;
    return {
      url: originalUrl,
      timestamp: isoTimestamp,
      snapshot: snapshotUrl,
      _meta: { hash: timestamp, raw_date: datetime, position } as ArchiveTodayMetadata,
    };
  } catch (error) {
    console.error("Error parsing archive.today snapshot:", error);
    return undefined;
  }
}

/**
 * Archive.today archive provider. Uses the Memento timemap endpoint.
 */
export class ArchiveTodayProvider extends BaseProvider<ArchiveTodayOptions> {
  readonly name = "Archive.today";
  readonly slug = "archive-today";

  /** Not timed yet: on 2026-09-30 no connection to it completed, so this keeps the minute the timemap request had. */
  protected override readonly defaultTimeout = 60_000;

  /**
   * Fetch archived snapshots from Archive.today.

   *
   * @param domain - Domain.
   * @param reqOptions - Req Options.
   * @returns {Promise<ArchiveResponse>} A promise resolving to the operation result.
   */
  async snapshots(
    domain: string,
    reqOptions: Readonly<ArchiveTodayOptions> = {},
  ): Promise<ArchiveResponse> {
    const cleanDomain = normalizeDomain(domain, false);

    try {
      const options = await this.resolveOptions(reqOptions);
      const mementos = await this.fetchMementos(cleanDomain, options);
      const pages = options.order ? orderPages(mementos, options.order) : mementos;

      const limitedPages =
        typeof options.limit === "number" ? pages.slice(0, Math.max(0, options.limit)) : pages;

      return createSuccessResponse(limitedPages, "archive-today", {
        domain: cleanDomain,
        page: 1,
        empty: limitedPages.length === 0,
      });
    } catch (error) {
      return createErrorResponse(error, "archive-today", {
        domain: cleanDomain,
      });
    }
  }

  /**
   * Read the body of one archived capture from Archive.today.
   *
   * There is no raw-playback endpoint here: a snapshot URL serves the page as
   * Archive.today rendered it, so the body is that wrapper HTML rather than the
   * bytes the original site sent. The capture is chosen locally from the
   * timemap, the same way the other providers choose from their index.
   *
   * A capture answers with a `Memento-Datetime` header and the rate-limit and
   * CAPTCHA pages do not, so a body without one is refused as an error instead
   * of being cached for days as the page's content.
   *
   * Any `#fragment` is dropped from the URL up front: a fragment never travels
   * to the server, so the timemap answers for the bare URL, and a fragment kept
   * on this side would make every returned capture fail the match and read as
   * never archived. The same fragment-free form feeds the same-url narrowing,
   * which still wants the caller's scheme, so it is not the timemap target.

   *
   * @param url - Url.
   * @param reqOptions - Req Options.
   * @returns {Promise<ArchiveContentResponse>} A promise resolving to the operation result.
   */
  override async content(
    url: string,
    reqOptions: Readonly<Partial<ArchiveTodayOptions> & ArchiveContentOptions> = {},
  ): Promise<ArchiveContentResponse> {
    try {
      const options = await this.resolveContentOptions(reqOptions);
      const page = url.split("#", 1)[0];
      const target = normalizeDomain(page, false);
      if (target.includes("*")) {
        throw new Error("Reading archived content requires one exact URL, not a wildcard pattern");
      }

      const wanted = resolveRequestedTimestamp(options.timestamp);
      const mementos = await this.fetchMementos(target, options);
      const capture = selectArchiveTodayCapture(mementos, page, wanted);
      if (!capture) return missingCaptureResponse(target, wanted);

      const snapshotUrl = new URL(capture.snapshot);
      const body = await fetchBody(
        {
          baseURL: snapshotUrl.origin,
          path: `${snapshotUrl.pathname}${snapshotUrl.search}`,
          policy: ARCHIVE_TODAY_PLAYBACK_POLICY,
        },
        options,
      );
      if (!body.capturedAt) {
        throw new Error(
          "Archive.today answered without a Memento-Datetime header, which every capture carries; this is its bot-protection page, not the archived one",
        );
      }

      return createContentResponse(
        {
          url: capture.url,
          timestamp: body.capturedAt,
          snapshot: capture.snapshot,
          ...(body.mime ? { mime: body.mime } : {}),
          ...capturedBody({ ...body, originHeaders: undefined }, options),
          _meta: {
            timestamp: capture.timestamp,
            status: body.status,
            provider: "archive-today",
            rawSnapshot: body.url,
          },
        },
        "archive-today",
        { requestedTimestamp: wanted || undefined },
      );
    } catch (error) {
      return createContentErrorResponse(error, "archive-today");
    }
  }

  /**
   * Fetch and parse the Memento timemap for one domain or URL.
   *
   * A memento's `datetime` is not always something `Date` can read, but the
   * snapshot URL names the same instant, so its stamp is the fallback. Stamping
   * "now" instead would push the row above every real capture once a merged
   * response sorts newest-first; a row with no readable time at all is dropped.
   * So is a row stamped past the clock: the example.com timemap lists captures
   * from 2029 to 2035, and each one would read as the newest copy there is.
   *
   * The timemap labels its newest row `last memento` and a lone capture
   * `first last memento`, so the match takes any first/last qualifiers;
   * requiring a bare `memento` would drop the newest capture from every
   * listing. Fully qualified URLs stay exactly as the timemap recorded them:
   * scheme, duplicate path separators, and a trailing slash can all distinguish
   * one archived resource from another.
   *
   * A URL that was never captured has no timemap, and the endpoint says so with
   * a 404 and a fixed sentence. That answer is an empty list, not an outage;
   * any other failure still throws.

   *
   * @param target - Target.
   * @param options - Options.
   * @returns {Promise<ArchivedPage[]>} A promise resolving to the operation result.
   */
  private async fetchMementos(
    target: string,
    options: Readonly<ArchiveTodayOptions & ArchiveContentOptions>,
  ): Promise<ArchivedPage[]> {
    const baseURL = "https://archive.is";
    // Memento timemap: https://archive.is/timemap/http://example.com
    const fullUrl = target.includes("://") ? target : `http://${target}`;
    const timemapUrl = `/timemap/${fullUrl}`;

    let timemapResponse: string;
    try {
      timemapResponse = await fetchData(timemapUrl, {
        baseURL,
        signal: options.signal,
        retry: options.retries ?? 5,
        timeout: options.timeout,
        responseType: "text",
        headers: withUserAgent(),
      });
    } catch (error) {
      if (!isNoCaptureError(error, NO_MEMENTOS)) throw error;
      return [];
    }

    return parseTimemap(timemapResponse, target);
  }
}

function parseTimemap(body: string, target: string): ArchivedPage[] {
  const mementoRegex =
    /<(https?:\/\/archive\.(?:is|today|md|ph)\/([0-9]{8,14})\/((?:https?:\/\/)?[^>]+))>;\s*rel="(?:(?:first|last)\s+)*memento";\s*datetime="([^"]+)"/g;

  let match = isTimemap(body) ? mementoRegex.exec(body) : null;
  if (!match) {
    throw new Error(
      "Archive.today returned no readable timemap. Its bot protection may have blocked the request.",
    );
  }

  const pages: ArchivedPage[] = [];
  const latest = latestPossibleCapture();
  do {
    const page = archiveTodayPage(match, target, pages.length);
    if (page && Date.parse(page.timestamp) <= latest) {
      pages.push(page);
    }
  } while ((match = mementoRegex.exec(body)) !== null);

  return pages;
}

export default function archiveToday(
  initOptions: Readonly<ArchiveTodayOptions> = {},
): ArchiveTodayProvider {
  return new ArchiveTodayProvider(initOptions);
}
