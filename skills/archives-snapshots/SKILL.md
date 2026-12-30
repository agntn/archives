---
name: archives-snapshots
description: Find archived copies of a web page or domain with @agntn/archives. Use for Wayback links, capture dates, the oldest or newest snapshot, or gaps in a site's history.
license: MIT
compatibility: Requires the archives CLI from @agntn/archives or its archive tools, and network access to the selected archives.
---

# Find a copy of a page

Want a list of pages? Give Wayback a domain. Want the history of one page? Keep the scheme, path and query string. Even the home page needs a URL.

```sh
archives providers
archives snapshots https://example.com/ --provider wayback --from 2020 --to 2020 --order oldest --collapse none --limit 3
```

Both ends count. This asks for up to three captures from the start of the year, not just January 1. Without `--collapse none`, Wayback normally gives one capture per year for a page. A suspiciously quiet year, explained.

- To start at the other end, use `--order newest`. To keep paging forward, use the oldest first and repeat the arguments on the `continue:` line with its `--cursor` value.
- To check several URLs with the same options, use `archives_snapshots_many` if available. Check each result separately. Continue one target at a time with `archives_snapshots`. On the CLI, run `snapshots` once per target.
- For wider coverage, omit `--provider`. Check which archives answered. A timeout or an unsupported lookup says nothing about whether a page existed. Common Crawl checks one crawl per call. Use `--collection` to check another.

Report the original URL, archive, capture time and snapshot link together. If nothing turned up, name the archives and dates checked. A listing can tell you when a page was saved. To quote it, read the snapshot with `archives content` or `archives_content`.
