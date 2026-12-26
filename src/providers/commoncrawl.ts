import { FetchError, fetchData } from "../utils/_fetch.ts";
import type { HttpHead } from "../utils/_content.ts";
import type {
  ArchiveContentOptions,
  ArchiveContentResponse,
  ArchiveOptions,
  ArchiveResponse,
  ArchivedPage,
  CommonCrawlMetadata,
} from "../types.ts";
import type { CommonCrawlOptions } from "../_providers.ts";
import {
  waybackTimestampToISO,
  cdxTarget,
  createContentErrorResponse,
  createContentResponse,
  createSuccessResponse,
  createErrorResponse,
  createFetchOptions,
  dechunkHttpBody,
  decodeArchivedBody,
  decodeContentEncoding,
  decompress,
  digestArchivedBody,
  isNoCaptureError,
  parseHttpHeaders,
  parseOriginHeaders,
  preferSameUrl,
  capturedBody,
  resolveMaxBytes,
  resolveRequestedTimestamp,
  selectCapture,
  splitWarcRecord,
  timestampLowerBound,
  timestampUpperBound,
  toWaybackTimestamp,
  withHeaderSlack,
  reverseSortQuery,
  listingPattern,
} from "../utils/index.ts";
import { BaseProvider } from "./base-provider.ts";
import { readCrawlTable, readIndexFiles, type CrawlFile } from "./_commoncrawl-files.ts";

const BASE_URL = "https://index.commoncrawl.org";
const DATA_BASE_URL = "https://data.commoncrawl.org";
/** What the CDX index answers, as a 404, for a URL it never captured. */
const NO_CAPTURES = "No Captures found";

/**
 * Captures pulled for one URL before the closest is picked locally.
 *
 * Wide enough that a URL crawled repeatedly in one crawl still arrives whole:
 * the ordering parameters below decide which rows come back, and this decides
 * whether the answer depends on them at all.
 */
const CONTENT_CAPTURE_LIMIT = 100;

/** One indexed capture, with the WARC coordinates its body is read from. */
interface CrawlCapture {
  url: string;
  timestamp: string;
  status?: number;
  mime?: string;
  digest?: string;
  filename: string;
  offset: string;
  length: string;
}

interface CrawlIndex {
  readonly collectionName: string;
  readonly indexName: string;
  readonly crawlWindow?: readonly string[];
  /** First and last capture of the crawl as archive digits, when collinfo dates it. */
  readonly from?: string;
  readonly to?: string;
}

interface CrawlContentRequest {
  readonly index: CrawlIndex;
  readonly wanted: string;
  readonly options: Readonly<ArchiveContentOptions>;
}

interface DatedCrawl extends CrawlIndex {
  readonly from: string;
  readonly to: string;
}

/** collinfo.json, newest crawl first, never empty once fetched. */
type CrawlList = readonly [CrawlIndex, ...CrawlIndex[]];

interface CrawlRecordBody {
  text: string;
  data: Uint8Array;
  bytes: number;
  sha256: string;
  truncated: boolean;
  status?: number;
  mime?: string;
  originHeaders: Readonly<Record<string, string>>;
}

interface CollinfoEntry {
  name?: string;
  "cdx-api"?: string;
  cdxApi?: string;
  from?: unknown;
  to?: unknown;
}

function indexName(collection: string): string {
  return collection.endsWith("-index") ? collection : `${collection}-index`;
}

function listingQuery(
  domain: string,
  options: Readonly<CommonCrawlOptions>,
): Record<string, string> {
  const params: Record<string, string> = {
    url: listingPattern(domain, options.order),
    output: "json",
    fl: "url,timestamp,status,mime,length,offset,filename,digest",
    collapse: "digest",
    limit: String(options.limit ?? 1000),
  };
  const from = resolveRequestedTimestamp(options.from, "from");
  const to = resolveRequestedTimestamp(options.to, "to");
  if (from) params.from = from;
  if (to) params.to = to;
  return { ...params, ...reverseSortQuery(options.order) };
}

function listingPage(
  record: Readonly<Record<string, string>>,
  collection: string,
): ArchivedPage | undefined {
  const isoTimestamp = waybackTimestampToISO(record["timestamp"] ?? "");
  if (!isoTimestamp) return undefined;
  const filename = record["filename"] ?? "";
  return {
    url: record["url"] ?? "",
    timestamp: isoTimestamp,
    snapshot: `${DATA_BASE_URL}/${filename}`,
    _meta: {
      timestamp: record["timestamp"],
      status: Number.parseInt(record["status"] || "0", 10),
      digest: record["digest"],
      mime: record["mime"],
      length: record["length"],
      offset: record["offset"],
      filename,
      collection,
      provider: "commoncrawl",
    } as CommonCrawlMetadata,
  };
}

