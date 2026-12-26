/** Which end of a page's capture history a listing starts from. */
export type CaptureOrder = "newest" | "oldest";

export interface ArchiveOptions {
  // Pagination option
  limit?: number; // Maximum number of results to return
  signal?: AbortSignal; // Cancels in-flight provider requests

  /**
   * Earliest capture to list. Inclusive; Wayback-style digits (YYYY through
   * YYYYMMDDhhmmss) or an ISO 8601 date, and a partial stamp covers the whole
   * period it names. Providers that can narrow their own query do, the rest
   * are filtered after the fact, so the window holds across a fan-out.
   */
  from?: string;
  /** Latest capture to list; the window's other inclusive edge, same formats. */
  to?: string;
  /**
   * Which end of one page's history `limit` keeps, listed in that order. The target is a URL
   * with its scheme: a bare domain lists by URL, not time, and `snapshots()` throws for one.
   */
  order?: CaptureOrder;
  /** `_meta.cursor` of the previous page. Wayback pages with it; other providers don't. */
  cursor?: string;

  // Performance options
  concurrency?: number; // Maximum number of concurrent requests (default: 3)
  batchSize?: number; // Number of items to process in a single batch (default: 20)
  timeout?: number; // Request timeout in milliseconds (default: 10000)
  retries?: number; // Number of retry attempts for failed requests (default: 1)

  // Provider-specific authentication (can be overridden in provider-specific options)
  apiKey?: string; // Optional API key for providers that require authentication
}

// Base metadata interface with common properties
export interface ArchiveMetadata {
  [key: string]: unknown;
  timestamp?: string; // Original timestamp format from the provider
  status?: number; // HTTP status code of the archived page
}

// Provider-specific metadata definitions
export interface WaybackMetadata extends ArchiveMetadata {
  timestamp: string;
  status: number;
  /** Base32 SHA-1 of the archived body, the value `filter: "digest:…"` matches. */
  digest?: string;
  mime?: string;
  /** Size of the stored WARC or ARC record, compressed, in bytes. */
  length?: string;
  provider: string;
}

export interface ArquivoMetadata extends ArchiveMetadata {
  timestamp: string;
  status: number;
  mime?: string;
  digest?: string;
  length?: string;
  provider: "arquivo";
}

export interface WebarchivMetadata extends ArchiveMetadata {
  timestamp: string;
  status?: number;
  mime?: string;
  digest?: string;
  length?: string;
  provider: "webarchiv";
}

export interface VefsafnMetadata extends ArchiveMetadata {
  timestamp: string;
  status?: number;
  mime?: string;
  digest?: string;
  provider: "vefsafn";
}

export interface OszkMetadata extends ArchiveMetadata {
  timestamp: string;
  status?: number;
  mime?: string;
  digest?: string;
  length?: string;
  provider: "oszk";
}

export interface NlnzMetadata extends ArchiveMetadata {
  timestamp: string;
  status?: number;
  mime?: string;
  digest?: string;
  provider: "nlnz";
}

export interface CommonCrawlMetadata extends ArchiveMetadata {
  timestamp: string;
  status: number;
  digest?: string;
  mime?: string;
  length?: string;
  collection: string;
  provider: string;
}

export interface PermaccMetadata extends Omit<ArchiveMetadata, "status"> {
  guid: string;
  title?: string;
  status?: string; // Status for Permacc is string
  created_by?: string;
}

export interface ArchiveTodayMetadata extends ArchiveMetadata {
  hash: string;
  raw_date?: string;
  position?: number;
}

export interface MementoMetadata extends ArchiveMetadata {
  provider: "memento";
  archive: string;
  datetime: string;
}

export interface WebCiteMetadata extends ArchiveMetadata {
  requestId: string;
  position?: number;
}

export interface ArchivedPage {
  // Common fields for all providers
  url: string; // Original URL of the page
  timestamp: string; // ISO 8601 date format (YYYY-MM-DDTHH:mm:ss.sssZ)
  snapshot: string; // Direct URL to the archived version

  // Provider-specific metadata with improved typing
  _meta: ArchivedPageMetadata;
}

export interface ArchivedPageMetadata {
  // Common metadata fields
  timestamp?: string;
  status?: number | string;
  provider?: string;
  source?: string;
  /** `pinned`: read without the index. `after`: the capture postdates the time asked for. */
  selection?: "pinned" | "after";

  // Allow additional provider-specific metadata
  [key: string]: unknown;
}

// Per-provider record surfaced in combined responses when a provider does not
// implement the requested operation.
export interface UnsupportedProviderRecord {
  provider: string;
  reason: string;
}

/** How a read treats the origin's headers: beside the body, or in its place. */
export type OriginHeadersMode = "include" | "only";

// Options for reading one archived capture, on top of the shared ones.
export interface ArchiveContentOptions extends ArchiveOptions {
  /**
   * Capture to read, as archive digits or an ISO 8601 date. Omitted, the newest.
   * Nothing that old? The closest later capture comes back with `_meta.selection: "after"`.
   */
  timestamp?: string;
  // Hard cap on the bytes read from the archived body (default 2 MiB).
  maxBytes?: number;
  /** Also return the bytes read as `body`. */
  body?: boolean;
  /** Return the origin's response headers as `originHeaders`; `"only"` leaves the body unread. */
  originHeaders?: OriginHeadersMode;
}

