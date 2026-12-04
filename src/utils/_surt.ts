/**
 * SURT keys as the Common Crawl index sorts them: a port of Internet Archive's `surt` 0.3.1.
 *
 * Bytes are kept one per char (latin1), so escaping and comparison work on the URL's UTF-8 bytes.
 */

import { quote } from "./_utils.ts";

/** Characters `surt` leaves unescaped, on top of letters, digits and `_.-~`. */
const SAFE = new Set("!\"$&'()*+,-./:;<=>?@[\\]^_`{|}~");

const PATH_SESSIONS = [
  /^(.*\/)(\((?:[a-z]\([0-9a-z]{24}\))+\)\/)([^?]+\.aspx.*)$/i,
  /^(.*\/)(\([0-9a-z]{24}\)\/)([^?]+\.aspx.*)$/i,
];

const QUERY_SESSIONS = [
  /^(.*)(?:jsessionid=[0-9a-z]{32})(?:&(.*))?$/i,
  /^(.*)(?:phpsessid=[0-9a-z]{32})(?:&(.*))?$/i,
  /^(.*)(?:sid=[0-9a-z]{32})(?:&(.*))?$/i,
  /^(.*)(?:aspsessionid[a-z]{8}=[a-z]{24})(?:&(.*))?$/i,
  /^(.*)(?:cfid=[^&]+&cftoken=[^&]+)(?:&(.*))?$/i,
];

/** RFC 2396 appendix B, as `surt` narrows it: scheme, authority, path, query. */
const URI = /^(?:([a-z][a-z0-9+.-]*):)?(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?/i;

/** A URL split the way Python's `urlsplit` does it, bytes as latin1 chars. */
interface UrlParts {
  readonly scheme: string;
  readonly host?: string;
  readonly port?: number;
  readonly path?: string;
  readonly query?: string;
}

/**
 * The SURT key of a URL: `https://www.Example.com/A?b=1&a=2` gives `com,example)/a?a=2&b=1`.
 *
 * @param url - URL, with or without a scheme
 * @returns {string} The key the CDX index files sort by
 * @throws {TypeError} When the port is not a number from 0 to 65535
 */
export function surt(url: string): string {
  const parts = parse(toBytes(url));
  const query = canonicalQuery(parts.query);
  const tail = query === undefined ? "" : `?${query}`;
  if (parts.host === undefined) {
    const path = canonicalPath(parts.path, false) || (tail ? "/" : "");
    return fromBytes(`${parts.scheme}:${path}${tail}`);
  }
  const host = canonicalHost(parts.host).split(".").toReversed().join(",");
  const port =
    parts.port === undefined || parts.port === defaultPort(parts.scheme) ? "" : `:${parts.port}`;
  return fromBytes(`${host}${port})${canonicalPath(parts.path, true)}${tail}`);
}

/**
 * The index range a CDX `url` pattern covers, as pywb computes it.
 *
 * @param pattern - `example.com/page`, `example.com/*` or `*.example.com`
 * @returns {{ start: string; end: string }} Keys from `start` inclusive to `end` exclusive
 */
export function surtRange(pattern: string): { start: string; end: string } {
  if (pattern.startsWith("*.")) {
    const host = surt(pattern.slice(2)).split(")/")[0] ?? "";
    return { start: host.includes(",") ? `${host})/` : `${host},`, end: `${host}-` };
  }
  if (!pattern.endsWith("*")) {
    const key = surt(pattern);
    return { start: key, end: `${key}!` };
  }
  return prefixRange(pattern.slice(0, -1));
}

/* pywb's `prefix` match: the key with the URL's own trailing `/` or `?`, up to its successor. */
function prefixRange(url: string): { start: string; end: string } {
  let start = surt(url);
  if (url.endsWith("/") && !start.endsWith("/")) start += "/";
  if (url.endsWith("?") && !start.endsWith("?")) start += "?";
  const last = start.codePointAt(start.length - 1) ?? 0;
  return { start, end: start.slice(0, -1) + String.fromCodePoint(last + 1) };
}

/* `handyurl.parse`: trims, adds `http://`, splits, and lifts the host out of `http:////host`. */
function parse(raw: string): UrlParts {
  const [, scheme = "", netloc = "", path = "", query] = URI.exec(withScheme(raw)) ?? [];
  const authority = splitAuthority(netloc.replace(/:+$/, ""));
  const lifted =
    authority.host === undefined && scheme.startsWith("http") ? liftHost(path) : undefined;
  return { scheme, ...(lifted ?? { ...authority, path }), query };
}

/* `http:////host/page` keeps the host in the path; `surt` takes it back out. */
function liftHost(path: string): { host: string; path: string } | undefined {
  if (!path) return undefined;
  const [host = "", ...rest] = path.replace(/^\/+/, "").split("/");
  return { host, path: `/${rest.join("/")}` };
}

/* Tabs and newlines out, `http://` in front when there's no scheme, doubled `http://` once. */
function withScheme(raw: string): string {
  const url = raw.trim().replaceAll(/[\n\r\t]/g, "");
  const schemed = /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `http://${url}`;
  return schemed.replace(/^(https?:\/\/)+/i, "$1");
}

/* Python's `SplitResult.hostname` and `.port`. */
function splitAuthority(netloc: string): { host?: string; port?: number } {
  const hostport = netloc.slice(netloc.lastIndexOf("@") + 1);
  const bracket = /^\[([^\]]*)\](?::(.*))?$/.exec(hostport);
  const [host, port] = bracket
    ? [bracket[1] ?? "", bracket[2] ?? ""]
    : [hostport.split(":")[0] ?? "", hostport.split(":").slice(1).join(":")];
  return {
    ...(host ? { host: asciiLower(host) } : {}),
    ...(port ? { port: parsePort(port) } : {}),
  };
}

