// @vitest-environment jsdom
import { cellToLatLng, latLngToCell } from "h3-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocationSearch } from "../src/ui/search/locationSearch";
import {
  fetchNominatimPlaces,
  fetchOutcodePlace,
  fetchPostcodePlace,
  resetNominatimRateLimitForTests,
} from "../src/ui/search/lookups";
import {
  buildLocalPlaces,
  isWithinLondonBounds,
  matchLocalPlaces,
  mergePlaces,
  type SearchPlace,
} from "../src/ui/search/places";
import { Searcher, type SearchHandlers } from "../src/ui/search/searcher";
import type { HexCommuteCell } from "../src/worker/types";

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => body,
  } as Response;
}

/** Return the place that Enter took, which closes the list and fills the box. */
function takenPlace(host: HTMLElement): string {
  expect(host.querySelector<HTMLElement>(".search-results")!.hidden).toBe(true);
  return host.querySelector<HTMLInputElement>(".search-input")!.value;
}

function nominatimUrl(query: string): string {
  return (
    `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(query)}` +
    "&format=jsonv2&addressdetails=1&limit=6&viewbox=-1.05,52.1,0.8,50.92&bounded=1&countrycodes=gb"
  );
}

describe("search helpers", () => {
  const localPlaces = buildLocalPlaces();

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("matches preset office hubs synchronously without network calls", () => {
    const soho = matchLocalPlaces("Soho", localPlaces).places;
    expect(soho[0]).toMatchObject({
      label: "Soho",
      hubId: "soho",
      source: "hub",
    });

    const bank = matchLocalPlaces("Bank", localPlaces).places;
    expect(bank[0]).toMatchObject({
      label: "Bank",
      hubId: "bank_monument",
      source: "hub",
    });

    const kingsCross = matchLocalPlaces("kings cross", localPlaces).places;
    expect(kingsCross[0]).toMatchObject({
      label: "King's Cross",
      hubId: "kings_cross",
    });

    // Only the 7 core employment hubs are built as hub presets; local station
    // search matches stations from cells carrying bestStationId/bestStationName
    // (demo engine) or nearestStationId/nearestStationName (live WASM engine).
    const hubIds = localPlaces
      .filter((place) => place.source === "hub")
      .map((place) => place.hubId);
    expect(hubIds).toEqual([
      "bank_monument",
      "liverpool_street",
      "soho",
      "mayfair",
      "canary_wharf",
      "kings_cross",
      "victoria",
    ]);

    const withStations = buildLocalPlaces([
      {
        h3Index: latLngToCell(51.5203, -0.1053, 9),
        scheduledMins: 15,
        p50Mins: 16,
        p90Mins: 19,
        medianRentGbp: 2500,
        medianPriceKGbp: 700,
        bestStationId: "farringdon",
        bestStationName: "Farringdon",
        walkMins: 1,
      },
    ]);
    const farringdon = matchLocalPlaces("Farringdon", withStations).places;
    expect(farringdon[0]).toMatchObject({
      id: "station:farringdon",
      label: "Farringdon",
      source: "station",
    });
    expect(farringdon[0]?.hubId).toBeUndefined();
  });

  it("resolves a full UK postcode via postcodes.io", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toBe(
        "https://api.postcodes.io/postcodes/SE15%204QN",
      );
      return jsonResponse({
        status: 200,
        result: {
          postcode: "SE15 4QN",
          longitude: -0.0688,
          latitude: 51.4712,
          admin_ward: "Peckham",
          admin_district: "Southwark",
        },
      });
    });

    const results = await fetchPostcodePlace(
      "se15 4qn",
      fetchMock as typeof fetch,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(results).toEqual([
      {
        id: "postcode:SE15 4QN",
        label: "SE15 4QN",
        subtitle: "Peckham, Southwark",
        lng: -0.0688,
        lat: 51.4712,
        source: "postcode",
      },
    ]);
  });

  it("returns empty for a full UK postcode 404 without calling Nominatim", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toBe(
        "https://api.postcodes.io/postcodes/ZZ99%209ZZ",
      );
      return jsonResponse({ status: 404, error: "Postcode not found" }, false, 404);
    });

    const results = await fetchPostcodePlace(
      "zz99 9zz",
      fetchMock as typeof fetch,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(results).toEqual([]);
  });

  it("resolves a UK outward code via postcodes.io", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toBe("https://api.postcodes.io/outcodes/E14");
      return jsonResponse({
        status: 200,
        result: {
          outcode: "E14",
          longitude: -0.0172,
          latitude: 51.5074,
          admin_district: ["Tower Hamlets"],
        },
      });
    });

    const result = await fetchOutcodePlace("e14", fetchMock as typeof fetch);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      status: "found",
      place: {
        id: "outcode:E14",
        label: "E14",
        subtitle: "Tower Hamlets",
        lng: -0.0172,
        lat: 51.5074,
        source: "outcode",
      },
    });
  });

  it("returns not_found for an unknown outcode like O2 and resolves O2 via Nominatim", async () => {
    const outcodeFetch = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toBe("https://api.postcodes.io/outcodes/O2");
      return jsonResponse({ status: 404, error: "Outcode not found" }, false, 404);
    });

    const outcodeResult = await fetchOutcodePlace(
      "O2",
      outcodeFetch as typeof fetch,
    );
    expect(outcodeFetch).toHaveBeenCalledTimes(1);
    expect(outcodeResult).toEqual({ status: "not_found" });

    const nominatimFetch = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toBe(nominatimUrl("O2"));
      return jsonResponse([
        {
          place_id: 909,
          lat: "51.503",
          lon: "0.0032",
          name: "The O2",
          address: {
            suburb: "Greenwich",
            city: "London",
          },
        },
      ]);
    });

    const results = await fetchNominatimPlaces(
      "O2",
      nominatimFetch as typeof fetch,
    );

    expect(nominatimFetch).toHaveBeenCalledTimes(1);
    expect(results).toEqual([
      {
        id: "area:909",
        label: "The O2",
        subtitle: "Greenwich, London",
        lng: 0.0032,
        lat: 51.503,
        source: "area",
      },
    ]);
  });

  it("returns error status when postcodes.io returns a transient error for an outcode", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toBe("https://api.postcodes.io/outcodes/E14");
      return jsonResponse({ status: 503, error: "Service unavailable" }, false, 503);
    });

    const result = await fetchOutcodePlace("E14", fetchMock as typeof fetch);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ status: "error" });
  });

  it("indexes live WASM nearestStation and coLocatedStations by entrance time invariantly across workplaces and skips bus clusters", () => {
    const farAngelHex = latLngToCell(51.536, -0.109, 9);
    const closeAngelHex = latLngToCell(51.5322, -0.1058, 9);
    const tieHexA = latLngToCell(51.5416, -0.0042, 9);
    const tieHexB = latLngToCell(51.5425, -0.0031, 9);
    const expectedTieHex = tieHexA < tieHexB ? tieHexA : tieHexB;
    const busHex = latLngToCell(51.5461, -0.0751, 9);

    // The closer Angel hex has a LONGER workplace commute than the farther hex
    // and a different routed bestStationId; buildLocalPlaces must still prefer
    // nearestStation* and pick the closer entrance hex.
    const workplaceACells: HexCommuteCell[] = [
      {
        h3Index: farAngelHex,
        scheduledMins: 18,
        p50Mins: 20,
        p90Mins: 24,
        medianRentGbp: 2400,
        medianPriceKGbp: 680,
        bestStationId: "stn-other",
        bestStationName: "Other Station",
        walkMins: 1,
        nearestStationId: "stn-angel",
        nearestStationName: "Angel",
        nearestStationMins: 9,
      },
      {
        h3Index: closeAngelHex,
        scheduledMins: 35,
        p50Mins: 38,
        p90Mins: 44,
        medianRentGbp: 2500,
        medianPriceKGbp: 700,
        nearestStationId: "stn-angel",
        nearestStationName: "Angel",
        nearestStationMins: 2,
        coLocatedStations: [
          { id: "stn-colocated", name: "Angel Annex", mins: 2 },
        ],
      },
      {
        h3Index: tieHexB,
        scheduledMins: 15,
        p50Mins: 17,
        p90Mins: 20,
        medianRentGbp: 2100,
        medianPriceKGbp: 520,
        nearestStationId: "stn-stratford",
        nearestStationName: "Stratford",
        nearestStationMins: 4,
      },
      {
        h3Index: tieHexA,
        scheduledMins: 40,
        p50Mins: 42,
        p90Mins: 48,
        medianRentGbp: 2100,
        medianPriceKGbp: 520,
        nearestStationId: "stn-stratford",
        nearestStationName: "Stratford",
        nearestStationMins: 4,
      },
      {
        h3Index: busHex,
        scheduledMins: 24,
        p50Mins: 26,
        p90Mins: 32,
        medianRentGbp: 2200,
        medianPriceKGbp: 590,
        nearestStationId: "bus-dalston",
        nearestStationName: "Dalston Junction (Bus)",
        nearestStationMins: 1,
      },
    ];

    // Reversing workplace commutes and cell ordering leaves station coords identical.
    const workplaceBCells: HexCommuteCell[] = [...workplaceACells]
      .reverse()
      .map((cell) => ({
        ...cell,
        scheduledMins: cell.h3Index === closeAngelHex ? 12 : 45,
        p50Mins: cell.h3Index === closeAngelHex ? 14 : 48,
        p90Mins: cell.h3Index === closeAngelHex ? 17 : 54,
      }));

    const placesA = buildLocalPlaces(workplaceACells);
    const placesB = buildLocalPlaces(workplaceBCells);

    const angelA = matchLocalPlaces("Angel", placesA).places;
    const angelB = matchLocalPlaces("Angel", placesB).places;
    const [expectedLat, expectedLng] = cellToLatLng(closeAngelHex);
    expect(angelA[0]).toEqual({
      id: "station:stn-angel",
      label: "Angel",
      subtitle: "Station",
      lat: expectedLat,
      lng: expectedLng,
      source: "station",
    });
    expect(angelB[0]).toEqual(angelA[0]);

    const colocated = matchLocalPlaces("Angel Annex", placesA).places;
    expect(colocated[0]).toEqual({
      id: "station:stn-colocated",
      label: "Angel Annex",
      subtitle: "Station",
      lat: expectedLat,
      lng: expectedLng,
      source: "station",
    });

    const stratfordA = matchLocalPlaces("Stratford", placesA).places;
    const stratfordB = matchLocalPlaces("Stratford", placesB).places;
    const [tieLat, tieLng] = cellToLatLng(expectedTieHex);
    expect(stratfordA[0]).toMatchObject({
      id: "station:stn-stratford",
      label: "Stratford",
      source: "station",
      lat: tieLat,
      lng: tieLng,
    });
    expect(stratfordB[0]).toEqual(stratfordA[0]);

    expect(
      placesA.some((place) => place.label.includes("Dalston Junction")),
    ).toBe(false);
    expect(placesA.some((place) => place.id === "station:stn-other")).toBe(
      false,
    );
  });

  it("deduplicates stations in buildLocalPlaces using the minimum walkMins cell", () => {
    const farHex = latLngToCell(51.455, -0.118, 9);
    const closestHex = latLngToCell(51.4627, -0.1145, 9);
    const midHex = latLngToCell(51.459, -0.112, 9);

    const makeCell = (h3Index: string, walkMins: number): HexCommuteCell => ({
      h3Index,
      scheduledMins: 22,
      p50Mins: 24,
      p90Mins: 29,
      medianRentGbp: 2000,
      medianPriceKGbp: 500,
      bestStationId: "stn-brixton",
      bestStationName: "Brixton",
      walkMins,
    });

    const places = buildLocalPlaces([
      makeCell(farHex, 14),
      makeCell(closestHex, 3),
      makeCell(midHex, 9),
    ]);

    const brixtonMatches = places.filter((place) => place.label === "Brixton");
    expect(brixtonMatches).toHaveLength(1);
    const [expectedLat, expectedLng] = cellToLatLng(closestHex);
    expect(brixtonMatches[0]).toMatchObject({
      id: "station:stn-brixton",
      label: "Brixton",
      source: "station",
      lat: expectedLat,
      lng: expectedLng,
    });
  });

  it("skips direct-walk cells without bestStationId in buildLocalPlaces", () => {
    const directWalkHex = latLngToCell(51.522, -0.095, 9);
    const stationHex = latLngToCell(51.4627, -0.1145, 9);

    const places = buildLocalPlaces([
      {
        h3Index: directWalkHex,
        scheduledMins: 8,
        p50Mins: 8,
        p90Mins: 8,
        medianRentGbp: 2400,
        medianPriceKGbp: 650,
        bestStationId: undefined,
        bestStationName: "Pinned location (51.522, -0.095)",
        walkMins: 8,
      },
      {
        h3Index: stationHex,
        scheduledMins: 22,
        p50Mins: 24,
        p90Mins: 29,
        medianRentGbp: 2000,
        medianPriceKGbp: 500,
        bestStationId: "stn-brixton",
        bestStationName: "Brixton",
        walkMins: 3,
      },
    ]);

    expect(
      places.some(
        (place) => place.label === "Pinned location (51.522, -0.095)",
      ),
    ).toBe(false);
    expect(places.some((place) => place.id === "station:stn-brixton")).toBe(
      true,
    );
  });

  it.each([
    ["Reading", 51.4588, -0.9718, true],
    ["Southend-on-Sea", 51.5414, 0.7118, true],
    ["Luton", 51.8787, -0.42, true],
    ["Oxford", 51.752, -1.2577, false],
    ["Brighton", 50.829, -0.1411, false],
  ])("accepts commuter towns on the map (%s)", (_town, lat, lng, onMap) => {
    expect(isWithinLondonBounds(lat, lng)).toBe(onMap);
  });

  it("resolves London neighbourhoods via Nominatim and filters out-of-London results", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toBe(nominatimUrl("Peckham"));
      return jsonResponse([
        {
          place_id: 101,
          lat: "51.473",
          lon: "-0.069",
          name: "Peckham",
          address: {
            suburb: "Peckham",
            city_district: "London Borough of Southwark",
            city: "London",
          },
        },
        {
          place_id: 202,
          lat: "53.4808",
          lon: "-2.2426",
          name: "Peckham Street",
          address: {
            city: "Manchester",
          },
        },
        {
          place_id: 303,
          lat: "51.5",
          lon: "0.85",
          name: "Too Far East",
          address: {
            county: "Essex",
          },
        },
        {
          place_id: 404,
          lat: "50.82",
          lon: "-0.1",
          name: "Brighton",
          address: {
            city: "Brighton",
          },
        },
      ]);
    });

    const results = await fetchNominatimPlaces(
      "Peckham",
      fetchMock as typeof fetch,
    );

    expect(results).toEqual([
      {
        id: "area:101",
        label: "Peckham",
        subtitle: "London Borough of Southwark, London",
        lng: -0.069,
        lat: 51.473,
        source: "area",
      },
    ]);
  });

  it("preserves distinct nearby offices with street subtitles while collapsing true duplicates", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toBe(nominatimUrl("Google King's Cross"));
      return jsonResponse([
        {
          place_id: 281146315,
          lat: "51.5332180",
          lon: "-0.1260012",
          name: "Google",
          address: {
            house_number: "6",
            square: "Pancras Square",
            suburb: "King's Cross",
            city_district: "London Borough of Camden",
            city: "Greater London",
            postcode: "N1C 4AG",
          },
        },
        // Duplicate node at the same building and address (~15 m away) should collapse.
        {
          place_id: 281146316,
          lat: "51.5333000",
          lon: "-0.1259500",
          name: "Google",
          address: {
            house_number: "6",
            square: "Pancras Square",
            suburb: "King's Cross",
            postcode: "N1C 4AG",
          },
        },
        // Second nearby Google building (~150 m away on King's Boulevard) must be preserved.
        {
          place_id: 281273978,
          lat: "51.5339066",
          lon: "-0.1240704",
          name: "Google",
          address: {
            road: "King's Boulevard",
            suburb: "King's Cross",
            city_district: "London Borough of Camden",
            city: "Greater London",
            postcode: "N1C 4AG",
          },
        },
      ]);
    });

    const remote = await fetchNominatimPlaces(
      "Google King's Cross",
      fetchMock as typeof fetch,
    );
    const results = mergePlaces([], remote ?? []);

    expect(results).toEqual([
      {
        id: "area:281146315",
        label: "Google",
        subtitle: "6 Pancras Square, King's Cross, N1C 4AG",
        lat: 51.533218,
        lng: -0.1260012,
        source: "area",
      },
      {
        id: "area:281273978",
        label: "Google",
        subtitle: "King's Boulevard, King's Cross, N1C 4AG",
        lat: 51.5339066,
        lng: -0.1240704,
        source: "area",
      },
    ]);
  });

  it("preserves same-name offices 22 m apart on different street numbers while collapsing matching-address duplicates outside 40 m", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse([
        {
          place_id: 701,
          lat: "51.51500",
          lon: "-0.12000",
          name: "Acme Office",
          address: {
            house_number: "1",
            road: "High Street",
            suburb: "Holborn",
            postcode: "WC1V 6AA",
          },
        },
        // 22 m north across the street (different house number -> MUST be preserved).
        {
          place_id: 702,
          lat: "51.51520",
          lon: "-0.12000",
          name: "Acme Office",
          address: {
            house_number: "2",
            road: "High Street",
            suburb: "Holborn",
            postcode: "WC1V 6AA",
          },
        },
        // ~80 m away with the exact same street address (outside 40 m, within 150 m -> MUST collapse).
        {
          place_id: 703,
          lat: "51.51572",
          lon: "-0.12000",
          name: "Acme Office",
          address: {
            house_number: "1",
            road: "High Street",
            suburb: "Holborn",
            postcode: "WC1V 6AA",
          },
        },
      ]),
    );

    const remote = await fetchNominatimPlaces(
      "Acme Office",
      fetchMock as typeof fetch,
    );
    const results = mergePlaces([], remote ?? []);

    expect(results).toEqual([
      {
        id: "area:701",
        label: "Acme Office",
        subtitle: "1 High Street, Holborn, WC1V 6AA",
        lat: 51.515,
        lng: -0.12,
        source: "area",
      },
      {
        id: "area:702",
        label: "Acme Office",
        subtitle: "2 High Street, Holborn, WC1V 6AA",
        lat: 51.5152,
        lng: -0.12,
        source: "area",
      },
    ]);
  });

  it("preserves same-name entries on the same street when postcodes conflict and when a streetless entry has a conflicting subtitle", async () => {
    const sameStreetFetch = vi.fn(async () =>
      jsonResponse([
        {
          place_id: 801,
          lat: "51.51500",
          lon: "-0.12000",
          name: "Acme Office",
          address: {
            road: "High Street",
            suburb: "Holborn",
            postcode: "WC1V 6AA",
          },
        },
        // 22 m away on High Street with a different postcode -> MUST be preserved.
        {
          place_id: 802,
          lat: "51.51520",
          lon: "-0.12000",
          name: "Acme Office",
          address: {
            road: "High Street",
            suburb: "Holborn",
            postcode: "WC1V 6AB",
          },
        },
      ]),
    );

    const sameStreetRemote = await fetchNominatimPlaces(
      "Acme Office",
      sameStreetFetch as typeof fetch,
    );
    const sameStreetResults = mergePlaces([], sameStreetRemote ?? []);
    expect(sameStreetResults.map((place) => place.id)).toEqual([
      "area:801",
      "area:802",
    ]);

    const mixedStreetFetch = vi.fn(async () =>
      jsonResponse([
        {
          place_id: 811,
          lat: "51.51500",
          lon: "-0.12000",
          name: "Acme Office",
          address: {
            road: "High Street",
            suburb: "Holborn",
            postcode: "WC1V 6AA",
          },
        },
        // Streetless entry ~40 m away with conflicting postcode/suburb -> MUST be preserved.
        {
          place_id: 812,
          lat: "51.51535",
          lon: "-0.12000",
          name: "Acme Office",
          address: {
            suburb: "Bloomsbury",
            postcode: "WC1A 1AA",
          },
        },
        // Streetless entry ~40 m away with conflicting suburb and no postcode -> MUST be preserved.
        {
          place_id: 813,
          lat: "51.51536",
          lon: "-0.12010",
          name: "Acme Office",
          address: {
            suburb: "Soho",
          },
        },
        // Streetless entry ~40 m away with generic London subtitle -> collapses into 811.
        {
          place_id: 814,
          lat: "51.51530",
          lon: "-0.12005",
          name: "Acme Office",
          address: {
            city: "London",
          },
        },
      ]),
    );

    const mixedStreetRemote = await fetchNominatimPlaces(
      "Acme Office",
      mixedStreetFetch as typeof fetch,
    );
    const mixedStreetResults = mergePlaces([], mixedStreetRemote ?? []);
    expect(mixedStreetResults.map((place) => place.id)).toEqual([
      "area:811",
      "area:812",
      "area:813",
    ]);
  });

  it("formats unnamed street addresses from Nominatim addressdetails", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse([
        {
          place_id: 500,
          lat: "51.5332",
          lon: "-0.126",
          name: "",
          display_name:
            "6, Pancras Square, King's Cross, London Borough of Camden, Greater London, N1C 4AG, United Kingdom",
          address: {
            house_number: "6",
            square: "Pancras Square",
            suburb: "King's Cross",
            city_district: "London Borough of Camden",
            postcode: "N1C 4AG",
          },
        },
      ]),
    );

    const results = await fetchNominatimPlaces(
      "6 Pancras Square",
      fetchMock as typeof fetch,
    );

    expect(results).toEqual([
      {
        id: "area:500",
        label: "6 Pancras Square",
        subtitle: "King's Cross, London Borough of Camden, N1C 4AG",
        lat: 51.5332,
        lng: -0.126,
        source: "area",
      },
    ]);
  });

  it("deduplicates near-identical Nominatim matches against local hubs and stations", async () => {
    const angelHex = latLngToCell(51.5322, -0.1058, 9);
    const placesWithAngel = buildLocalPlaces([
      {
        h3Index: angelHex,
        scheduledMins: 18,
        p50Mins: 20,
        p90Mins: 24,
        medianRentGbp: 2500,
        medianPriceKGbp: 700,
        nearestStationId: "stn-angel",
        nearestStationName: "Angel",
      },
    ]);

    const bankFetch = vi.fn(async () =>
      jsonResponse([
        {
          place_id: 1,
          lat: "51.5134",
          lon: "-0.0885",
          name: "Bank",
          address: { city: "London" },
        },
        {
          place_id: 2,
          lat: "51.501",
          lon: "-0.11",
          name: "Bankside",
          address: { city: "London" },
        },
      ]),
    );

    const bankRemote = await fetchNominatimPlaces(
      "Bank",
      bankFetch as typeof fetch,
    );
    const bankResults = mergePlaces(
      matchLocalPlaces("Bank", placesWithAngel).places,
      bankRemote ?? [],
    );

    expect(bankResults.map((place) => place.label)).toEqual([
      "Bank",
      "Bankside",
    ]);
    expect(bankResults[0]?.source).toBe("hub");
    expect(bankResults[1]?.source).toBe("area");

    const angelFetch = vi.fn(async () =>
      jsonResponse([
        {
          place_id: 3,
          lat: "51.5335",
          lon: "-0.1045",
          name: "Angel",
          address: { suburb: "Islington", postcode: "EC1V 1RF" },
        },
        {
          place_id: 4,
          lat: "51.534",
          lon: "-0.105",
          name: "Angel Central",
          address: {
            road: "Parkfield Street",
            suburb: "Islington",
            postcode: "N1 0PS",
          },
        },
      ]),
    );

    const angelRemote = await fetchNominatimPlaces(
      "Angel",
      angelFetch as typeof fetch,
    );
    const angelResults = mergePlaces(
      matchLocalPlaces("Angel", placesWithAngel).places,
      angelRemote ?? [],
    );

    expect(angelResults.map((place) => place.label)).toEqual([
      "Angel",
      "Angel Central",
    ]);
    expect(angelResults[0]?.source).toBe("station");
    expect(angelResults[1]?.source).toBe("area");
  });

  it("returns null on network or HTTP errors without throwing", async () => {
    const offlineFetch = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(
      await fetchNominatimPlaces("Soho", offlineFetch as typeof fetch),
    ).toBeNull();
    expect(
      await fetchPostcodePlace("SE15 4QN", offlineFetch as typeof fetch),
    ).toBeNull();

    const errorFetch = vi.fn(async () => jsonResponse({}, false, 503));
    expect(
      await fetchNominatimPlaces("Bank", errorFetch as typeof fetch),
    ).toBeNull();
  });

  it("handles already-aborted signals and AbortError cleanly without throwing", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const fetchNeverCalled = vi.fn();

    const skipped = await fetchNominatimPlaces(
      "Bank",
      fetchNeverCalled as typeof fetch,
      preAborted.signal,
    );
    expect(fetchNeverCalled).not.toHaveBeenCalled();
    expect(skipped).toBeNull();

    const liveController = new AbortController();
    const abortingFetch = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        expect(init?.signal).toBe(liveController.signal);
        throw new DOMException("Aborted", "AbortError");
      },
    );

    const aborted = await fetchNominatimPlaces(
      "Soho",
      abortingFetch as typeof fetch,
      liveController.signal,
    );
    expect(abortingFetch).toHaveBeenCalledTimes(1);
    expect(aborted).toBeNull();
  });

  it("preserves conflicting-street entries when one entry label equals its street and collapses streetless exact-point duplicates within 10 m", async () => {
    const conflictingStreetFetch = vi.fn(async () =>
      jsonResponse([
        {
          place_id: 910,
          lat: "51.51500",
          lon: "-0.12000",
          name: "High Street",
          address: {
            road: "High Street",
            suburb: "Holborn",
          },
        },
        // 5 m away with the same label on a different street; entry 910's subtitle
        // omits "High Street" so only remoteStreetByPlace detects the conflict.
        {
          place_id: 911,
          lat: "51.51505",
          lon: "-0.12000",
          name: "High Street",
          address: {
            road: "Side Lane",
            suburb: "Holborn",
          },
        },
      ]),
    );

    const conflictingRemote = await fetchNominatimPlaces(
      "High Street",
      conflictingStreetFetch as typeof fetch,
    );
    expect(conflictingRemote?.[0]?.subtitle).toBe("Holborn");
    const conflictingMerged = mergePlaces([], conflictingRemote ?? []);
    expect(conflictingMerged.map((place) => place.id)).toEqual([
      "area:910",
      "area:911",
    ]);

    // Streetless entries with generic London subtitles collapse within ~10 m
    // but stay separate at ~55 m.
    const exactPointFetch = vi.fn(async () =>
      jsonResponse([
        {
          place_id: 920,
          lat: "51.51500",
          lon: "-0.12000",
          name: "Peckham",
          address: { suburb: "Peckham", city: "London" },
        },
        {
          place_id: 921,
          lat: "51.51505",
          lon: "-0.12005",
          name: "Peckham",
          address: { city: "London" },
        },
        {
          place_id: 922,
          lat: "51.51550",
          lon: "-0.12000",
          name: "Peckham",
          address: { city: "London" },
        },
      ]),
    );

    const exactPointRemote = await fetchNominatimPlaces(
      "Peckham",
      exactPointFetch as typeof fetch,
    );
    const exactPointMerged = mergePlaces([], exactPointRemote ?? []);
    expect(exactPointMerged.map((place) => place.id)).toEqual([
      "area:920",
      "area:922",
    ]);
  });

  it("falls back to firstDisplaySegment when name, street, and area are absent and appends & when nominatimUrl has a query string", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toBe(
        "https://proxy.example/search?key=1&q=Tower%20Bridge&format=jsonv2&addressdetails=1&limit=6&viewbox=-1.05,52.1,0.8,50.92&bounded=1&countrycodes=gb",
      );
      return jsonResponse([
        {
          place_id: 930,
          lat: "51.5055",
          lon: "-0.0754",
          display_name: "Tower Bridge, Tower Hamlets, London, United Kingdom",
          address: {
            city_district: "Tower Hamlets",
            city: "London",
          },
        },
      ]);
    });

    const results = await fetchNominatimPlaces(
      "Tower Bridge",
      fetchMock as typeof fetch,
      undefined,
      "https://proxy.example/search?key=1",
    );

    expect(results).toEqual([
      {
        id: "area:930",
        label: "Tower Bridge",
        subtitle: "Tower Hamlets, London",
        lat: 51.5055,
        lng: -0.0754,
        source: "area",
      },
    ]);
  });

  it("treats NFC and NFD combining-mark spellings as equivalent during deduplication", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse([
        {
          place_id: 940,
          lat: "51.51500",
          lon: "-0.12000",
          name: "Caf\u00e9",
          address: { road: "High Street", suburb: "Soho" },
        },
        {
          place_id: 941,
          lat: "51.51502",
          lon: "-0.12002",
          name: "Cafe\u0301",
          address: { road: "High Street", suburb: "Soho" },
        },
      ]),
    );

    const remote = await fetchNominatimPlaces(
      "Caf\u00e9",
      fetchMock as typeof fetch,
    );
    const merged = mergePlaces([], remote ?? []);
    expect(merged.map((place) => place.id)).toEqual(["area:940"]);
  });
});

