import { cellToLatLng, latLngToCell } from "h3-js";
import { describe, expect, it } from "vitest";
import listed from "../src/worker/areaPlaces.json";
import {
  findAreaPlaces,
  MISSING_PLACES,
  type PlaceRow,
  type PlacedArea,
} from "../src/worker/areaPlaces";

const LISTED = listed as unknown as readonly PlaceRow[];
/** Two of the places that OpenStreetMap leaves out, at their stations. */
const ROWS: readonly PlaceRow[] = [
  ...LISTED,
  ["Neasden", 51.55508, -0.24969, 0],
  ["Battersea Park", 51.47762, -0.14855, 0],
];
/** The areas where the labels for these places are, by borough. */
const LABELS = Object.entries({
  "Waltham Forest": ["89194e691afffff", "89194e691c3ffff"],
  "Wandsworth": ["89194ad105bffff", "89194ad10c7ffff", "89194ad1367ffff"],
  "Enfield": ["89195db482bffff", "89195db4b57ffff"],
  "Bexley": ["89194e6ddd3ffff", "89194e6dd93ffff"],
  "Barnet": ["89195db5b37ffff", "89195da661bffff", "89195da7307ffff", "89195da548fffff"],
  "East Hertfordshire": ["89194e4d95bffff", "89194e4d983ffff"],
  "Greenwich": ["89194ad200bffff", "89194ad2e77ffff"],
  "Lewisham": ["89194ad2ecfffff"],
  "Kingston upon Thames": ["89194ad998fffff", "89194ad8a57ffff"],
  "Lambeth": ["89194ad139bffff", "89194ad10afffff", "89194ad11c3ffff"],
  "Hackney": ["89194e69a23ffff", "89194e69a4bffff"],
  "Haringey": ["89195da6327ffff"],
  "Brent": ["89195da5c6bffff", "89195da5897ffff"],
  "Camden": ["89195da4167ffff", "89195da4c4bffff"],
  "Ealing": ["89194adb0d3ffff", "89194adb62fffff"],
  "Croydon": ["89194ac2667ffff", "89194ac2643ffff"],
}).flatMap(([borough, ids]) =>
  ids.map((h3Index) => ({ h3Index, borough, station: undefined })),
);

/** Name areas by the rule, in order. */
const name = (areas: readonly PlacedArea[], rows = ROWS) =>
  [...findAreaPlaces(rows, [...areas, ...LABELS])]
    .slice(0, areas.length)
    .map((place) => rows[place]![0]);

