/** The Common Crawl index as files, for when its CDX server can't answer. */
import { fetchData, fetchResponse } from "../utils/_fetch.ts";
import { surtRange } from "../utils/_surt.ts";
import {
  createFetchOptions,
  decompress,
  quote,
  timestampLowerBound,
  timestampUpperBound,
} from "../utils/index.ts";
import type { ArchiveOptions } from "../types.ts";

const DATA_BASE_URL = "https://data.commoncrawl.org";
/** Bytes per ranged read of `cluster.idx`, about a hundred lines. */
const SLICE_BYTES = 16 * 1024;
/** Blocks read for one query, 3000 rows each. */
const MAX_BLOCKS = 10;
/** Reads of `cluster.idx` after the search; ten blocks fit in two. */
const MAX_SLICES = 4;
/** Ceiling for one decompressed block, which runs about 1.3 MB. */
const MAX_BLOCK_BYTES = 16 * 1024 * 1024;
const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

/** One `cluster.idx` line: the first key of a block and where the block sits. */
interface BlockLine {
  readonly key: string;
  readonly file: string;
  readonly offset: number;
  readonly length: number;
}

/** Complete lines of one ranged read, and where the next read picks up. */
interface IndexSlice {
  readonly lines: readonly BlockLine[];
  readonly next: number;
  /** Whether `next` starts a line; a read with no line break stops inside one. */
  readonly nextAligned: boolean;
  readonly size: number;
}

/** A key range, `start` inclusive and `end` exclusive. */
interface KeyRange {
  readonly start: string;
  readonly end: string;
}

/** Blocks that can hold the range, and whether they cover all of it. */
interface BlockSpan {
  readonly blocks: readonly BlockLine[];
  readonly complete: boolean;
}

/** A crawl from the collections page, dated by the month in its announcement. */
export interface CrawlFile {
  readonly name: string;
  readonly from?: string;
  readonly to?: string;
}

/**
 * Answers a CDX query from the published index files, the way the CDX server would.
 *
 * @param collection - Crawl id, such as `CC-MAIN-2024-46`
 * @param params - The query the CDX server got
 * @param options - Request options
 * @returns {Promise<Array<Record<string, string>>>} The rows the server would have sent
 */
export async function readIndexFiles(
  collection: string,
  params: Readonly<Record<string, string>>,
  options: Readonly<ArchiveOptions>,
): Promise<Array<Record<string, string>>> {
  if (!/^\w[\w.-]*$/.test(collection)) {
    throw new TypeError(`Common Crawl collection ${quote(collection)} is not a crawl id`);
  }
  const files = new IndexFiles(`/cc-index/collections/${collection}/indexes`, options);
  const range = surtRange(params.url ?? "");
  const span = await files.blocks(range);
  const enough = forwardLimit(params);
  const rows = await files.rows(span.blocks, { range, keep: inWindow(params) }, enough);
  if (!span.complete && (params.sort || rows.length < enough)) {
    throw new Error(
      `Common Crawl index files hold more than ${MAX_BLOCKS} blocks for ${quote(params.url ?? "")}; narrow the target or the window`,
    );
  }
  return applyQuery(rows, params);
}

/**
 * Lists the crawls from `cc-index/collections/index.html`, newest first.
 *
 * @param options - Request options
 * @returns {Promise<CrawlFile[]>} Every crawl the page names
 */
export async function readCrawlTable(options: Readonly<ArchiveOptions>): Promise<CrawlFile[]> {
  const page = await fetchData<string>(
    "/cc-index/collections/index.html",
    await createFetchOptions(
      DATA_BASE_URL,
      {},
      { ...requestOptions(options), responseType: "text" },
    ),
  );
  return parseCrawlTable(page);
}

/**
 * Reads crawl ids and dates from the table rows of the collections page.
 *
 * @param page - HTML of `cc-index/collections/index.html`
 * @returns {CrawlFile[]} Crawls in page order
 */
export function parseCrawlTable(page: string): CrawlFile[] {
  return [...page.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].flatMap(([, row = ""]) => {
    const [name = "", label = ""] = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(
      ([, cell = ""]) => cell.replaceAll(/<[^>]*>/g, "").trim(),
    );
    return /^CC-MAIN-[\w-]+$/.test(name) ? [{ name, ...announcedSpan(label) }] : [];
  });
}