describe("Searcher", () => {
  afterEach(() => {
    resetNominatimRateLimitForTests();
    vi.useRealTimers();
  });

  /** Know three stations with 'O2' in their names, and nothing online. */
  function searchO2(handlers: Partial<SearchHandlers> = {}) {
    const fetchImpl = vi.fn(async (_url: string | URL | Request) =>
      jsonResponse([], false, 404),
    );
    const searcher = new Searcher(
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn(), ...handlers },
      { debounceMs: 50, fetchImpl },
      vi.fn(),
    );
    const localPlaces = ["O2 East", "O2 North", "O2 West"].map(
      (label, index) => ({
        id: label,
        label,
        lng: index / 10,
        lat: 51.5,
        source: "station" as const,
      }),
    );
    searcher.updateContext({ coupleMode: false, localPlaces });
    searcher.type("O2");
    return { searcher, fetchImpl };
  }

  it("goes round the ends of the list, starting from the end nearest the key", () => {
    const { searcher } = searchO2();
    expect(searcher.view.list.activeIndex).toBe(-1);
    searcher.moveHighlight(-1);
    expect(searcher.view.list.activeIndex).toBe(2);
    searcher.moveHighlight(1);
    expect(searcher.view.list.activeIndex).toBe(0);
    searcher.dispose();
  });

  it("opens a closed list again on an arrow key", () => {
    const { searcher } = searchO2();
    searcher.dismiss();
    expect(searcher.view.isOpen).toBe(false);
    searcher.moveHighlight(1);
    expect(searcher.view.isOpen).toBe(true);
    searcher.dispose();
  });

  it("clears an old message on typing", () => {
    const { searcher } = searchO2();
    searcher.setFeedback("That place is too far away.");
    searcher.type("O2 E");
    expect(searcher.view.feedback).toBeNull();
    searcher.dispose();
  });

  it("still searches OpenStreetMap on Enter when a postcode area that wasn't found is typed again", async () => {
    vi.useFakeTimers();
    const onInspectPlace = vi.fn();
    const { searcher, fetchImpl } = searchO2({ onInspectPlace });
    await vi.advanceTimersByTimeAsync(50);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    searcher.type("O");
    searcher.type("O2");
    expect(searcher.view.list.places).toHaveLength(3);
    expect(searcher.view.list.activeIndex).toBe(-1);
    searcher.submit();
    expect(onInspectPlace).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(String(fetchImpl.mock.lastCall![0])).toBe(nominatimUrl("O2"));
    searcher.dispose();
  });
});

