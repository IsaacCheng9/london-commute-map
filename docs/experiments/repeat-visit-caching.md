# What Do Repeat Visits Still Cost?

**Almost nothing, in the common case: a return visit within five minutes downloads 1.4 KB at worst and then 0 B, with no requests reaching the server at all by the third visit.** What is left to win is on the first visit, where Brotli could take about a quarter off the data files – roughly a fifth of the 5.33 MB download – and on the roughly 700 ms of revalidation a visit pays once the five minutes expire. Measured on 1 January 2027.

## The Question

[smaller-files.md](smaller-files.md) attacked the size of the first visit. This is the other half: what does coming back to the map cost, and is there caching left that nobody has claimed? The site has no service worker, and the data files are served with `max-age=300` and revalidation, so the answer depends on which of those paths a visitor actually takes.

## The Test

- The live site and a local mirror of it, driven by Playwright with the system Chrome
- Requests counted server-side, so the byte totals are only what really crossed the wire
- Best-of-2: each visit repeated and the better run kept, as other work was running on the machine
- Three kinds of visit in the same browser profile: a quick return (inside the five-minute `max-age`), a return after it expires, and a cold visit with nothing cached

## Results

| Return visit | Downloaded | Requests reaching the server | First map |
| --- | ---: | ---: | ---: |
| Within 5 minutes, second visit | 1.4 KB | none for data | 190–220 ms |
| Within 5 minutes, third visit | 0 B | none | 190–220 ms |
| After the 5 minutes expire | about 5.7 KB | 10–21 conditional | about +700 ms |
| Cold, nothing cached | 5.33 MB | all of them | 2.59 s |

The 1.4 KB on the second visit is byte-range traffic for the street map's pmtiles, which the data files' five-minute window does not govern; all ten data files come from the disk cache. By the third visit even the pmtiles traffic is gone, and the server sees nothing at all. On an expired return the server counters recorded all ten data files revalidating, 12 revalidations in all and every one a 304; across runs the conditional requests ranged from 10 to 21 depending on how many asset validators had lapsed. That is 5.7 KB on the wire, but the extra round trips push the first map about 700 ms later.

The cold visit's wire, for comparison:

| Cold visit | Wire |
| --- | ---: |
| Data files | 4.56 MB |
| Website assets | 652 KB |
| WebAssembly | 118 KB |
| **Total** | **5.33 MB** |

## The Headers

Audited on the live site file by file:

| File | Cache header | Verdict |
| --- | --- | --- |
| Website assets, pages.dev | immutable, content-hashed | ideal |
| `index.html` | max-age=300, no validator | re-downloaded whole when it expires |
| WebAssembly | max-age=300 + weak ETag | revalidates cheaply |
| Data, `latest` | max-age=300 + strong ETag | the one worth pinning |
| Data, `snapshots/<id>/` | immutable, 1 year | already set, and the site never uses it |
| Street map, pmtiles | immutable + byte ranges | ideal |

There is no service worker.

## A Correction to smaller-files.md

[smaller-files.md](smaller-files.md) says R2 "sends a file as it was uploaded" and that Cloudflare's compression list leaves plain binary files out – though that doc notes it never tested the octet-stream path. This audit did, on the objects published at the time, which were uploaded raw. Every one arrived compressed: `h3_cycles.compact.bin` at 499,040 B against 2.63 MB stored, matching our own gzip-6 copy's 499,062 B. So on the observed path the edge delivered bytes as small as our own gzip-6 copies – and since this study the publish path gzips the originals itself, making on-the-fly compression a fallback rather than the load-bearing mechanism. Brotli is still not offered, though: asking with `Accept-Encoding: br` returns identity. Brotli only arrives if we compress before uploading.

## The Head-Room That's Left

- **Brotli before upload** would take 25.2% off the first visit's data, 4,423,625 B to 3,308,067 B.
- **gzip at level 9 before upload** buys little beyond gzip-6: [smaller-files.md](smaller-files.md) measured locally that level 9 takes about 0.08 MB off the five files together over gzip-6, at most a dozen-odd KB on the largest. Brotli dominates it completely.

## What Was Rejected

Each of these was ruled out with numbers, not by feel:

- **A service worker for the data.** It would save 0 B of data payload – 304s still carry response headers, but nothing more. Repeat visits are already served from cache and expired ones are already 304s; a service worker would only spare the round trips, and pinning the data files to snapshot ids removes their revalidation without one (the WebAssembly and the manifest would still revalidate). It also adds a risk of its own, separate from the storage bugs the repository has recently been fixing – #302 stopped a full local storage from losing a saved place: a cache-first service worker can serve stale data after a bad publish.
- **zstd.** [Safari has it only from version 26.3](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Encoding#browser_compatibility).
- **Raising `max-age` on `latest`.** A longer expiry keeps the race where a visitor gets a new manifest over old files, which snapshot-id pinning removes outright.
- **Fixing the two dev servers.** See below; they mislead the bench, but no visitor pays for them.

The gotchas themselves are worth recording:

- `web/bench/page.mjs`'s `serve()` sends only `content-type`, so nothing is ever cached and every visit re-downloads the whole data set raw, tens of megabytes. Never use it for repeat-visit benching.
- `vite preview` sends `no-cache` and never compresses `application/octet-stream`, so visits re-download 15 MB.

## What This Doesn't Show

- **Best-of-2 is thin evidence.** Ranges are given where runs disagreed; the expired-visit request count in particular varied from 10 to 21.
- **Phones weren't tested**, and only one desktop machine was.
- **The Brotli figure is a file-size measurement**, not a production first visit with Brotli served.
- **Cloudflare's on-the-fly compression is behaviour we observed, not promised.** It could change or stop.

## In Flight

Two branches are implementing the two wins this study points at, neither measured in production yet:

- **Pinning the data files to immutable snapshot ids**, so a repeat visit needs no conditional requests for the snapshot's data.
- **Pre-compressing the compact files with Brotli in the ETL**, so visitors get the 25.2% without waiting on Cloudflare.
