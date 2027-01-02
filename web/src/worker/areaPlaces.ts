/** Find the place that each area is in, from the list in areaPlaces.json. */
import { cellToLatLng, gridRingUnsafe, latLngToCell } from "h3-js";

/** A little-known place counts as further away than it is. */
export type PlaceRow = readonly [
  name: string,
  lat: number,
  lng: number,
  extraMetres: number,
];

/**
 * Places that OpenStreetMap leaves out, each named after the station it is at.
 * To add one, add its station here.
 */
export const MISSING_PLACES = [
  "Euston",
  "Neasden",
  "Kensal Green",
  "Kensal Rise",
  "West Brompton",
  "South Ruislip",
  "Ruislip Manor",
  "Northolt Park",
  "North Harrow",
  "West Harrow",
  "Wembley Park",
  "Pitsea",
  "North Acton",
  "West Acton",
  "East Acton",
  "Drayton Park",
  "Battersea Park",
  "Fulwell",
  "Stonebridge Park",
  "Upper Holloway",
];

/** Each area's place, by its position in the names. */
export interface AreaPlaces {
  readonly names: readonly string[];
  /** One for each area, in the order of `AreaFigures.h3Indexes`. */
  readonly places: Uint16Array;
}

/** What the rule needs to know about an area. */
export interface PlacedArea {
  readonly h3Index: string;
  readonly borough: string | undefined;
  /** The nearest rail station, and the walk to it at the normal speed. */
  readonly station: { readonly name: string; readonly mins: number } | undefined;
  /** Precomputed centre latitude, if the caller already has it. */
  readonly lat?: number;
  /** Precomputed centre longitude, if the caller already has it. */
  readonly lng?: number;
}

/** A station further than this says little about where an area is. */
const STATION_MINS = 15;
const METRES_PER_DEGREE = 111_195;
const METRES_PER_DEGREE_EAST =
  METRES_PER_DEGREE * Math.cos((51.5 * Math.PI) / 180);
const SQUARE_METRES = 2000;
/** A place in another borough is often across the Thames or a motorway. */
const OTHER_BOROUGH_METRES = 600;
/** Favour the place that a close station is named after. */
const STATION_METRES = 1200;
const MAX_STATION_METRES = 3000;
/** A station named after a place plus one of these is still in that place. */
const SAME_PLACE =
  /^(?:Broadway|Central|Chase|Common|East|Green|High|Junction|North|Parkway|Road|South|Street|Town|West)$/;

const toSquare = (x: number, y: number): number =>
  Math.floor(x / SQUARE_METRES) * 10_000 + Math.floor(y / SQUARE_METRES);

/** Return the position of each area's place in the list. */
export function findAreaPlaces(
  rows: readonly PlaceRow[],
  areas: readonly PlacedArea[],
): Uint16Array {
  const boroughs = new Map(areas.map((area) => [area.h3Index, area.borough]));
  const places = rows.map(([, lat, lng, extraMetres], index) => {
    const cell = latLngToCell(lat, lng, 9);
    let borough = boroughs.get(cell);
    // The label can be on land without homes, such as a common.
    for (let ring = 1; !borough && ring <= 3; ring++) {
      const near = gridRingUnsafe(cell, ring);
      borough = boroughs.get(near.find((id) => boroughs.get(id)) ?? "");
    }
    return {
      index,
      extraMetres,
      x: lng * METRES_PER_DEGREE_EAST,
      y: lat * METRES_PER_DEGREE,
      borough,
    };
  });
  type Place = (typeof places)[number];
  const byName = new Map<string, Place[]>();
  // List every place that could be the nearest to somewhere in each square.
  const squares = new Map<number, Place[]>();
  const add = <K>(lists: Map<K, Place[]>, key: K, place: Place) => {
    const list = lists.get(key);
    if (list) list.push(place);
    else lists.set(key, [place]);
  };
  for (const place of places) {
    add(byName, rows[place.index]![0], place);
    for (let i = -2; i <= 2; i++) {
      for (let j = -2; j <= 2; j++) {
        const x = place.x + i * SQUARE_METRES;
        add(squares, toSquare(x, place.y + j * SQUARE_METRES), place);
      }
    }
  }
  /** List the places that a station's name starts with, longest first. */
  const findNamesakes = (station: string) => {
    const words = station.replace(/ \(.*/, "").split(" ");
    return words.flatMap((_, dropped) => {
      const end = words.length - dropped;
      const found = byName.get(words.slice(0, end).join(" "));
      const isSame = words.slice(end).every((word) => SAME_PLACE.test(word));
      return found ? [{ found, isSame }] : [];
    });
  };
  const namesakes = new Map<string, ReturnType<typeof findNamesakes>>();

  return Uint16Array.from(areas, ({ h3Index, borough, station, lat, lng }) => {
    if (lat === undefined || lng === undefined) {
      [lat, lng] = cellToLatLng(h3Index);
    }
    const x = lng * METRES_PER_DEGREE_EAST;
    const y = lat * METRES_PER_DEGREE;
    const metresTo = (place: Place) =>
      Math.sqrt((place.x - x) ** 2 + (place.y - y) ** 2);
    let atStation: Place | undefined;
    if (station && station.mins <= STATION_MINS) {
      const { name } = station;
      if (!namesakes.has(name)) namesakes.set(name, findNamesakes(name));
      for (const { found, isSame } of namesakes.get(name)!) {
        let limit = MAX_STATION_METRES;
        for (const place of found) {
          if (metresTo(place) >= limit) continue;
          limit = metresTo(place);
          atStation = place;
        }
        if (!atStation) continue;
        if (!isSame) atStation = undefined;
        break;
      }
    }
    let nearest = 0;
    let least = Infinity;
    for (const place of squares.get(toSquare(x, y)) ?? []) {
      let metres = metresTo(place) + place.extraMetres;
      if (place === atStation) {
        metres -= STATION_METRES * (1 - station!.mins / (STATION_MINS + 1));
      } else if (place.borough !== borough) metres += OTHER_BOROUGH_METRES;
      if (metres >= least) continue;
      least = metres;
      nearest = place.index;
    }
    return nearest;
  });
}
