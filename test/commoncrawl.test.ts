import { objectContaining } from "./_matchers";
import { describe, it, expect, vi, beforeEach } from "vite-plus/test";
import { gzipSync } from "node:zlib";
import { FetchError, fetchData, fetchResponse } from "../src/utils/_fetch";
import { createArchive, resetConfig } from "../src";
import type { CommonCrawlOptions } from "../src/_providers";
import createCommonCrawl from "../src/providers/commoncrawl";
import { snapshotArchives, snapshotManyArchives } from "../src/tool-operations";

vi.mock("../src/utils/_fetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/_fetch")>()),
  fetchData: vi.fn(),
  fetchResponse: vi.fn(),
}));

describe("Common Crawl", () => {
  beforeEach(async () => {
    resetConfig();
    vi.resetAllMocks();
  });

  it("lists pages for a domain", async () => {
    const records = [
      {
        url: "https://example.com",
        timestamp: "20220101000000",
        mime: "text/html",
        status: "200",
        digest: "AAAABBBCCCDD",
        length: "12345",
        offset: "123",
        filename: "warc/CC-MAIN-latest/AAAABBBCCCDD",
      },
      {
        url: "https://example.com/page1",
        timestamp: "20220202000000",
        mime: "text/html",
        status: "200",
        digest: "EEEFFGGHHII",
        length: "23456",
        offset: "456",
        filename: "warc/CC-MAIN-latest/EEEFFGGHHII",
      },
    ];
    const ndjson = records.map((r) => JSON.stringify(r)).join("\n") + "\n";
    // Mock collection info first, then NDJSON lines
    const collInfo = [{ name: "CC-MAIN-2023-50" }];
    vi.mocked(fetchData).mockResolvedValueOnce(collInfo).mockResolvedValueOnce(ndjson);

    const ccInstance = createCommonCrawl();
    const archive = createArchive(ccInstance);
    const result = await archive.snapshots("example.com");

    expect(result.success).toBe(true);
    expect(result.pages).toHaveLength(2);

    // Check first result
    expect(result.pages[0].url).toBe("https://example.com");
    expect(result.pages[0].timestamp).toBe("2022-01-01T00:00:00Z");
    expect(result.pages[0].snapshot).toMatch(
      /https:\/\/data\.commoncrawl\.org\/warc\/CC-MAIN-latest\/AAAABBBCCCDD/,
    );
    expect(result.pages[0]._meta.status).toBe(200);
    expect(result.pages[0]._meta.collection).toBe("CC-MAIN-2023-50");

    // Check second result
    expect(result.pages[1].url).toBe("https://example.com/page1");
    expect(result.pages[1].snapshot).toMatch(
      /https:\/\/data\.commoncrawl\.org\/warc\/CC-MAIN-latest\/EEEFFGGHHII/,
    );

    // Check calls: first to fetch collections, then to fetch index
    expect(fetchData).toHaveBeenNthCalledWith(
      1,
      "/collinfo.json",
      objectContaining({ baseURL: "https://index.commoncrawl.org" }),
    );
    expect(fetchData).toHaveBeenNthCalledWith(
      2,
      "/CC-MAIN-2023-50-index",
      objectContaining({
        baseURL: "https://index.commoncrawl.org",
        method: "GET",
        params: objectContaining({
          url: "example.com/*",
          output: "json",
        }),
      }),
    );
  });

  it("uses the alternate CDX field when the primary field is empty", async () => {
    vi.mocked(fetchData)
      .mockResolvedValueOnce([
        {
          "cdx-api": "",
          cdxApi: "https://index.commoncrawl.org/CC-MAIN-2024-10-index",
        },
      ])
      .mockResolvedValueOnce("");

    const result = await createArchive(createCommonCrawl()).snapshots("example.com");

    expect(result.success).toBe(true);
    expect(fetchData).toHaveBeenNthCalledWith(
      2,
      "/CC-MAIN-2024-10-index",
      objectContaining({ baseURL: "https://index.commoncrawl.org" }),
    );
  });

  it("surfaces a collinfo fetch failure without querying a fake latest index", async () => {
    vi.mocked(fetchData).mockRejectedValueOnce(new Error("collinfo unavailable"));

    const result = await createArchive(createCommonCrawl()).snapshots("example.com");

    expect(result.success).toBe(false);
    expect(result.error).toBe("collinfo unavailable");
    expect(fetchData).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an empty list", []],
    ["a non-list response", {}],
    ["an unusable entry", [{}]],
  ])("rejects %s from collinfo without querying a fake latest index", async (_label, collInfo) => {
    vi.mocked(fetchData).mockResolvedValueOnce(collInfo);

    const result = await createArchive(createCommonCrawl()).snapshots("example.com");

    expect(result.success).toBe(false);
    expect(result.error).toBe("Common Crawl collinfo.json returned no usable collection");
    expect(fetchData).toHaveBeenCalledTimes(1);
  });

  it("lists the URL the index recorded, double slashes and all", async () => {
    const record = {
      url: "https://www.kernel.org/doc//Documentation/cgroup-v1/",
      timestamp: "20220302043704",
      status: "200",
      filename: "crawl-data/CC-MAIN-2022-05/segment.warc.gz",
    };
    vi.mocked(fetchData)
      .mockResolvedValueOnce([{ id: "CC-MAIN-2022-05", "cdx-api": "https://index.test/CC" }])
      .mockResolvedValueOnce(JSON.stringify(record));

    const result = await createArchive(createCommonCrawl()).snapshots("kernel.org");

    expect(result.pages[0].url).toBe("https://www.kernel.org/doc//Documentation/cgroup-v1/");
  });

  it("handles empty results", async () => {
    // CommonCrawl returns no data for empty results
    // Mock collection info then empty NDJSON
    const collInfo = [{ name: "CC-MAIN-2023-50" }];
    vi.mocked(fetchData).mockResolvedValueOnce(collInfo).mockResolvedValueOnce("");

    const ccInstance = createCommonCrawl();
    const archive = createArchive(ccInstance);
    const result = await archive.snapshots("nonexistentdomain.com");

    expect(result.success).toBe(true);
    expect(result.pages).toHaveLength(0);
    expect(result._meta?.source).toBe("commoncrawl");
  });

  it("treats the no-captures 404 as an empty result", async () => {
    const collInfo = [{ name: "CC-MAIN-2023-50" }];
    const noCaptures = Object.assign(new Error("404 Not Found"), {
      statusCode: 404,
      data: '{"message": "No Captures found for: definitely-not-real.example/"}',
    });
    vi.mocked(fetchData).mockResolvedValueOnce(collInfo).mockRejectedValueOnce(noCaptures);

    const archive = createArchive(createCommonCrawl());
    const result = await archive.snapshots("definitely-not-real.example");

    expect(result.success).toBe(true);
    expect(result.pages).toHaveLength(0);
    expect(result._meta?.collection).toBe("CC-MAIN-2023-50");
  });

  it("keeps other 404 responses as errors", async () => {
    const missingIndex = Object.assign(new Error("404 Not Found"), {
      statusCode: 404,
      data: "Not Found",
    });
    vi.mocked(fetchData).mockRejectedValueOnce(missingIndex);

    const options: CommonCrawlOptions = { collection: "CC-MAIN-2019-04" };
    const archive = createArchive(createCommonCrawl());
    const result = await archive.snapshots("example.com", options);

    expect(result.success).toBe(false);
    expect(result.error).toBe("404 Not Found");
  });

  it("drops records with malformed timestamps", async () => {
    const records = [
      {
        url: "https://example.com/ok",
        timestamp: "20220101000000",
        mime: "text/html",
        status: "200",
        digest: "AAAABBBCCCDD",
        length: "12345",
        offset: "123",
        filename: "warc/CC-MAIN-latest/AAAABBBCCCDD",
      },
      {
        url: "https://example.com/bad",
        timestamp: "20220101000060",
        mime: "text/html",
        status: "200",
        digest: "EEEFFGGHHII",
        length: "23456",
        offset: "456",
        filename: "warc/CC-MAIN-latest/EEEFFGGHHII",
      },
    ];

    const ndjson = records.map((r) => JSON.stringify(r)).join("\n") + "\n";
    const collInfo = [{ name: "CC-MAIN-2023-50" }];
    vi.mocked(fetchData).mockResolvedValueOnce(collInfo).mockResolvedValueOnce(ndjson);

    const ccInstance = createCommonCrawl();
    const archive = createArchive(ccInstance);
    const result = await archive.snapshots("invalid-time.example");

    expect(result.success).toBe(true);
    expect(result.pages).toHaveLength(1);
    expect(result.pages[0].url).toBe("https://example.com/ok");
  });

  /* sort=reverse answered newest first for https://sive.rs/ in CC-MAIN-2026-39 on 2026-10-16. */
  it("asks the crawl index for a page's newest captures first", async () => {
    vi.mocked(fetchData).mockResolvedValueOnce("");

    await createCommonCrawl().snapshots("https://example.com/about", {
      collection: "CC-MAIN-2023-50",
      order: "newest",
    });

    expect(fetchData).toHaveBeenCalledWith(
      "/CC-MAIN-2023-50-index",
      objectContaining({ params: objectContaining({ sort: "reverse" }) }),
    );
  });

  it("returns an error response when fetching the selected index fails", async () => {
    vi.mocked(fetchData).mockRejectedValueOnce(new Error("API error"));

    const archive = createArchive(createCommonCrawl());
    const result = await archive.snapshots("example.com", { collection: "CC-MAIN-2023-50" });

    expect(result.success).toBe(false);
    expect(result.pages).toEqual([]);
    expect(result.error).toBe("API error");
    expect(result._meta?.source).toBe("commoncrawl");
    expect(result._meta?.collection).toBe("CC-MAIN-2023-50");
    expect(fetchData).toHaveBeenCalledTimes(1);
  });

  describe("picking a crawl by date", () => {
    const crawls = [
      {
        id: "CC-MAIN-2024-10",
        "cdx-api": "https://index.commoncrawl.org/CC-MAIN-2024-10-index",
        from: "2024-02-20T17:21:51",
        to: "2024-03-05T09:41:14",
      },
      {
        id: "CC-MAIN-2019-51",
        "cdx-api": "https://index.commoncrawl.org/CC-MAIN-2019-51-index",
        from: "2019-12-05T09:22:01",
        to: "2019-12-16T07:15:31",
      },
      {
        id: "CC-MAIN-2019-47",
        "cdx-api": "https://index.commoncrawl.org/CC-MAIN-2019-47-index",
        from: "2019-11-11T10:23:11",
        to: "2019-11-22T15:54:47",
      },
      {
        id: "CC-MAIN-2012",
        "cdx-api": "https://index.commoncrawl.org/CC-MAIN-2012-index",
        from: "2012-01-27T17:41:51",
        to: "2012-06-05T06:28:50",
      },
    ];

    it("names the one crawl checked even when it found a capture", async () => {
      vi.mocked(fetchData)
        .mockResolvedValueOnce([...crawls].reverse())
        .mockResolvedValueOnce(
          JSON.stringify({
            url: "https://example.com/",
            timestamp: "20191210000000",
            filename: "example.gz",
          }),
        );

      const result = await snapshotArchives({
        target: "example.com",
        provider: "commoncrawl",
        from: "2019",
        to: "2019",
      });

      expect(result.content[0]?.text).toContain(
        '1 snapshot(s) for "example.com"; window=2019..2019; crawl=CC-MAIN-2019-51 (1 of 2 in window)',
      );
      expect(result.content[0]?.text).not.toContain("skipped=");
      expect(fetchData).toHaveBeenCalledTimes(2);
    });

    it("gives each empty target the other collection IDs to try", async () => {
      vi.mocked(fetchData).mockImplementation(async (path) =>
        path === "/collinfo.json" ? crawls : "",
      );

      const result = await snapshotManyArchives({
        targets: ["example.com", "example.org"],
        provider: "commoncrawl",
        to: "2019",
      });

      for (const target of ["example.com", "example.org"]) {
        expect(result.content[0]?.text).toContain(
          `0 snapshot(s) for "${target}"; window=..2019; crawl=CC-MAIN-2019-51 (1 of 3 in window); skipped=CC-MAIN-2019-47, CC-MAIN-2012`,
        );
      }
      expect(
        vi
          .mocked(fetchData)
          .mock.calls.map(([path]) => path)
          .filter((path) => path !== "/collinfo.json"),
      ).toEqual(["/CC-MAIN-2019-51-index", "/CC-MAIN-2019-51-index"]);
    });

    it("distinguishes a gap in the calendar from an index with no matches", async () => {
      vi.mocked(fetchData).mockResolvedValueOnce(crawls);
      const result = await snapshotArchives({
        provider: "commoncrawl",
        target: "example.com",
        from: "2015",
        to: "2016",
      });
      expect(result.content[0]?.text).toContain("window=2015..2016; crawl=none in window");
      expect(fetchData).toHaveBeenCalledTimes(1);
    });

    it("names a pinned crawl without claiming a count or reading the catalog", async () => {
      vi.mocked(fetchData).mockResolvedValueOnce("");
      const result = await snapshotArchives({
        provider: "commoncrawl",
        target: "example.com",
        from: "2019",
        collection: "CC-MAIN-2019-47",
      });
      expect(result.content[0]?.text).toContain(
        "window=2019..; crawl=CC-MAIN-2019-47\nNo snapshots.",
      );
      expect(fetchData).toHaveBeenCalledTimes(1);
    });

    it("lists a window from the newest crawl that ran inside it", async () => {
      vi.mocked(fetchData).mockResolvedValueOnce(crawls).mockResolvedValueOnce("");

      const result = await createArchive(createCommonCrawl()).snapshots("example.com", {
        from: "2019",
        to: "2019",
      });

      expect(result.success).toBe(true);
      expect(result._meta?.collection).toBe("CC-MAIN-2019-51");
      expect(result._meta?.crawlWindow).toEqual(["CC-MAIN-2019-51", "CC-MAIN-2019-47"]);
      expect(fetchData).toHaveBeenNthCalledWith(
        2,
        "/CC-MAIN-2019-51-index",
        objectContaining({ params: objectContaining({ from: "2019", to: "2019" }) }),
      );
    });

    it("finds a crawl that overlaps only the edge of the window", async () => {
      vi.mocked(fetchData).mockResolvedValueOnce(crawls).mockResolvedValueOnce("");

      const result = await createArchive(createCommonCrawl()).snapshots("example.com", {
        from: "2019-11-20",
        to: "2019-12-01",
      });

      expect(result._meta?.collection).toBe("CC-MAIN-2019-47");
      expect(result._meta?.crawlWindow).toEqual(["CC-MAIN-2019-47"]);
    });

    it("answers empty without an index query when no crawl ran in the window", async () => {
      vi.mocked(fetchData).mockResolvedValueOnce(crawls);

      const result = await createArchive(createCommonCrawl()).snapshots("example.com", {
        from: "2015",
        to: "2016",
      });

      expect(result.success).toBe(true);
      expect(result.pages).toEqual([]);
      expect(fetchData).toHaveBeenCalledTimes(1);
    });

    it("keeps the newest crawl when collinfo carries no dates", async () => {
      vi.mocked(fetchData)
        .mockResolvedValueOnce([{ name: "CC-MAIN-2023-50" }])
        .mockResolvedValueOnce("");

      const result = await createArchive(createCommonCrawl()).snapshots("example.com", {
        from: "2019",
        to: "2019",
      });

      expect(result._meta?.collection).toBe("CC-MAIN-2023-50");
      expect(result._meta?.crawlWindow).toBeUndefined();
    });

    it.each([
      ["inside a crawl", "20191210", "CC-MAIN-2019-51"],
      ["between two crawls", "2019-12-01", "CC-MAIN-2019-47"],
      ["as a whole year", "2019", "CC-MAIN-2019-51"],
      ["before every crawl", "2005", "CC-MAIN-2012"],
    ])(
      "reads a capture requested %s from the crawl it fell in",
      async (_label, timestamp, crawl) => {
        vi.mocked(fetchData).mockResolvedValueOnce(crawls).mockResolvedValueOnce("");

        const response = await createCommonCrawl().content("https://example.com/", { timestamp });

        expect(response.success).toBe(false);
        expect(response.error).toContain(` in ${crawl} near `);
        expect(fetchData).toHaveBeenNthCalledWith(2, `/${crawl}-index`, objectContaining({}));
      },
    );

    it("reads the newest crawl when no timestamp is named", async () => {
      vi.mocked(fetchData).mockResolvedValueOnce(crawls).mockResolvedValueOnce("");

      const response = await createCommonCrawl().content("https://example.com/");

      expect(response.error).toContain(" in CC-MAIN-2024-10");
    });
  });
});

