import { describe, expect, it } from "vitest";
import { tidyAreaName } from "../src/ui/areaName";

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
