# Which Extra Data Transforms Still Pay Off Under Brotli-11?

**Monotonic offset and walk-minute deltas plus Brotli-11 on the remaining direct binaries cut 498 KB (13.4%) from every first visit with zero browser changes, while byte-splitting `u16` fields is no longer worth doing once Brotli-11 is live.** Under gzip-6, byte-splitting delta-encoded `u16` columns saved 204 KB across the rail and bus timetables, which [smaller-files.md](smaller-files.md) flagged as worth another look. Under Brotli-11, Brotli captures 67% of that saving on its own: byte-splitting leaves only 67 KB across both timetables while making five other snapshot files larger. Measured on 1–2 January 2027.

## The Question

[#319](https://github.com/IsaacCheng9/london-commute-map/pull/319) switched the map's `.compact.bin` copies from gzip-6 to Brotli-11, cutting first-visit binary downloads from 4,417 KB to 3,706 KB (excluding `manifest.json` and the street-map PMTiles archive). Three questions remained:

1. **Direct binaries:** `rents.bin`, `crime.bin` and `neighbourhood.bin` have no compact copies and still shipped as gzip-6. How much does Brotli-11 save on them?
2. **Missing delta steps:** [`compact.py`](../../etl/src/commute_etl/compact.py) only delta-encoded three columns per file, leaving six monotonic `u32` CSR offset tables in `LCMT` timetables and `edge_walk_mins` in `LCMW` walk tables untouched. How much do those save when [`compactFiles.ts`](../../web/src/worker/compactFiles.ts) already decodes arbitrary step widths?
3. **New transforms:** Do byte-splitting delta-encoded `u16` columns (left open in [smaller-files.md](smaller-files.md#worth-another-look)) or delta-encoding non-monotonic ID columns still earn their complexity under Brotli-11?

## The Test

- The 31 December 2026 snapshot (`2026-12-31-v8`): rail, bus and late-train `LCMT` timetables, rail/bus walking and cycling `LCMW` tables, `delays.bin`, `rents.bin`, `crime.bin`, `neighbourhood.bin` and `places.bin` (`h3_drives.compact.bin` was not present in this bundle)
- Gzip at level 6 (Python's `gzip.compress(..., mtime=0)` default) against Brotli at quality 11 (`brotli.compress(..., quality=11)`), matching [`snapshot.py`](../../etl/src/commute_etl/snapshot.py)
- Candidate transforms evaluated on the exact original bytes and cross-checked bit-for-bit against the unmodified [`restoreCompactBytes`](../../web/src/worker/compactFiles.ts) decoder in Node.js 26.15.1
- Publish compression wall-clock timed sequentially versus `ThreadPoolExecutor` on Apple Silicon (`CPython 3.15.2`)

## What Shipped (Zero Browser Changes)

Two ETL-only changes cut **497.8 KB (13.4%)** from every first visit (**504.3 KB** including on-demand `timetable_late.compact.bin`), bringing first-visit binaries from **3,706 KB** down to **3,209 KB**:

| File | Load phase | Pre-`#319` (gzip-6) | Post-`#319` (`main`) | After changes | Saving vs `main` |
| --- | --- | ---: | ---: | ---: | ---: |
| `timetable.compact.bin` | Core | 459,082 B | 315,059 B | **306,000 B** | −9,059 B |
| `delays.compact.bin` | Core | 444 B | 387 B | **387 B** | 0 B |
| `h3_walks.compact.bin` | Core | 210,122 B | 184,636 B | **173,793 B** | −10,843 B |
| `rents.bin` | Core | 212,062 B | 212,062 B | **167,458 B** | −44,604 B |
| `h3_cycles.compact.bin` | Extras | 499,040 B | 423,612 B | **375,016 B** | −48,596 B |
| `crime.bin` | Extras | 419,964 B | 419,964 B | **335,459 B** | −84,505 B |
| `neighbourhood.bin` | Extras | 839,743 B | 839,743 B | **566,309 B** | −273,434 B |
| `timetable_buses.compact.bin` | Buses | 1,329,953 B | 927,891 B | **901,783 B** | −26,108 B |
| `h3_walks_buses.compact.bin` | Buses | 446,205 B | 383,093 B | **382,471 B** | −622 B |
| **First-visit binaries** | **All** | **4,416,615 B** | **3,706,447 B** | **3,208,676 B** | **−497,771 B (−13.4%)** |
| `timetable_late.compact.bin` | On-demand | 140,587 B | 104,477 B | **97,994 B** | −6,483 B |

Grouped by load phase:

- **Core first paint** (`timetable`, `delays`, `h3_walks`, `rents`): 712.1 KB to **647.6 KB** (−64.5 KB)
- **Background extras** (`h3_cycles`, `crime`, `neighbourhood`): 1,683.3 KB to **1,276.8 KB** (−406.5 KB)
- **Buses** (`timetable_buses`, `h3_walks_buses`): 1,311.0 KB to **1,284.3 KB** (−26.7 KB)

Why each piece needed no browser change:

- **Brotli-11 on `rents.bin`, `crime.bin` and `neighbourhood.bin` (−402.5 KB).** Browsers decompress HTTP `Content-Encoding: br` transparently and [`R2Store.download_file`](../../etl/src/commute_etl/r2.py) already inspects `ContentEncoding` for every `.bin` object except `places.bin`. The one non-browser consumer was [`scripts/check_times.py`](../../scripts/check_times.py), whose monthly GitHub Actions workflow runs on system `python3` without the `brotli` package; it now unpacks `Content-Encoding: br` responses via Node.js's built-in `zlib.brotliDecompressSync`.
- **Missing monotonic deltas in [`compact.py`](../../etl/src/commute_etl/compact.py) (−95.2 KB first visit, −101.7 KB overall).** Adding the six remaining monotonic `u32` CSR offset tables on `LCMT` (`stop_route_offsets`, `route_stop_offsets`, `route_trip_offsets`, `transfer_offsets`, `stop_name_offsets`, `route_name_offsets`) and 1-byte `edge_walk_mins` on `LCMW` (whose layouts are documented in [`engine/README.md`](../../engine/README.md)) works with the existing client because `restoreCompactBytes` already executes arbitrary `[start, end, width, back]` steps byte-by-byte, including `width = 1`.
- **Threaded Brotli-11 publish (34.0 s to 14.3 s sequential vs threaded).** C `brotli.compress` releases Python's GIL, so compressing distinct upload payloads in a `ThreadPoolExecutor` (largest files submitted first) cuts publish compression time by roughly 2.4x and hides the extra roughly 4.8 s cost of Brotli-11 on `rents.bin`, `crime.bin` and `neighbourhood.bin` behind `timetable_buses.compact.bin`.

## Negative Results

### 1. Byte-Splitting Delta `u16`s Is Not Worth Doing Under Brotli-11

[smaller-files.md](smaller-files.md#worth-another-look) noted that separating the low and high bytes of each delta-encoded `u16` field shrank the rail and bus timetables by **204.3 KB** under gzip-6. Re-measuring the same byte-split transform under Brotli-11 shows why it is not worth adding a new transform opcode to `manifest.json`, `compact.py` and `compactFiles.ts`:

| File | Baseline (Brotli-11) | Byte-split delta `u16` (gzip-6 diff) | Byte-split delta `u16` (Brotli-11 diff) | Extra monotonic deltas (Brotli-11 diff) |
| --- | ---: | ---: | ---: | ---: |
| `timetable.compact.bin` | 315,059 B | −87,402 B (−19.0%) | −34,651 B (−11.0%) | **−9,059 B** |
| `timetable_buses.compact.bin` | 927,891 B | −116,899 B (−8.8%) | −32,755 B (−3.5%) | **−26,108 B** |
| `timetable_late.compact.bin` | 104,477 B | −5,613 B (−4.0%) | −498 B (−0.5%) | **−6,483 B** |
| `h3_walks.compact.bin` | 184,636 B | −1,556 B (−0.7%) | −142 B (−0.1%) | **−10,843 B** |
| `h3_cycles.compact.bin` | 423,612 B | −6,389 B (−1.3%) | +498 B (worse) | **−48,596 B** |
| `h3_walks_buses.compact.bin` | 383,093 B | −6,377 B (−1.4%) | +4,021 B (worse) | **−622 B** |
| `rents.bin` | 167,458 B | — | +4,716 B (worse) | — |
| `crime.bin` | 335,459 B | — | +14,347 B (worse) | — |
| `neighbourhood.bin` | 566,309 B | — | −2,236 B (−0.4%) | — |
| `places.bin` (raw `LCMP` v3) | 443,893 B | — | +21,171 B (worse) | — |

Brotli-11's context modelling and larger LZ77 window already capture two-thirds of the gain that byte-splitting gave gzip-6. Across both first-visit timetables, byte-splitting only saves **67.4 KB** (under 1.8% of first-visit binaries), while inflating five other files because splitting breaks cross-byte structural patterns that Brotli matches directly. That is too small a win to justify a new manifest schema field, dual-format rollout ordering and client un-transposition work.

### 2. Delta-Encoding Non-Monotonic Columns Hurts Under Brotli-11

Delta-encoding columns that are not globally monotonic consistently **increased** Brotli-11 output size:

- `stop_routes` (`u16` per stop): **+8.7 KB** on `timetable_buses`
- `transfer_to_stop` (`u16` stop IDs): **+7.0 KB** on `timetable_buses`
- `trip_delay_profile_id` (`u16` profile index): **+0.6 KB**
- `transfer_walk_mins` (`u8`): **+0.4 KB**
- `places.bin` latitudes and park positions: **+31.5 KB**

When an ID or coordinate jumps back and forth, differences wrap around modulo `2^8` or `2^16` into noisy values, whereas raw IDs repeat intact and match cleanly in Brotli's LZ77 dictionary.

## Worth Another Look

Two wire-size opportunities remain, both requiring coordinated browser changes so they were left out of this round:

- **Serve `places.bin` as raw `LCMP` v3 with `Content-Encoding: br` instead of internal gzip-6.** That saves **80.4 KB (−15.3%)** on the on-demand 524 KB download (524,297 B gzip-6 to 443,893 B Brotli-11) and removes `DecompressionStream("gzip")` from [`nearestPlaces.ts`](../../web/src/worker/nearestPlaces.ts), which currently hashes the gzipped bytes and needs a magic-byte check during rollout.
- **Compact copies (H3 `u64` delta) for `rents.bin`, `crime.bin` and `neighbourhood.bin`.** Delta-encoding their sorted H3 hexagon indices saves another **81.1 KB** on top of Brotli-11 (`rents.bin` −21.6 KB, `crime.bin` −30.0 KB, `neighbourhood.bin` −29.5 KB, roughly 2.5% of first-visit binaries), at the cost of three more `.compact.bin` objects and client `fetchCompactAsset` wiring.

## Limits

- **Single snapshot measured.** Wire sizes come from `2026-12-31-v8`; exact byte counts move slightly as timetables and bus stops change, and `h3_drives.compact.bin` was absent from that bundle.
- **Threaded speedup scales with CPU cores.** On machines with fewer cores than files, publish wall-clock sits between the sequential and 8+ core figures, and cannot beat the single largest Brotli-11 file (`timetable_buses.compact.bin`, about 14–16 s on Apple Silicon).