function contentQuery(target: string, wanted: string): Record<string, string> {
  const params: Record<string, string> = {
    url: target,
    output: "json",
    fl: "url,timestamp,status,mime,length,offset,filename,digest",
    limit: String(CONTENT_CAPTURE_LIMIT),
  };
  if (wanted) {
    params.closest = timestampUpperBound(wanted);
    params.sort = "closest";
  } else {
    params.sort = "reverse";
  }
  return params;
}

function optionalCaptureFields(record: Readonly<Record<string, string>>): Partial<CrawlCapture> {
  const result: Partial<CrawlCapture> = {};
  const status = Number.parseInt(record["status"] ?? "", 10);
  if (Number.isFinite(status)) result.status = status;
  if (record["mime"]) result.mime = record["mime"];
  if (record["digest"]) result.digest = record["digest"];
  return result;
}

function crawlCapture(
  record: Readonly<Record<string, string>>,
  target: string,
): CrawlCapture | undefined {
  const timestamp = toWaybackTimestamp(record["timestamp"] ?? "");
  const filename = record["filename"];
  const offset = record["offset"];
  const length = record["length"];
  if (!timestamp || !filename || !offset || !length) return undefined;

  return {
    url: record["url"] ?? target,
    timestamp,
    filename,
    offset,
    length,
    ...optionalCaptureFields(record),
  };
}

function normalizeCdxApi(value: string): string {
  const path = value.startsWith("http") ? new URL(value).pathname : value;
  return path.startsWith("/") ? path.slice(1) : path;
}

function collinfoApi(entry: Readonly<CollinfoEntry>): string | undefined {
  const primary = entry["cdx-api"];
  return typeof primary === "string" && primary ? primary : entry.cdxApi;
}

function collinfoIndex(entry: Readonly<CollinfoEntry>): CrawlIndex | undefined {
  const api = collinfoApi(entry);
  if (typeof api === "string") {
    const path = normalizeCdxApi(api);
    const collectionName = path.endsWith("-index") ? path.slice(0, -"-index".length) : path;
    return { collectionName, indexName: path };
  }
  if (typeof entry.name !== "string") return undefined;
  return { collectionName: entry.name, indexName: indexName(entry.name) };
}

/* A collinfo date such as `2026-09-04T13:16:03` as fourteen archive digits. */
function crawlStamp(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const digits = value.replaceAll(/\D/g, "");
  return digits.length === 14 ? digits : undefined;
}

function collinfoCrawl(value: unknown): CrawlIndex | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const entry = value as CollinfoEntry;
  const index = collinfoIndex(entry);
  const from = crawlStamp(entry.from);
  const to = crawlStamp(entry.to);
  return index && from && to ? { ...index, from, to } : index;
}

function parseCollinfo(value: unknown): CrawlIndex[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry: unknown) => collinfoCrawl(entry))
    .filter((crawl): crawl is CrawlIndex => crawl !== undefined);
}

/* Crawls from the collections page, dated by the month their announcement names. */
function tableCrawls(crawls: ReadonlyArray<Readonly<CrawlFile>>): CrawlIndex[] {
  return crawls.map(({ name, from, to }) => ({
    collectionName: name,
    indexName: indexName(name),
    ...(from && to ? { from, to } : {}),
  }));
}

function isDated(crawl: Readonly<CrawlIndex>): crawl is DatedCrawl {
  return crawl.from !== undefined && crawl.to !== undefined;
}

function newestFirst(crawls: readonly DatedCrawl[]): DatedCrawl[] {
  return crawls.toSorted((a, b) => b.from.localeCompare(a.from));
}

/* The newest crawl that overlaps the window, or none when no crawl ran inside it. */
function crawlForWindow(crawls: CrawlList, from: string, to: string): CrawlIndex | undefined {
  if (!from && !to) return crawls[0];
  const dated = crawls.filter(isDated);
  if (dated.length === 0) return crawls[0];
  const lower = from ? timestampLowerBound(from) : "";
  const upper = to ? timestampUpperBound(to) : "99999999999999";
  const overlapping = newestFirst(
    dated.filter((crawl) => crawl.from <= upper && crawl.to >= lower),
  );
  const [selected] = overlapping;
  if (!selected) return undefined;
  return { ...selected, crawlWindow: overlapping.map((crawl) => crawl.collectionName) };
}