/** One capture and its body as text. `body: true` adds the bytes the text was decoded from. */
export interface ArchivedContent {
  url: string; // Original URL that was archived
  timestamp: string; // ISO 8601 date of the capture actually returned
  snapshot: string; // URL the body was read from
  content: string; // Decoded body of the archived response, as text
  mime?: string; // Content type the archive reports for the capture
  bytes: number; // Bytes read from the body, after any cap
  /** Hex SHA-256 of those bytes, taken before charset decoding. */
  sha256?: string;
  truncated: boolean; // Body was cut off at maxBytes
  /** Those bytes themselves, present only when the read asked for `body`. */
  body?: Uint8Array;
  /** Headers the origin sent, lowercase names. Only when asked for, never from Archive.today. */
  originHeaders?: Readonly<Record<string, string>>;
  _meta: ArchivedPageMetadata;
}

export interface ArchiveContentResponse {
  success: boolean;
  content?: ArchivedContent;
  error?: string;

  // Set when the provider has no endpoint that returns archived page bodies.
  unsupported?: boolean;
  unsupportedReason?: string;

  _meta?: ResponseMetadata;
}

/** Rendering applied before two archived bodies are compared. */
export type ArchiveDiffFormat = "text" | "raw";

/** Bounds and rendering controls for {@link diffArchivedContent}. */
export interface ArchiveDiffOptions {
  /** Compare visible text by default, or decoded markup/source verbatim. */
  format?: ArchiveDiffFormat;
  /** Pair with endAnchor. Each must occur once per complete source. */
  startAnchor?: string;
  /** Stop before this unique marker. Requires a distinct startAnchor. */
  endAnchor?: string;
  /** Unchanged lines kept around each hunk. Defaults to 3. */
  context?: number;
  /** Elapsed time budget for the line diff algorithm. Defaults to 1000 ms. */
  timeout?: number;
  /** Maximum line edit distance considered before aborting. Defaults to 10 000. */
  maxEditLength?: number;
}

/** Capture identity retained beside a derived diff without copying its body. */
export interface ArchivedContentSummary {
  url: string;
  timestamp: string;
  snapshot: string;
  mime?: string;
  bytes: number;
  truncated: boolean;
  provider: string;
  /** Underlying archive host when the provider is an aggregator such as Memento. */
  archive?: string;
  /** The capture's own `_meta.selection`, so a diff can't hide a late `before`. */
  selection?: ArchivedPageMetadata["selection"];
}

/** A bounded line diff between two archived captures that preserves provenance. */
export interface ArchivedContentDiff {
  before: ArchivedContentSummary;
  after: ArchivedContentSummary;
  patch: string;
  additions: number;
  deletions: number;
  identical: boolean;
  /** When set, the verdict covers only what's between these markers. */
  anchors?: Readonly<{ startAnchor: string; endAnchor: string }>;
  /** True when either archived body was truncated before comparison. */
  partial: boolean;
  format: ArchiveDiffFormat;
  context: number;
}

// Type for response metadata
export interface ResponseMetadata {
  source: string;
  provider: string;
  errorDetails?: unknown;
  errorName?: string;
  queryParams?: Record<string, string>;
  /** Common Crawl indexes overlapping the window, newest first. Only the first was queried. */
  crawlWindow?: readonly string[];
  /** A merged listing can hide every Common Crawl hit behind another archive's newer captures. */
  commonCrawl?: { collection: string; count: number };
  unsupportedProviders?: UnsupportedProviderRecord[];
  [key: string]: unknown;
}

export interface ArchiveResponse {
  success: boolean;
  pages: ArchivedPage[];
  error?: string;

  // Set when the provider does not implement the requested operation
  // (e.g. WebCite has no list-by-domain API).
  unsupported?: boolean;
  unsupportedReason?: string;

  // Provider-specific metadata
  _meta?: ResponseMetadata;
}

export interface ArchiveProvider {
  name: string;
  slug?: string;
  /**
   * Initialization options the provider was created with. The aggregator reads
   * the listing window from them, because a provider without a window-aware
   * index has no way to apply its own init-level bounds.
   */
  readonly options?: ArchiveOptions;
  /** The index applies `from` and `to` itself, so a lone windowed listing keeps its limit. */
  readonly appliesWindow?: boolean;
  snapshots: (domain: string, options?: ArchiveOptions) => Promise<ArchiveResponse>;

  /**
   * Read the body of one archived capture.
   *
   * Optional: a provider that serves captures only through its own UI has no
   * such endpoint, and an aggregator reports a missing method the same way it
   * reports an explicit unsupported response.
   */
  content?: (url: string, options?: ArchiveContentOptions) => Promise<ArchiveContentResponse>;
}

/** A provider instance or the lazy provider promise accepted by an archive. */
export type ProviderReference = ArchiveProvider | Promise<ArchiveProvider>;

/**
 * Interface for Archive instances.
 * Defines the public API that all archive implementations must provide.
 */
export interface ArchiveInterface {
  // Configuration options
  readonly options?: ArchiveOptions;

  // Core methods
  snapshots(domain: string, options?: ArchiveOptions): Promise<ArchiveResponse>;
  getPages(domain: string, options?: ArchiveOptions): Promise<ArchivedPage[]>;
  content(url: string, options?: ArchiveContentOptions): Promise<ArchiveContentResponse>;
  getContent(url: string, options?: ArchiveContentOptions): Promise<ArchivedContent>;

  // Provider management
  use(provider: ProviderReference): Promise<ArchiveInterface>;
  useAll(providers: readonly ProviderReference[]): Promise<ArchiveInterface>;
}