describe("the places that areas are named after", () => {
  it.each<[string, string, string, string, string?, number?]>([
    ["Walthamstow", "", "89194e69ccbffff", "Waltham Forest", "Walthamstow Central", 7],
    ["Walthamstow", "Higham Hill", "89194e6917bffff", "Waltham Forest", "Blackhorse Road", 2],
    ["Battersea Park", "Nine Elms", "89194ad1053ffff", "Wandsworth", "Battersea Park", 4],
    ["Enfield", "", "89195db4863ffff", "Enfield", "Enfield Chase", 3],
    ["Enfield", "Grange Park", "89195db4bd3ffff", "Enfield", "Enfield Chase", 8],
    ["Bexley", "Coldblow", "89194e6dd8bffff", "Bexley", "Bexley", 14],
    ["New Barnet", "", "89195db5b23ffff", "Barnet", "New Barnet", 4],
    ["New Barnet", "East Barnet", "89195da66c3ffff", "Barnet", "New Barnet", 14],
    ["Hertford", "", "89194e4d9cbffff", "East Hertfordshire", "Hertford East", 2],
    ["Hertford", "Foxholes", "89194e4d9d3ffff", "East Hertfordshire", "Hertford East", 7],
    ["Greenwich Peninsula", "", "89194ad201bffff", "Greenwich", "North Greenwich", 4],
    ["Blackheath", "Lee", "89194ad2e47ffff", "Lewisham", "Blackheath", 8],
    ["Surbiton", "Berrylands", "89194ad8a4bffff", "Kingston upon Thames", "Surbiton", 12],
    ["Clapham", "Stockwell", "89194ad1023ffff", "Lambeth", "Clapham North", 2],
    ["Clapham", "Balham", "89194ad130fffff", "Wandsworth", "Clapham South", 3],
    ["Hackney", "Shacklewell", "89194e69a73ffff", "Hackney", "Hackney Downs", 3],
    ["Muswell Hill", "", "89195da6327ffff", "Haringey"],
    ["Neasden", "Willesden", "89195da5c6bffff", "Brent", "Neasden", 3],
    ["Brixton", "Stockwell", "89194ad11dbffff", "Lambeth", "Brixton", 8],
    ["Hampstead", "Belsize Park", "89195da4127ffff", "Camden", "Hampstead Heath", 2],
    ["Ealing", "West Ealing", "89194adb07bffff", "Ealing", "Northfields", 2],
    ["Croydon", "Broad Green", "89194ac267bffff", "Croydon", "West Croydon", 5],
    ["Mill Hill", "The Hale", "89195da54b3ffff", "Barnet", "Mill Hill Broadway", 7],
  ])("names %s, though %s may be closer", (place, _, h3Index, borough, station, mins) => {
    const near = station ? { name: station, mins: mins! } : undefined;
    expect(name([{ h3Index, borough, station: near }])).toEqual([place]);
  });

  /** An area with a label for Here 400 m away and one for There at 800 m. */
  const h3Index = "89194ad11c3ffff";
  const [lat, lng] = cellToLatLng(h3Index);
  const HERE: PlaceRow = ["Here", lat + 0.0036, lng, 0];
  const THERE: PlaceRow = ["There", lat - 0.0072, lng, 0];
  const AWAY = { h3Index: latLngToCell(HERE[1], HERE[2], 9), station: undefined };
  const nameOne = (
    area: Partial<PlacedArea>,
    rows = [HERE, THERE],
    hereBorough = "Lambeth",
  ) =>
    [...findAreaPlaces(rows, [
      { h3Index, borough: "Lambeth", station: undefined, ...area },
      { ...AWAY, borough: hereBorough },
      { ...AWAY, h3Index: latLngToCell(THERE[1], THERE[2], 9), borough: "Lambeth" },
    ])].map((place) => rows[place]![0])[0];

  it("prefers the closest place, unless it is little known or in another borough", () => {
    expect(nameOne({})).toBe("Here");
    expect(nameOne({}, [["Here", HERE[1], HERE[2], 800], THERE])).toBe("There");
    expect(nameOne({}, undefined, "Southwark")).toBe("There");
  });

  it("prefers the place that a close station is named after", () => {
    const at = (station: string, mins = 3) =>
      nameOne({ station: { name: station, mins } });
    expect(at("There")).toBe("There");
    expect(at("There (Elizabeth line)")).toBe("There");
    expect(at("There Town")).toBe("There");
    // A long walk counts for less.
    expect(at("There", 15)).toBe("Here");
    // There Hospital need not be in There.
    expect(at("There Hospital")).toBe("Here");
  });

  it("lists each place once, and none that the site adds itself", () => {
    const rows = LISTED.map((row) => row.join());
    expect(new Set(rows).size).toBe(rows.length);
    const names = new Set(LISTED.map(([place]) => place));
    expect(MISSING_PLACES.filter((place) => names.has(place))).toEqual([]);
  });

  it("produces identical places when precomputed coordinates are supplied", () => {
    const areas: PlacedArea[] = [
      {
        h3Index: "89194e69ccbffff",
        borough: "Waltham Forest",
        station: { name: "Walthamstow Central", mins: 7 },
      },
      {
        h3Index: "89194ad1053ffff",
        borough: "Wandsworth",
        station: { name: "Battersea Park", mins: 4 },
      },
      ...LABELS,
    ];
    const withCoords = areas.map((area) => {
      const [areaLat, areaLng] = cellToLatLng(area.h3Index);
      return { ...area, lat: areaLat, lng: areaLng };
    });
    expect(findAreaPlaces(ROWS, withCoords)).toEqual(findAreaPlaces(ROWS, areas));
  });
});
