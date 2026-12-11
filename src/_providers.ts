import type { ArchiveOptions } from "./types.ts";

export interface WaybackOptions extends ArchiveOptions {
  /** CDX `collapse` defaults to `urlkey` for wildcard searches and `timestamp:4` for one page. `none` turns it off. */
  collapse?: string;
  filter?: string;
}

export type ArquivoOptions = ArchiveOptions;

export type WebarchivOptions = ArchiveOptions;

export type VefsafnOptions = ArchiveOptions;

export type OszkOptions = ArchiveOptions;

export type NlnzOptions = ArchiveOptions;

export interface ArchiveItOptions extends ArchiveOptions {
  collection: number | string;
  /** CDX `collapse`, off unless set; `none` keeps it off. */
  collapse?: string;
  filter?: string;
}

export interface ConiferOptions extends ArchiveOptions {
  user: string;
  collection: string;
}

export type ArchiveTodayOptions = ArchiveOptions;

export interface MementoOptions extends ArchiveOptions {
  /** Base URL of a Memento aggregator compatible with MemGator. */
  baseUrl?: string;
}

export interface PermaccOptions extends ArchiveOptions {
  apiKey: string; // API key is required for Perma.cc
}

export interface CommonCrawlOptions extends ArchiveOptions {
  collection?: string; // Identifier of the crawl collection (e.g. 'CC-MAIN-2023-50' or 'CC-MAIN-latest')
}

export type WebCiteOptions = ArchiveOptions;
