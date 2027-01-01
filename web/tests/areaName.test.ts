import { afterEach, describe, expect, it } from "vitest";
import {
  labelArea,
  NAME_LOADING,
  nameArea,
  setPlaceFinder,
  tidyAreaName,
} from "../src/ui/areaName";
import type { HexCommuteCell } from "../src/worker/types";

describe("the names of areas around bus stops", () => {
  it.each([
    ["Goodge Street Station (Bus)", "Goodge Street"],
    ["East Croydon Rail Station (Bus)", "East Croydon"],
    ["Nine Elms Underground Station (Bus)", "Nine Elms"],
    ["West Silvertown DLR Station (Bus)", "West Silvertown"],
    ["Battersea Power Station Underground Station (Bus)", "Battersea Power Station"],
    ["Watford Junction Railway Station (Bus)", "Watford Junction"],
    ["Matthias Road (Bus)", "Matthias Road"],
    // These are not named after a railway station.
    ["Vauxhall Bus Station (Bus)", "Vauxhall Bus Station"],
    ["Hornsey Fire Station (Bus)", "Hornsey Fire Station"],
    ["Railway Station (Bus)", "Railway Station"],
    ["Bank Station / Cornhill (Bus)", "Bank Station / Cornhill"],
    ["Station Road (Bus)", "Station Road"],
    // Stations that share a name are in the same place.
    ["Canary Wharf (Elizabeth line)", "Canary Wharf"],
    ["Hammersmith (H&C and Circle Lines)", "Hammersmith"],
    ["Hammersmith (District and Piccadilly)", "Hammersmith"],
    ["Stratford DLR", "Stratford"],
    ["Bethnal Green Rail", "Bethnal Green"],
    // What else is near doesn't fit in a row.
    ["Cutty Sark for Maritime Greenwich", "Cutty Sark"],
    ["Custom House for ExCeL", "Custom House"],
    ["Kensington (Olympia)", "Kensington (Olympia)"],
    // A station's own name stays as it is otherwise.
    ["Battersea Power Station", "Battersea Power Station"],
    ["Goodge Street", "Goodge Street"],
  ])("shortens %s to %s", (name, short) => {
    expect(tidyAreaName(name)).toBe(short);
  });
});

describe("the names of areas", () => {
  afterEach(() => setPlaceFinder(null));

  it("puts the place first, and the station only if its name differs", () => {
    setPlaceFinder((h3Index) => (h3Index === "a" ? "Croydon" : undefined));
    expect(labelArea("a", "East Croydon")).toEqual({ name: "Croydon", near: "East Croydon" });
    expect(labelArea("a", "Croydon")).toEqual({ name: "Croydon" });
    expect(labelArea("a", "Park Lane (Bus)").near).toBe("Park Lane stop");
    expect(labelArea("a", "Croydon Bus Station (Bus)").near).toBe("Croydon Bus Station");
    // An area without a place still has its station.
    expect(labelArea("b", "Purley")).toEqual({ name: "Purley" });
  });

  it("keeps an area's name when its route starts elsewhere", () => {
    setPlaceFinder(() => "Croydon");
    const cell = { h3Index: "a", bestStationName: "West Croydon" } as HexCommuteCell;
    expect(nameArea(cell)).toBe("Croydon");
    expect(nameArea({ ...cell, bestStationName: undefined })).toBe("Croydon");
  });

  it("shows no name until it is final", () => {
    setPlaceFinder("loading");
    expect(labelArea("a", "East Croydon")).toEqual({ name: NAME_LOADING });
  });
});