/* The newest crawl begun by the instant, else the oldest, the rule `selectCapture` applies to captures. */
function crawlForTimestamp(crawls: CrawlList, wanted: string): CrawlIndex {
  const dated = crawls.filter((crawl) => isDated(crawl));
  if (!wanted || dated.length === 0) return crawls[0];
  const bound = timestampUpperBound(wanted);
  const oldest = dated.toSorted((a, b) => a.from.localeCompare(b.from))[0];
  return newestFirst(dated.filter((crawl) => crawl.from <= bound))[0] ?? oldest ?? crawls[0];
}

function commonCrawlContentResponse(
  capture: Readonly<CrawlCapture>,
  record: Readonly<CrawlRecordBody>,
  request: CrawlContentRequest,
): ArchiveContentResponse {
  const {
    index: { collectionName: collection },
    wanted,
    options,
  } = request;
  const mime = record.mime ?? capture.mime;
  return createContentResponse(
    {
      url: capture.url,
      timestamp: waybackTimestampToISO(capture.timestamp),
      snapshot: `${DATA_BASE_URL}/${capture.filename}`,
      ...(mime ? { mime } : {}),
      ...capturedBody(record, options),
      _meta: {
        timestamp: capture.timestamp,
        status: record.status ?? capture.status,
        provider: "commoncrawl",
        collection,
        filename: capture.filename,
        offset: capture.offset,
        length: capture.length,
        ...(capture.digest ? { digest: capture.digest } : {}),
      },
    },
    "commoncrawl",
    { collection, requestedTimestamp: wanted || undefined },
  );
}

async function fetchIndexRecords(
  index: Readonly<CrawlIndex>,
  params: Readonly<Record<string, string>>,
  options: Readonly<ArchiveOptions>,
): Promise<{ records: Array<Record<string, string>>; queryParams: unknown }> {
  const fetchOptions = await createFetchOptions(BASE_URL, params, {
    retries: options.retries,
    signal: options.signal,
    timeout: options.timeout,
    responseType: "text",
    isExpectedFailure: (failure) => isNoCaptureError(failure, NO_CAPTURES),
  });
  try {
    const raw: unknown = await fetchData(`/${index.indexName}`, fetchOptions);
    return { records: parseIndexRecords(raw), queryParams: fetchOptions.params };
  } catch (error) {
    if (isNoCaptureError(error, NO_CAPTURES))
      return { records: [], queryParams: fetchOptions.params };
    const records = await orFiles(error, {
      read: () => readIndexFiles(index.collectionName, params, options),
      signal: options.signal,
    });
    return { records, queryParams: fetchOptions.params };
  }
}

/* A CDX server that never answered or answered 5xx; anything else is the caller's to see. */
function serverDown(error: unknown): error is FetchError {
  return error instanceof FetchError && (error.status === undefined || error.status >= 500);
}

/**
 * Answers from the index files when the CDX server is down, keeping its error if they fail too.
 *
 * @param error - What the CDX server threw
 * @param fallback - The same lookup against data.commoncrawl.org, and the call's signal
 * @param fallback.read - The lookup
 * @param fallback.signal - Cancels the call; an abort is passed on as it is
 * @returns {Promise<T>} What the index files say
 */
async function orFiles<T>(
  error: unknown,
  fallback: Readonly<{ read: () => Promise<T>; signal?: AbortSignal }>,
): Promise<T> {
  if (!serverDown(error)) throw error;
  try {
    return await fallback.read();
  } catch (failure) {
    fallback.signal?.throwIfAborted();
    const reason = failure instanceof Error ? failure.message : String(failure);
    throw new Error(`${error.message}; the index files failed too: ${reason}`, { cause: error });
  }
}

function decodedCrawlRecord(
  bytes: Uint8Array,
  head: Readonly<HttpHead>,
  limits: Readonly<{ truncated: boolean; maxBytes: number }>,
): Omit<CrawlRecordBody, "originHeaders"> {
  const { status, contentType } = head;
  const { maxBytes, truncated } = limits;
  const overflowed = bytes.byteLength > maxBytes;
  const body = overflowed ? bytes.subarray(0, maxBytes) : bytes;
  return {
    text: decodeArchivedBody(body, contentType),
    data: body,
    bytes: body.byteLength,
    sha256: digestArchivedBody(body),
    truncated: truncated || overflowed,
    ...(status === undefined ? {} : { status }),
    ...(contentType ? { mime: contentType.split(";")[0]?.trim().toLowerCase() } : {}),
  };
}