function parsePort(port: string): number {
  const value = /^\d+$/.test(port) ? Number(port) : Number.NaN;
  if (!(value >= 0 && value <= 65_535)) throw new TypeError(`Invalid port in URL: ${quote(port)}`);
  return value;
}

/* Google's host rules (IDNA, dots, an IP as one number), then Internet Archive's `www` strip. */
function canonicalHost(raw: string): string {
  let host = unescapeRepeatedly(raw);
  if (/[^\p{ASCII}]/u.test(host)) host = toAscii(host);
  host = host.replaceAll("..", ".").replaceAll(/^\.+|\.+$/g, "");
  if (/^\d+$/.test(host)) return numericIp(host);
  return escapeOnce(asciiLower(host)).replace(/^www\d*\./, "");
}

/* The IDNA form of a non-ASCII host, or the host as it was when it has none. */
function toAscii(host: string): string {
  try {
    return toBytes(new URL(`http://${fromBytes(host)}`).hostname);
  } catch {
    return host;
  }
}

/* `http://3232235521/` names 192.168.0.1; the low four bytes, as `surt` masks them. */
function numericIp(digits: string): string {
  const value = BigInt(digits) & 0xff_ff_ff_ffn;
  return [24n, 16n, 8n, 0n].map((shift) => String((value >> shift) & 0xffn)).join(".");
}

/* Without a host the path is free text, so its dot segments stay. */
function canonicalPath(raw: string | undefined, hasHost: boolean): string {
  const unescaped = unescapeRepeatedly(raw ?? "");
  let path = asciiLower(escapeOnce(hasHost ? normalizePath(unescaped) : unescaped));
  for (const pattern of PATH_SESSIONS) {
    const match = pattern.exec(path);
    if (match) path = (match[1] ?? "") + (match[3] ?? "");
  }
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

/* Dot segments resolved, empty segments dropped, a trailing slash kept. */
function normalizePath(path: string): string {
  if (!path) return "/";
  const kept: string[] = [];
  for (const segment of path.split("/").slice(1)) {
    if (segment === "..") {
      if (kept.length > 0) kept.pop();
      else kept.push(segment);
    } else if (segment !== ".") kept.push(segment);
  }
  const last = kept.pop();
  return `/${kept
    .filter(Boolean)
    .map((segment) => `${segment}/`)
    .join("")}${last ?? ""}`;
}

function canonicalQuery(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let query = escapeOnce(unescapeRepeatedly(raw));
  for (const pattern of QUERY_SESSIONS) {
    const match = pattern.exec(query);
    if (match) query = (match[1] ?? "") + (match[2] ?? "");
  }
  const sorted = alphaReorder(asciiLower(query));
  return sorted || undefined;
}

/* `a=2&b=1` order by name, then value; a bare name sorts before the same name with `=`. */
function alphaReorder(query: string): string {
  if (query.length <= 1) return query;
  const pairs = query.split("&").map((arg) => {
    const at = arg.indexOf("=");
    return at === -1 ? ([arg] as const) : ([arg.slice(0, at), arg.slice(at + 1)] as const);
  });
  pairs.sort(comparePairs);
  return pairs.map((pair) => pair.join("=")).join("&");
}

function comparePairs(a: readonly string[], b: readonly string[]): number {
  const name = compare(a[0] ?? "", b[0] ?? "");
  if (name !== 0) return name;
  if (a.length !== b.length) return a.length - b.length;
  return compare(a[1] ?? "", b[1] ?? "");
}

function compare(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function defaultPort(scheme: string): number | undefined {
  const lower = scheme.toLowerCase();
  if (lower === "http") return 80;
  return lower === "https" ? 443 : undefined;
}

/* `%XX` decoded until nothing changes, as `unquote_to_bytes` in a loop. */
function unescapeRepeatedly(value: string): string {
  let current = value;
  for (;;) {
    const next = current.replaceAll(/%([0-9a-f]{2})/gi, (_match, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    );
    if (next === current) return current;
    current = next;
  }
}

/* Everything outside printable ASCII, plus `%`, `#` and space, as uppercase `%XX`. */
function escapeOnce(value: string): string {
  let out = "";
  for (const char of value) {
    out += isSafe(char)
      ? char
      : `%${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

function isSafe(char: string): boolean {
  return /^[\w.~-]$/.test(char) || SAFE.has(char);
}

/* Python's `bytes.lower()` touches A to Z and nothing else. */
function asciiLower(value: string): string {
  return value.replaceAll(/[A-Z]+/g, (run) => run.toLowerCase());
}

function toBytes(value: string): string {
  return Array.from(new TextEncoder().encode(value), (byte) => String.fromCodePoint(byte)).join("");
}

function fromBytes(value: string): string {
  return new TextDecoder().decode(Uint8Array.from(value, (char) => char.codePointAt(0) ?? 0));
}
