import { describe, expect, it } from "vite-plus/test";
import { surt, surtRange } from "../src/utils/_surt";

/* Expected keys from Internet Archive's Python `surt` 0.3.1, the canonicalizer pywb uses. */
describe("surt", () => {
  it.each([
    ["https://www.Example.com/Foo?b=1&a=2", "com,example)/foo?a=2&b=1"],
    ["http://example.com:8080/", "com,example:8080)/"],
    ["https://example.com:443/x", "com,example)/x"],
    ["https://www.bbc.co.uk/news?x=1#frag", "uk,co,bbc)/news?x=1"],
    ["example.com", "com,example)/"],
    ["https://Example.com/a/./b/../c/", "com,example)/a/c"],
    ["http://www2.example.com/", "com,example)/"],
    ["http://example.com/%7Euser", "com,example)/~user"],
    ["http://example.com/a%2fb", "com,example)/a/b"],
    ["http://example.com/?jsessionid=0123456789abcdef0123456789abcdef&a=1", "com,example)/?a=1"],
    ["http://user:pass@example.com/", "com,example)/"],
    ["https://bücher.example/", "example,xn--bcher-kva)/"],
    ["http://example.com/€", "com,example)/%e2%82%ac"],
    ["http://example.com//double//slash/", "com,example)/double/slash"],
    ["http://EXAMPLE.com./", "com,example)/"],
    ["http://3232235521/", "1,0,168,192)/"],
    ["http://[::1]/x", "::1)/x"],
    ["https://example.com/search?q=hello world", "com,example)/search?q=hello%20world"],
    ["http:////www.vikings.com/", "com,vikings)/"],
    ["http:////example.com:8080/", "com:8080,example)/"],
    ["http://example.com/à", "com,example)/%c3%a0"],
    ["http://010.0.0.1/", "1,0,0,8)/"],
    ["http://straße.de/", "de,strasse)/"],
    ["http://example.com:0/", "com,example)/"],
    ["", "-"],
    ["filedesc:IA-001.arc", "filedesc:IA-001.arc"],
    ["filedesc.example.org/x", "org,example,filedesc)/x"],
    ["filedesc.com/robots.txt", "com,filedesc)/robots.txt"],
  ])("keys %s as %s", (url, key) => {
    expect(surt(url)).toBe(key);
  });

  it.each([
    ["example.com/", "com,example)/", "com,example)/!"],
    ["example.com/*", "com,example)/", "com,example)0"],
    ["example.com/path?*", "com,example)/path?", "com,example)/path@"],
    ["*.example.com", "com,example)/", "com,example-"],
  ])("covers %s from %s up to %s", (pattern, start, end) => {
    expect(surtRange(pattern)).toEqual({ start, end });
  });
});