function parseByteRange(capture: Readonly<CrawlCapture>): { start: number; length: number } {
  const start = Number.parseInt(capture.offset, 10);
  const length = Number.parseInt(capture.length, 10);
  if (!Number.isFinite(start) || !Number.isFinite(length) || length <= 0) {
    throw new Error("Common Crawl index gave no usable byte range for this capture");
  }
  return { start, length };
}

/**
 * Common Crawl archive provider.
 */
export class CommonCrawlProvider extends BaseProvider<CommonCrawlOptions> {
  readonly name = "Common Crawl";
  readonly slug = "commoncrawl";

  /** Index lookups took up to 17.5 s in September 2026, and a busy one answers 504 after about 11 s. */
  protected override readonly defaultTimeout = 60_000;

  /**
   * Fetch archived snapshots from Common Crawl.

   *
   * @param domain - Domain.
   * @param reqOptions - Req Options.
   * @returns {Promise<ArchiveResponse>} A promise resolving to the operation result.
   */
  async snapshots(
    domain: string,
    reqOptions: Readonly<Partial<CommonCrawlOptions>> = {},
  ): Promise<ArchiveResponse> {
    let collectionName: string | undefined;

    try {
      const options = await this.resolveOptions(reqOptions);
      const from = resolveRequestedTimestamp(options.from, "from");
      const to = resolveRequestedTimestamp(options.to, "to");
      const index = await this.resolveIndex(options, (crawls) => crawlForWindow(crawls, from, to));
      if (!index) return createSuccessResponse([], "commoncrawl", { count: 0, crawlWindow: [] });
      const collection = index.collectionName;
      collectionName = collection;

      const { records, queryParams } = await fetchIndexRecords(
        index,
        listingQuery(domain, options),
        options,
      );
      const pages = records
        .map((record) => listingPage(record, collection))
        .filter((page): page is ArchivedPage => page !== undefined);

      return createSuccessResponse(pages, "commoncrawl", {
        collection,
        ...(index.crawlWindow && { crawlWindow: index.crawlWindow }),
        count: pages.length,
        queryParams,
      });
    } catch (error) {
      return createErrorResponse(error, "commoncrawl", { collection: collectionName });
    }
  }

  /**
   * Read the body of one archived capture from Common Crawl.
   *
   * Common Crawl has no playback host: the index gives the WARC file plus the
   * byte range of the record inside it, so the body is a range request against
   * that file, gzip-decoded, with the WARC and HTTP header blocks stripped off.

   *
   * @param url - Url.
   * @param reqOptions - Req Options.
   * @returns {Promise<ArchiveContentResponse>} A promise resolving to the operation result.
   */
  override async content(
    url: string,
    reqOptions: Readonly<Partial<CommonCrawlOptions> & ArchiveContentOptions> = {},
  ): Promise<ArchiveContentResponse> {
    let collectionName: string | undefined;

    try {
      const options = await this.resolveContentOptions(reqOptions);
      const target = cdxTarget(url, false);
      if (target.includes("*")) {
        throw new Error("Reading archived content requires one exact URL, not a wildcard pattern");
      }

      const wanted = resolveRequestedTimestamp(options.timestamp);
      const index = await this.resolveIndex(options, (crawls) => crawlForTimestamp(crawls, wanted));
      collectionName = index.collectionName;

      const request = { index, wanted, options };
      const captures = await this.findCaptures(target, request);
      const capture = selectCapture(
        preferSameUrl(captures, url, (candidate) => candidate.url),
        wanted,
      );
      if (!capture) {
        return createContentErrorResponse(
          `No Common Crawl capture for ${target} in ${collectionName}${wanted ? ` near ${wanted}` : ""}`,
          "commoncrawl",
          { collection: collectionName, requestedTimestamp: wanted || undefined },
        );
      }

      const record = await this.readRecord(capture, options);
      return commonCrawlContentResponse(capture, record, request);
    } catch (error) {
      return createContentErrorResponse(error, "commoncrawl", { collection: collectionName });
    }
  }

  /**
   * Resolves which crawl to query: the configured collection, or the one
   * `pick` chooses from what `collinfo.json` advertises.
   *
   * The endpoint names differ from the collection ids by an `-index` suffix, and
   * the two are reported separately because the collection id is what a caller
   * sees in the response while the endpoint name is what the query needs.
   *
   * @param options - Options.
   * @param pick - Chooses a crawl from collinfo.json, newest first.
   * @returns {Promise<T | CrawlIndex>} The crawl to query, or whatever `pick` returned instead.
   */
  private async resolveIndex<T extends CrawlIndex | undefined>(
    options: Readonly<Partial<CommonCrawlOptions>>,
    pick: (crawls: CrawlList) => T,
  ): Promise<T | CrawlIndex> {
    const configured = options.collection;
    if (configured && configured !== "CC-MAIN-latest") {
      return { collectionName: configured, indexName: indexName(configured) };
    }
    return pick(await this.fetchCrawls(options));
  }