describe("Common Crawl with the CDX server down", () => {
  /* Real CC-MAIN-2024-46 rows around com,example)/, cut to the fields the provider reads. */
  const before = rowLine(
    "com,examplaza)/what-is-whatsapp-group-link-for-waec-expo-waec",
    "20241105134026",
    "https://examplaza.com/what-is-whatsapp-group-link-for-waec-expo-waec",
  );
  const home = [
    rowLine("com,example)/", "20241101192457", "https://www.example.com"),
    rowLine("com,example)/", "20241101224026", "https://example.com"),
    rowLine("com,example)/", "20241114232455", "http://www.example.com"),
    rowLine("com,example)/", "20241114232932", "https://www.example.com"),
  ];
  const robots = rowLine(
    "com,example)/robots.txt",
    "20241101192457",
    "https://www.example.com/robots.txt",
  );
  const blockA = gzipSync(`${[before, ...home].join("\n")}\n`);
  const blockB = gzipSync(`${robots}\n`);
  const cluster = [
    `com,examplaza)/what-is-whatsapp-group-link-for-waec-expo-waec 20241105134026\tcdx-00064.gz\t0\t${blockA.length}\t1`,
    `com,example)/robots.txt 20241101192457\tcdx-00064.gz\t${blockA.length}\t${blockB.length}\t2`,
  ].join("\n");
  const files = new Uint8Array([...blockA, ...blockB]);
  const crawlTable = `<table><tbody>
    <tr><td><a href="/crawl-data/CC-MAIN-2024-46/index.html">CC-MAIN-2024-46</a></td><td><a href="#">November 2024</a></td></tr>
    <tr><td><a href="/crawl-data/CC-MAIN-2024-10/index.html">CC-MAIN-2024-10</a></td><td><a href="#">February/March 2024</a></td></tr>
  </tbody></table>`;
  const refused = new FetchError("GET", "https://index.commoncrawl.org/CC-MAIN-2024-46-index", {
    cause: new TypeError("fetch failed"),
  });

  /* Serves one byte range of `body` the way data.commoncrawl.org does. */
  function ranged(body: Uint8Array, range: string | undefined): Response {
    const [, start = "0", end = "0"] = /bytes=(\d+)-(\d+)/.exec(range ?? "") ?? [];
    const last = Math.min(Number(end), body.length - 1);
    return new Response(body.slice(Number(start), last + 1), {
      status: 206,
      headers: { "content-range": `bytes ${start}-${last}/${body.length}` },
    });
  }

  beforeEach(() => {
    resetConfig();
    vi.resetAllMocks();
    vi.mocked(fetchData).mockImplementation(async (request, options) => {
      if (options?.baseURL === "https://index.commoncrawl.org") throw refused;
      if (request === "/cc-index/collections/index.html") return crawlTable;
      throw new Error(`unexpected fetchData ${request}`);
    });
    vi.mocked(fetchResponse).mockImplementation(async (request, options) => {
      const range = options?.headers?.range;
      if (request.endsWith("/indexes/cluster.idx"))
        return ranged(new TextEncoder().encode(cluster), range);
      if (request.endsWith("/indexes/cdx-00064.gz")) return ranged(files, range);
      throw new Error(`unexpected fetchResponse ${request}`);
    });
  });

  it("lists a page from the index files", async () => {
    const result = await createCommonCrawl({ collection: "CC-MAIN-2024-46" }).snapshots(
      "https://example.com/",
      { limit: 3 },
    );

    expect(result.success).toBe(true);
    expect(result._meta?.collection).toBe("CC-MAIN-2024-46");
    expect(result.pages.map((page) => page.timestamp)).toEqual([
      "2024-11-01T19:24:57Z",
      "2024-11-01T22:40:26Z",
      "2024-11-14T23:24:55Z",
    ]);
    expect(fetchResponse).toHaveBeenCalledWith(
      "/cc-index/collections/CC-MAIN-2024-46/indexes/cluster.idx",
      objectContaining({ baseURL: "https://data.commoncrawl.org" }),
    );
  });

  it("lists every page under a domain, not the neighbours in the same block", async () => {
    const result = await createCommonCrawl({ collection: "CC-MAIN-2024-46" }).snapshots(
      "example.com",
    );

    expect(result.pages.map((page) => page.url)).toEqual([
      "https://www.example.com",
      "https://example.com",
      "http://www.example.com",
      "https://www.example.com",
      "https://www.example.com/robots.txt",
    ]);
  });

  it("keeps the newest captures when the order asks for them", async () => {
    const result = await createCommonCrawl({ collection: "CC-MAIN-2024-46" }).snapshots(
      "https://example.com/",
      { limit: 2, order: "newest" },
    );

    expect(result.pages.map((page) => page.timestamp)).toEqual([
      "2024-11-14T23:29:32Z",
      "2024-11-14T23:24:55Z",
    ]);
  });

  it("dates the crawls from the collections page when collinfo.json is down", async () => {
    const result = await createCommonCrawl().snapshots("https://example.com/", {
      from: "2024-11",
      to: "2024-11",
      order: "oldest",
    });

    expect(result.success).toBe(true);
    expect(result._meta?.collection).toBe("CC-MAIN-2024-46");
    expect(result.pages).toHaveLength(4);
  });

  it("names both failures when the index files fail too", async () => {
    vi.mocked(fetchResponse).mockResolvedValue(new Response("whole file", { status: 200 }));

    const result = await createCommonCrawl({ collection: "CC-MAIN-2024-46" }).snapshots(
      "https://example.com/",
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("fetch failed");
    expect(result.error).toContain("ignored the byte range on cluster.idx");
  });

  it("counts only rows inside the window toward the limit", async () => {
    const result = await createCommonCrawl({ collection: "CC-MAIN-2024-46" }).snapshots(
      "example.com",
      { from: "2024-11-01", to: "2024-11-01", limit: 3 },
    );

    expect(result.pages.map((page) => page.url)).toEqual([
      "https://www.example.com",
      "https://example.com",
      "https://www.example.com/robots.txt",
    ]);
  });

  it("answers when ten blocks fill the first read of cluster.idx to the byte", async () => {
    const line = (index: number, width: number) => {
      const head = `com,example)/ 202411${String(index + 10).padStart(2, "0")}000000\tcdx-00064.gz\t`;
      const tail = `\t${blockA.length}\t${index}\n`;
      return head + "0".repeat(width - head.length - tail.length) + tail;
    };
    const ten = Array.from({ length: 10 }, (_, index) => line(index, index < 9 ? 1638 : 1642));
    const cluster = `${ten.join("")}com,example)/robots.txt 20241101192457\tcdx-00064.gz\t0\t1\t10`;
    vi.mocked(fetchResponse).mockImplementation(async (request, options) => {
      const range = options?.headers?.range;
      if (request.endsWith("/cluster.idx")) return ranged(new TextEncoder().encode(cluster), range);
      return ranged(files, range);
    });

    const result = await createCommonCrawl({ collection: "CC-MAIN-2024-46" }).snapshots(
      "https://example.com/",
      { order: "newest", limit: 1 },
    );

    expect(ten.join("")).toHaveLength(16 * 1024);
    expect(result.success).toBe(true);
    expect(result.pages.map((page) => page.timestamp)).toEqual(["2024-11-14T23:29:32Z"]);
  });

  it("refuses an answer the block budget would cut short", async () => {
    const many = Array.from(
      { length: 12 },
      (_, index) =>
        `com,example)/ 202411${String(index + 10).padStart(2, "0")}000000\tcdx-00064.gz\t0\t${blockA.length}\t${index}`,
    ).join("\n");
    vi.mocked(fetchResponse).mockImplementation(async (request, options) => {
      const range = options?.headers?.range;
      if (request.endsWith("/cluster.idx")) return ranged(new TextEncoder().encode(many), range);
      return ranged(files, range);
    });

    const result = await createCommonCrawl({ collection: "CC-MAIN-2024-46" }).snapshots(
      "https://example.com/",
      { order: "newest" },
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("more than 10 blocks");
  });

  it("stops reading the files once the caller aborts", async () => {
    const controller = new AbortController();
    vi.mocked(fetchResponse).mockImplementation(async () => {
      controller.abort(new Error("caller gave up"));
      throw new Error("socket closed");
    });

    const result = await createCommonCrawl({ collection: "CC-MAIN-2024-46" }).snapshots(
      "https://example.com/",
      { signal: controller.signal },
    );

    expect(result.success).toBe(false);
    expect(result.error).toBe("caller gave up");
  });

  it.each(["..", ".", "a/b"])("never puts %s into an index file path", async (collection) => {
    const result = await createCommonCrawl({ collection }).snapshots("https://example.com/");

    expect(result.success).toBe(false);
    expect(result.error).toContain("is not a crawl id");
    expect(fetchResponse).not.toHaveBeenCalled();
  });

  it("leaves a 4xx from the CDX server alone", async () => {
    const badRequest = new FetchError("GET", "https://index.commoncrawl.org/x", {
      response: new Response("", { status: 400, statusText: "Bad Request" }),
      data: "bad query",
    });
    vi.mocked(fetchData).mockRejectedValue(badRequest);

    const result = await createCommonCrawl({ collection: "CC-MAIN-2024-46" }).snapshots(
      "https://example.com/",
    );

    expect(result.success).toBe(false);
    expect(fetchResponse).not.toHaveBeenCalled();
  });
});

/* One index line with the fields `listingPage` reads. */
function rowLine(key: string, timestamp: string, url: string): string {
  const fields = {
    url,
    mime: "text/html",
    status: "200",
    length: "1278",
    offset: "0",
    filename: "x.warc.gz",
  };
  return `${key} ${timestamp} ${JSON.stringify(fields)}`;
}
