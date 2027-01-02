# Map

The map itself: a static TypeScript site using [MapLibre](https://maplibre.org) for the map and the [H3 grid](https://h3geo.org) for the hexagons, which this guide calls areas. Routes are worked out in a Web Worker, so the page stays responsive.

To run it, follow [Run It Locally](../README.md#run-it-locally) in the main README.

**Contents:** [Code Layout](#code-layout) · [Demo and Real Data](#demo-and-real-data) · [How Results Are Calculated](#how-results-are-calculated) · [How the Page Works](#how-the-page-works) · [Speed Checks](#speed-checks) · [Deployment](#deployment)

## Code Layout

| Path | Contents |
| --- | --- |
| [`src/main.ts`](src/main.ts) | Creates the parts below and connects them |
| `src/app/` | What the app does: one file for each job, such as opening an area (`areaDetails.ts`), working out the map's times (`mapTimes.ts`) or deciding which panels are open (`sheets.ts`). They share the state in `store.ts` |
| `src/ui/` | What people see: panels, sections and wording, plus the fares and other typed-in figures |
| `src/map/` | Drawing the map, its colours, the routes and the area limits. `hexTiles.ts` cuts the areas into map tiles in a worker, each when the map asks for it, as MapLibre would keep a copy of every area at every zoom. The same worker finds the line round the areas that fit, so it can appear a moment after a limit changes. `areaAspects.ts` compares areas on things such as noise and green space, `figureScales.ts` sets the five steps that give each figure its dot, word and colour, `aspectScales.ts` describes them for the map's key, `areaDescription.ts` turns what stands out into a sentence, `whatMatters.ts` ranks areas by the ones someone picks, and `similarAreas.ts` finds places much like an area for less |
| `src/state/` | The settings, links, and what the browser stores |
| `src/worker/` | Loading the data and running the engine, away from the page |
| `tests/` | Vitest tests |
| `bench/` | [Speed checks](#speed-checks) |

Most files in `src/app/` export a `create…` function that lists what it needs from the others. `main.ts` passes those in, so the running parts never import each other. The other files are small helpers, and `store.ts`, which holds the shared settings and results. Files that end in `.tsx` are drawn with [React](https://react.dev): the area details, the comparison, Top areas, the map's key, the live TfL status and notices on the map, the search box, the dialogs, the filters, the phone's top bar and the map picker's banner. Their components turn the latest settings and results into the page, and keep no copy of them. React changes only what differs, and so keeps focus and open boxes. In windows at least 1,280 pixels wide, `ui/expandButton.tsx` lets a panel grow over most of the map: the area details then open every section in two or three columns, with what can change the journey always starting a column of its own beside it when there are three, and `Top areas` sets its best five side by side in the comparison's own table, until they shrink again.

The area details take every text size from the `--text-…` variables on `.inspector-card` in `styles.css`, where nothing is smaller than 12 pixels, or 13 on a phone. A style shared with another panel falls back to that panel's own size, as in `var(--text-note, 0.7rem)`.

An `i` beside a row, such as `How often` or `Flood Risk`, opens its explanation underneath (`explainedRow.tsx`), so that it covers nothing. Headings and the boxes under Monthly cost keep the floating box of `ui/explain.tsx`, as a heading's is about everything below it and a box is too narrow for a paragraph.

The filters, in `src/ui/filters/`, have a file for each section, and `controlPanel.tsx` puts them together. To add a setting under More options, add two things to its group's file, such as `trains.tsx`: an entry that says when it counts as changed and how to describe it, and its control. That covers the drawing. A new setting also needs its starting value in `state/appState.ts`, its place in links in `state/urlState.ts` and `URL_SYNCED_KEYS` in `app/store.ts`, its handler's type in `ui/filters/view.ts`, and what happens when it changes in `app/filters.ts` and `app/settings.ts`. One that changes travel times must also reach the router, usually through `app/routeRequest.ts`. `fields.tsx` has the sliders, menus, tick boxes and text boxes to build it from.

Every panel, the map's key and the opening screen share three sizes of text, set at the top of `src/styles.css`: `--text-note`, `--text-body` and `--text-title`. iPhones zoom in on a field whose text is smaller than 16px, so menus and boxes stay at 16px underneath. `ui/menu.tsx` lays the device's own menu, unseen, over smaller words, and styles shrink the boxes with `--typed-scale`. A test fails if anything in the filters, the key or the opening screen sets a size of its own.

The search, in `src/ui/search/`, keeps its rules away from its drawing: `places.ts` matches and joins places, `stationNames.ts` scores how well a name fits what was typed, `lookups.ts` asks other sites for them, and `searcher.ts` decides what the box shows and what each key does. Each workplace has a box of its own, kept in `workplaceSearch.ts` and drawn by `workplaceField.tsx` in both the filters and the opening screen. The box at the top only looks up areas, or adds the places and flats that other panels ask for.

## Demo and Real Data

By default the map uses a small built-in network, marked `Made-up figures` on screen. Its areas have no tick or cross against your limits, and no links to homes. It needs no API keys, only an internet connection for the base map. Dropped pins must be within about a 25-minute walk of a demo station. The demo has no timetable, so it uses fixed times, assumes that evening trips match morning ones, and leaves out anything that depends on real trains.

To use real data files or another base map, copy `.env.example` to `.env.local` and set:

| Variable | Purpose |
| --- | --- |
| `VITE_SNAPSHOT_BASE_URL` | Folder with the data files below |
| `VITE_WASM_URL` | The compiled engine's JavaScript file. Cloudflare Pages deploys default to `/wasm/router_wasm.js?v=<version>`, and local development to `${VITE_SNAPSHOT_BASE_URL}/router_wasm.js` |
| `VITE_PMTILES_URL` | A self-hosted [Protomaps](https://protomaps.com) base map, using tile schema v4 |
| `VITE_NOMINATIM_URL` | Another [Nominatim](https://nominatim.org) `/search` address for place search |
| `VITE_TFL_STATUS_URL` | Another TfL `/Line/Mode/.../Status` address for live disruption |

Without `VITE_PMTILES_URL`, the base map comes from OpenStreetMap's public tiles. Their [usage policy](https://operations.osmfoundation.org/policies/tiles/) allows light use, so host your own before publishing the site. The [hosting guide](../docs/hosting.md) explains how.

### Which Files Load When

The first map waits only for the engine, `manifest.json` and the [four core files](../engine/README.md#data-file-formats). The rest arrive later, if the manifest says they exist:

| File | Manifest entry | Loaded | If it fails |
| --- | --- | --- | --- |
| `h3_cycles.bin` | `hasCycles` | After the first map | No cycling |
| `crime.bin` | `hasCrime` | After the first map | No crime figures |
| `neighbourhood.bin` | `hasNeighbourhood` | After the first map | No neighbourhood figures, council tax or listing links |
| `timetable_buses.bin`, `h3_walks_buses.bin` | `hasBuses` | After those three | Trains only, with a notice and `Try again` |
| `h3_drives.bin` | `hasDrives` | When someone ticks `Drive` | Clears `Drive`, keeps the other ways and says so. Ticking `Drive` again retries |
| `places.bin` | `placesSha256` | When an area is opened or compared | Walking times without place names. It tries again at the next drawing |
| `timetable_late.bin` | `hasLateTrains` | When an area is opened or compared | No last train home |

- Until the first three arrive, panels say that they are loading, and a map that needs them says `Updating…`.
- Buses can make a time shorter or longer. Until the map's times include them, the key says `Adding buses… times may change`, an open area says so instead of checking your limits, and Top areas and the comparison say `Buses loading`.
- A snapshot whose manifest has no usable `stationAreas` loads the first three before the first map, because cycling times help to place its stations.
- On a slow connection, the street map waits for the core files and the engine, so that it doesn't slow them down. A connection counts as slow if the small file that lists the map's tiles takes 500 ms or more. The tiles then load as soon as the core files arrive or fail, or after 10 seconds, whichever comes first. OpenStreetMap's tiles don't wait.
- The cycling, crime and neighbourhood files have 30 seconds to arrive, and the page goes without any that take longer.
- When the manifest lists `compactFiles`, the worker downloads the smaller [compact copies](../etl/README.md#compact-copies), restores them and checks their SHA-256. If one is missing or wrong, it downloads the original, and if that is wrong too, the file counts as failed.
- Who lives near each area comes with the site instead ([`people.bin`](../etl/README.md#who-lives-nearby), about 262 KB gzipped on disk, 488 KB unpacked), so any snapshot works with it. It loads when an area is opened or compared. If that fails, the figures are left out and the next drawing tries again.
- The names of places also come with the site (`areaPlaces.json`, 33 KB compressed). They load after the first map's files, and every area is then named at once. Until then, an area's name shows as `…`. If the list doesn't arrive within 3 seconds, or the map's data has no boroughs, areas are named after their stations.
- The engine makes its own copy of each file, so the worker keeps only what the page still reads. A new walking speed replaces the engine's walks, not the whole engine.
- The panel's footer shows the date of the data. A missing or unreadable manifest doesn't stop the core files from loading.

### When Something Can't Load

- **The data or engine:** if the data can't be loaded, the worker tries once more without the browser's cache, in case its manifest was out of date. If that fails too, or the engine can't start, a card says `The map didn't load`. `Try again` reloads the page with the same settings, and a link shows the demo as an example. A browser too old for the engine is asked to update instead.
- **The site's own files:** after an update, a saved copy of the page can ask for scripts that are gone. A short script in [`index.html`](index.html) then reloads the page once. If that doesn't help, it asks the reader to reload in a minute. It relies on missing files returning a 404, which [`public/404.html`](public/404.html) makes sure of.

## How Results Are Calculated

The published data covers London and towns within about 60 km of Charing Cross, such as Reading, Guildford and Southend, leaving out open countryside. Hover over, focus or tap an 'i' beside a heading on the page for a short note on the figures under it.

### Commute Times

Times run from door to door: the walk, cycle or drive to a station, getting to the platform, each ride and change, and the way out.

- **To work:** `Arrive by` runs from 07:30 to 10:00 (09:00 by default). Of the journeys that arrive in the 30 minutes up to that time, the map takes the shortest, so a slow train that leaves a few minutes later doesn't win.
- **Home:** `Leave at` runs from 16:30 to 19:30 (17:30 by default), and the map takes the shortest journey that leaves in the 30 minutes after it.
- **Avoiding waits:** it takes a journey that arrives sooner, or leaves work later, if that saves time. It therefore rarely counts a wait at a change just to fit the 30 minutes.
- **On foot:** walking all the way is estimated at 4.8 km/h over 1.3 times the straight line. If that takes 30 minutes or less, no commute shows as longer. Walks of up to 35 minutes also appear as an alternative. Raising `Max Time to Station` past either number raises it too.
- **Two workplaces:** each area shows the longer of the two commutes.

### Typical and Bad Days

The page calls the three kinds of day `Scheduled`, `Typical day` and `Bad day`. The last two are `P50` and `P90` in small text, in links (`mode=p50`) and in the code.

- The engine simulates 100 days for trains alone and 50 with buses, always with the same random numbers so that the map doesn't change by itself. `P50` is the middle day, and 9 in 10 days take no longer than `P90`.
- Each day sets off when the scheduled journey does, and counts until arrival. Missing a connection means waiting for the next service or taking another route, so `P90` can be much longer where services are infrequent.
- An area shows `Too late to time` if such a day means reaching work over 45 minutes late, getting home over 90 minutes late, or not getting there. The map leaves out trains that start late in the evening, so a later one may get you home.
- `Delay risk` is `Bad day` minus `Scheduled`.
- National Rail delays are averages for each train company, and Tube and DLR ones for each line. The Elizabeth line and Overground use line figures where TfL has them, buses share one network-wide pattern, and trams and river buses use fixed estimates. The [pipeline guide](../etl/README.md#delays-and-cancellations) lists the sources.

### Getting to the Station

- **`Walk`, `Cycle` and `Drive`** can be ticked in any mix, and the map uses the quickest for each area. At least one stays ticked. The opening screen borrows the same boxes. Links say `access=walk,drive`, or `access=drive-only` for driving alone, because `access=drive` in older links also allowed walking.
- **`Max Time to Station`** covers whichever way an area uses, from 5 minutes to 45 for walking, 30 for cycling or 20 for driving, where the data stops. In a mix, the shorter ones stop at their own end. It starts at 30, or 20 for `Drive` alone.
- **`Drive`** takes you to a station outside London that has a car park. With another way ticked, it is used only if it saves at least 10 minutes, or if the other ways have no route. On its own, it leaves out most of London. The timetable decides, and the `Typical day` and `Bad day` times then go the same way, as you can't tell in the morning what kind of day it will be. Each of two workplaces has its own choice. Its time includes 5 minutes to park and walk in. Drive times leave out traffic on the day, even on a `Bad day`, and whether the car park is full.
- **Parking** starts at a typical £8 for each office day, and is added to the travel cost of areas whose route uses the car. Enter your own price while `Drive` is ticked (`parking=7.5` in the URL), or 0 if someone drops you off. Two workplaces pay once a day, as if you share the car. Petrol isn't included.
- **`Walking`** offers `Slower` (4.2 km/h, the average in TfL's answers), `Normal` (4.8 km/h) and `Faster` (5.5 km/h). It changes the walks from home to a station, from a station to a searched or dropped workplace, and all the way on foot. Changes, platform times, a `Walk from station to office` and walks to parks or shops keep their usual times.
- The data holds whole minutes and stops at 45 minutes, or 15 for buses, at normal speed. So a changed speed can be a minute out, and with `Faster` and a limit over 39 minutes, some areas you could reach are missing.

### Trains and Buses

- **`Changes`** can be limited to none, one or two. The engine finds the best route within the limit, and an area without one turns grey. Any bus, tram or boat counts as boarding again, a walk between stations is part of a change, and with two workplaces the limit applies to each. Up to three changes are possible.
- **`Include buses`** turns off the buses in TfL's timetables. Walks to and from a bus stop can take up to 15 minutes.
- **`High-speed trains`** turns off Southeastern's trains to and from St Pancras, which are quicker but cost more. An area uses one only if it saves time in the chosen view, and its details then also give the quickest route without them. With `Drive` ticked, areas that walk or cycle to the station are compared with routes that don't drive, and an area that drives to one never swaps to another way instead. The map, limits and ranking use the route shown.
- **`Train & tube lines`** draws the lines and stations in the timetable. National Rail companies share one thin line. Where a fast train skips stations, the map draws the stopping trains' route if it is at most 1.3 times as long.
- **Ride labels** name the line or train company, in its own colour, darkened until it is easy to read. A small drawing marks each kind of transport. The drawings are the project's own, in [`modeIcon.tsx`](src/ui/modeIcon.tsx), as the National Rail and TfL logos can't be used without permission. The colours are in [`styles.css`](src/styles.css), and a new line or company needs its own rule there.

### Workplaces

- Each workplace has a box that names it. Click the box to see the office buttons and `Pick on map`, or type over the name to change it. Escape, or leaving the box without choosing, brings back the workplace in use.
- `Add a second workplace` opens an empty box. It changes nothing on the map, and isn't part of a link, until a place is chosen in it. Removing the first workplace keeps the second.
- Each of the seven office buttons stands for one station, such as Tottenham Court Road for Soho. Times stop at that station until you choose a `Walk from station to office` of 1 to 30 minutes, which then counts both ways and everywhere.
- A searched or dropped workplace uses whichever station within a 30-minute walk, or bus stop within 15, makes the journey shortest. Different homes can therefore use different stations. This also means that a button and a nearby address can differ.
- Enter or `Show the map` takes a station whose whole name was typed, with or without short forms or extra words, such as `Old St` or `Farringdon tube station`. It asks `Which one?` about anything else that fits, such as part of a name or a misspelling, as `Barker Street` is a real street as well as a slip for Baker Street. A few small stations share a better-known place's name, such as Abbey Road or Birkbeck, so it asks about those too.
- Anything else is looked up online, and the only answer is taken. The stations arrive with the first map, so an earlier press waits for them.
- Walking all the way from home to an office button goes to its station first and then adds the office walk, because the map doesn't know which side of the station the office is on.

### How Close to TfL's Planner

The map is usually quicker. In December 2026 we compared 354 journeys with TfL's Journey Planner, both choosing the shortest in the same 30 minutes:

| Settings | Middle gap | Within 5 min | Within 10 min |
| --- | --- | ---: | ---: |
| As they come | At least 7 min quicker | 33% | 79% |
| With TfL's own walk to the office (353 journeys) | None | 82% | 97% |
| With that walk and `Slower` (346 journeys) | 1 min slower | 81% | 97% |

TfL walks more slowly, and carries on past the station to the exact workplace. Trips to and from King's Cross and Victoria are furthest out without that walk. A [monthly check](../docs/hosting.md#7-journey-times-against-tfl) looks for journeys that have moved since.

### How Often Trains Run

For example, `4 an hour, up to 23 min apart · 16 min later if missed`.

- It counts services from the same station to the same stop, half an hour either side of the journey shown, on any line. It leaves out slow ones that a later one overtakes, and gives a single figure only if the gaps are about equal.
- `Later if missed` compares your arrival with the earliest possible by any route from that platform a minute after the train leaves. It is left out if another route gets there by then, and for frequent trains that cost 10 minutes or less to miss.
- Of a journey's trains, it shows the one that costs the most to miss, or if none costs over 10 minutes, the one with the longest gap.
- Nothing shows where the timetable stops: before 06:00, from 10:00 to 16:00 and after 22:30.

### How Busy Trains Are

Area details give the fullest part of the journey at the time you would be there, such as `Very busy` and, in smaller text, `Between Bethnal Green and Liverpool Street, about 600 people on a train with 272 seats`. The figures are TfL's averages for a typical autumn 2025 day, estimated from ticket data. The cut-offs are this project's own:

| Label | Average train |
| --- | --- |
| `Seats usually free` | Under three quarters of the seats taken |
| `Standing likely` | From there up to 1 person standing in each square metre |
| `Busy` | 1 to 2 people standing in each square metre |
| `Very busy` | 2 to 3 people |
| `Packed` | 3 or more people |

They cover the Tube, the Elizabeth line and the Mildmay, Suffragette and Windrush lines. Everything else says `not known`, and so do stretches with fewer than three trains an hour. Two workplaces show the busier commute. Seats, standing room and sources are in [`crowding.ts`](src/ui/crowding.ts), and the pipeline guide explains the [yearly update](../etl/README.md#train-crowding).

### Air Conditioning

Area details say which trains in the journey have it, after one answer such as `On some lines`, which needs at least one line where every train has it. With two workplaces, it covers both journeys. `Some trains` means that the timetable can't tell which train will come. Fans and air cooling don't count, and buses, river buses and the comparison leave it out. Answers and sources are in [`airConditioning.ts`](src/ui/airConditioning.ts). Look again by 31 March 2027, when new Piccadilly line and DLR trains may have started, and after each May and December timetable change.

### Last Train Home

Area details and the comparison say when to leave work for the last train on a weeknight, rounded down to 5 minutes and allowing for your walks and changes.

- It comes from one night's timetable, Monday to Thursday, so engineering work can move the real one. Buses don't count.
- From a searched or dropped workplace, any station within a 30-minute walk counts. With `Drive`, only stations you can walk or, if ticked, cycle home from do, as your car may be parked at another one.
- A last train that takes over 30 minutes longer than the usual late one is skipped for the one before.
- Where trains keep running after 02:15, it says how far apart they are instead. With two workplaces, it covers the first.
- Nothing shows within walking distance of work or near the same station.
- Under `Quick Trips`, a line gives the last Saturday train from Soho wherever you work. Like the other quick trips, it ignores the limit on changes and always includes high-speed trains. It comes from one ordinary Saturday, so engineering work, which is common at weekends, can move the real one. Fridays differ too much to share it, and data without a Saturday leaves it out.

### Other Arrival Times

`Other arrival times`, or `Other leaving times` on the way home, charts the commute for every time in the menu, under one sentence of advice.

- It suggests the time closest to yours within 2 minutes of the quickest. Differences under 5 minutes count as about the same.
- The bars are always `Scheduled` times, because simulating delays for each one takes over ten times as long.
- Near the start of the timetable at 06:00, or its end in the evening, long commutes can look too slow or have no journey. The section names those times and never suggests them.

### Another Station

Under the journey, a line such as `Or walk to Clapham North: 44 min, 7 longer` gives the quickest way by another station that costs at most 10 minutes more in the chosen view, counting any earlier start. It follows the same choices as the main journey, and a drive must still save 10 minutes. Other platforms or names for the same station, and bus stops, don't count.

### If a Line Stops

`If a line stops`, in the area details and the comparison, closes each line, train company or bus on the journey in turn and gives the quickest way without it, by the timetable. A bus counts only if losing it costs at least 5 minutes, and near the timetable's edges a missing or slow way is marked as uncertain. Each way in the area details is one row, such as `Without the Victoria line: 11 min longer`, which opens to its steps. A row names any line on that way which is in trouble now, and every way prints in full.

### Check This Journey on TfL

The link opens TfL's Journey Planner in a new tab, from the middle of the area to the workplace or back, for the next Tuesday, Wednesday or Thursday. It skips 24 December to 1 January, but can't know about one-off bank holidays.

- If the journey starts with a cycle or a drive, the link starts at the station, so that TfL checks the same trains.
- It leaves out a `Walk from station to office` and moves the time to match.
- TfL gets only the two places, the date and the time, and only when you select the link. Areas with no route, or within walking distance of work, have no link.

### Monthly Cost

The total is typical rent for the chosen bedrooms, Council Tax for a Band D home and travel. Bills aren't included. Travel is the cheapest way for an adult to pay for the route shown:

- **What it compares:** pay as you go, a day return with some railcards, and a monthly Travelcard, or a Bus & Tram Pass if the route uses nothing else. A month is 52/12 weeks. For example, Brixton to Victoria costs £156 a month with pay as you go, because a Zones 1–2 Travelcard is £171.70.
- **Office days:** 1 to 5 a week (5 by default). Brixton to Victoria is £93.60 for three. Two workplaces share the setting, and their travel is added up.
- **Peak times:** 06:30 to 09:29 and 16:00 to 18:59, from when you would touch in. An evening trip into Zone 1 is off-peak, but Tube trips between Heathrow and Zone 1 are always peak. The trip home is assumed to reverse the way there.
- **Zones and changes:** fares cover every zone passed through, and a station on a boundary counts as whichever is cheaper. Changing on foot is one fare only between [stations that TfL links](https://content.tfl.gov.uk/out-of-station-interchanges.xlsx). Buses and trams within an hour share one Hopper fare, up to £5.55 a day.
- **National Rail in the zones:** most trains use their own fares, and cost more again with a Tube, DLR or central Elizabeth line ride in Zone 1. For example, Balham to Oxford Circus at peak times is £6.60 by train and Tube, or £3.90 by Tube alone.
- **High-speed trains:** £7.40 each way between Stratford International and St Pancras at peak times, and £5.10 off-peak. No cap or Travelcard covers them.
- **Known small errors:** Hatton Cross to Heathrow is free but has a price, and some routes that ride out and back through the same stations are priced slightly high. A route that avoids Zone 1 may need a touch on a pink reader. Weekly caps in the zones are left out, as a monthly ticket is already cheaper by then.

#### Railcards

| Choice | Covers | What it cuts |
| --- | --- | --- |
| `railcard=anytime` | 16-25, 26-30 and Veterans | Off-peak Oyster train fares and caps by a third, and ordinary day returns at peak times, though not below £12 before 10:00 |
| `railcard=senior` | Senior Railcard and Annual Gold Card | The same Oyster fares, but not day returns in the morning peak |
| `railcard=disabled` | Disabled Persons Railcard | Oyster train fares and caps at any time |

- None cut buses, trams or monthly Travelcards, and the pay as you go discount needs an Oyster card. Two workplaces share one railcard.
- Within the zones, `anytime` day returns are compared only for direct National Rail trains from Zones 5 and 6 into or across Zone 1. For example, Surbiton to Waterloo is £12.30 a day instead of £16.30.
- Network, Two Together and Family & Friends railcards don't work on Oyster, and the HM Forces Railcard can't be used for commuting, so they aren't offered.

#### Stations Beyond Zone 6

These use the contactless fare for that exact trip, from [TfL's fare finder](https://tfl.gov.uk/fares/find-fares/tube-and-rail-fares/single-fare-finder).

- They cover a direct train, or a change in Zone 1 to the Tube or Elizabeth line. Fares further out often change by station, so only Canary Wharf and Hammersmith have one. Other routes have a price only if TfL charges the same whichever way you go.
- Peak times depend on the direction, and the lower off-peak daily cap covers trips from 09:30.
- TfL publishes daily and weekly caps for stations that take Oyster, such as Epsom and Potters Bar, and for Iver to Reading. National Rail lists the rest, but [its terms](https://www.nationalrail.co.uk/terms-and-conditions/) don't allow copying them, so the note says that the weekly cap isn't included.
- Contactless takes no railcards. `anytime` and `disabled` day returns are included for direct trains from three stations, listed in [`outerFares.ts`](src/ui/outerFares.ts). Elsewhere, the note says that one may cost less.

#### `Up to` and Missing Prices

- **Season tickets aren't included**, because their prices are only in a large licensed data feed. They often cost less if you travel most days, so prices from outside the zones and for high-speed trains say `Up to` at four or five days a week, or on fewer days once they reach a weekly cap. For example, Slough to Paddington is `Up to £468`. Totals, `Top areas` and exports say so too, while limits, colours and ranking use the figure shown.
- **These have no price**, so the total becomes a `Partial monthly cost`:
  - River Bus, the Heathrow Express, the Gatwick Express and high-speed trains to or from Kent
  - The Elizabeth line to Heathrow, and stations without contactless, such as Guildford and Woking
  - East Midlands Railway, because we haven't confirmed that it accepts contactless
  - A few mixes of National Rail and TfL, mostly those that avoid Zone 1
  - Tube trips from a few towns with irregular fares, such as Sevenoaks and High Wycombe, and from outside the zones to Barbican and Southwark

#### Updating Fares

| File | Holds |
| --- | --- |
| [`monthlyCost.ts`](src/ui/monthlyCost.ts) | TfL prices, caps, sources and start dates |
| [`nationalRailFares.ts`](src/ui/nationalRailFares.ts) | National Rail fares in the zones |
| [`outerFares.json`](src/ui/outerFares.json), [`outerFares.ts`](src/ui/outerFares.ts) | Fares and caps beyond Zone 6 |
| [`fareZones.ts`](src/ui/fareZones.ts) | Station zones |

TfL usually changes fares each March, and a [weekly check](../docs/hosting.md#6-figures-that-need-checking) fails when they are due another look. [`scripts/outer_fares.py`](../scripts/outer_fares.py) reads the outer fares again. It takes over two hours, because it asks TfL for less than one price a second.

### Totals for Every Area

A total limit, the `Total cost` colour, the `Total cost` ranking and the chart use the same total as area details. The map works them out only while one of these is in use, and [similar areas](#similar-but-cheaper) once for each change of settings, without showing them on the map. It finds the route behind every area in one go and prices each different route once, so changing the days, railcard or bedrooms finds no new routes. An area where any part isn't known has no total. The limit hides it, the colour marks it `Total not known`, and the ranking and chart leave it out.

### Similar but Cheaper

Area details list up to three places that save at least £50 a month, such as `Near New Malden`, 5 minutes quicker for £70 less. Savings compare monthly totals, or rents alone where the total isn't known, and say so. The limits below are in [`similarAreas.ts`](src/map/similarAreas.ts), chosen from the data of December 2026.

- A similar place can be better, but at most 5 minutes slower, 2 dB noisier and a tenth higher for crime. It has at least four fifths of the green space, or is within 2 percentage points. It also has to fit the filters.
- A place without one of these figures is never listed, and an area without one says that too little is known to compare.
- At least three hexagons around a station must match and save as much, so that one just inside a cheaper borough doesn't count.
- Rents are the same across a borough or district, so each rent is listed once. The first two are the biggest savings. The third is the nearest of the rest, because the biggest savings are much the same places from everywhere.
- It starts after the area's other figures have arrived, because pricing every area for the first time takes the engine about 0.6 seconds, or 1.2 with two workplaces. It pauses between searches to answer clicks, though one search can take about 0.5 seconds.
- The demo leaves this out, as it has no noise figures.

### Rents and Sold Prices

- Rents come from ONS estimates for a borough or district, for `1-bed` (the default), `2-bed`, `3-bed` or `All`. Sold prices are the median nearby, with the number of sales and the latest date.
- Borough rents show the change over five years and one year from the ONS [Price Index of Private Rents](https://www.ons.gov.uk/economy/inflationandpriceindices/datasets/priceindexofprivaterentsukmonthlypricestatistics). ONS advises using longer trends for local areas, because a one-year figure can swing by several points in a few months. So the five-year one comes first, both are whole percentages, and none is marked as best. The City of London has no figure.

### Neighbourhood

- **Coloured dots** put a figure in one of five steps, from blue for the best to red for the worst, with diamonds for the orange and red ones. The words for noise and flood risk and the map's colours use the same steps, so they always agree. For example, 51 dB is `Average`, with a yellow dot and a yellow area on the map. The limits are fixed, in [`figureScales.ts`](src/map/figureScales.ts), and some are near the fifths of the map in December 2026. Every walk except the one to a hospital shares the same ones. A figure that is good in itself, such as a 10-minute walk, is never orange or red, and a poor one is never blue or green. The maps for commutes, rent, total cost and delay risk blend the same five colours. Colour-blind people can tell the steps apart too, because neighbouring steps differ in brightness, and the good side looks bluer and the poor side yellower. Areas without a figure are pale purple, which doesn't fade outside your limits, as a darker purple would look like part of a blend, and a fainter one like `Outside your limits`. A [test](tests/figureScales.test.ts) checks both. The sentence at the top uses the same limits where it covers the same thing. Pubs, restaurants, cafés and who lives nearby have no dot, as more isn't better for everyone. Nor does a time by car, as the map compares walks. The limits for crime are near the fifths of London instead, and busy areas have no dot.
- **Crime** is the police-recorded rate for each 1,000 residents a year, compared with areas in London. `Busy area` warns that visitors can raise it.
- **Noise and flood risk** run from `Very low` to `High`, with this project's own limits. Noise is what at least half the area reaches from roads and railways, without aircraft. Flood risk is the share of land with at least a 1 in 100 chance of flooding each year. Its middle step is `Medium` rather than `Average`, which could make a risk sound safe. See [the sources and limits](../etl/README.md#noise-and-flood-risk).
- **Air quality** labels compare yearly estimates with [WHO guidelines](https://www.who.int/news/item/07-09-2022-who-releases-new-repository-of-resources-for-air-quality-management), [UK limits](https://www.gov.uk/government/publications/air-pollution-in-the-uk-2025/methods-for-compliance-assessment-against-the-air-quality-standards-regulations-2010) and [England's 2040 target](https://uk-air.defra.gov.uk/air-pollution/uk-policy-context.php). They don't indicate a safe level.
- **Nearest places:** hover over, tap or tab to a walking time with a dotted underline to see which park, supermarket, convenience store, gym, school, GP or hospital it leads to and the next two nearest, each with a link to Google Maps. The times on the page are for the nearest. With `Drive` ticked, they are for the drive where that saves at least 5 minutes, and the box gives both. A drive is [estimated from the distance](src/ui/placeFigure.tsx), with 5 minutes to park and walk in. Names come from `places.bin` (about 510 KB), and are left out if it doesn't match `manifest.json` and `neighbourhood.bin`.
- **Supermarket** is the nearest [major one](../etl/README.md#supermarkets-and-convenience-stores), and smaller shops count as a **Convenience store**. Data older than version 5 of `neighbourhood.bin` can't tell them apart, so it shows one **Shop**.
- **Broadband** is the share of homes and businesses that can get gigabit and, from version 6 of `neighbourhood.bin`, 100 Mbps and 30 Mbps.
- **Pubs, restaurants and cafés** within a 15-minute walk are counted from version 7 of `neighbourhood.bin`. Counts of 10 or more are rounded to the nearest 5, and those of 100 or more to the nearest 50, because [OpenStreetMap misses some](../etl/README.md#pubs-restaurants-and-cafés).
- **Green space** is the share of the land within 900 metres, about a 15-minute walk, that is public parks, woods or commons, from version 8 of `neighbourhood.bin`. [Farmland and private gardens aren't counted](../etl/README.md#green-space), so a low figure in the country doesn't mean built-up. More is better, so its map colours run from the highest figure to the lowest.
- **Who lives nearby** gives the share of people in four age groups, and of homes with children or rented privately, from the [March 2021 Census](../etl/README.md#who-lives-nearby). These figures are never ranked, coloured, marked as best or used in `Best match`, because no mix of people is better than another. Areas with too few people leave them out.
- **Schools:** the button beside the figure sets the minimum Ofsted rating and the type. So do the menus in the map key when the map shows `Schools`, and the filters have the rating too. `Any`, or `Primary or secondary` in the key, leaves out special schools and pupil referral units, and [some schools with older grades](../etl/README.md#school-ratings-and-types) are missing from `Outstanding only`. The rating also applies to the school limits, but the type doesn't.
- `none within 5 km` means that a school or hospital isn't near. A missing figure stays blank or says `Unavailable`, and is never treated as zero.

### Quick Trips

- Times to Soho, Shoreditch, Heathrow, Gatwick and up to three places of your own are for arriving by 14:00 on a Saturday. They are always `Scheduled`, because Saturday delays aren't known. They ignore the limit on changes and always include high-speed trains.
- The timetable starts at 12:00, so a trip of over 90 minutes can miss a shorter one that starts earlier, and some say `No trip after 12:00`.
- `Home from Soho, Saturday 23:30` is the shortest trip that leaves between then and around midnight.
- Data without a Saturday afternoon timetable, and the demo, use a weekday 09:00 arrival in the chosen view, and the heading says so.
- Shoreditch is Great Eastern Street at Curtain Road, by the quickest of three stations. A place within a 20-minute walk of a Gatwick terminal uses Gatwick Airport station. Both are in `src/worker/quickTripPresets.ts` and `gatwick.ts`.
- One search times them all, and the results are kept until station access, buses or places change.

## How the Page Works

### First Visit and Guide

- The opening screen moves the panel's own controls onto itself while it is open, so each choice reaches the map straight away and stays however the screen is closed. A link with any map setting skips it, and so does a remembered search. Its wording is in `src/ui/openingScreen.tsx`.
- The guide behind `About` is in `src/ui/welcomeGuide.tsx`. When a feature changes, check both.

### Filters and Limits

- `More options` counts the settings that differ from the defaults, such as `2 changed`, so that a link or saved search never hides one.
- An area outside any limit gets a paler version of its colour on the map, and leaves the count, `Top areas` and its exports. So does an area without a figure for a limit. Areas without a route stay grey, and those without the figure that the map shows stay purple.
- Once someone changes a limit, a dark line surrounds exactly the areas that the count has, and the map's key explains it. At the default limits there is no line, as one round so many areas would be busy.
- The rent slider holds one amount, and `Include council tax and travel` changes what it covers: ticked, it is a total limit of the same amount, with the office days and railcard beside it. Only a link, such as `?rent=1300&maxTotal=1750`, can set both limits. Both then apply, and `Remove` takes the one on rent off.
- With a total limit, the links to Rightmove, Zoopla and OpenRent ask for what it leaves for rent in that area after council tax and travel, rounded down to a price the site takes. They leave the price out if nothing is left or a cost isn't known.
- When nothing fits, the filters offer up to three single changes that would bring areas back, such as `10 more minutes: 16 areas`, and `Top areas` offers them instead while it is open. Each goes only as far as is worthwhile: `findLooserLimits.ts` picks the step that adds the most areas for its size, and counts no more than ten, as that is enough to choose from. It leaves out going far for very little, such as `65 more minutes` for one area. The page already holds every figure for this. With a total limit, it also names the cheapest total that meets the other limits. If no single change is worthwhile, it names the two limits that most often hide an area together.
- A looser limit on changes needs new routes, so the engine tries one more change in the background, once for each map and again if total costs change. There is no offer for a longer trip to the station, because it hardly ever helps.
- A limit that the data can't answer is shown as unavailable and isn't applied. It stays in the link in case a later visit can use it.
- There is no choice for the WHO nitrogen dioxide guideline, because few areas meet it and none are near the centre.

### Area Details and the Map's Card

- The answer comes first: the time on a typical and a bad day, the monthly cost, and whether the area fits your limits or how far over it is. It also says if a commute needs a drive, including the shorter of two. A last sentence says what stands out against the rest of the map, such as `A park close by, but a long walk to a gym`, and is left out if nothing does. It leaves out the park where it already mentions green space. The comparison leaves it out too, because its columns are too narrow. Everything else is in `Commute`, `Monthly cost`, `Neighbourhood`, `Quick Trips` and `Similar but cheaper`, which say their main figure while closed.
- If the worker is busy, an area opens with the figures already on the map and says `Loading…` for the rest.
- The map's card tells first-time visitors to choose an area. Once they have, it counts the areas that fit the limits instead.
- A printed page opens every section and leaves out the buttons.

### Names of Areas

Each area is named after the place it is in, such as Walthamstow, wherever the site shows it. The name doesn't depend on the workplace, buses or any other setting. The station or stop beneath it can, as it is the one that the route uses.

- **The list:** [`areaPlaces.json`](src/worker/areaPlaces.json) holds 2,551 places from OpenStreetMap, each with its position and how many metres to add to its distance. Less important places add more, as do those without a Wikidata entry or a station of the same name.
- **The rule:** `findAreaPlaces` in [`areaPlaces.ts`](src/worker/areaPlaces.ts) picks the closest place after adding those metres, and 600 m for a place in another borough. A station within a 15-minute walk pulls the area towards the place it is named after, so the area around Enfield Chase station is Enfield.
- **Adding a place:** OpenStreetMap leaves out some places, such as Neasden. To add one that has a station, add the station's name to `MISSING_PLACES` in the same file.
- **Refreshing the list** is optional, and can rename some areas. [`scripts/area_places.mjs`](../scripts/area_places.mjs) makes it again from a new download, and says how to get one.
- **In the code:** use `labelArea`, `nameArea` or `namePlace` from [`src/ui/areaName.ts`](src/ui/areaName.ts) wherever an area is named, so that the names agree.

### Top Areas and the Chart

- `Top areas` starts with `Best match`, which combines commute, rent and crime: `Balanced` weighs them 45/35/20, or 55/45 without crime data. `Tune` changes the weights and sets a limit on crime. Each row gives the commute, the month's total and the rent. The total needs every area's fares, so the list asks for them when it opens.
- Stations in the same place share a row, such as `Canary Wharf` with `also South Quay +3`. Going down the ranking, a station joins the first place whose own station is within about a 15-minute walk, and otherwise starts a place. The row's figures are therefore always the best of its place, apart from piers. `src/worker/nearStations.ts` finds which stations are near each other from `h3_walks.bin`, and tells the two sides of the Thames apart by postcode. Bus stops have no such walks, so one joins a place if their best areas are within 1 km and on the same side. A pier is left out if a listed station is near it.
- A row is named after the place that its best area is in, with the station beside it, such as `Croydon near East Croydon`. The other stations in the row keep their own names, as they can be in other places.
- The rows, or the chart's best deals, have the same numbers on the map, each of which opens its area. Where two overlap, the better one is on top.
- From 1221px wide and 641px high, the list stays open on the left while you go through areas, and the map moves only if the next one is hidden. Smaller windows close the list and put `Previous` and `Next` above the details instead, until you close them or press another area on the map.
- Once expanded, the table asks the engine only for its own areas, and not at all while it is closed.
- `What matters to you?` in the filters makes `Best match` count what is ticked for 40% of the score, both between stations and among the areas around each one. Ticking something switches back to `Best match`, as the other orders don't count it, and each row then gives those figures on a line of its own. The boxes come from `ASPECTS` in `src/map/areaAspects.ts`, leaving out any that the data can't answer. The opening screen doesn't ask, because on most phones and laptops the limits would no longer fit.
- `Show chart` plots commute against total cost. A numbered best deal needs at least three areas around one station that do as well, so one area just inside a cheaper borough doesn't count. The other rules are at the top of `src/ui/topAreas/deals.ts`.
- `Export CSV` and `Copy list`, which copies a Markdown table, include totals once they have been worked out.

### Comparison, Home and Flats

- The comparison holds up to 5 areas and 5 of the 50 flats that can be saved. Ticking a sixth flat takes the oldest off the comparison without deleting it.
- A phone adds up to 3 areas, as its columns are narrow, but shows all 5 from a link, a saved search or a wider window. A link edited to hold more than 5 keeps the first 5.
- Full screen opens every section. One that you close stays closed until the comparison does. The small version starts folded and remembers its own choices.
- `What stands out`, at the top of the full screen, names the best and worst area on commute, total cost, rent, a stopped line, the last train home, crime, green space and noise. For example, `Cheapest, by £77` comes straight from the totals below it. [`standsOut.tsx`](src/ui/comparison/standsOut.tsx) lists how big a gap has to be, such as more than 2 minutes or £25 a month, and why. Within that gap of the best, every figure in a row is marked green, except noise, which shares its row with flood risk.
- It claims nothing from a row with a figure that is missing, `At most` or `Up to`, and nothing at all in the demo or while figures load. It never says `Most crime` of a `Busy area`. If nothing stands out, the row is left out. A flat that ties with its own area gets the same points, as they are in the same place. Between two areas, only the better one is named.
- Home uses the same settings as the area. Differences under 3 minutes or £50 a month say `about the same`, because both sides are estimates. If you don't enter your own rent and council tax, it uses typical ones and says so.
- A flat uses its own rent and council tax band, worked out from the Band D bill by the [proportions set in law](https://www.legislation.gov.uk/ukpga/1992/14/section/5), and without discounts. Its commute is for the area around its postcode. Map colours, limits and rankings keep using typical figures.
- The page never opens a flat's link itself. If two tabs edit the same flat, both changes are kept, and the last save wins where they clash.

### Links and What the Browser Stores

Settings that differ from the defaults go into the page's address, and [`urlState.ts`](src/state/urlState.ts) reads and writes them. For example, `?mode=p50&cutoff=45&maxTotal=2000&maxPark=10` shows a typical day, up to 45 minutes and £2,000 a month, within a 10-minute walk of a park. `maxTotal=any` keeps the box for council tax and travel ticked before there is an amount.

- The plain address opens your last search, without its open area, and says `Your last search · Start again` until you press something. It asks for a workplace if there is none, if its workplace has gone, or if storage is blocked. It never plans another workplace first.
- A search is remembered once you choose its workplace. Someone else's link never replaces yours unless you then change its workplace, as [`store.ts`](src/app/store.ts) explains.
- `Start again` keeps the old search until you choose a workplace, and `Reset` forgets it.
- If a file fails to load, the map drops the settings that need it. The remembered search then stays as it was for the rest of that visit, and so it does in the demo.
- The example shown when the map can't load changes neither the address nor the remembered search, so `Try the real map` brings both back.
- An example from About isn't remembered until you change its workplace.
- A shared link always names its workplace, as a link to the default one would otherwise open the reader's own search. Older links without one still mean King's Cross, and their address stays as it was.

#### Sharing

- An open area, the comparison and the filters each have a `Share` button. A phone opens its own share menu, and everything else copies the link, as a phone does if its menu can't open.
- A link to an area leaves out the compared areas, which would cover it. One to the comparison adds `show=compare`, so that it opens on a phone too.
- Your home, flats and own quick-trip places are never in a link or the address. Flats are columns in the comparison, so it says `Your 2 flats aren't in it.` after sharing. With only flats in it, there is no `Share` button.

#### Going Back

- Back closes what was opened last: an area, `Top areas`, the comparison, or a phone's filters and map pick. It then brings back the area or list before it, then the map, and the next press leaves the site. That includes an area or comparison that a link opened. On a phone, choosing one area after another adds a single step. Beside the open list of `Top areas`, the map moves only if the area is hidden.
- Closing something drops every step that has it, so that Back never reopens it. Forward does.
- Settings add no steps, and keep their latest values when going back. An area that new settings took off the map is skipped, and so is a comparison that has since been emptied.
- The browser's history holds the steps, so they outlast a reload, up to 30. The rules are in [`backSteps.ts`](src/app/backSteps.ts).
- On a phone, `Filters` opens over an area, which returns with its new times.

#### What Stays in the Browser

These stay in `localStorage`. Home, flats and your own quick-trip places never go into links, exports or saved searches:

| Key | Holds |
| --- | --- |
| `lcm.lastSearch.v1` | The last search |
| `lcm.savedSearches.v1` | Up to 10 named searches |
| `lcm.currentHome.v1` | Home and what it costs |
| `lcm.flats.v1`, `lcm.flatBands.v1` | Saved flats and their council tax bands |
| `lcm.listingRents.v1` | Rents from an older version, which become flats |
| `lcm.quickTrips.v1` | Your own quick-trip places |
| `lcm.openSections.v1` | Which sections are open |
| `lcm.areaOpened.v1` | Whether someone has opened an area |

Links and searches from before `lcm.quickTrips.v1` can still hold quick-trip places. A link's are used only if you have none, and a saved search adds its own while there is room for three. Once you have a place, older searches lose it, so they can't bring it back after you remove it.

`Reset` keeps home, flats and quick-trip places. Safari can delete all of this after seven days of use without a visit, which is why flats have `Save to a file`.

### Screen Sizes

- **Up to 768 px wide:** a search bar, a row of buttons, and sheets that swipe up and down.
  - `app/phoneMap.ts` keeps an open area in the strip of map above its sheet. A tap zooms in until areas are about 25 px wide. An area from a list, a search or a link is shown with its whole route and the workplaces.
  - Closing the area goes back to the view from before the first one opened, unless someone has moved the map since.
  - New times don't move the map, and nor does a new workplace while an area is open. A taller sheet or a turned phone slides the area back into view, if at least 100 px of map is left.
- **769 to 1639 px:** one panel at a time. Opening an area or the comparison folds the filters into a small bar.
- **From 1640 px:** every panel fits side by side.

The widths are in both `src/styles.css` and [`viewport.ts`](src/app/viewport.ts), so change them together.

### Outside Services

Each visitor's browser calls these directly, without a key:

| Service | Used for | Limit in each tab |
| --- | --- | --- |
| [postcodes.io](https://postcodes.io) | Postcodes | One request a second, shared by every search box |
| Nominatim | Addresses and places, only when the search is submitted | One request a second, shared by every search box |
| TfL line status | Live Tube and DLR disruption | Every 5 minutes while the tab is visible, and 30 seconds between manual refreshes |

Recent answers are reused. These limits stop accidental flooding, not someone calling a service outside the app. If the status can't be loaded, it is hidden, and the demo doesn't ask for it.

## Speed Checks

`bench/` compares the speed of two commits, for the engine and the site. Run it on any two, with Chrome and the [Rust toolchain](https://rustup.rs) installed:

```bash
npm ci
node bench/compare.mjs main HEAD
```

It takes 1 to 4 minutes. The script builds both commits under `target/bench`, then uses each in turn in Chrome with the live map data: the first map, opening areas, quick trips, new workplaces, `Typical day` and `Bad day`, and a slider. It also counts requests to the engine and map redraws, and weighs the downloads. The browser cannot reach any website, so TfL and National Rail are never called. Times leave out painting, which depends on the graphics card.

The [Benchmarks workflow](../.github/workflows/benchmarks.yml) compares `main` every day with the commit in [`bench/starting-commit.txt`](bench/starting-commit.txt), so that small slowdowns fail once they add up. Move it to a newer commit to accept a slowdown, or to keep a speed-up. That accepts every other change since the last move too, so check the other rows first. Days without a change that affects speed are skipped, unless the last run failed. GitHub emails whoever last changed the schedule when a run fails.

Pull requests that change the site don't compare speeds, but [Web CI](../.github/workflows/web-ci.yml) uses the page once in the same way. It fails if something can't be measured, such as after a button is renamed. Update [`bench/page.mjs`](bench/page.mjs) then, keeping it working on the older commit too. To run it yourself on your last commit:

```bash
node bench/check.mjs
```

To compare the speed of a risky change, run the workflow on its branch, which compares it with the commit of `main` it started from:

```bash
gh workflow run benchmarks.yml --ref my-branch
```

A figure fails only if it is over its limit twice in a row. The limits are in [`bench/verdict.mjs`](bench/verdict.mjs):

| What was measured | Fails when it grows by more than |
| --- | --- |
| Times in the browser | 40% and 15 ms |
| Quick trips, and opening areas while they are timed | 100% and 100 ms |
| Engine time for a whole map | 20% |
| Downloads | 20% |

Requests to the engine and map redraws are only shown, as new features often add some. If they slow the page down a lot, the times should show it. Anything that can't be measured always fails.

## Deployment

[`pages-deploy.yml`](../.github/workflows/pages-deploy.yml) builds the site and the engine, puts the engine under `/wasm/` and deploys both to Cloudflare Pages. The [hosting guide](../docs/hosting.md) covers setting up Pages, R2 and the base map.