/* "February/March 2024" spans both months, "Winter 2013" its whole year. */
function announcedSpan(label: string): { from?: string; to?: string } {
  const years = label.match(/\b(?:19|20)\d{2}\b/g);
  const first = years?.[0];
  const last = years?.at(-1);
  if (!first || !last) return {};
  const months = (
    label.toLowerCase().match(new RegExp(`\\b(?:${MONTHS.join("|")})\\b`, "g")) ?? []
  ).map((month) => MONTHS.indexOf(month) + 1);
  const opening = months[0] ?? 1;
  const closing = months.at(-1) ?? 12;
  const lastDay = new Date(Date.UTC(Number(last), closing, 0)).getUTCDate();
  return {
    from: `${first}${pad(opening)}01000000`,
    to: `${last}${pad(closing)}${pad(lastDay)}235959`,
  };
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function requestOptions(options: Readonly<ArchiveOptions>): ArchiveOptions {
  return { retries: options.retries, signal: options.signal, timeout: options.timeout };
}

/* Rows a plain forward listing needs; reversed and closest ones need the whole range. */
function forwardLimit(params: Readonly<Record<string, string>>): number {
  return params.sort ? Number.POSITIVE_INFINITY : limitOf(params);
}

function limitOf(params: Readonly<Record<string, string>>): number {
  const limit = Number.parseInt(params.limit ?? "", 10);
  return Number.isFinite(limit) && limit > 0 ? limit : Number.POSITIVE_INFINITY;
}

/* pywb's clamp to the `from`/`to` window, partial stamps padded to the period they name. */
function inWindow(
  params: Readonly<Record<string, string>>,
): (row: Readonly<Record<string, string>>) => boolean {
  const from = params.from ? timestampLowerBound(params.from) : "";
  const to = params.to ? timestampUpperBound(params.to) : "";
  return (row) => {
    const stamp = row.timestamp ?? "";
    return (!from || stamp >= from) && (!to || stamp <= to);
  };
}

/* pywb's order after the clamp: reverse, closest or plain limit. */
function applyQuery(
  kept: ReadonlyArray<Readonly<Record<string, string>>>,
  params: Readonly<Record<string, string>>,
): Array<Record<string, string>> {
  const limit = limitOf(params);
  if (params.sort === "reverse") return kept.slice(-limit).toReversed();
  if (params.sort === "closest" && params.closest) {
    const target = seconds(params.closest);
    return kept.toSorted((a, b) => distance(a, target) - distance(b, target)).slice(0, limit);
  }
  return kept.slice(0, limit);
}

function distance(row: Readonly<Record<string, string>>, target: number): number {
  return Math.abs(seconds(row.timestamp ?? "") - target);
}

/* warcio's `timestamp_to_sec`: a missing field is its period's end, the rest clamped. */
function seconds(stamp: string): number {
  const digits = stamp.length < 6 ? stamp + "299912".slice(stamp.length) : stamp;
  const year = field(digits, 0, [1900, 2999]);
  const month = field(digits, 4, [1, 12]);
  const day = field(digits, 6, [1, new Date(Date.UTC(year, month, 0)).getUTCDate()]);
  const [hour = 0, minute = 0, second = 0] = [8, 10, 12].map((start, index) =>
    field(digits, start, [0, index === 0 ? 23 : 59]),
  );
  return Date.UTC(year, month - 1, day, hour, minute, second) / 1000;
}

function field(digits: string, start: number, bounds: readonly [number, number]): number {
  const [min, max] = bounds;
  const width = start === 0 ? 4 : 2;
  const value = Number.parseInt(digits.slice(start, start + width), 10);
  if (digits.length < start + width || Number.isNaN(value)) return max;
  return Math.min(Math.max(value, min), max);
}

/** Ranged reads against one crawl's index directory. */
class IndexFiles {
  private readonly base: string;
  private readonly options: Readonly<ArchiveOptions>;

  constructor(base: string, options: Readonly<ArchiveOptions>) {
    this.base = base;
    this.options = options;
  }

  /**
   * Searches `cluster.idx` by halves for the blocks that can hold keys in the range.
   *
   * @param range - Keys wanted
   * @returns {Promise<BlockSpan>} The block before the range, then the ones inside it
   */
  async blocks(range: KeyRange): Promise<BlockSpan> {
    const { size } = await this.slice(0, true);
    let low = 0;
    let high = size;
    while (high - low > SLICE_BYTES) {
      const middle = Math.floor((low + high) / 2);
      const [line] = (await this.slice(middle, false)).lines;
      if (line !== undefined && line.key < range.start) low = middle;
      else high = middle;
    }
    return this.collect(low, range);
  }

  /**
   * Reads the rows in range and in the window from the blocks, stopping once `enough` are in.
   *
   * @param blocks - Blocks from {@link blocks}
   * @param query - Keys wanted and the window rows must fall in
   * @param query.range - Keys wanted
   * @param query.keep - The window
   * @param enough - Rows after which the rest can stay unread
   * @returns {Promise<Array<Record<string, string>>>} Rows in index order
   */
  async rows(
    blocks: readonly BlockLine[],
    query: Readonly<{ range: KeyRange; keep: (row: Readonly<Record<string, string>>) => boolean }>,
    enough: number,
  ): Promise<Array<Record<string, string>>> {
    const rows: Array<Record<string, string>> = [];
    for (const block of blocks) {
      if (rows.length >= enough) break;
      const lines = await this.block(block);
      rows.push(...lines.flatMap((line) => inRange(line, query.range)).filter(query.keep));
    }
    return rows;
  }

  /* Walks forward from `start` and keeps the last block before the range with those inside it. */
  private async collect(start: number, range: KeyRange): Promise<BlockSpan> {
    const found: BlockLine[] = [];
    let previous: BlockLine | undefined;
    let position = start;
    let aligned = start === 0;
    for (let reads = 0; reads < MAX_SLICES; reads++) {
      const slice = await this.slice(position, aligned);
      for (const line of slice.lines) {
        if (line.key >= range.end) return withPrevious(previous, found, true);
        if (line.key < range.start) previous = line;
        else found.push(line);
      }
      if (slice.next >= slice.size) return withPrevious(previous, found, true);
      if (found.length > MAX_BLOCKS) break;
      position = slice.next;
      aligned = slice.nextAligned;
    }
    return withPrevious(previous, found, false);
  }

  private async slice(offset: number, aligned: boolean): Promise<IndexSlice> {
    const response = await this.ranged("cluster.idx", offset, SLICE_BYTES);
    const size = totalSize(response.headers.get("content-range"));
    const text = new TextDecoder("latin1").decode(await response.arrayBuffer());
    return parseSlice(text, { offset, aligned, size });
  }

  private async block(block: BlockLine): Promise<string[]> {
    const response = await this.ranged(block.file, block.offset, block.length);
    const { bytes } = await decompress(response.body, MAX_BLOCK_BYTES, { maxInput: block.length });
    return new TextDecoder().decode(bytes).split("\n");
  }

  /* A whole file in place of the range would read as rows from the wrong block. */
  private async ranged(file: string, offset: number, length: number): Promise<Response> {
    const options = await createFetchOptions(DATA_BASE_URL, {}, requestOptions(this.options));
    const response = await fetchResponse(`${this.base}/${file}`, {
      ...options,
      headers: { ...options.headers, range: `bytes=${offset}-${offset + length - 1}` },
    });
    if (response.status !== 206) {
      await response.body?.cancel();
      throw new Error(`data.commoncrawl.org ignored the byte range on ${file}`);
    }
    return response;
  }
}

/* The file size after the slash in `Content-Range: bytes 0-16383/128581248`. */
function totalSize(contentRange: string | null): number {
  const size = /\/(\d+)$/.exec(contentRange ?? "")?.[1];
  if (!size) throw new Error("data.commoncrawl.org sent no size for cluster.idx");
  return Number(size);
}

/* Lines that start and end inside the read, with the offset the next read starts from. */
function parseSlice(
  text: string,
  at: Readonly<{ offset: number; aligned: boolean; size: number }>,
): IndexSlice {
  const first = at.aligned ? 0 : text.indexOf("\n") + 1;
  const reachedEnd = at.offset + text.length >= at.size;
  const end = reachedEnd ? text.length : text.lastIndexOf("\n") + 1;
  if ((!at.aligned && first === 0) || end <= first) {
    return { lines: [], next: at.offset + text.length, nextAligned: false, size: at.size };
  }
  const lines = text
    .slice(first, end)
    .split("\n")
    .flatMap((line) => parseBlockLine(line));
  return { lines, next: at.offset + end, nextAligned: true, size: at.size };
}

function parseBlockLine(line: string): BlockLine[] {
  const [key, file, offset, length] = line.split("\t");
  if (!key || !file || !/^cdx-\d+\.gz$/.test(file)) return [];
  const start = Number(offset);
  const bytes = Number(length);
  return Number.isSafeInteger(start) && Number.isSafeInteger(bytes) && bytes > 0
    ? [{ key, file, offset: start, length: bytes }]
    : [];
}

/* The first `MAX_BLOCKS`, with the block before the range, whose tail can hold its first keys. */
function withPrevious(
  previous: BlockLine | undefined,
  found: readonly BlockLine[],
  reachedEnd: boolean,
): BlockSpan {
  const blocks = previous ? [previous, ...found] : [...found];
  return {
    blocks: blocks.slice(0, MAX_BLOCKS),
    complete: reachedEnd && blocks.length <= MAX_BLOCKS,
  };
}

/* One `urlkey timestamp {json}` line as the CDX server's JSON row, when its key is in range. */
function inRange(line: string, range: KeyRange): Array<Record<string, string>> {
  if (line < range.start || line >= range.end) return [];
  const match = /^(\S+) (\d{14}) (\{.*\})$/.exec(line);
  return match
    ? [{ ...stringFields(match[3] ?? "{}"), urlkey: match[1] ?? "", timestamp: match[2] ?? "" }]
    : [];
}

/* A line that isn't JSON keeps its key and stamp and loses the rest. */
function stringFields(json: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null) return {};
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}
