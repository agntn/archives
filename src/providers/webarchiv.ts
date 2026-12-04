import { fetchData } from "../utils/_fetch.ts";
import type {
  ArchiveContentOptions,
  ArchiveContentResponse,
  ArchiveResponse,
  ArchivedPage,
  WebarchivMetadata,
} from "../types.ts";
import type { WebarchivOptions } from "../_providers.ts";
import {
  createContentErrorResponse,
  createContentResponse,
  createErrorResponse,
  createFetchOptions,
  createSuccessResponse,
  type FetchBodyPolicy,
  normalizeDomain,
  preferSameUrl,
  pywbCapture,
  type PywbCapture,
  pywbRow,
  readPlaybackCapture,
  requestedWindow,
  resolveRequestedTimestamp,
  selectCapture,
  waybackTimestampToISO,
} from "../utils/index.ts";
import { BaseProvider } from "./base-provider.ts";

const BASE_URL = "https://webarchiv.onb.ac.at";
const CONTENT_CAPTURE_LIMIT = 5;
const MALFORMED = "Webarchiv Österreich returned a malformed CDXJ record";
const RAW_REPLAY_PATH = /^\/web\/\d{4,14}id_\/https?:\/\/\S+$/u;
const REPLAY_POLICY = {
  assertURL(url: URL) {
    if (url.origin !== BASE_URL || !RAW_REPLAY_PATH.test(`${url.pathname}${url.search}`)) {
      throw new Error("Webarchiv Österreich replay left its raw playback endpoint");
    }
  },
  returnRejectedRedirect: true,
} satisfies FetchBodyPolicy;

/**
 * Narrows a target to one exact URL; a ported host keeps its scheme.
 *
 * @param value - The URL or domain asked for.
 * @param operation - What the target is for, named in the error.
 * @returns {string} The URL the index is asked for.
 */
