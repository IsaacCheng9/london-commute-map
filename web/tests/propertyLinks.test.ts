import { describe, expect, it } from "vitest";
import { MAX_RENT_UNCAPPED_GBP } from "../src/map/hexLayer";
import {
  buildPropertyLinks,
  normalizeOutcode,
} from "../src/ui/propertyLinks";

describe("propertyLinks", () => {
  it("normalises valid UK outcodes and rejects empty or malformed values", () => {
    expect(normalizeOutcode("sw4")).toBe("SW4");
    expect(normalizeOutcode("  ec1a ")).toBe("EC1A");
    expect(normalizeOutcode("N1C")).toBe("N1C");
    expect(normalizeOutcode("E14")).toBe("E14");
    expect(normalizeOutcode("SE10")).toBe("SE10");
    expect(normalizeOutcode("W4")).toBe("W4");

    expect(normalizeOutcode(undefined)).toBeNull();
    expect(normalizeOutcode("")).toBeNull();
    expect(normalizeOutcode("   ")).toBeNull();
    expect(normalizeOutcode("SW4 7AB")).toBeNull();
    expect(normalizeOutcode("123")).toBeNull();
    expect(normalizeOutcode("SW4!")).toBeNull();
  });

  it("returns empty array when outcode is missing or invalid", () => {
    expect(buildPropertyLinks(undefined, "1bed", 2000)).toEqual([]);
    expect(buildPropertyLinks("", "2bed", 2500)).toEqual([]);
    expect(buildPropertyLinks("   ", "all", MAX_RENT_UNCAPPED_GBP)).toEqual([]);
    expect(buildPropertyLinks("SW4 7AB", "1bed", 2000)).toEqual([]);
  });

  it("builds Rightmove, Zoopla, and OpenRent URLs for bedroom bands with capped rent", () => {
    const links1Bed = buildPropertyLinks(" sw11 ", "1bed", 2200);
    expect(links1Bed).toEqual([
      {
        label: "Rightmove",
        href: "https://www.rightmove.co.uk/property-to-rent/search.html?searchLocation=SW11&minBedrooms=1&maxBedrooms=1&maxPrice=2250",
      },
      {
        label: "Zoopla",
        href: "https://www.zoopla.co.uk/to-rent/property/sw11/?beds_min=1&beds_max=1&price_max=2200",
      },
      {
        label: "OpenRent",
        href: "https://www.openrent.co.uk/properties-to-rent/sw11?term=SW11&bedrooms_min=1&bedrooms_max=1&prices_max=2200",
      },
    ]);

    const links2Bed = buildPropertyLinks("E14", "2bed", 2750);
    expect(links2Bed[0]?.href).toBe(
      "https://www.rightmove.co.uk/property-to-rent/search.html?searchLocation=E14&minBedrooms=2&maxBedrooms=2&maxPrice=2750",
    );
    expect(links2Bed[1]?.href).toBe(
      "https://www.zoopla.co.uk/to-rent/property/e14/?beds_min=2&beds_max=2&price_max=2800",
    );
    expect(links2Bed[2]?.href).toBe(
      "https://www.openrent.co.uk/properties-to-rent/e14?term=E14&bedrooms_min=2&bedrooms_max=2&prices_max=2800",
    );

    const links3Bed = buildPropertyLinks("SE10", "3bed", 3400);
    expect(links3Bed[0]?.href).toBe(
      "https://www.rightmove.co.uk/property-to-rent/search.html?searchLocation=SE10&minBedrooms=3&maxBedrooms=3&maxPrice=3500",
    );
    expect(links3Bed[1]?.href).toBe(
      "https://www.zoopla.co.uk/to-rent/property/se10/?beds_min=3&beds_max=3&price_max=3400",
    );
    expect(links3Bed[2]?.href).toBe(
      "https://www.openrent.co.uk/properties-to-rent/se10?term=SE10&bedrooms_min=3&bedrooms_max=3&prices_max=3400",
    );
  });

  it("snaps Rightmove maxPrice up to standard monthly rent dropdown options", () => {
    expect(buildPropertyLinks("SW11", "1bed", 1600)[0]?.href).toBe(
      "https://www.rightmove.co.uk/property-to-rent/search.html?searchLocation=SW11&minBedrooms=1&maxBedrooms=1&maxPrice=1750",
    );
    expect(buildPropertyLinks("SW11", "1bed", 2500)[0]?.href).toBe(
      "https://www.rightmove.co.uk/property-to-rent/search.html?searchLocation=SW11&minBedrooms=1&maxBedrooms=1&maxPrice=2500",
    );
    expect(buildPropertyLinks("SW11", "1bed", 2600)[0]?.href).toBe(
      "https://www.rightmove.co.uk/property-to-rent/search.html?searchLocation=SW11&minBedrooms=1&maxBedrooms=1&maxPrice=2750",
    );
    expect(buildPropertyLinks("SW11", "1bed", 3100)[0]?.href).toBe(
      "https://www.rightmove.co.uk/property-to-rent/search.html?searchLocation=SW11&minBedrooms=1&maxBedrooms=1&maxPrice=3500",
    );
    expect(buildPropertyLinks("SW11", "1bed", 3200)[0]?.href).toBe(
      "https://www.rightmove.co.uk/property-to-rent/search.html?searchLocation=SW11&minBedrooms=1&maxBedrooms=1&maxPrice=3500",
    );
    expect(buildPropertyLinks("SW11", "1bed", 3600)[0]?.href).toBe(
      "https://www.rightmove.co.uk/property-to-rent/search.html?searchLocation=SW11&minBedrooms=1&maxBedrooms=1&maxPrice=4000",
    );
    expect(buildPropertyLinks("SW11", "1bed", 3700)[0]?.href).toBe(
      "https://www.rightmove.co.uk/property-to-rent/search.html?searchLocation=SW11&minBedrooms=1&maxBedrooms=1&maxPrice=4000",
    );
  });

  it("rounds what a total leaves for rent down to a price each site takes", () => {
    const prices = (rentLeftGbp?: number, maxRentGbp = MAX_RENT_UNCAPPED_GBP) =>
      buildPropertyLinks("SW11", "1bed", maxRentGbp, rentLeftGbp).map(
        ({ href }) => href.match(/(?:maxPrice|price_max|prices_max)=(.*)/)?.[1],
      );
    expect(prices(1293.4)).toEqual(["1250", "1200", "1200"]);
    expect(prices(1300)).toEqual(["1300", "1300", "1300"]);
    expect(prices(870)).toEqual(["800", "800", "800"]);
    // With nothing left, or nothing known, leave the price out.
    const none = [undefined, undefined, undefined];
    for (const left of [99, 0, -200, undefined]) {
      expect(prices(left)).toEqual(none);
    }
    // The lower of two limits wins. Rounding up the one on rent must not go
    // over what the total leaves.
    expect(prices(1681.07, 1600)).toEqual(["1500", "1600", "1600"]);
    expect(prices(1700, 1550)).toEqual(["1500", "1600", "1600"]);
    expect(prices(2100, 1600)).toEqual(["1750", "1600", "1600"]);
    expect(prices(1450, 1600)).toEqual(["1400", "1400", "1400"]);
  });

  it("omits bedroom params for 'all' and omits price caps when uncapped", () => {
    const uncappedAll = buildPropertyLinks(
      "N1",
      "all",
      MAX_RENT_UNCAPPED_GBP,
    );
    expect(uncappedAll).toEqual([
      {
        label: "Rightmove",
        href: "https://www.rightmove.co.uk/property-to-rent/search.html?searchLocation=N1",
      },
      {
        label: "Zoopla",
        href: "https://www.zoopla.co.uk/to-rent/property/n1/",
      },
      {
        label: "OpenRent",
        href: "https://www.openrent.co.uk/properties-to-rent/n1?term=N1",
      },
    ]);

    const uncapped2Bed = buildPropertyLinks(
      "W4",
      "2bed",
      MAX_RENT_UNCAPPED_GBP + 500,
    );
    expect(uncapped2Bed[0]?.href).toBe(
      "https://www.rightmove.co.uk/property-to-rent/search.html?searchLocation=W4&minBedrooms=2&maxBedrooms=2",
    );
    expect(uncapped2Bed[1]?.href).toBe(
      "https://www.zoopla.co.uk/to-rent/property/w4/?beds_min=2&beds_max=2",
    );
    expect(uncapped2Bed[2]?.href).toBe(
      "https://www.openrent.co.uk/properties-to-rent/w4?term=W4&bedrooms_min=2&bedrooms_max=2",
    );

    const cappedAll = buildPropertyLinks("SW4", "all", 1900);
    expect(cappedAll[0]?.href).toBe(
      "https://www.rightmove.co.uk/property-to-rent/search.html?searchLocation=SW4&maxPrice=2000",
    );
    expect(cappedAll[1]?.href).toBe(
      "https://www.zoopla.co.uk/to-rent/property/sw4/?price_max=1900",
    );
    expect(cappedAll[2]?.href).toBe(
      "https://www.openrent.co.uk/properties-to-rent/sw4?term=SW4&prices_max=1900",
    );
  });
});
