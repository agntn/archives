import { describe, expect, it } from "vite-plus/test";
import { diffArchivedContent } from "../src";
import type { ArchivedContent } from "../src/types";

type ContentOverrides = Readonly<Omit<Partial<ArchivedContent>, "_meta">> & {
  readonly _meta?: Readonly<ArchivedContent["_meta"]>;
};

function capture(
  timestamp: string,
  content: string,
  overrides: ContentOverrides = {},
): ArchivedContent {
  return {
    url: "https://example.com/puzzle",
    timestamp,
    snapshot: `https://web.archive.org/web/${timestamp.replaceAll(/\D/g, "")}/https://example.com/puzzle`,
    content,
    mime: "text/html",
    bytes: content.length,
    truncated: false,
    _meta: { provider: "wayback" },
    ...overrides,
  };
}

describe("archived content diff", () => {
  const anchors = { startAnchor: "<article>", endAnchor: "</article>" };

  it("counts edits inside the article, not the template", () => {
    const before = capture("2020-01-01", "<article><p>one</p></article>2020");
    const after = capture("2021-01-01", "Menu<article><b>one</b></article>2021");
    expect(diffArchivedContent(before, after).identical).toBe(false);
    expect(diffArchivedContent(before, after, anchors)).toMatchObject({
      identical: true,
      anchors,
      patch: "",
    });
    const raw = diffArchivedContent(before, after, { ...anchors, format: "raw" });
    expect(raw.patch).toContain("+<b>one</b>");
    expect(raw.patch).not.toContain("Menu");
    const changed = capture("2022-01-01", "<article>two</article>2022");
    expect(diffArchivedContent(before, changed, anchors).patch).toContain("+two");
  });

  it.each([
    ["no markers", /exactly once/],
    ["<article>a</article><article>b</article>", /exactly once/],
    ["</article>reversed<article>", /must follow/],
  ] as const)("refuses an uncertain selection: %s", (source, reason) => {
    const before = capture("2020-01-01", "<article>one</article>");
    expect(() => diffArchivedContent(before, capture("2021-01-01", source), anchors)).toThrow(
      reason,
    );
  });

  it("refuses anchors on truncated captures", () => {
    const before = capture("2020-01-01", "<article>one</article>", { truncated: true });
    const after = capture("2021-01-01", "<article>one</article>");
    expect(() => diffArchivedContent(before, after, anchors)).toThrow(/complete captures/);
  });

  it("requires two distinct anchors", () => {
    const before = capture("2020-01-01", "a");
    const after = capture("2021-01-01", "a");
    expect(() => diffArchivedContent(before, after, { startAnchor: "a" })).toThrow(/both/);
    expect(() => diffArchivedContent(before, after, { startAnchor: "a", endAnchor: "a" })).toThrow(
      /differ/,
    );
  });

  it("recognizes markup without rewriting the reported content type", () => {
    const mime = "Text/HTML; charset=UTF-8";
    const before = capture("2020-01-01", "<b>same</b>", { mime });
    const after = capture("2021-01-01", "<i>same</i>", {
      mime: "application/xhtml+xml; charset=utf-8",
    });
    expect(diffArchivedContent(before, after)).toMatchObject({ identical: true, before: { mime } });
    expect(diffArchivedContent(before, after, { format: "raw" }).patch).toContain("+<i>same</i>");
  });

  it("keeps literal tags when only a parameter mentions html", () => {
    const mime = "text/plain; name=page.html";
    const before = capture("2020-01-01", "<b>same</b>", { mime });
    const after = capture("2021-01-01", "<i>same</i>", { mime });
    expect(diffArchivedContent(before, after).patch).toContain("+<i>same</i>");
  });

  it("compares visible lines while preserving capture provenance", () => {
    const before = capture(
      "2020-01-01T00:00:00Z",
      "<html><body><p>old clue</p><script>const hidden = 'before'</script></body></html>",
    );
    const after = capture(
      "2021-01-01T00:00:00Z",
      "<html><body><p>new clue</p><script>const hidden = 'after'</script></body></html>",
    );

    const result = diffArchivedContent(before, after, { context: 1 });

    expect(result).toMatchObject({
      additions: 1,
      deletions: 1,
      identical: false,
      format: "text",
      context: 1,
      before: {
        timestamp: "2020-01-01T00:00:00Z",
        snapshot: before.snapshot,
      },
      after: {
        timestamp: "2021-01-01T00:00:00Z",
        snapshot: after.snapshot,
      },
    });
    expect(result.patch).toContain("-old clue");
    expect(result.patch).toContain("+new clue");
    expect(result.patch).not.toContain("const hidden");
  });

  it("keeps markup and scripts in a raw comparison", () => {
    const before = capture("2020-01-01T00:00:00Z", "<script>oldRoute()</script>");
    const after = capture("2021-01-01T00:00:00Z", "<script>newRoute()</script>");

    const result = diffArchivedContent(before, after, { format: "raw" });

    expect(result.patch).toContain("-<script>oldRoute()</script>");
    expect(result.patch).toContain("+<script>newRoute()</script>");
  });

  it("carries a later capture's selection into its summary", () => {
    const before = capture("2022-05-01T00:00:00Z", "first", {
      _meta: { provider: "wayback", selection: "after" },
    });
    const after = capture("2023-01-01T00:00:00Z", "second");

    const result = diffArchivedContent(before, after);

    expect(result.before.selection).toBe("after");
    expect(result.after).not.toHaveProperty("selection");
  });

  it("refuses to compare captures with mismatched provenance or chronology", () => {
    const before = capture("2020-01-01T00:00:00Z", "before");
    const after = capture("2021-01-01T00:00:00Z", "after");

    expect(() =>
      diffArchivedContent(
        before,
        capture("2021-01-01T00:00:00Z", "after", {
          url: "https://other.example/puzzle",
        }),
      ),
    ).toThrow("different original URLs");
    expect(() =>
      diffArchivedContent(
        before,
        capture("2021-01-01T00:00:00Z", "after", {
          _meta: { provider: "arquivo" },
        }),
      ),
    ).toThrow("different providers");
    expect(() => diffArchivedContent(after, before)).toThrow("not earlier");
    expect(() =>
      diffArchivedContent(before, capture("2021-01-01T00:00:00Z", "after", { _meta: {} })),
    ).toThrow("without provider provenance");
  });

  it("names the values each provenance guard compared", () => {
    const before = capture("2002-01-01T00:00:00Z", "before", {
      url: "http://example.com:80/",
    });

    expect(() =>
      diffArchivedContent(
        before,
        capture("2014-01-01T00:00:00Z", "after", { url: "http://www.example.com/#top" }),
      ),
    ).toThrow(
      'Cannot diff captures of different original URLs: before is "http://example.com/", after is "http://www.example.com/". Pass the full URL of the page so both reads resolve to one record',
    );
    expect(() =>
      diffArchivedContent(
        capture("2020-01-01T00:00:00Z", "before", { mime: "image/png" }),
        capture("2021-01-01T00:00:00Z", "after"),
      ),
    ).toThrow(
      "Cannot diff archived bodies that are not textual: before is image/png, after is text/html",
    );
    expect(() =>
      diffArchivedContent(
        capture("2020-01-01T00:00:00Z", "before"),
        capture("2021-01-01T00:00:00Z", "after", { _meta: { provider: "arquivo" } }),
      ),
    ).toThrow("Cannot diff captures from different providers: before is wayback, after is arquivo");
    expect(() =>
      diffArchivedContent(
        capture("2020-01-01T00:00:00Z", "before", {
          _meta: { provider: "memento", archive: "web.archive.org" },
        }),
        capture("2021-01-01T00:00:00Z", "after", {
          _meta: { provider: "memento", archive: "arquivo.pt" },
        }),
      ),
    ).toThrow(
      "Cannot diff Memento captures from different underlying archives: before is web.archive.org, after is arquivo.pt",
    );
  });

  it("points at the two URLs when only the scheme sets a pair apart", () => {
    expect(() =>
      diffArchivedContent(
        capture("2015-01-01T00:00:00Z", "before", { url: "http://example.com:80/puzzle" }),
        capture("2024-01-01T00:00:00Z", "after", { url: "https://example.com:443/puzzle#top" }),
      ),
    ).toThrow(
      'Cannot diff captures of different original URLs: before is "http://example.com/puzzle", after is "https://example.com/puzzle". Only the scheme differs: read both captures from one of these two URLs',
    );
  });

  it("requires one underlying archive for Memento comparisons", () => {
    const before = capture("2020-01-01T00:00:00Z", "before", {
      _meta: { provider: "memento", archive: "web.archive.org" },
    });
    const after = capture("2021-01-01T00:00:00Z", "after", {
      _meta: { provider: "memento", archive: "arquivo.pt" },
    });

    expect(() => diffArchivedContent(before, after)).toThrow("different underlying archives");
    expect(() =>
      diffArchivedContent(
        before,
        capture("2021-01-01T00:00:00Z", "after", {
          _meta: { provider: "memento" },
        }),
      ),
    ).toThrow("without underlying archive provenance");

    const result = diffArchivedContent(
      before,
      capture("2021-01-01T00:00:00Z", "after", {
        _meta: { provider: "memento", archive: "web.archive.org" },
      }),
    );
    expect(result.before.archive).toBe("web.archive.org");
    expect(result.after.archive).toBe("web.archive.org");
  });

  it("counts source lines that begin with unified diff header prefixes", () => {
    const before = capture("2020-01-01T00:00:00Z", "---counter", { mime: "text/plain" });
    const after = capture("2021-01-01T00:00:00Z", "+++counter", { mime: "text/plain" });

    const result = diffArchivedContent(before, after);

    expect(result).toMatchObject({ additions: 1, deletions: 1 });
    expect(result.patch).toContain("----counter");
    expect(result.patch).toContain("++++counter");
  });

  it("rejects binary captures instead of diffing their lossy decoded text", () => {
    const before = capture("2020-01-01T00:00:00Z", "%PDF old", {
      mime: "application/pdf",
    });
    const after = capture("2021-01-01T00:00:00Z", "%PDF new", {
      mime: "application/pdf",
    });

    expect(() => diffArchivedContent(before, after)).toThrow("not textual");
  });

  it("aborts a comparison beyond the configured edit distance bound", () => {
    const before = capture("2020-01-01T00:00:00Z", "one\ntwo\nthree");
    const after = capture("2021-01-01T00:00:00Z", "four\nfive\nsix");

    expect(() => diffArchivedContent(before, after, { maxEditLength: 1 })).toThrow(
      "complexity limit",
    );
  });
});
