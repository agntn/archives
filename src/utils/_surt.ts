/**
 * SURT keys as the Common Crawl CDX server sorts them.
 *
 * A TypeScript rewrite of `org.archive.url` from IIPC webarchive-commons (Apache-2.0, see
 * `licenses/webarchive-commons.txt`). Where Python `surt` keys differently, the server's keys win.
 * Strings hold one UTF-8 byte per char.
 */

import { quote } from "./_utils.ts";

/** The parts a key needs; an empty `host` means none. */
interface HandyUrl {
  readonly scheme: string;
  readonly host: string;
  readonly port?: number;
  readonly path: string;
  readonly query?: string;
}

/** RFC 2396 appendix B, minus the fragment. */
const RFC2396 = /^(?:([a-z][\d+.a-z-]*):)?(?:\/\/([^#/?]*))?([^#?]*)(?:\?([^#]*))?/i;

/** ASP.NET session ids in a path, as group 1. */
const PATH_SESSIONS = [
  /^.*\/(\((?:[a-z]\([\da-z]{24}\))+\)\/)[^?]+\.aspx.*$/di,
  /^.*\/(\([\da-z]{24}\)\/)[^?]+\.aspx.*$/di,
];

/** Query session ids, with what surrounds them in groups 1 and 2. */
const QUERY_SESSIONS = [
  /^(.*)jsessionid=[\da-z]{32}(?:&(.*))?$/i,
  /^(.*)phpsessid=[\da-z]{32}(?:&(.*))?$/i,
  /^(.*)sid=[\da-z]{32}(?:&(.*))?$/i,
  /^(.*)aspsessionid[a-z]{8}=[a-z]{24}(?:&(.*))?$/i,
  /^(.*)cfid=[^&]+&cftoken=[^&]+(?:&(.*))?$/i,
];

const DEFAULT_PORTS = new Map([
  ["http", 80],
  ["https", 443],
]);

/**
 * The SURT key of a URL: `https://www.Example.com/A?b=1&a=2` gives `com,example)/a?a=2&b=1`.
 * Anything starting with `filedesc` comes back raw, host or not, as the indexers key it.
 *
 * @param url - URL, with or without a scheme
 * @returns {string} The key the CDX index files sort by
 * @throws {TypeError} When the port is not a number from 0 to 65535
 */
export function surt(url: string): string {
  if (!url) return "-";
  if (url.startsWith("filedesc")) return url;
  return fromBytes(key(canonicalize(parse(toBytes(url)))));
}

/**
 * The index range a CDX `url` pattern covers, as the CDX server works it out.
 *
 * @param pattern - `example.com/page`, `example.com/*` or `*.example.com`
 * @returns {{ start: string; end: string }} Keys from `start` inclusive to `end` exclusive
 */
export function surtRange(pattern: string): { start: string; end: string } {
  if (pattern.startsWith("*.")) return domainRange(pattern.slice(2));
  if (pattern.endsWith("*")) return prefixRange(pattern.slice(0, -1));
  const start = surt(pattern);
  return { start, end: `${start}!` };
}

/* Every host under a domain; a bare TLD starts at `com,`. */
function domainRange(domain: string): { start: string; end: string } {
  const host = surt(domain).split(")/")[0] ?? "";
  return { start: host.includes(",") ? `${host})/` : `${host},`, end: `${host}-` };
}

/* Keeps the trailing `/` or `?`, so `/a/*` skips `/ab`. */
function prefixRange(url: string): { start: string; end: string } {
  const key = surt(url);
  const kept = /[/?]$/.exec(url)?.[0] ?? "";
  const start = key.endsWith(kept) ? key : key + kept;
  const last = start.codePointAt(start.length - 1) ?? 0;
  return { start, end: start.slice(0, -1) + String.fromCodePoint(last + 1) };
}

/* `URLParser.parse`, Python `surt` flavour. */
function parse(raw: string): HandyUrl {
  const [, scheme = "", authority = "", path = "", query] = RFC2396.exec(withScheme(raw)) ?? [];
  const [host, port] = hostAndPort(authority.slice(authority.lastIndexOf("@") + 1));
  const url = { scheme, host, path, ...(query ? { query } : {}), ...portField(port) };
  return !host && path && scheme.startsWith("http") ? { ...url, ...liftHost(path) } : url;
}

/* Trimmed, tabs and newlines out, one `http://` in front. */
function withScheme(raw: string): string {
  const url = raw.replaceAll(/^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g, "").replaceAll(/[\t\n\r]/g, "");
  const schemed = /^[a-z][\d+.a-z-]*:/i.test(url) ? url : `http://${url}`;
  return schemed.replace(/^(https?:\/\/)+/, "$1");
}

/* Brackets hold IPv6; trailing colons mean no port. */
function hostAndPort(hostinfo: string): readonly [string, string] {
  const open = hostinfo.indexOf("[");
  if (open === -1) return splitAt(hostinfo.replace(/:+$/, ""), ":");
  const [host, after] = splitAt(hostinfo.slice(open + 1), "]");
  return [host, splitAt(after.replace(/:+$/, ""), ":")[1]];
}

function splitAt(value: string, separator: string): readonly [string, string] {
  const at = value.indexOf(separator);
  return at === -1 ? [value, ""] : [value.slice(0, at), value.slice(at + 1)];
}

/* Port 0 means no port, as in Python `surt`. */
function portField(port: string): { port?: number } {
  if (!port) return {};
  const value = /^\d+$/.test(port) ? Number(port) : Number.NaN;
  if (!(value >= 0 && value <= 65_535)) throw new TypeError(`Invalid port in URL: ${quote(port)}`);
  return value === 0 ? {} : { port: value };
}

/* `http:////host:80/page`: the first segment is the host, port included. */
function liftHost(path: string): { host: string; path: string } {
  const [host, rest] = splitAt(path.replace(/^\/+/, ""), "/");
  return { host, path: `/${rest}` };
}

/* `BasicURLCanonicalizer`, then the aggressive `IAURLCanonicalizer`. */
function canonicalize(url: Readonly<HandyUrl>): HandyUrl {
  const host = url.host ? massageHost(basicHost(url.host)) : "";
  const query = url.query === undefined ? "" : iaQuery(escapeOnce(unescapeRepeatedly(url.query)));
  return {
    scheme: url.scheme,
    host,
    path: iaPath(basicPath(url.path, Boolean(url.host))),
    ...(url.port === undefined || url.port === DEFAULT_PORTS.get(asciiLower(url.scheme))
      ? {}
      : { port: url.port }),
    ...(query ? { query } : {}),
  };
}

/* `HandyURL.getURLString` in SURT form, scheme left out. */
function key(url: Readonly<HandyUrl>): string {
  const query = url.query === undefined ? "" : `?${url.query}`;
  const path = url.path || (query ? "/" : "");
  if (!url.host) return `${url.scheme}:${path}${query}`;
  const port = url.port === undefined ? "" : `:${url.port}`;
  return `${reverseHost(url.host)}${port})${path}${query}`;
}

function reverseHost(host: string): string {
  return host.split(".").toReversed().join(",");
}

/* Only the first `www` goes; the Java strips them all. */
function massageHost(host: string): string {
  return host.replace(/^www\d*\./, "");
}

/* Unescaped, IDNA, dots tidied, then an IP or lowercase. */
function basicHost(raw: string): string {
  const host = toAscii(unescapeRepeatedly(raw))
    .replaceAll("..", ".")
    .replaceAll(/^\.+|\.+$/g, "");
  return attemptIpFormats(host) ?? escapeOnce(asciiLower(host));
}

/* IDNA per label, like Python's codec; `.a` stops `１２３` reading as IPv4. */
function toAscii(host: string): string {
  if (!/[^\p{ASCII}]/u.test(host)) return host;
  try {
    const labels = transitional(fromBytes(host).replaceAll("\uFFFD", "")).split(".");
    return toBytes(
      labels
        .map((label) =>
          /[^\p{ASCII}]/u.test(label) ? new URL(`http://${label}.a`).hostname.slice(0, -2) : label,
        )
        .join("."),
    );
  } catch {
    return host;
  }
}

/* IDNA2003 maps these; UTS 46 keeps them. */
function transitional(host: string): string {
  return host
    .replaceAll(/[ßẞ]/gu, "ss")
    .replaceAll("ς", "σ")
    .replaceAll(/[\u200C\u200D]/gu, "");
}

/* A bare number masked to 32 bits, dotted forms via `inet_aton`. */
function attemptIpFormats(host: string): string | undefined {
  if (/^\d+$/.test(host)) return dotted(BigInt(host) & 0xff_ff_ff_ffn);
  if (!/^(?:0[0-7]*(?:\.[0-7]+){0,3}|[1-9]\d*(?:\.\d+){0,3})$/.test(host)) return undefined;
  const value = inetAton(host.split("."));
  return value === undefined ? undefined : dotted(value);
}

/* Leading zero is octal; the last part fills the remaining bytes. */
function inetAton(parts: readonly string[]): bigint | undefined {
  const values = parts.map((part) => (/^0[0-7]+$/.test(part) ? BigInt(`0o${part}`) : BigInt(part)));
  if (parts.some((part) => /^0\d*[89]/.test(part))) return undefined;
  const last = values.at(-1) ?? 0n;
  const head = values.slice(0, -1);
  const room = 8n * BigInt(4 - head.length);
  if (head.some((value) => value > 255n) || last >= 1n << room) return undefined;
  return head.reduce((sum, value, index) => sum | (value << BigInt(24 - 8 * index)), last);
}

function dotted(value: bigint): string {
  return [24n, 16n, 8n, 0n].map((shift) => String((value >> shift) & 0xffn)).join(".");
}

/* Without a host the path is free text, so its dot segments stay. */
function basicPath(raw: string, hasHost: boolean): string {
  const path = unescapeRepeatedly(raw);
  return escapeOnce(hasHost ? normalizePath(path) : path);
}

/* Dot segments resolved, empty ones dropped, trailing slash kept. */
function normalizePath(path: string): string {
  if (!path) return "/";
  const kept: string[] = [];
  for (const segment of path.split("/").slice(1)) {
    if (segment === ".") continue;
    if (segment === ".." && kept.length > 0) kept.pop();
    else kept.push(segment);
  }
  const last = kept.pop() ?? "";
  return `/${kept
    .filter(Boolean)
    .map((segment) => `${segment}/`)
    .join("")}${last}`;
}

/* Lowercase, session ids out, no trailing slash past the root. */
function iaPath(raw: string): string {
  let path = asciiLower(raw);
  for (const pattern of PATH_SESSIONS) {
    const [start, end] = pattern.exec(path)?.indices?.[1] ?? [0, 0];
    path = path.slice(0, start) + path.slice(end);
  }
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

/* Session ids out, lowercase, arguments sorted. */
function iaQuery(raw: string): string {
  let query = raw;
  for (const pattern of QUERY_SESSIONS) {
    const match = pattern.exec(query);
    if (match) query = (match[1] ?? "") + (match[2] ?? "");
  }
  return alphaReorderQuery(asciiLower(query));
}

/* By name, then value; `a` sorts before `a=`. */
function alphaReorderQuery(query: string): string {
  if (query.length <= 1) return query;
  return query
    .split("&")
    .map((arg) => splitArg(arg))
    .toSorted(compareArgs)
    .map((arg) => arg.join("="))
    .join("&");
}

function splitArg(arg: string): readonly string[] {
  const at = arg.indexOf("=");
  return at === -1 ? [arg] : [arg.slice(0, at), arg.slice(at + 1)];
}

function compareArgs(a: readonly string[], b: readonly string[]): number {
  return compare(a[0] ?? "", b[0] ?? "") || a.length - b.length || compare(a[1] ?? "", b[1] ?? "");
}

function compare(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/* `%XX` decoded until nothing changes. */
function unescapeRepeatedly(value: string): string {
  let current = value;
  for (;;) {
    const next = current.replaceAll(/%([\da-f]{2})/gi, (_match, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    );
    if (next === current) return current;
    current = next;
  }
}

/* Bytes outside `!` to `~`, plus `#` and `%`, as `%XX`. */
function escapeOnce(value: string): string {
  return value.replaceAll(
    /[^!-~]|[#%]/g,
    (char) => `%${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(2, "0")}`,
  );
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