  private async fetchCrawls(options: Readonly<Partial<CommonCrawlOptions>>): Promise<CrawlList> {
    const fetchOptions = await createFetchOptions(
      BASE_URL,
      {},
      {
        retries: options.retries,
        signal: options.signal,
        timeout: options.timeout,
      },
    );
    const crawls = await fetchData("/collinfo.json", fetchOptions).then(
      (response) => parseCollinfo(response),
      async (error: unknown) =>
        orFiles(error, {
          read: async () => tableCrawls(await readCrawlTable(options)),
          signal: options.signal,
        }),
    );
    const [newest, ...older] = crawls;
    if (!newest) throw new Error("Common Crawl collinfo.json returned no usable collection");
    return [newest, ...older];
  }

  /**
   * A frequently crawled URL needs enough rows to choose the closest capture.
   *
   * @param target - Exact URL to look up.
   * @param request - Crawl, timestamp and read options.
   * @returns {Promise<CrawlCapture[]>} Matching captures with their WARC coordinates.
   */
  private async findCaptures(
    target: string,
    request: CrawlContentRequest,
  ): Promise<CrawlCapture[]> {
    const { index, wanted, options } = request;
    const { records } = await fetchIndexRecords(index, contentQuery(target, wanted), options);
    return records
      .map((record) => crawlCapture(record, target))
      .filter((capture): capture is CrawlCapture => capture !== undefined);
  }

  /**
   * The byte range covers the WARC record, not just the archived response.
   *
   * @param capture - File and byte range from the index.
   * @param options - Body limit and request settings.
   * @returns {Promise<CrawlRecordBody>} The response inside the record.
   */
  private async readRecord(
    capture: Readonly<CrawlCapture>,
    options: Readonly<ArchiveContentOptions>,
  ): Promise<CrawlRecordBody> {
    const maxBytes = options.originHeaders === "only" ? 1 : resolveMaxBytes(options);
    const { start, length } = parseByteRange(capture);

    const fetchOptions = await createFetchOptions(
      DATA_BASE_URL,
      {},
      {
        responseType: "stream",
        retries: options.retries,
        signal: options.signal,
        timeout: options.timeout,
        headers: { range: `bytes=${start}-${start + length - 1}` },
      },
    );
    const segment: unknown = await fetchData(`/${capture.filename}`, fetchOptions);

    // The record's own headers sit in front of the body, so the decompression
    // cap has to leave room for them or a small body would come back empty.
    const record = await decompress(segment, withHeaderSlack(maxBytes), { maxInput: length });
    const parts = splitWarcRecord(record.bytes);
    if (!parts) {
      throw new Error("Common Crawl returned a record without a readable HTTP response");
    }

    const head = parseHttpHeaders(parts.httpHeaders);
    const originHeaders = parseOriginHeaders(parts.httpHeaders);
    if (options.originHeaders === "only") {
      const unread = decodedCrawlRecord(new Uint8Array(0), head, { truncated: true, maxBytes });
      return { ...unread, originHeaders };
    }

    // A record keeps the response as it travelled: framing first, then whatever
    // encoding the server applied. Reading the text means undoing both, in that
    // order, or the page comes back as noise that looks like a charset problem.
    const framed = /chunked/i.test(head.transferEncoding ?? "")
      ? dechunkHttpBody(parts.body)
      : parts.body;

    const decoded = await decodeContentEncoding(framed, head.contentEncoding, maxBytes);
    const body = decodedCrawlRecord(decoded.bytes, head, {
      truncated: record.truncated || decoded.truncated,
      maxBytes,
    });
    return { ...body, originHeaders };
  }
}

/* Parses the newline-delimited JSON the CDX index answers with. */
function parseIndexRecord(line: string): Record<string, string> {
  const parsed: unknown = JSON.parse(line);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new TypeError("Common Crawl index returned a non-object JSON record");
  }
  const record: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "string") record[key] = value;
  }
  return record;
}

function parseIndexRecords(raw: unknown): Array<Record<string, string>> {
  const text = typeof raw === "string" ? raw : String(raw);
  const records: Array<Record<string, string>> = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed) records.push(parseIndexRecord(trimmed));
  }
  return records;
}

export default function commonCrawl(
  initOptions: Readonly<Partial<CommonCrawlOptions>> = {},
): CommonCrawlProvider {
  return new CommonCrawlProvider(initOptions);
}