function exactTarget(value: string, operation: string): string {
  const normalized = normalizeDomain(value, false).trim();
  if (!normalized) throw new Error(`Webarchiv Österreich ${operation} target must not be empty`);
  if (normalized.includes("*")) {
    throw new Error(
      operation === "content"
        ? "Reading archived content requires one exact URL, not a wildcard pattern"
        : "Webarchiv Österreich listings require one exact URL, not a wildcard pattern",
    );
  }
  const scheme = /^https?:\/\//iu.exec(normalized)?.[0];
  const address = scheme ? normalized.slice(scheme.length) : normalized;
  const target = address.search(/[/?#]/u) === -1 ? `${address}/` : address;
  // The index canonicalizes the scheme, but an HTTPS query can fail upstream.
  return `${scheme ?? "http://"}${target}`;
}

function parseCapture(line: string): PywbCapture | undefined {
  const match = /^\S+\s+(\S+)\s+(.+)$/u.exec(line);
  if (!match) throw new Error(MALFORMED);
  return pywbCapture(pywbRow(match[2], MALFORMED), match[1]);
}

function parseCaptures(raw: unknown): PywbCapture[] {
  const captures: PywbCapture[] = [];
  for (const line of String(raw).split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const capture = parseCapture(trimmed);
    if (capture) captures.push(capture);
  }
  return captures;
}

function supplementalMetadata(
  capture: Readonly<PywbCapture>,
): Pick<WebarchivMetadata, "mime" | "digest" | "length"> {
  return {
    ...(capture.mime ? { mime: capture.mime } : {}),
    ...(capture.digest ? { digest: capture.digest } : {}),
    ...(capture.length ? { length: capture.length } : {}),
  };
}

function metadata(capture: Readonly<PywbCapture>): WebarchivMetadata {
  return {
    provider: "webarchiv",
    timestamp: capture.timestamp,
    ...(capture.status === undefined ? {} : { status: capture.status }),
    ...supplementalMetadata(capture),
  };
}

function page(capture: Readonly<PywbCapture>): ArchivedPage {
  return {
    url: capture.url,
    timestamp: waybackTimestampToISO(capture.timestamp),
    snapshot: `${BASE_URL}/web/${capture.timestamp}/${capture.url}`,
    _meta: metadata(capture),
  };
}

async function fetchCaptures(
  params: Readonly<Record<string, string>>,
  options: Readonly<WebarchivOptions>,
): Promise<{ captures: PywbCapture[]; queryParams: unknown }> {
  const fetchOptions = await createFetchOptions(BASE_URL, params, {
    retries: options.retries,
    signal: options.signal,
    timeout: options.timeout,
    responseType: "text",
  });
  try {
    const raw: unknown = await fetchData("/web/cdx", fetchOptions);
    return { captures: parseCaptures(raw), queryParams: fetchOptions.params };
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "response" in error &&
      error.response instanceof Response &&
      error.response.status === 404
    ) {
      return { captures: [], queryParams: fetchOptions.params };
    }
    throw error;
  }
}

export class WebarchivProvider extends BaseProvider<WebarchivOptions> {
  readonly name = "Webarchiv Österreich";
  readonly slug = "webarchiv";

  async snapshots(
    url: string,
    reqOptions: Readonly<WebarchivOptions> = {},
  ): Promise<ArchiveResponse> {
    try {
      const options = await this.resolveOptions(reqOptions);
      const params = {
        url: exactTarget(url, "listing"),
        limit: String(options.limit ?? 1000),
        ...requestedWindow(options),
        ...(options.order === "newest" ? { reverse: "true" } : {}),
      };
      const { captures, queryParams } = await fetchCaptures(params, options);
      return createSuccessResponse(captures.map(page), "webarchiv", { queryParams });
    } catch (error) {
      return createErrorResponse(error, "webarchiv");
    }
  }

  override async content(
    url: string,
    reqOptions: Readonly<WebarchivOptions & ArchiveContentOptions> = {},
  ): Promise<ArchiveContentResponse> {
    try {
      const options = await this.resolveContentOptions(reqOptions);
      const target = exactTarget(url, "content");
      const wanted = resolveRequestedTimestamp(options.timestamp);
      const captures = await this.findCaptures(target, wanted, options);
      const capture = selectCapture(
        preferSameUrl(captures, url, (candidate) => candidate.url),
        wanted,
      );
      if (!capture) {
        return createContentErrorResponse(
          `No Webarchiv Österreich capture for ${target}${wanted ? ` near ${wanted}` : ""}`,
          "webarchiv",
          { requestedTimestamp: wanted || undefined },
        );
      }

      const content = await readPlaybackCapture({
        baseURL: BASE_URL,
        prefix: "/web",
        original: capture.url,
        stamp: capture.timestamp,
        provider: "webarchiv",
        captureStatus: capture.status,
        options,
        policy: REPLAY_POLICY,
      });
      const served =
        content._meta.timestamp === capture.timestamp
          ? {
              ...content,
              _meta: { ...content._meta, ...supplementalMetadata(capture) },
            }
          : content;
      return createContentResponse(served, "webarchiv", {
        requestedTimestamp: wanted || undefined,
      });
    } catch (error) {
      return createContentErrorResponse(error, "webarchiv");
    }
  }

  private async findCaptures(
    target: string,
    wanted: string,
    options: Readonly<WebarchivOptions>,
  ): Promise<PywbCapture[]> {
    const params: Record<string, string> = {
      url: target,
      limit: String(CONTENT_CAPTURE_LIMIT),
      reverse: "true",
    };
    if (wanted) params.to = wanted;

    const { captures } = await fetchCaptures(params, options);
    if (captures.length > 0 || !wanted) return captures;

    const { reverse: _reverse, to: _to, ...unbounded } = params;
    return (await fetchCaptures({ ...unbounded, from: wanted }, options)).captures;
  }
}

export default function webarchiv(initOptions: Readonly<WebarchivOptions> = {}): WebarchivProvider {
  return new WebarchivProvider(initOptions);
}
