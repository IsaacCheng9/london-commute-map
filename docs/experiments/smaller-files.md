# How Can the Map's Data Be Smaller to Download?

**Store each number as its difference from an earlier one before compressing it.** With gzip, that cuts the five files everyone downloads from 8.2 MB to 2.9 MB, and buses are ready after 5.9 seconds instead of 10.3 on a 10 Mbps connection. Brotli would shrink them further, but hasn't been tried on the map's storage. Measured on 31 December 2026.

## The Question

The map works out journeys in the browser, so every visitor downloads the timetables and the walking and cycling times. Most of that is clock times and hexagon numbers. Gzip, which the map used on its own at first, looks for repeated bytes, and rising numbers such as 541, 543, 546 rarely repeat.

[#176](https://github.com/IsaacCheng9/london-commute-map/pull/176) stores the gaps instead (541, 2, 3). Gaps are small and similar from one trip to the next, so gzip finds far more to shrink. The website adds them back up and checks that it has the exact original file.

## The Options

- **gzip**, which every browser can unpack
- **Brotli**, which is newer and usually smaller. All the main browsers have had it since 2017.
- **zstd**, which is quick to unpack, but [Safari only has it from version 26.3](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Encoding#browser_compatibility)
- **Differences first**, followed by any of these

Notes from the time show that Brotli was measured too. It cut an early version of the differences from 2.6 MB to 2.0 MB, but was left for later. The comparison with zstd is new.

## The Test

- The map's data of 31 December 2026: the rail and bus timetables, walking times with and without buses, and cycling times
- gzip at level 6, as the map is published, and strong settings for the others: Brotli 11 and zstd 19
- Unpacking timed in Chrome 159 on an Apple M5 Max, 31 times each, with the versions taking turns
- First visits in the same Chrome at a simulated 10 Mbps with a 60 ms delay, six for each version, in turn and two at a time. The street map and the website's own files shared the connection.

The computer was busy with other work, so the tables give the middle time and the range.

## Results

For the five files together, which are 22.9 MB before compression:

| | Size, originals | Size, differences | Unpack originals | Unpack and add up differences |
| --- | ---: | ---: | ---: | ---: |
| **gzip** | 8.2 MB | **2.9 MB** | 58 ms (50–67) | 61 ms (52–71) |
| **zstd** | 4.6 MB | 2.4 MB | 46 ms (37–60) | 63 ms (49–73) |
| **Brotli** | 4.1 MB | 2.2 MB | 62 ms (51–71) | 76 ms (64–91) |

These times include copying the files within the computer. Checking the restored files takes about another 10 ms. All are tiny beside the download:

| First visit | First journey times | Buses ready | Map data |
| --- | ---: | ---: | ---: |
| Originals, gzip | 3.4 s (3.4–3.5) | 10.3 s (10.3–10.4) | 9.7 MB |
| **Differences, gzip (the map today)** | 2.8 s (2.8–3.3) | 5.9 s (5.9–6.4) | 4.4 MB |
| Originals, Brotli | 2.7 s (2.7–2.8) | 6.9 s (6.8–7.0) | 5.7 MB |
| Differences, Brotli | 2.5 s (2.4–2.7) | 5.4 s (5.3–5.5) | 3.7 MB |

When #176 was merged, the same five files went from 6.9 MB to 2.4 MB, and buses were ready after 3.5 seconds instead of 7.0. Those times can't be compared with the ones above, as the files have grown and that test left out the street map.

## Where the Saving Comes From

- **Bus timetable, 5.3 MB to 1.3 MB:** storing departures as differences saves 2.1 MB, arrivals 1.7 MB and the position of each trip 0.2 MB. Each departure is compared with the arrival at the same stop, as most are equal. Comparing it with the departure before would make the file 0.4 MB larger.
- **Cycling times, 1.06 MB to 0.50 MB:** nearly all of it, 0.51 MB, comes from the list of hexagons near each station. Those are stored in order, so the gaps are small.

## Why Not Brotli or zstd?

Cloudflare R2, which stores the map's data, sends a file as it was uploaded. Cloudflare can compress some files on their way to visitors, but [its list of types](https://developers.cloudflare.com/speed/optimization/content/compression/) leaves out plain binary files like these by default. A site with its own domain can [set a rule to change that](https://developers.cloudflare.com/rules/compression-rules/), which wasn't tested. So each file is compressed before it's uploaded, and everyone gets the same copy.

- **zstd** would fail in older versions of Safari.
- **Brotli** should work, as [R2 can label a file with how it was compressed](https://developers.cloudflare.com/r2/api/s3/api/). There's no record of anyone checking that it arrives intact in each browser. Publishing would also need an extra Python package.

Brotli alone would have given about three quarters of the saving, with no differences to add up. Using both is smallest.

## What This Doesn't Show

- **Phones weren't tested.** They take longer to unpack files and add up the differences.
- **Real connections vary.** On a faster one, the download matters less.

## Worth Another Look

None of these is on the map yet:

- **Brotli with the differences** would save another 0.7 MB. It needs a trial with one file on the real storage first.
- **Storing the two bytes of each number apart**, after taking differences, cut the rail timetable from 459 KB to 371 KB and the bus timetable from 1,330 KB to 1,212 KB with gzip.
- **Rents, crime and neighbourhood figures** have no smaller copies. Storing their hexagon codes as differences would save about 0.12 MB of 1.47 MB.
- **gzip at level 9** would take 0.08 MB off the five files, with nothing to change on the website.

The test code isn't in this repository, as nothing uses it.