describe("LocationSearch UI", () => {
  afterEach(() => {
    resetNominatimRateLimitForTests();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  const placeItems = (host: HTMLElement) =>
    host.querySelectorAll(".search-result:not(.search-result--remote)");

  async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  }

  it("takes a clear station on Enter, but searches for an area named in part", async () => {
    const area = (name: string, lat: string) => ({
      place_id: name,
      lat,
      lon: "-0.1",
      name,
      address: { city: "London" },
    });
    const fetchMock = vi.fn(async () =>
      jsonResponse([area("Clapham", "51.46"), area("Clapham Park", "51.45")]),
    );
    const onInspectPlace = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace, onSetWorkplace: vi.fn() },
      { nominatimMinIntervalMs: 0, fetchImpl: fetchMock as typeof fetch },
    );
    const station = (label: string) => ({
      id: label,
      label,
      lat: 51.4,
      lng: -0.1,
      source: "station" as const,
    });
    search.updateContext({
      coupleMode: false,
      localPlaces: ["Farringdon", "Clapham Common"].map(station),
    });
    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    const enter = (text: string) => {
      input.value = text;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    };
    enter("farringdon station");
    expect(takenPlace(host)).toBe("Farringdon");
    expect(onInspectPlace).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();

    enter("Clapham");
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(placeItems(host)).toHaveLength(3);
    expect(onInspectPlace).toHaveBeenCalledOnce();

    search.dispose();
  });

  it.each([
    ["found nothing", () => jsonResponse([])],
    ["failed", () => jsonResponse({}, false, 500)],
  ])(
    "doesn't take Yalding for 'Aldi' when the online search %s",
    async (_, answer) => {
      const onSetWorkplace = vi.fn();
      const searcher = new Searcher(
        { onInspectPlace: vi.fn(), onSetWorkplace },
        { nominatimMinIntervalMs: 0, fetchImpl: async () => answer() },
        () => {},
      );
      searcher.clear("workplace");
      const yalding = { lat: 51.2, lng: 0.4, source: "station" as const };
      searcher.updateContext({
        coupleMode: false,
        localPlaces: [{ id: "yalding", label: "Yalding", ...yalding }],
      });
      searcher.type("Aldi");
      for (let press = 0; press < 2; press += 1) {
        searcher.submit();
        await flushMicrotasks();
        expect(searcher.view.list.activeIndex).toBe(-1);
      }
      expect(onSetWorkplace).not.toHaveBeenCalled();
    },
  );

  it("asks about a station again when the online search finds nothing", async () => {
    const onSetWorkplace = vi.fn();
    const searcher = new Searcher(
      { onInspectPlace: vi.fn(), onSetWorkplace },
      { nominatimMinIntervalMs: 0, fetchImpl: async () => jsonResponse([]) },
      () => {},
    );
    const station = { lat: 51.5, lng: -0.2, source: "station" as const };
    searcher.updateContext({
      coupleMode: false,
      localPlaces: [{ id: "wharf", label: "Imperial Wharf", ...station }],
    });
    searcher.clear("workplace");
    searcher.type("Imperial");
    // Enter would ask, so the row that searches online must not claim it.
    expect(searcher.view.list.remote).toMatchObject({ isOnEnter: false });
    searcher.submit();
    expect(searcher.view.feedback).toBe("Which one?");

    searcher.searchOnline();
    expect(searcher.view.list.activeIndex).toBe(-1);
    searcher.submit();
    await flushMicrotasks();
    expect(searcher.view.feedback).toBe("Which one?");

    searcher.type("Imperial");
    searcher.submit();
    expect(searcher.view.feedback).toBe("Which one?");
    expect(onSetWorkplace).not.toHaveBeenCalled();
  });

  it("takes an online search's only answer again without asking twice", async () => {
    const onSetWorkplace = vi.fn();
    const office = {
      place_id: 1,
      lat: "51.49",
      lon: "-0.17",
      name: "Google",
      address: { city: "London" },
    };
    const fetchImpl = vi.fn(async () => jsonResponse([office]));
    const searcher = new Searcher(
      { onInspectPlace: vi.fn(), onSetWorkplace },
      { nominatimMinIntervalMs: 0, fetchImpl },
      () => {},
    );
    for (let time = 1; time <= 2; time += 1) {
      searcher.clear("workplace");
      searcher.type("Google");
      expect(searcher.view.list.remote?.isOnEnter).toBe(
        time === 1 ? true : undefined,
      );
      searcher.submit();
      await flushMicrotasks();
      expect(onSetWorkplace).toHaveBeenCalledTimes(time);
    }
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("doesn't take a postcode area when the search for more fails", async () => {
    vi.useFakeTimers();
    const onSetWorkplace = vi.fn();
    const area = { outcode: "SE1", latitude: 51.5, longitude: -0.1 };
    const fetchImpl = async (input: string | URL | Request) =>
      String(input).includes("postcodes.io")
        ? jsonResponse({ status: 200, result: area })
        : jsonResponse({}, false, 503);
    const searcher = new Searcher(
      { onInspectPlace: vi.fn(), onSetWorkplace },
      { debounceMs: 50, nominatimMinIntervalMs: 0, fetchImpl },
      () => {},
    );
    searcher.clear("workplace");
    searcher.type("SE1");
    await vi.advanceTimersByTimeAsync(50);
    expect(searcher.view.list.places).toHaveLength(1);
    searcher.searchOnline();
    await vi.advanceTimersByTimeAsync(50);
    expect(searcher.view.feedback).toContain("Search isn't working");
    expect(onSetWorkplace).not.toHaveBeenCalled();
  });

  it("doesn't take a workplace from one letter", () => {
    const onSetWorkplace = vi.fn();
    const handlers = { onInspectPlace: vi.fn(), onSetWorkplace };
    const searcher = new Searcher(handlers, {}, () => {});
    searcher.clear("workplace");
    searcher.type("B");
    searcher.submit();
    expect(searcher.view.feedback).toBe("Which one?");
    expect(onSetWorkplace).not.toHaveBeenCalled();
  });

  it("waits for the stations before taking an office area", () => {
    const onSetWorkplace = vi.fn();
    const handlers = { onInspectPlace: vi.fn(), onSetWorkplace };
    const searcher = new Searcher(handlers, {}, () => {});
    searcher.clear("workplace");
    searcher.updateContext({ coupleMode: false, isLoading: true });
    // Mayfair uses this station, but the station was named.
    searcher.type("Oxford Circus");
    searcher.submit();
    expect(onSetWorkplace).not.toHaveBeenCalled();
    const station = { lat: 51.5, lng: -0.1, source: "station" as const };
    searcher.updateContext({
      coupleMode: false,
      localPlaces: [
        ...buildLocalPlaces(),
        { id: "oxford", label: "Oxford Circus", ...station },
      ],
    });
    expect(onSetWorkplace).toHaveBeenCalledExactlyOnceWith(
      "A",
      expect.objectContaining({ label: "Oxford Circus" }),
    );
  });

  it("never auto-queries Nominatim while typing, debounces postcodes.io with abort, and supports explicit submit and keyboard navigation", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const resolvers: Array<(res: Response) => void> = [];

    const fetchMock = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.signal) signals.push(init.signal);
        return new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        });
      },
    );

    const onInspectPlace = vi.fn((_place: SearchPlace) => {});
    const onSetWorkplace = vi.fn((_slot: "A" | "B", _place: SearchPlace) => {});

    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace, onSetWorkplace },
      { debounceMs: 220, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(
      'input[aria-label="Search location"]',
    )!;
    expect(input.type).toBe("text");
    expect(input.getAttribute("enterkeyhint")).toBe("search");
    expect(input.placeholder).toBe("Search station, postcode, or place...");

    // Instant local match appears with an explicit OpenStreetMap action row;
    // Nominatim is never called as-you-type, even after waiting.
    input.value = "Ba";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(placeItems(host)).toHaveLength(1);
    expect(host.querySelector(".search-result__label")?.textContent).toBe(
      "Bank",
    );
    expect(host.querySelector(".search-remote-action")?.textContent).toContain(
      'Search OpenStreetMap for "Ba"',
    );
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetchMock).not.toHaveBeenCalled();

    // Debounced postcodes.io lookup starts after 220 ms and aborts on newer input.
    input.value = "SE15 4QN";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(host.querySelector(".search-remote-action")).toBeNull();
    vi.advanceTimersByTime(220);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);

    input.value = "Peckham";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(signals[0]?.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".search-remote-action")?.textContent).toContain(
      'Search OpenStreetMap for "Peckham"',
    );

    // Clicking the OpenStreetMap action row explicitly submits Nominatim.
    host.querySelector<HTMLButtonElement>(".search-remote-action")!.click();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(host.querySelector(".search-status")?.textContent).toContain(
      "Searching",
    );

    resolvers[1]!(
      jsonResponse([
        {
          place_id: 1,
          lat: "51.473",
          lon: "-0.069",
          name: "Peckham",
          address: { city: "London" },
        },
        {
          place_id: 2,
          lat: "51.47",
          lon: "-0.07",
          name: "Peckham Rye",
          address: { city: "London" },
        },
      ]),
    );
    await vi.waitFor(() => {
      expect(placeItems(host)).toHaveLength(2);
    });
    expect(host.querySelector(".search-remote-action")).toBeNull();

    const items = placeItems(host);
    expect(items).toHaveLength(2);
    expect(items[0]?.classList.contains("is-active")).toBe(true);

    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    expect(placeItems(host)[1]?.classList.contains("is-active")).toBe(true);

    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(onInspectPlace).toHaveBeenCalledWith(
      expect.objectContaining({ label: "Peckham Rye" }),
    );
    expect(host.querySelector<HTMLElement>(".search-results")!.hidden).toBe(
      true,
    );

    // Couple mode swaps "Set workplace" for "Office A" and "Office B".
    search.updateContext({ coupleMode: true });
    input.value = "Soho";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const actions = [
      ...host.querySelectorAll<HTMLButtonElement>(".search-result__action"),
    ].map((btn) => btn.textContent);
    expect(actions).toEqual(["Office A", "Office B"]);

    host
      .querySelectorAll<HTMLButtonElement>(".search-result__action")[1]!
      .click();
    expect(onSetWorkplace).toHaveBeenCalledWith(
      "B",
      expect.objectContaining({ label: "Soho" }),
    );

    search.dispose();
  });

  it("shows a clear empty status message after explicit OpenStreetMap search finds nothing", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => jsonResponse([]));
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { debounceMs: 50, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    input.value = "zzznomatch";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(host.querySelector(".search-remote-action")?.textContent).toContain(
      'Search OpenStreetMap for "zzznomatch"',
    );

    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await vi.waitFor(() => {
      expect(host.querySelector(".search-status")?.textContent).toBe(
        "No matching places found.",
      );
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".search-remote-action")).toBeNull();

    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(host.querySelector<HTMLElement>(".search-results")!.hidden).toBe(
      true,
    );

    search.dispose();
  });

  it("cancels pending timers and in-flight fetches on Escape and keeps results hidden", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const resolvers: Array<(res: Response) => void> = [];
    const fetchMock = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.signal) signals.push(init.signal);
        return new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        });
      },
    );

    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { debounceMs: 220, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    const resultsList = host.querySelector<HTMLElement>(".search-results")!;

    // Escape during postcode debounce cancels the scheduled fetch.
    input.value = "SE15 4QN";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(resultsList.hidden).toBe(false);
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(resultsList.hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(220);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(resultsList.hidden).toBe(true);

    // Escape while an explicit Nominatim fetch is in-flight aborts it and ignores late resolution.
    input.value = "Brixton";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);

    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(signals[0]?.aborted).toBe(true);
    expect(resultsList.hidden).toBe(true);

    resolvers[0]!(
      jsonResponse([
        {
          place_id: 10,
          lat: "51.4613",
          lon: "-0.1145",
          name: "Brixton",
          address: { city: "London" },
        },
      ]),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(resultsList.hidden).toBe(true);

    search.dispose();
  });

  it("cancels pending timers and in-flight fetches on outside click and keeps results hidden", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const resolvers: Array<(res: Response) => void> = [];
    const fetchMock = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.signal) signals.push(init.signal);
        return new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        });
      },
    );

    const host = document.createElement("div");
    const outside = document.createElement("div");
    document.body.append(host, outside);
    const search = createLocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { debounceMs: 220, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    const resultsList = host.querySelector<HTMLElement>(".search-results")!;

    // Outside pointerdown during postcode debounce cancels the scheduled fetch.
    input.value = "E14";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(resultsList.hidden).toBe(false);
    outside.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(resultsList.hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(220);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(resultsList.hidden).toBe(true);

    // Outside pointerdown while an explicit Nominatim fetch is in-flight aborts it.
    input.value = "Clapham";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);

    outside.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(signals[0]?.aborted).toBe(true);
    expect(resultsList.hidden).toBe(true);

    resolvers[0]!(
      jsonResponse([
        {
          place_id: 20,
          lat: "51.461",
          lon: "-0.138",
          name: "Clapham",
          address: { city: "London" },
        },
      ]),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(resultsList.hidden).toBe(true);

    search.dispose();
  });

  it("clears input, pending requests, feedback, and dropdown via .search-clear and clear()", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => jsonResponse([]));
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { debounceMs: 220, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    const clearBtn = host.querySelector<HTMLButtonElement>(".search-clear")!;
    const resultsList = host.querySelector<HTMLElement>(".search-results")!;
    const feedback = host.querySelector<HTMLElement>(".search-feedback")!;

    expect(clearBtn.hidden).toBe(true);

    input.value = "SE15 4QN";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    search.setFeedback("No mapped station nearby.");
    expect(clearBtn.hidden).toBe(false);
    expect(resultsList.hidden).toBe(false);
    expect(feedback.hidden).toBe(false);

    clearBtn.click();
    expect(input.value).toBe("");
    expect(clearBtn.hidden).toBe(true);
    expect(resultsList.hidden).toBe(true);
    expect(feedback.hidden).toBe(true);
    expect(document.activeElement).toBe(input);

    await vi.advanceTimersByTimeAsync(220);
    expect(fetchMock).not.toHaveBeenCalled();

    // Direct clear() also resets state cleanly.
    input.value = "Bank";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    search.setFeedback("Temporary notice");
    search.clear();
    expect(input.value).toBe("");
    expect(clearBtn.hidden).toBe(true);
    expect(resultsList.hidden).toBe(true);
    expect(feedback.hidden).toBe(true);

    search.dispose();
  });

  it("keeps the cursor still on the keys it uses, and tells screen readers what is open and highlighted", () => {
    const onInspectPlace = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(host, {
      onInspectPlace,
      onSetWorkplace: vi.fn(),
    });
    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    const isKeyUsed = (key: string): boolean =>
      !input.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );

    expect(isKeyUsed("ArrowDown")).toBe(false);
    expect(isKeyUsed("Enter")).toBe(false);
    expect(input.getAttribute("aria-expanded")).toBe("false");

    input.value = "Soho";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(isKeyUsed("ArrowDown")).toBe(true);
    expect(isKeyUsed("ArrowUp")).toBe(true);
    expect(input.getAttribute("aria-activedescendant")).toBe(
      host.querySelector(".search-result.is-active")!.id,
    );

    expect(isKeyUsed("Enter")).toBe(true);
    expect(onInspectPlace).toHaveBeenCalledOnce();
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect(input.hasAttribute("aria-activedescendant")).toBe(false);
    search.dispose();
  });

  it("wraps ArrowUp navigation from the first result to the last", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse([
        {
          place_id: 1,
          lat: "51.473",
          lon: "-0.069",
          name: "Peckham",
          address: { city: "London" },
        },
        {
          place_id: 2,
          lat: "51.47",
          lon: "-0.07",
          name: "Peckham Rye",
          address: { city: "London" },
        },
        {
          place_id: 3,
          lat: "51.475",
          lon: "-0.065",
          name: "Peckham Park",
          address: { city: "London" },
        },
      ]),
    );

    const onInspectPlace = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace, onSetWorkplace: vi.fn() },
      { debounceMs: 100, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    input.value = "Peckham";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await vi.waitFor(() => {
      expect(placeItems(host)).toHaveLength(3);
    });

    expect(placeItems(host)[0]?.classList.contains("is-active")).toBe(true);

    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }),
    );
    expect(placeItems(host)[2]?.classList.contains("is-active")).toBe(true);

    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }),
    );
    expect(placeItems(host)[1]?.classList.contains("is-active")).toBe(true);

    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(onInspectPlace).toHaveBeenCalledWith(
      expect.objectContaining({ label: "Peckham Rye" }),
    );

    search.dispose();
  });

  it("submits Nominatim on Enter even when local stations match unless the user navigated with arrows", async () => {
    const peckhamRyeHex = latLngToCell(51.47, -0.0694, 9);
    const localWithPeckhamRye = buildLocalPlaces([
      {
        h3Index: peckhamRyeHex,
        scheduledMins: 24,
        p50Mins: 26,
        p90Mins: 31,
        medianRentGbp: 2100,
        medianPriceKGbp: 550,
        nearestStationId: "stn-peckham-rye",
        nearestStationName: "Peckham Rye",
        nearestStationMins: 2,
      },
    ]);

    const fetchMock = vi.fn(async () =>
      jsonResponse([
        {
          place_id: 501,
          lat: "51.473",
          lon: "-0.069",
          name: "Peckham",
          address: { suburb: "Peckham", city: "London" },
        },
      ]),
    );

    const onInspectPlace = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace, onSetWorkplace: vi.fn() },
      { fetchImpl: fetchMock as typeof fetch },
    );
    search.updateContext({
      coupleMode: false,
      localPlaces: localWithPeckhamRye,
    });

    const input = host.querySelector<HTMLInputElement>(".search-input")!;

    // Typing "Peckham" shows local station "Peckham Rye" plus the OSM action row.
    input.value = "Peckham";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(placeItems(host)).toHaveLength(1);
    expect(host.querySelector(".search-result__label")?.textContent).toBe(
      "Peckham Rye",
    );
    expect(host.querySelector(".search-remote-action")?.textContent).toContain(
      'Search OpenStreetMap for "Peckham"',
    );

    // Pressing Enter immediately triggers Nominatim instead of selecting Peckham Rye.
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(onInspectPlace).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      nominatimUrl("Peckham"),
      expect.any(Object),
    );

    await vi.waitFor(() => {
      expect(placeItems(host)).toHaveLength(2);
    });
    expect(host.querySelector(".search-remote-action")).toBeNull();

    // After results load, Enter selects the highlighted suggestion cleanly.
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(onInspectPlace).toHaveBeenCalledWith(
      expect.objectContaining({ label: "Peckham", source: "area" }),
    );

    // If the user explicitly arrows to a local suggestion on a fresh query,
    // Enter selects that local suggestion without calling Nominatim.
    onInspectPlace.mockClear();
    input.value = "Peck";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onInspectPlace).toHaveBeenCalledWith(
      expect.objectContaining({ label: "Peckham Rye", source: "station" }),
    );

    search.dispose();
  });

  it("flushes a pending postcode debounce on Enter without duplicating the fetch", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        status: 200,
        result: {
          postcode: "SE15 4QN",
          longitude: -0.0688,
          latitude: 51.4712,
          admin_ward: "Peckham",
          admin_district: "Southwark",
        },
      }),
    );

    const onInspectPlace = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace, onSetWorkplace: vi.fn() },
      { debounceMs: 220, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    input.value = "SE15 4QN";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(fetchMock).not.toHaveBeenCalled();

    // Pressing Enter before the debounce expires triggers postcodes.io immediately.
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onInspectPlace).not.toHaveBeenCalled();

    await flushMicrotasks();
    expect(onInspectPlace).toHaveBeenCalledOnce();
    expect(takenPlace(host)).toBe(
      "SE15 4QN",
    );

    // Advancing past the original debounce window does not fire a duplicate fetch.
    await vi.advanceTimersByTimeAsync(220);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    search.dispose();
  });

  it("re-runs a dismissed pending search when Enter is pressed", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () =>
      jsonResponse([
        {
          place_id: 1,
          lat: "51.473",
          lon: "-0.069",
          name: "Peckham",
          address: { city: "London" },
        },
      ]),
    );

    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { debounceMs: 220, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    const resultsList = host.querySelector<HTMLElement>(".search-results")!;

    input.value = "Peckham";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(resultsList.hidden).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(resultsList.hidden).toBe(false);
    expect(host.querySelector(".search-status")?.textContent).toContain(
      "Searching",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await flushMicrotasks();
    expect(takenPlace(host)).toBe(
      "Peckham",
    );

    search.dispose();
  });

  it("closes dropdown, returns focus to input, and stops Escape propagation from focused result buttons", () => {
    const windowEscape = vi.fn();
    window.addEventListener("keydown", windowEscape);

    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(host, {
      onInspectPlace: vi.fn(),
      onSetWorkplace: vi.fn(),
    });

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    const resultsList = host.querySelector<HTMLElement>(".search-results")!;

    try {
      for (const selector of [
        ".search-result__main",
        ".search-result__action",
      ]) {
        input.value = "Bank";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        expect(resultsList.hidden).toBe(false);

        const btn = host.querySelector<HTMLButtonElement>(selector)!;
        btn.focus();
        expect(document.activeElement).toBe(btn);

        btn.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            cancelable: true,
          }),
        );

        expect(resultsList.hidden).toBe(true);
        expect(input.getAttribute("aria-expanded")).toBe("false");
        expect(document.activeElement).toBe(input);
        expect(windowEscape).not.toHaveBeenCalled();
      }

      // Pressing Escape again once the dropdown is closed propagates to window.
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
      expect(windowEscape).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", windowEscape);
      search.dispose();
    }
  });

  it("enforces 1000 ms minimum spacing between Nominatim requests, skips caching errors, and serves cache hits instantly", async () => {
    vi.useFakeTimers();
    let failNext = true;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const q = url.searchParams.get("q") ?? "Place";
      if (failNext) {
        failNext = false;
        return jsonResponse({}, false, 503);
      }
      return jsonResponse([
        {
          place_id: q,
          lat: "51.5332180",
          lon: "-0.1260012",
          name: q === "Google King's Cross" ? "Google" : q,
          address: {
            house_number: "6",
            square: "Pancras Square",
            suburb: "King's Cross",
            postcode: "N1C 4AG",
          },
        },
      ]);
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    input.value = "Google King's Cross";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    // Typing never queries Nominatim on its own.
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetchMock).not.toHaveBeenCalled();

    // First explicit submit runs immediately and hits 503.
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await flushMicrotasks();
    expect(host.querySelector(".search-remote-action")).not.toBeNull();

    // Immediate retry must wait the remaining 1000 ms spacing before firing.
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await flushMicrotasks();
    expect(takenPlace(host)).toBe(
      "Google",
    );

    // Re-typing the normalized query hits the cache instantaneously (0 ms, no fetch).
    input.value = "google kings cross";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(host.querySelector(".search-result__label")?.textContent).toBe(
      "Google",
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Submitting a different query within 1000 ms waits for the remaining interval.
    input.value = "Shoreditch";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    search.dispose();
  });

  it("caps postcodes.io at one request per second and keeps Enter's fallback while waiting", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (_url: string) =>
      jsonResponse({ status: 404 }, false, 404),
    );
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { debounceMs: 50, fetchImpl: fetchMock as unknown as typeof fetch },
    );
    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    const type = async (value: string) => {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(50);
    };

    // Four quick lookups send only the first, then the latest one.
    await type("E14");
    await type("E15");
    await type("E16");
    await type("O2");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Enter during the wait asks for OpenStreetMap once the outcode 404s.
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await vi.advanceTimersByTimeAsync(1000);
    const urls = fetchMock.mock.calls.map(([url]) => url);
    expect(urls).toHaveLength(3);
    expect(urls[1]).toContain("postcodes.io/outcodes/O2");
    expect(urls[2]).toContain("nominatim");

    search.dispose();
  });

  it.each(["SE1 9SG", "E14", "Peckham"])(
    "ignores a late answer for %s once something else is typed",
    async (query) => {
      vi.useFakeTimers();
      let answer!: (response: Response) => void;
      const host = document.createElement("div");
      document.body.appendChild(host);
      const search = createLocationSearch(
        host,
        { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
        {
          debounceMs: 50,
          fetchImpl: () => new Promise((resolve) => (answer = resolve)),
        },
      );
      const input = host.querySelector<HTMLInputElement>(".search-input")!;
      const type = (value: string) => {
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      };
      type(query);
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
      expect(answer).toBeDefined();

      type("Bank");
      const list = host.querySelector(".search-results")!.textContent;
      expect(list).toContain("Bank");
      answer(jsonResponse({ status: 404, error: "Not found" }, false, 404));
      await vi.advanceTimersByTimeAsync(40);
      expect(host.querySelector(".search-results")!.textContent).toBe(list);
      expect(host.querySelector(".search-feedback")!.textContent).toBe("");
      search.dispose();
    },
  );

  it("does not poison cache or fall through to Nominatim on transient outcode HTTP 503 errors", async () => {
    vi.useFakeTimers();
    let attempt = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      expect(url).toBe("https://api.postcodes.io/outcodes/E14");
      attempt += 1;
      if (attempt === 1) {
        return jsonResponse({ status: 503, error: "Unavailable" }, false, 503);
      }
      return jsonResponse({
        status: 200,
        result: {
          outcode: "E14",
          longitude: -0.0172,
          latitude: 51.5074,
          admin_district: ["Tower Hamlets"],
        },
      });
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { debounceMs: 50, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    input.value = "E14";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(50);

    // Only postcodes.io was called (no Nominatim fallthrough on 503).
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(placeItems(host)).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1000);

    // Retrying hits postcodes.io again and resolves cleanly to E14.
    input.value = "E14";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(50);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(placeItems(host)).toHaveLength(1);
    expect(host.querySelector(".search-result__label")?.textContent).toBe(
      "E14",
    );

    search.dispose();
  });

  it("includes query classification in cache keys so correcting 'SE15 4QN,' to 'SE15 4QN' does not collide", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("https://nominatim.openstreetmap.org/")) {
        return jsonResponse([]);
      }
      expect(url).toBe("https://api.postcodes.io/postcodes/SE15%204QN");
      return jsonResponse({
        status: 200,
        result: {
          postcode: "SE15 4QN",
          longitude: -0.0688,
          latitude: 51.4712,
          admin_ward: "Peckham",
          admin_district: "Southwark",
        },
      });
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { debounceMs: 50, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;

    // Trailing comma classifies as "place"; explicit submit caches place:se15 4qn -> [].
    input.value = "SE15 4QN,";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await vi.waitFor(() => {
      expect(host.querySelector(".search-status")?.textContent).toBe(
        "No matching places found.",
      );
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Removing the comma classifies as "postcode" (postcode:se15 4qn) and fetches postcodes.io.
    input.value = "SE15 4QN";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(50);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(placeItems(host)).toHaveLength(1);
    expect(host.querySelector(".search-result__label")?.textContent).toBe(
      "SE15 4QN",
    );

    search.dispose();
  });

  it("handles postcode 404 without poisoning and skips fetch on postcode cache hits", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://api.postcodes.io/postcodes/ZZ99%209ZZ") {
        return jsonResponse(
          { status: 404, error: "Postcode not found" },
          false,
          404,
        );
      }
      expect(url).toBe("https://api.postcodes.io/postcodes/SE15%204QN");
      return jsonResponse({
        status: 200,
        result: {
          postcode: "SE15 4QN",
          longitude: -0.0688,
          latitude: 51.4712,
          admin_ward: "Peckham",
          admin_district: "Southwark",
        },
      });
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { debounceMs: 50, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;

    // Unknown postcode returns empty without calling Nominatim.
    input.value = "ZZ99 9ZZ";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(50);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(placeItems(host)).toHaveLength(0);
    expect(host.querySelector(".search-status")?.textContent).toBe(
      "No matching places found.",
    );
    expect(host.querySelector(".search-remote-action")).toBeNull();

    // Re-querying the 404 postcode hits cache and does not re-fetch.
    input.value = "zz99  9zz";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(50);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".search-status")?.textContent).toBe(
      "No matching places found.",
    );

    await vi.advanceTimersByTimeAsync(1000);

    // Subsequent valid postcode resolves cleanly (not poisoned by the 404).
    input.value = "SE15 4QN";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(50);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(placeItems(host)).toHaveLength(1);
    expect(host.querySelector(".search-result__label")?.textContent).toBe(
      "SE15 4QN",
    );

    // Re-querying the cached postcode with different casing/spacing skips fetch.
    input.value = "se15   4qn";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(host.querySelector(".search-result__label")?.textContent).toBe(
      "SE15 4QN",
    );
    await vi.advanceTimersByTimeAsync(50);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    search.dispose();
  });

  it("evicts the least recently used query (LRU, not FIFO) once the 64-entry remote cache fills", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const q = url.searchParams.get("q") ?? "Place";
      return jsonResponse([
        {
          place_id: q,
          lat: "51.51",
          lon: "-0.12",
          name: q,
          address: { city: "London" },
        },
      ]);
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      {
        debounceMs: 10,
        nominatimMinIntervalMs: 0,
        fetchImpl: fetchMock as typeof fetch,
      },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    for (let i = 0; i < 64; i += 1) {
      input.value = `Place ${i}`;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
      await flushMicrotasks();
      expect(takenPlace(host)).toBe(
        `Place ${i}`,
      );
    }
    expect(fetchMock).toHaveBeenCalledTimes(64);

    // Refresh entry 0 before inserting entry 64 so entry 1 becomes least recently used.
    input.value = "Place 0";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(host.querySelector(".search-result__label")?.textContent).toBe(
      "Place 0",
    );
    expect(fetchMock).toHaveBeenCalledTimes(64);

    input.value = "Place 64";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flushMicrotasks();
    expect(takenPlace(host)).toBe(
      "Place 64",
    );
    expect(fetchMock).toHaveBeenCalledTimes(65);

    // Entry 0 and entry 64 both remain cached (zero extra fetches).
    input.value = "Place 0";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(host.querySelector(".search-result__label")?.textContent).toBe(
      "Place 0",
    );
    expect(fetchMock).toHaveBeenCalledTimes(65);

    input.value = "Place 64";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(host.querySelector(".search-result__label")?.textContent).toBe(
      "Place 64",
    );
    expect(fetchMock).toHaveBeenCalledTimes(65);

    // Entry 1 was evicted and requires a fresh Nominatim fetch on Enter.
    input.value = "Place 1";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(host.querySelector(".search-remote-action")).not.toBeNull();
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flushMicrotasks();
    expect(takenPlace(host)).toBe(
      "Place 1",
    );
    expect(fetchMock).toHaveBeenCalledTimes(66);

    search.dispose();
  });

  it("keeps distinct cache keys for non-Latin, combining-mark, and accented queries without collisions", async () => {
    const londonEyeQuery = "\u4f26\u6566\u773c";
    const britishMuseumQuery = "\u5927\u82f1\u535a\u7269\u9986";
    const accentedQuery = "Zo\u00eb";
    // Devanagari words differing only in combining vowel signs (\p{M}):
    // koko (\u0915\u094b\u0915\u094b) vs kaka (\u0915\u093e\u0915\u093e).
    const devanagariKoko = "\u0915\u094b\u0915\u094b";
    const devanagariKaka = "\u0915\u093e\u0915\u093e";

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const q = new URL(String(input)).searchParams.get("q");
      if (q === londonEyeQuery) {
        return jsonResponse([
          {
            place_id: 901,
            lat: "51.5033",
            lon: "-0.1195",
            name: "London Eye",
            address: { suburb: "Lambeth", city: "London" },
          },
        ]);
      }
      if (q === britishMuseumQuery) {
        return jsonResponse([
          {
            place_id: 902,
            lat: "51.5194",
            lon: "-0.1270",
            name: "British Museum",
            address: { suburb: "Bloomsbury", city: "London" },
          },
        ]);
      }
      if (q === accentedQuery) {
        return jsonResponse([
          {
            place_id: 903,
            lat: "51.512",
            lon: "-0.132",
            name: "Zo\u00eb Cafe",
            address: { suburb: "Soho", city: "London" },
          },
        ]);
      }
      if (q === devanagariKoko) {
        return jsonResponse([
          {
            place_id: 905,
            lat: "51.5347",
            lon: "-0.1383",
            name: "KOKO Camden",
            address: { suburb: "Camden Town", city: "London" },
          },
        ]);
      }
      if (q === devanagariKaka) {
        return jsonResponse([
          {
            place_id: 906,
            lat: "51.5131",
            lon: "-0.1319",
            name: "Kaka Kitchen",
            address: { suburb: "Soho", city: "London" },
          },
        ]);
      }
      return jsonResponse([
        {
          place_id: 904,
          lat: "51.522",
          lon: "-0.082",
          name: "Zo Bar",
          address: { suburb: "Shoreditch", city: "London" },
        },
      ]);
    });

    const onInspectPlace = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace, onSetWorkplace: vi.fn() },
      { nominatimMinIntervalMs: 0, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;

    input.value = londonEyeQuery;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(onInspectPlace).toHaveBeenLastCalledWith(
      expect.objectContaining({ label: "London Eye", lat: 51.5033 }),
    );

    input.value = britishMuseumQuery;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(onInspectPlace).toHaveBeenLastCalledWith(
      expect.objectContaining({ label: "British Museum", lat: 51.5194 }),
    );

    // Accented query must not collide with ASCII prefix "Zo".
    input.value = accentedQuery;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(takenPlace(host)).toBe(
      "Zo\u00eb Cafe",
    );

    input.value = "Zo";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(takenPlace(host)).toBe(
      "Zo Bar",
    );

    // Devanagari words differing only in combining vowel marks must stay distinct.
    input.value = devanagariKoko;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(takenPlace(host)).toBe(
      "KOKO Camden",
    );

    input.value = devanagariKaka;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(takenPlace(host)).toBe(
      "Kaka Kitchen",
    );

    search.dispose();
  });

  it("handles O2 outcode 404 to Nominatim fallback across post-debounce, pre-debounce, in-flight, and cached-empty flows", async () => {
    vi.useFakeTimers();

    // (a) Debounce + 404 completes -> Nominatim not called -> Enter calls Nominatim.
    {
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "https://api.postcodes.io/outcodes/O2") {
          return jsonResponse({ status: 404, error: "Not found" }, false, 404);
        }
        expect(url).toBe(nominatimUrl("O2"));
        return jsonResponse([
          {
            place_id: 909,
            lat: "51.503",
            lon: "0.0032",
            name: "The O2",
            address: { suburb: "Greenwich", city: "London" },
          },
        ]);
      });

      const host = document.createElement("div");
      document.body.appendChild(host);
      const search = createLocationSearch(
        host,
        { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
        { debounceMs: 100, fetchImpl: fetchMock as typeof fetch },
      );

      const input = host.querySelector<HTMLInputElement>(".search-input")!;
      input.value = "O2";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(100);
      await flushMicrotasks();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(host.querySelector(".search-remote-action")).not.toBeNull();
      expect(
        host.querySelector(".search-result--remote .search-result__actions")
          ?.textContent,
      ).toBe("Enter");

      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
      await flushMicrotasks();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(takenPlace(host)).toBe(
        "The O2",
      );

      search.dispose();
      resetNominatimRateLimitForTests();
    }

    // (b) Press Enter before debounce fires -> 404 falls straight through to Nominatim.
    {
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "https://api.postcodes.io/outcodes/O2") {
          return jsonResponse({ status: 404, error: "Not found" }, false, 404);
        }
        expect(url).toBe(nominatimUrl("O2"));
        return jsonResponse([
          {
            place_id: 909,
            lat: "51.503",
            lon: "0.0032",
            name: "The O2",
            address: { suburb: "Greenwich", city: "London" },
          },
        ]);
      });

      const host = document.createElement("div");
      document.body.appendChild(host);
      const search = createLocationSearch(
        host,
        { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
        { debounceMs: 220, fetchImpl: fetchMock as typeof fetch },
      );

      const input = host.querySelector<HTMLInputElement>(".search-input")!;
      input.value = "O2";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
      await flushMicrotasks();

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(takenPlace(host)).toBe(
        "The O2",
      );

      search.dispose();
      resetNominatimRateLimitForTests();
    }

    // (c) Retype cached empty outcode O2 -> Enter goes straight to Nominatim without re-calling postcodes.io.
    {
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "https://api.postcodes.io/outcodes/O2") {
          return jsonResponse({ status: 404, error: "Not found" }, false, 404);
        }
        expect(url).toBe(nominatimUrl("O2"));
        return jsonResponse([
          {
            place_id: 909,
            lat: "51.503",
            lon: "0.0032",
            name: "The O2",
            address: { suburb: "Greenwich", city: "London" },
          },
        ]);
      });

      const host = document.createElement("div");
      document.body.appendChild(host);
      const search = createLocationSearch(
        host,
        { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
        { debounceMs: 100, fetchImpl: fetchMock as typeof fetch },
      );

      const input = host.querySelector<HTMLInputElement>(".search-input")!;
      input.value = "O2";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(100);
      await flushMicrotasks();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      input.value = "Bank";
      input.dispatchEvent(new Event("input", { bubbles: true }));

      input.value = "O2";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(100);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
      await flushMicrotasks();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(String(fetchMock.mock.calls[1]?.[0])).toBe(nominatimUrl("O2"));
      expect(takenPlace(host)).toBe(
        "The O2",
      );

      search.dispose();
      resetNominatimRateLimitForTests();
    }

    // (d) Press Enter while debounced outcode fetch is in-flight -> 404 falls through to Nominatim.
    {
      let resolveOutcode!: (res: Response) => void;
      const fetchMock = vi.fn((input: string | URL | Request) => {
        const url = String(input);
        if (url === "https://api.postcodes.io/outcodes/O2") {
          return new Promise<Response>((resolve) => {
            resolveOutcode = resolve;
          });
        }
        expect(url).toBe(nominatimUrl("O2"));
        return Promise.resolve(
          jsonResponse([
            {
              place_id: 909,
              lat: "51.503",
              lon: "0.0032",
              name: "The O2",
              address: { suburb: "Greenwich", city: "London" },
            },
          ]),
        );
      });

      const host = document.createElement("div");
      document.body.appendChild(host);
      const search = createLocationSearch(
        host,
        { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
        { debounceMs: 100, fetchImpl: fetchMock as typeof fetch },
      );

      const input = host.querySelector<HTMLInputElement>(".search-input")!;
      input.value = "O2";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(100);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Press Enter while postcodes.io request is still pending.
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Resolving HTTP 404 must honour the queued explicit Enter and call Nominatim.
      resolveOutcode(
        jsonResponse({ status: 404, error: "Outcode not found" }, false, 404),
      );
      await flushMicrotasks();

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(String(fetchMock.mock.calls[1]?.[0])).toBe(nominatimUrl("O2"));
      expect(takenPlace(host)).toBe(
        "The O2",
      );

      search.dispose();
    }
  });

  it("shares the 1000 ms Nominatim rate limit across separate LocationSearch instances and honours nominatimUrl", async () => {
    vi.useFakeTimers();
    const customEndpoint = "https://geocode.example.test/search";
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const q = url.searchParams.get("q") ?? "Place";
      return jsonResponse([
        {
          place_id: q,
          lat: "51.51",
          lon: "-0.12",
          name: q,
          address: { city: "London" },
        },
      ]);
    });

    const hostA = document.createElement("div");
    const hostB = document.createElement("div");
    document.body.append(hostA, hostB);

    const searchA = createLocationSearch(
      hostA,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { nominatimUrl: customEndpoint, fetchImpl: fetchMock as typeof fetch },
    );
    const searchB = createLocationSearch(
      hostB,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { nominatimUrl: customEndpoint, fetchImpl: fetchMock as typeof fetch },
    );

    const inputA = hostA.querySelector<HTMLInputElement>(".search-input")!;
    const inputB = hostB.querySelector<HTMLInputElement>(".search-input")!;

    inputA.value = "Peckham";
    inputA.dispatchEvent(new Event("input", { bubbles: true }));
    inputA.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(
      `${customEndpoint}?q=Peckham`,
    );

    await vi.advanceTimersByTimeAsync(10);
    inputB.value = "Shoreditch";
    inputB.dispatchEvent(new Event("input", { bubbles: true }));
    inputB.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );

    // Instance B must wait the remaining 990 ms of the shared 1000 ms window.
    await vi.advanceTimersByTimeAsync(989);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain(
      `${customEndpoint}?q=Shoreditch`,
    );

    searchA.dispose();
    searchB.dispose();
  });

  it("shows the Enter hint on the OpenStreetMap action row only when pressing Enter will trigger Nominatim", async () => {
    vi.useFakeTimers();
    let failOutcode = true;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://api.postcodes.io/outcodes/E14") {
        if (failOutcode) {
          failOutcode = false;
          return jsonResponse({ status: 503, error: "Unavailable" }, false, 503);
        }
        return jsonResponse({
          status: 200,
          result: {
            outcode: "E14",
            longitude: -0.0172,
            latitude: 51.5074,
            admin_district: ["Tower Hamlets"],
          },
        });
      }
      return jsonResponse([]);
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { debounceMs: 50, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    const enterHint = () =>
      host.querySelector(".search-result--remote .search-result__actions");

    // Uncached place query: Enter triggers Nominatim -> hint is shown.
    input.value = "Bankside";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(host.querySelector(".search-remote-action")).not.toBeNull();
    expect(enterHint()?.textContent).toBe("Enter");

    // A clear match is highlighted at once: Enter takes it -> no Enter hint.
    input.value = "Bank";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(host.querySelector(".search-remote-action")).not.toBeNull();
    expect(enterHint()).toBeNull();

    // Arrow navigation with a local match: Enter selects the highlighted row -> no Enter hint.
    input.value = "Ba";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(enterHint()?.textContent).toBe("Enter");
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    expect(host.querySelector(".search-remote-action")).not.toBeNull();
    expect(enterHint()).toBeNull();

    // Errored outcode: Enter retries postcodes.io first -> no Enter hint.
    input.value = "E14";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(50);
    await flushMicrotasks();
    expect(host.querySelector(".search-remote-action")).not.toBeNull();
    expect(enterHint()).toBeNull();

    await vi.advanceTimersByTimeAsync(1000);

    // Resolved outcode: Enter selects E14 -> action row stays clickable without Enter hint.
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flushMicrotasks();
    expect(takenPlace(host)).toBe(
      "E14",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(placeItems(host)).toHaveLength(1);
    expect(host.querySelector(".search-remote-action")).not.toBeNull();
    expect(enterHint()).toBeNull();

    search.dispose();
  });

  it("refreshes open dropdown local matches when updateContext delivers loaded stations without extra fetches", () => {
    const fetchMock = vi.fn(async () => jsonResponse([]));
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    input.value = "Angel";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(placeItems(host)).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();

    const angelHex = latLngToCell(51.5322, -0.1058, 9);
    const loadedPlaces = buildLocalPlaces([
      {
        h3Index: angelHex,
        scheduledMins: 18,
        p50Mins: 20,
        p90Mins: 24,
        medianRentGbp: 2500,
        medianPriceKGbp: 700,
        nearestStationId: "stn-angel",
        nearestStationName: "Angel",
        nearestStationMins: 1,
      },
    ]);

    search.updateContext({ coupleMode: false, localPlaces: loadedPlaces });

    expect(placeItems(host)).toHaveLength(1);
    expect(host.querySelector(".search-result__label")?.textContent).toBe(
      "Angel",
    );
    expect(fetchMock).not.toHaveBeenCalled();

    search.dispose();
  });

  it("merges completed remote results with current localPlaces when updateContext lands mid-flight", async () => {
    let resolveFetch!: (res: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { nominatimMinIntervalMs: 0, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    input.value = "Angel";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    // Submit the Nominatim search so the remote fetch is in-flight with the old localPlaces.
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Stations finish loading while the remote fetch is still pending.
    const angelHex = latLngToCell(51.5322, -0.1058, 9);
    const angelRoadHex = latLngToCell(51.6122, -0.0488, 9);
    const loadedPlaces = buildLocalPlaces([
      {
        h3Index: angelHex,
        scheduledMins: 18,
        p50Mins: 20,
        p90Mins: 24,
        medianRentGbp: 2500,
        medianPriceKGbp: 700,
        nearestStationId: "stn-angel",
        nearestStationName: "Angel",
        nearestStationMins: 0,
      },
      {
        h3Index: angelRoadHex,
        scheduledMins: 28,
        p50Mins: 30,
        p90Mins: 35,
        medianRentGbp: 1800,
        medianPriceKGbp: 450,
        nearestStationId: "stn-angel-road",
        nearestStationName: "Angel Road",
        nearestStationMins: 0,
      },
    ]);
    search.updateContext({ coupleMode: false, localPlaces: loadedPlaces });

    // Highlight the non-first local row ("Angel Road") before the remote fetch resolves.
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    const beforeItems = placeItems(host);
    expect(beforeItems).toHaveLength(2);
    expect(beforeItems[1]?.getAttribute("aria-selected")).toBe("true");

    // Remote fetch resolves with a Nominatim match; local stations and remote row
    // must merge while preserving the highlighted row without refetching.
    resolveFetch(
      jsonResponse([
        {
          place_id: 201,
          lat: "51.515",
          lon: "-0.097",
          name: "Angel Street",
          address: { city: "London" },
        },
      ]),
    );
    await flushMicrotasks();

    const afterItems = placeItems(host);
    expect(afterItems).toHaveLength(3);
    expect(
      [...afterItems].map(
        (item) => item.querySelector(".search-result__label")?.textContent,
      ),
    ).toEqual(["Angel", "Angel Road", "Angel Street"]);
    expect(afterItems[0]?.getAttribute("aria-selected")).toBe("false");
    expect(afterItems[1]?.getAttribute("aria-selected")).toBe("true");
    expect(afterItems[2]?.getAttribute("aria-selected")).toBe("false");
    expect(input.getAttribute("aria-activedescendant")).toBe("search-option-1");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    search.dispose();
  });

  it("preserves remote rows and the active selection when updateContext prepends matching local stations", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse([
        {
          place_id: 101,
          lat: "51.473",
          lon: "-0.069",
          name: "Peckham",
          address: { city: "London" },
        },
        {
          place_id: 102,
          lat: "51.475",
          lon: "-0.065",
          name: "Peckham Park",
          address: { city: "London" },
        },
      ]),
    );

    const onInspectPlace = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace, onSetWorkplace: vi.fn() },
      { nominatimMinIntervalMs: 0, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    input.value = "Peckham";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Highlight the second remote result ("Peckham Park") via ArrowDown.
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    const initialItems = placeItems(host);
    expect(initialItems).toHaveLength(2);
    expect(initialItems[1]?.getAttribute("aria-selected")).toBe("true");

    // New local station matching "Peckham" arrives and shifts remote rows down.
    const peckhamRyeHex = latLngToCell(51.47, -0.069, 9);
    const loadedPlaces = buildLocalPlaces([
      {
        h3Index: peckhamRyeHex,
        scheduledMins: 24,
        p50Mins: 26,
        p90Mins: 31,
        medianRentGbp: 2100,
        medianPriceKGbp: 540,
        nearestStationId: "stn-peckham-rye",
        nearestStationName: "Peckham Rye",
        nearestStationMins: 0,
      },
    ]);
    search.updateContext({ coupleMode: false, localPlaces: loadedPlaces });

    const updatedItems = placeItems(host);
    expect(updatedItems).toHaveLength(3);
    expect(
      [...updatedItems].map(
        (item) => item.querySelector(".search-result__label")?.textContent,
      ),
    ).toEqual(["Peckham Rye", "Peckham", "Peckham Park"]);
    expect(updatedItems[0]?.getAttribute("aria-selected")).toBe("false");
    expect(updatedItems[1]?.getAttribute("aria-selected")).toBe("false");
    expect(updatedItems[2]?.getAttribute("aria-selected")).toBe("true");
    expect(input.getAttribute("aria-activedescendant")).toBe("search-option-2");

    // Pressing Enter selects the highlighted remote result with no extra fetch.
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(onInspectPlace).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "area:102",
        label: "Peckham Park",
        source: "area",
      }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);

    search.dispose();
  });

  it("preserves the keyboard highlight when a newly loaded local station replaces the active remote row via dedup", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse([
        {
          place_id: 201,
          lat: "51.473",
          lon: "-0.069",
          name: "Peckham",
          address: { city: "London" },
        },
        {
          place_id: 202,
          lat: "51.4701",
          lon: "-0.0693",
          name: "Peckham Rye",
          address: { city: "London" },
        },
      ]),
    );

    const onInspectPlace = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace, onSetWorkplace: vi.fn() },
      { nominatimMinIntervalMs: 0, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    input.value = "Peckham";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Highlight the second remote result ("Peckham Rye") via ArrowDown.
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    const initialItems = placeItems(host);
    expect(initialItems).toHaveLength(2);
    expect(initialItems[1]?.getAttribute("aria-selected")).toBe("true");

    // Local stations arrive: "Peckham Alpha" sorts first and "Peckham Rye"
    // deduplicates the highlighted remote row.
    const peckhamAlphaHex = latLngToCell(51.476, -0.064, 9);
    const peckhamRyeHex = latLngToCell(51.4701, -0.0693, 9);
    const loadedPlaces = buildLocalPlaces([
      {
        h3Index: peckhamAlphaHex,
        scheduledMins: 22,
        p50Mins: 24,
        p90Mins: 29,
        medianRentGbp: 2050,
        medianPriceKGbp: 520,
        nearestStationId: "stn-peckham-alpha",
        nearestStationName: "Peckham Alpha",
        nearestStationMins: 0,
      },
      {
        h3Index: peckhamRyeHex,
        scheduledMins: 24,
        p50Mins: 26,
        p90Mins: 31,
        medianRentGbp: 2100,
        medianPriceKGbp: 540,
        nearestStationId: "stn-peckham-rye",
        nearestStationName: "Peckham Rye",
        nearestStationMins: 0,
      },
    ]);
    search.updateContext({ coupleMode: false, localPlaces: loadedPlaces });

    const updatedItems = placeItems(host);
    expect(updatedItems).toHaveLength(3);
    expect(
      [...updatedItems].map(
        (item) => item.querySelector(".search-result__label")?.textContent,
      ),
    ).toEqual(["Peckham Alpha", "Peckham Rye", "Peckham"]);
    expect(updatedItems[0]?.getAttribute("aria-selected")).toBe("false");
    expect(updatedItems[1]?.getAttribute("aria-selected")).toBe("true");
    expect(updatedItems[2]?.getAttribute("aria-selected")).toBe("false");
    expect(input.getAttribute("aria-activedescendant")).toBe("search-option-1");

    // Pressing Enter inspects the local "Peckham Rye" station row.
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(onInspectPlace).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "station:stn-peckham-rye",
        label: "Peckham Rye",
        source: "station",
      }),
    );

    search.dispose();
  });

  it("preserves keyboard focus on matching result buttons across updateContext and falls back to input when the result disappears", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(host, {
      onInspectPlace: vi.fn(),
      onSetWorkplace: vi.fn(),
    });

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    input.value = "Bank";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    const initialWorkplaceBtn = host.querySelector<HTMLButtonElement>(
      ".search-result__action",
    )!;
    initialWorkplaceBtn.focus();
    expect(document.activeElement).toBe(initialWorkplaceBtn);

    // Refresh localPlaces with an additional matching station; focus must stay on Bank's workplace button.
    const banksideHex = latLngToCell(51.507, -0.097, 9);
    const updatedPlaces = buildLocalPlaces([
      {
        h3Index: banksideHex,
        scheduledMins: 14,
        p50Mins: 16,
        p90Mins: 20,
        medianRentGbp: 2900,
        medianPriceKGbp: 820,
        nearestStationId: "stn-bankside",
        nearestStationName: "Bankside",
        nearestStationMins: 0,
      },
    ]);
    search.updateContext({ coupleMode: false, localPlaces: updatedPlaces });

    const bankRow = [...placeItems(host)].find(
      (row) => row.querySelector(".search-result__label")?.textContent === "Bank",
    )!;
    const updatedBankWorkplaceBtn = bankRow.querySelector<HTMLButtonElement>(
      ".search-result__action",
    )!;
    expect(document.activeElement).toBe(updatedBankWorkplaceBtn);
    expect(document.activeElement).not.toBe(document.body);

    // Focus Bank's main inspect button, refresh localPlaces with a new array,
    // and assert focus stays on that main button (not the workplace button).
    const bankMainBtn = bankRow.querySelector<HTMLButtonElement>(
      ".search-result__main",
    )!;
    bankMainBtn.focus();
    expect(document.activeElement).toBe(bankMainBtn);

    search.updateContext({
      coupleMode: false,
      localPlaces: [...updatedPlaces],
    });

    const refreshedBankRow = [...placeItems(host)].find(
      (row) => row.querySelector(".search-result__label")?.textContent === "Bank",
    )!;
    const refreshedBankMainBtn = refreshedBankRow.querySelector<HTMLButtonElement>(
      ".search-result__main",
    )!;
    const refreshedBankWorkplaceBtn =
      refreshedBankRow.querySelector<HTMLButtonElement>(
        ".search-result__action",
      )!;
    expect(refreshedBankMainBtn).toBe(bankMainBtn);
    expect(document.activeElement).toBe(refreshedBankMainBtn);
    expect(document.activeElement).not.toBe(refreshedBankWorkplaceBtn);

    // Focus the station row, then remove it via updateContext; focus must return to the input.
    const banksideRow = [...placeItems(host)].find(
      (row) =>
        row.querySelector(".search-result__label")?.textContent === "Bankside",
    )!;
    const banksideInspectBtn = banksideRow.querySelector<HTMLButtonElement>(
      ".search-result__main",
    )!;
    banksideInspectBtn.focus();
    expect(document.activeElement).toBe(banksideInspectBtn);

    search.updateContext({ coupleMode: false, localPlaces: buildLocalPlaces([]) });
    expect(document.activeElement).toBe(input);

    // When the focused station is the only result and disappears (empty list),
    // focus must also return to the input.
    const angelHex = latLngToCell(51.5322, -0.1058, 9);
    const angelPlaces = buildLocalPlaces([
      {
        h3Index: angelHex,
        scheduledMins: 18,
        p50Mins: 20,
        p90Mins: 24,
        medianRentGbp: 2500,
        medianPriceKGbp: 700,
        nearestStationId: "stn-angel",
        nearestStationName: "Angel",
        nearestStationMins: 0,
      },
    ]);
    search.updateContext({ coupleMode: false, localPlaces: angelPlaces });
    input.value = "Angel";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    const angelRows = placeItems(host);
    expect(angelRows).toHaveLength(1);
    const angelInspectBtn = angelRows[0]!.querySelector<HTMLButtonElement>(
      ".search-result__main",
    )!;
    angelInspectBtn.focus();
    expect(document.activeElement).toBe(angelInspectBtn);

    search.updateContext({ coupleMode: false, localPlaces: buildLocalPlaces([]) });
    expect(placeItems(host)).toHaveLength(0);
    expect(document.activeElement).toBe(input);

    search.dispose();
  });

  it("leaves what is being typed, and the cursor in it, alone when the map's stations load", () => {
    const host = document.body.appendChild(document.createElement("div"));
    const search = createLocationSearch(host, {
      onInspectPlace: vi.fn(),
      onSetWorkplace: vi.fn(),
    });
    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    input.focus();
    input.value = "Bak";
    input.setSelectionRange(2, 2);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(input.selectionStart).toBe(2);

    search.updateContext({ coupleMode: true, localPlaces: buildLocalPlaces([]) });
    search.setFeedback("Still updating commute times.");
    expect(host.querySelector(".search-input")).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("Bak");
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 2]);
    search.dispose();
  });

  it("has closed its list, but kept the pressed button, by the time a choice is used", () => {
    const host = document.body.appendChild(document.createElement("div"));
    const used: unknown[] = [];
    const search = createLocationSearch(host, {
      onInspectPlace: () =>
        used.push([
          host.querySelector<HTMLElement>(".search-results")!.hidden,
          host.querySelector<HTMLInputElement>(".search-input")!.value,
          document.activeElement?.closest(".search-box") !== null,
        ]),
      onSetWorkplace: vi.fn(),
    });
    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    input.value = "Ban";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const bank = host.querySelector<HTMLButtonElement>(".search-result__main")!;
    bank.focus();
    bank.click();
    expect(used).toEqual([[true, "Bank", true]]);
    expect(document.activeElement).toBe(bank);
    search.dispose();
  });

  it("refreshes closed dropdown results on updateContext so refocusing shows newly loaded stations", () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => jsonResponse([]));
    const host = document.createElement("div");
    const outside = document.createElement("div");
    document.body.append(host, outside);
    const search = createLocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { debounceMs: 220, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    const resultsList = host.querySelector<HTMLElement>(".search-results")!;
    input.value = "Angel";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(resultsList.hidden).toBe(false);
    expect(placeItems(host)).toHaveLength(0);

    // Dismiss the dropdown via an outside click while stations are still loading.
    outside.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(resultsList.hidden).toBe(true);

    const angelHex = latLngToCell(51.5322, -0.1058, 9);
    const loadedPlaces = buildLocalPlaces([
      {
        h3Index: angelHex,
        scheduledMins: 18,
        p50Mins: 20,
        p90Mins: 24,
        medianRentGbp: 2500,
        medianPriceKGbp: 700,
        nearestStationId: "stn-angel",
        nearestStationName: "Angel",
        nearestStationMins: 0,
      },
    ]);
    search.updateContext({ coupleMode: false, localPlaces: loadedPlaces });
    expect(resultsList.hidden).toBe(true);

    // Refocusing the input immediately opens the dropdown with the loaded station.
    input.focus();
    expect(resultsList.hidden).toBe(false);
    expect(placeItems(host)).toHaveLength(1);
    expect(host.querySelector(".search-result__label")?.textContent).toBe(
      "Angel",
    );
    expect(fetchMock).not.toHaveBeenCalled();

    search.dispose();
  });

  it("ignores IME composition Enter keydowns and submits Nominatim on subsequent non-composing Enter", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse([
        {
          place_id: 901,
          lat: "51.5033",
          lon: "-0.1195",
          name: "London Eye",
          address: { suburb: "Lambeth", city: "London" },
        },
      ]),
    );

    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { nominatimMinIntervalMs: 0, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    input.value = "\u4f26\u6566\u773c";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    // IME composition commit must not submit a remote search.
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
    );
    expect(fetchMock).not.toHaveBeenCalled();

    // Subsequent non-composing Enter submits Nominatim normally.
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(takenPlace(host)).toBe(
      "London Eye",
    );

    search.dispose();
  });

  it("preserves cached OpenStreetMap place results when a subsequent outcode lookup for O2 returns 404", async () => {
    vi.useFakeTimers();
    let outcodeCalls = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://api.postcodes.io/outcodes/O2") {
        outcodeCalls += 1;
        if (outcodeCalls === 1) {
          return jsonResponse({ status: 503, error: "Unavailable" }, false, 503);
        }
        return jsonResponse({ status: 404, error: "Not found" }, false, 404);
      }
      expect(url).toBe(nominatimUrl("O2"));
      return jsonResponse([
        {
          place_id: 909,
          lat: "51.503",
          lon: "0.0032",
          name: "The O2",
          address: { suburb: "Greenwich", city: "London" },
        },
      ]);
    });

    const onInspectPlace = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace, onSetWorkplace: vi.fn() },
      { debounceMs: 50, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;

    // 1. O2 -> postcodes.io 503 (not cached).
    input.value = "O2";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(50);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".search-remote-action")).not.toBeNull();

    // 2. Click OpenStreetMap action -> takes The O2 and caches place:o2.
    host.querySelector<HTMLButtonElement>(".search-remote-action")!.click();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(takenPlace(host)).toBe(
      "The O2",
    );

    await vi.advanceTimersByTimeAsync(1000);

    // 3. Switch away and retype O2 -> postcodes.io returns 404.
    input.value = "Bank";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    input.value = "O2";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(50);
    await flushMicrotasks();

    // The O2 must remain visible and selectable via Enter (no extra Nominatim fetch).
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(placeItems(host)).toHaveLength(1);
    expect(host.querySelector(".search-result__label")?.textContent).toBe(
      "The O2",
    );
    expect(placeItems(host)[0]?.classList.contains("is-active")).toBe(true);

    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(onInspectPlace).toHaveBeenCalledWith(
      expect.objectContaining({ label: "The O2", source: "area" }),
    );

    search.dispose();
  });

  it("merges both the resolved E14 outcode and Nominatim place results when clicking the OpenStreetMap action row", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://api.postcodes.io/outcodes/E14") {
        return jsonResponse({
          status: 200,
          result: {
            outcode: "E14",
            longitude: -0.0172,
            latitude: 51.5074,
            admin_district: ["Tower Hamlets"],
          },
        });
      }
      expect(url).toBe(nominatimUrl("E14"));
      return jsonResponse([
        {
          place_id: 1414,
          lat: "51.5054",
          lon: "-0.0235",
          name: "E14 Canary Wharf Pier",
          address: { suburb: "Canary Wharf", city: "London" },
        },
      ]);
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { debounceMs: 50, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    input.value = "E14";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(50);
    await flushMicrotasks();

    expect(placeItems(host)).toHaveLength(1);
    expect(host.querySelector(".search-result__label")?.textContent).toBe(
      "E14",
    );
    const osmBtn = host.querySelector<HTMLButtonElement>(
      ".search-remote-action",
    )!;
    expect(osmBtn.textContent).toContain('Search OpenStreetMap for "E14"');

    osmBtn.click();
    await flushMicrotasks();

    const labels = [...placeItems(host)].map(
      (item) => item.querySelector(".search-result__label")?.textContent,
    );
    expect(labels).toEqual(["E14", "E14 Canary Wharf Pier"]);
    expect(host.querySelector(".search-remote-action")).toBeNull();

    search.dispose();
  });

  it("overrides the default Nominatim endpoint via VITE_NOMINATIM_URL", async () => {
    const customUrl = "https://env-nominatim.example.test/search";
    vi.stubEnv("VITE_NOMINATIM_URL", customUrl);

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toBe(
        `${customUrl}?q=Peckham&format=jsonv2&addressdetails=1&limit=6&viewbox=-1.05,52.1,0.8,50.92&bounded=1&countrycodes=gb`,
      );
      return jsonResponse([
        {
          place_id: 777,
          lat: "51.473",
          lon: "-0.069",
          name: "Peckham",
          address: { city: "London" },
        },
      ]);
    });

    const direct = await fetchNominatimPlaces(
      "Peckham",
      fetchMock as typeof fetch,
    );
    expect(direct?.[0]?.label).toBe("Peckham");

    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { nominatimMinIntervalMs: 0, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    input.value = "Peckham";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flushMicrotasks();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(takenPlace(host)).toBe(
      "Peckham",
    );

    search.dispose();
  });

  it("shows unavailable feedback when Nominatim fails and highlights local matches so the next Enter inspects cleanly", async () => {
    const onInspectPlace = vi.fn();
    const rejectFetch = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace, onSetWorkplace: vi.fn() },
      { nominatimMinIntervalMs: 0, fetchImpl: rejectFetch as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    const feedback = host.querySelector<HTMLElement>(".search-feedback")!;

    // Type Ba -> first Enter attempts Nominatim once, shows feedback, and highlights Bank.
    input.value = "Ba";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(feedback.hidden).toBe(true);

    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flushMicrotasks();

    expect(rejectFetch).toHaveBeenCalledTimes(1);
    expect(feedback.hidden).toBe(false);
    expect(feedback.textContent).toBe("OpenStreetMap search is unavailable.");
    expect(placeItems(host)[0]?.classList.contains("is-active")).toBe(true);
    expect(placeItems(host)[0]?.getAttribute("aria-selected")).toBe("true");
    // Action row stays clickable for manual retry, without an Enter badge.
    expect(host.querySelector(".search-remote-action")).not.toBeNull();
    expect(
      host.querySelector(".search-result--remote .search-result__actions"),
    ).toBeNull();

    // Second Enter inspects Bank without sending another failing fetch.
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(rejectFetch).toHaveBeenCalledTimes(1);
    expect(onInspectPlace).toHaveBeenCalledWith(
      expect.objectContaining({ label: "Bank", hubId: "bank_monument" }),
    );
    expect(feedback.hidden).toBe(true);

    search.dispose();

    // With 0 local matches and HTTP 429, feedback explains the failure and clears on input or success.
    let failRateLimit = true;
    const rateLimitFetch = vi.fn(async () => {
      if (failRateLimit) {
        failRateLimit = false;
        return jsonResponse({}, false, 429);
      }
      return jsonResponse([
        {
          place_id: 429,
          lat: "51.469",
          lon: "-0.068",
          name: "Rye Lane",
          address: { suburb: "Peckham", city: "London" },
        },
      ]);
    });

    const host2 = document.createElement("div");
    document.body.appendChild(host2);
    const search2 = createLocationSearch(
      host2,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { nominatimMinIntervalMs: 0, fetchImpl: rateLimitFetch as typeof fetch },
    );

    const input2 = host2.querySelector<HTMLInputElement>(".search-input")!;
    const feedback2 = host2.querySelector<HTMLElement>(".search-feedback")!;

    input2.value = "Rye Lane";
    input2.dispatchEvent(new Event("input", { bubbles: true }));
    input2.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flushMicrotasks();

    expect(rateLimitFetch).toHaveBeenCalledTimes(1);
    expect(feedback2.hidden).toBe(false);
    expect(feedback2.textContent).toBe("OpenStreetMap search is unavailable.");
    expect(host2.querySelector(".search-remote-action")).not.toBeNull();

    // Successful retry clears feedback.
    input2.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flushMicrotasks();
    expect(rateLimitFetch).toHaveBeenCalledTimes(2);
    expect(feedback2.hidden).toBe(true);
    expect(takenPlace(host2)).toBe(
      "Rye Lane",
    );

    search2.dispose();
  });

  it("does not fall through to Nominatim when explicit Enter hits outcode 503 or network error before debounce or in-flight", async () => {
    vi.useFakeTimers();

    // (a) Enter before debounce when postcodes.io returns 503 -> no Nominatim, retry hits postcodes.io.
    {
      let attempt = 0;
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        expect(String(input)).toBe("https://api.postcodes.io/outcodes/E14");
        attempt += 1;
        if (attempt === 1) {
          return jsonResponse(
            { status: 503, error: "Unavailable" },
            false,
            503,
          );
        }
        return jsonResponse({
          status: 200,
          result: {
            outcode: "E14",
            longitude: -0.0172,
            latitude: 51.5074,
            admin_district: ["Tower Hamlets"],
          },
        });
      });

      const host = document.createElement("div");
      document.body.appendChild(host);
      const search = createLocationSearch(
        host,
        { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
        { debounceMs: 220, fetchImpl: fetchMock as typeof fetch },
      );

      const input = host.querySelector<HTMLInputElement>(".search-input")!;
      input.value = "E14";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
      await flushMicrotasks();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(placeItems(host)).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1000);

      // Subsequent retry via Enter still calls postcodes.io and resolves E14.
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
      await flushMicrotasks();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(takenPlace(host)).toBe(
        "E14",
      );

      search.dispose();
    }

    // (b) Enter before debounce when postcodes.io rejects -> no Nominatim, retry hits postcodes.io.
    {
      let attempt = 0;
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        expect(String(input)).toBe("https://api.postcodes.io/outcodes/E14");
        attempt += 1;
        if (attempt === 1) {
          throw new TypeError("Failed to fetch");
        }
        return jsonResponse({
          status: 200,
          result: {
            outcode: "E14",
            longitude: -0.0172,
            latitude: 51.5074,
            admin_district: ["Tower Hamlets"],
          },
        });
      });

      const host = document.createElement("div");
      document.body.appendChild(host);
      const search = createLocationSearch(
        host,
        { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
        { debounceMs: 220, fetchImpl: fetchMock as typeof fetch },
      );

      const input = host.querySelector<HTMLInputElement>(".search-input")!;
      input.value = "E14";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
      await flushMicrotasks();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(placeItems(host)).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1000);

      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
      await flushMicrotasks();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(takenPlace(host)).toBe(
        "E14",
      );

      search.dispose();
    }

    // (c) Enter while outcode fetch is in-flight and returns 503 or rejects -> no Nominatim, retry hits postcodes.io.
    for (const mode of ["503", "reject"] as const) {
      let attempt = 0;
      let resolveFirst!: (res: Response) => void;
      let rejectFirst!: (err: unknown) => void;
      const fetchMock = vi.fn((input: string | URL | Request) => {
        expect(String(input)).toBe("https://api.postcodes.io/outcodes/E14");
        attempt += 1;
        if (attempt === 1) {
          return new Promise<Response>((resolve, reject) => {
            resolveFirst = resolve;
            rejectFirst = reject;
          });
        }
        return Promise.resolve(
          jsonResponse({
            status: 200,
            result: {
              outcode: "E14",
              longitude: -0.0172,
              latitude: 51.5074,
              admin_district: ["Tower Hamlets"],
            },
          }),
        );
      });

      const host = document.createElement("div");
      document.body.appendChild(host);
      const search = createLocationSearch(
        host,
        { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
        { debounceMs: 100, fetchImpl: fetchMock as typeof fetch },
      );

      const input = host.querySelector<HTMLInputElement>(".search-input")!;
      input.value = "E14";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(100);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Queue explicit Enter while postcodes.io lookup is still in flight.
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
      if (mode === "503") {
        resolveFirst(
          jsonResponse({ status: 503, error: "Unavailable" }, false, 503),
        );
      } else {
        rejectFirst(new TypeError("Failed to fetch"));
      }
      await flushMicrotasks();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(placeItems(host)).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1000);

      // Retrying still hits postcodes.io and resolves E14.
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
      await flushMicrotasks();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(takenPlace(host)).toBe(
        "E14",
      );

      search.dispose();
    }
  });

  it("cancels queued rateLimitTimer requests on new input or Escape without fetching", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const q = new URL(String(input)).searchParams.get("q") ?? "Place";
      return jsonResponse([
        {
          place_id: q,
          lat: "51.51",
          lon: "-0.12",
          name: q,
          address: { city: "London" },
        },
      ]);
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    const resultsList = host.querySelector<HTMLElement>(".search-results")!;

    // First submit fires immediately and starts the 1000 ms spacing window.
    input.value = "Peckham";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Queue Shoreditch on rateLimitTimer, then type Camden -> Shoreditch is never fetched.
    input.value = "Shoreditch";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);

    input.value = "Camden";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(1200);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Submit Camden to start a fresh spacing window, then queue Shoreditch and press Escape.
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    input.value = "Shoreditch";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);

    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(resultsList.hidden).toBe(true);

    await vi.advanceTimersByTimeAsync(1200);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(resultsList.hidden).toBe(true);

    search.dispose();
  });

  it("serves cached O2 place results immediately with zero fetches when both empty outcode and place caches are populated", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://api.postcodes.io/outcodes/O2") {
        return jsonResponse({ status: 404, error: "Not found" }, false, 404);
      }
      expect(url).toBe(nominatimUrl("O2"));
      return jsonResponse([
        {
          place_id: 909,
          lat: "51.503",
          lon: "0.0032",
          name: "The O2",
          address: { suburb: "Greenwich", city: "London" },
        },
      ]);
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { debounceMs: 50, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    input.value = "O2";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(50);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(takenPlace(host)).toBe(
      "The O2",
    );

    // Clear and retype O2 -> renders immediately from cache with zero new fetches.
    search.clear();
    input.value = "O2";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(placeItems(host)).toHaveLength(1);
    expect(host.querySelector(".search-result__label")?.textContent).toBe(
      "The O2",
    );
    expect(placeItems(host)[0]?.classList.contains("is-active")).toBe(true);
    expect(host.querySelector(".search-remote-action")).toBeNull();

    await vi.advanceTimersByTimeAsync(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    search.dispose();
  });

  it("preserves focus on .search-remote-action across updateContext and restores focus to input when entering searching state", () => {
    const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { nominatimMinIntervalMs: 0, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    input.value = "Angel";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(placeItems(host)).toHaveLength(0);

    // Focus .search-remote-action with 0 local results and refresh with still 0 local matches.
    const initialActionBtn = host.querySelector<HTMLButtonElement>(
      ".search-remote-action",
    )!;
    initialActionBtn.focus();
    expect(document.activeElement).toBe(initialActionBtn);

    search.updateContext({
      coupleMode: false,
      localPlaces: buildLocalPlaces([]),
    });
    const emptyActionBtn = host.querySelector<HTMLButtonElement>(
      ".search-remote-action",
    )!;
    expect(emptyActionBtn).toBe(initialActionBtn);
    expect(document.activeElement).toBe(emptyActionBtn);

    // Add local station Angel via updateContext -> focus stays on .search-remote-action.
    const angelHex = latLngToCell(51.5322, -0.1058, 9);
    const angelPlaces = buildLocalPlaces([
      {
        h3Index: angelHex,
        scheduledMins: 18,
        p50Mins: 20,
        p90Mins: 24,
        medianRentGbp: 2500,
        medianPriceKGbp: 700,
        nearestStationId: "stn-angel",
        nearestStationName: "Angel",
        nearestStationMins: 0,
      },
    ]);
    search.updateContext({ coupleMode: false, localPlaces: angelPlaces });
    expect(placeItems(host)).toHaveLength(1);
    const withLocalActionBtn = host.querySelector<HTMLButtonElement>(
      ".search-remote-action",
    )!;
    expect(withLocalActionBtn).toBe(emptyActionBtn);
    expect(document.activeElement).toBe(withLocalActionBtn);

    // Clicking .search-remote-action enters searching state -> focus returns to input.
    withLocalActionBtn.click();
    expect(host.querySelector(".search-remote-action")).toBeNull();
    expect(host.querySelector(".search-status")?.textContent).toContain(
      "Searching",
    );
    expect(document.activeElement).toBe(input);

    // Clicking .search-remote-action from 0 local results also returns focus to input.
    search.updateContext({
      coupleMode: false,
      localPlaces: buildLocalPlaces([]),
    });
    input.value = "Shoreditch";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const emptyClickActionBtn = host.querySelector<HTMLButtonElement>(
      ".search-remote-action",
    )!;
    emptyClickActionBtn.focus();
    expect(document.activeElement).toBe(emptyClickActionBtn);
    emptyClickActionBtn.click();
    expect(host.querySelector(".search-remote-action")).toBeNull();
    expect(document.activeElement).toBe(input);

    search.dispose();
  });

  it("takes a lone answer after outcode 503 and resets Enter to Nominatim when updateContext removes the highlighted station", async () => {
    vi.useFakeTimers();

    // (a) O2 -> postcodes.io 503 -> click OSM -> The O2 taken, as the only answer.
    {
      const onInspectPlace = vi.fn();
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "https://api.postcodes.io/outcodes/O2") {
          return jsonResponse({ status: 503, error: "Unavailable" }, false, 503);
        }
        expect(url).toBe(nominatimUrl("O2"));
        return jsonResponse([
          {
            place_id: 909,
            lat: "51.503",
            lon: "0.0032",
            name: "The O2",
            address: { suburb: "Greenwich", city: "London" },
          },
        ]);
      });

      const host = document.createElement("div");
      document.body.appendChild(host);
      const search = createLocationSearch(
        host,
        { onInspectPlace, onSetWorkplace: vi.fn() },
        { debounceMs: 50, fetchImpl: fetchMock as typeof fetch },
      );

      const input = host.querySelector<HTMLInputElement>(".search-input")!;
      input.value = "O2";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(50);
      await flushMicrotasks();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      host.querySelector<HTMLButtonElement>(".search-remote-action")!.click();
      await flushMicrotasks();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(onInspectPlace).toHaveBeenCalledWith(
        expect.objectContaining({ label: "The O2", source: "area" }),
      );

      search.dispose();
      resetNominatimRateLimitForTests();
    }

    // (b) updateContext removing the highlighted station resets activeIndex so Enter triggers Nominatim and restores the Enter badge.
    {
      const onInspectPlace = vi.fn();
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        expect(String(input)).toBe(nominatimUrl("Park Street"));
        return jsonResponse([
          {
            place_id: 515,
            lat: "51.5322",
            lon: "-0.1058",
            name: "Park Street, Islington",
            address: { suburb: "Islington", city: "London" },
          },
        ]);
      });

      const parkHex = latLngToCell(51.5322, -0.1058, 9);
      const eastHex = latLngToCell(51.6122, -0.0488, 9);
      const bothStations = buildLocalPlaces([
        {
          h3Index: parkHex,
          scheduledMins: 18,
          p50Mins: 20,
          p90Mins: 24,
          medianRentGbp: 2500,
          medianPriceKGbp: 700,
          nearestStationId: "stn-park-street",
          nearestStationName: "Park Street",
          nearestStationMins: 0,
        },
        {
          h3Index: eastHex,
          scheduledMins: 28,
          p50Mins: 30,
          p90Mins: 35,
          medianRentGbp: 1800,
          medianPriceKGbp: 450,
          nearestStationId: "stn-park-street-east",
          nearestStationName: "Park Street East",
          nearestStationMins: 0,
        },
      ]);
      const onlyPark = buildLocalPlaces([
        {
          h3Index: parkHex,
          scheduledMins: 18,
          p50Mins: 20,
          p90Mins: 24,
          medianRentGbp: 2500,
          medianPriceKGbp: 700,
          nearestStationId: "stn-park-street",
          nearestStationName: "Park Street",
          nearestStationMins: 0,
        },
      ]);

      const host = document.createElement("div");
      document.body.appendChild(host);
      const search = createLocationSearch(
        host,
        { onInspectPlace, onSetWorkplace: vi.fn() },
        { nominatimMinIntervalMs: 0, fetchImpl: fetchMock as typeof fetch },
      );
      search.updateContext({ coupleMode: false, localPlaces: bothStations });

      const input = host.querySelector<HTMLInputElement>(".search-input")!;
      const enterHint = () =>
        host.querySelector(".search-result--remote .search-result__actions");

      // A street so named is likelier than the station, so Enter searches.
      input.value = "Park Street";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      expect(enterHint()?.textContent).toBe("Enter");

      // Highlight Park Street East (row 1); Enter hint hides.
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
      expect(placeItems(host)[1]?.getAttribute("aria-selected")).toBe("true");
      expect(enterHint()).toBeNull();

      // Remove Park Street East via updateContext -> activeIndex resets to -1 and Enter hint reappears.
      search.updateContext({ coupleMode: false, localPlaces: onlyPark });
      expect(placeItems(host)).toHaveLength(1);
      expect(placeItems(host)[0]?.getAttribute("aria-selected")).toBe("false");
      expect(enterHint()?.textContent).toBe("Enter");

      // Pressing Enter now cleanly submits Nominatim instead of inspecting Park Street.
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
      await flushMicrotasks();
      expect(onInspectPlace).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(placeItems(host)).toHaveLength(2);
      expect(
        placeItems(host)[1]?.querySelector(".search-result__label")
          ?.textContent,
      ).toBe("Park Street, Islington");

      search.dispose();
    }
  });

  it("preserves minus signs and decimal points in remoteCacheKey while matching NFC and NFD forms", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const q = new URL(String(input)).searchParams.get("q");
      if (q === "51.5, -0.1") {
        return jsonResponse([
          {
            place_id: 601,
            lat: "51.5",
            lon: "-0.1",
            name: "South Bank West",
            address: { city: "London" },
          },
        ]);
      }
      if (q === "51.5, 0.1") {
        return jsonResponse([
          {
            place_id: 602,
            lat: "51.5",
            lon: "0.1",
            name: "Thamesmead East",
            address: { city: "London" },
          },
        ]);
      }
      return jsonResponse([
        {
          place_id: 603,
          lat: "51.515",
          lon: "-0.13",
          name: "Caf\u00e9 Soho",
          address: { suburb: "Soho", city: "London" },
        },
      ]);
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { nominatimMinIntervalMs: 0, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;

    input.value = "51.5, -0.1";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(takenPlace(host)).toBe(
      "South Bank West",
    );

    input.value = "51.5, 0.1";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(takenPlace(host)).toBe(
      "Thamesmead East",
    );

    // NFC "Cafe" with precomposed acute accent and NFD combining acute accent share one cache key.
    input.value = "Caf\u00e9";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(takenPlace(host)).toBe(
      "Caf\u00e9 Soho",
    );

    input.value = "Cafe\u0301";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(host.querySelector(".search-result__label")?.textContent).toBe(
      "Caf\u00e9 Soho",
    );

    search.dispose();
  });

  it("serializes three LocationSearch instances queued behind the shared 1000 ms Nominatim rate limit", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const q = new URL(String(input)).searchParams.get("q") ?? "Place";
      return jsonResponse([
        {
          place_id: q,
          lat: "51.51",
          lon: "-0.12",
          name: q,
          address: { city: "London" },
        },
      ]);
    });

    const hostA = document.createElement("div");
    const hostB = document.createElement("div");
    const hostC = document.createElement("div");
    document.body.append(hostA, hostB, hostC);

    const searchA = createLocationSearch(
      hostA,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { fetchImpl: fetchMock as typeof fetch },
    );
    const searchB = createLocationSearch(
      hostB,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { fetchImpl: fetchMock as typeof fetch },
    );
    const searchC = createLocationSearch(
      hostC,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { fetchImpl: fetchMock as typeof fetch },
    );

    const inputA = hostA.querySelector<HTMLInputElement>(".search-input")!;
    const inputB = hostB.querySelector<HTMLInputElement>(".search-input")!;
    const inputC = hostC.querySelector<HTMLInputElement>(".search-input")!;

    // Instance A fires immediately at t = 0.
    inputA.value = "Peckham";
    inputA.dispatchEvent(new Event("input", { bubbles: true }));
    inputA.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Instance B queues at t = 100 and Instance C queues at t = 200; both target t = 1000.
    await vi.advanceTimersByTimeAsync(100);
    inputB.value = "Shoreditch";
    inputB.dispatchEvent(new Event("input", { bubbles: true }));
    inputB.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );

    await vi.advanceTimersByTimeAsync(100);
    inputC.value = "Camden";
    inputC.dispatchEvent(new Event("input", { bubbles: true }));
    inputC.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // At t = 1000, only one queued instance fires; the third re-checks and waits another 1000 ms.
    await vi.advanceTimersByTimeAsync(800);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    searchA.dispose();
    searchB.dispose();
    searchC.dispose();
  });

  it("reopens a dismissed empty-results dropdown on input focus when the OpenStreetMap action is available", () => {
    const fetchMock = vi.fn(async () => jsonResponse([]));
    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace: vi.fn(), onSetWorkplace: vi.fn() },
      { fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;
    const resultsList = host.querySelector<HTMLElement>(".search-results")!;

    input.value = "Brixton";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(placeItems(host)).toHaveLength(0);
    expect(resultsList.hidden).toBe(false);

    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(resultsList.hidden).toBe(true);

    input.focus();
    expect(resultsList.hidden).toBe(false);
    expect(host.querySelector(".search-remote-action")?.textContent).toContain(
      'Search OpenStreetMap for "Brixton"',
    );
    expect(fetchMock).not.toHaveBeenCalled();

    search.dispose();
  });

  it("highlights cached Nominatim results after a retyped outcode 503 so Enter inspects without looping", async () => {
    vi.useFakeTimers();
    const onInspectPlace = vi.fn();
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://api.postcodes.io/outcodes/O2") {
        return jsonResponse({ status: 503, error: "Unavailable" }, false, 503);
      }
      expect(url).toBe(nominatimUrl("O2"));
      return jsonResponse([
        {
          place_id: 909,
          lat: "51.503",
          lon: "0.0032",
          name: "The O2",
          address: { suburb: "Greenwich", city: "London" },
        },
      ]);
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const search = createLocationSearch(
      host,
      { onInspectPlace, onSetWorkplace: vi.fn() },
      { debounceMs: 50, fetchImpl: fetchMock as typeof fetch },
    );

    const input = host.querySelector<HTMLInputElement>(".search-input")!;

    // Type O2 and let the initial outcode lookup fail with 503.
    input.value = "O2";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(50);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Click the OpenStreetMap row so "The O2" is cached under place:o2.
    host.querySelector<HTMLButtonElement>(".search-remote-action")!.click();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(takenPlace(host)).toBe("The O2");
    onInspectPlace.mockClear();

    await vi.advanceTimersByTimeAsync(1000);

    // Edit to "O", then retype "O2" and wait for the uncached outcode 503.
    input.value = "O";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    input.value = "O2";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(50);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Cached "The O2" must be highlighted so Enter inspects it without looping outcode requests.
    expect(placeItems(host)).toHaveLength(1);
    expect(
      placeItems(host)[0]?.querySelector(".search-result__label")?.textContent,
    ).toBe("The O2");
    expect(placeItems(host)[0]?.classList.contains("is-active")).toBe(true);
    expect(placeItems(host)[0]?.getAttribute("aria-selected")).toBe("true");

    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(onInspectPlace).toHaveBeenCalledTimes(1);
    expect(onInspectPlace).toHaveBeenCalledWith(
      expect.objectContaining({ label: "The O2", source: "area" }),
    );

    search.dispose();
  });
});
