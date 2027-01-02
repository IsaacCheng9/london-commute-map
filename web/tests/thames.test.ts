import { cellToLatLng } from "h3-js";
import { describe, expect, it } from "vitest";
import {
  THAMES_CROSSINGS,
  haversineMetres,
  isSouthOfThames,
  walkingDistanceMetres,
} from "../src/worker/thames";

describe("River Thames geometry and pedestrian crossings", () => {
  it.each([
    // Isle of Dogs U-bend: MUST classify as north bank.
    ["Canary Wharf", 51.5035, -0.0195, false],
    ["Island Gardens", 51.4879, -0.0103, false],
    ["Mudchute", 51.4902, -0.0149, false],
    ["South Quay", 51.5008, -0.019, false],
    ["Blackwall", 51.5078, -0.0066, false],
    // North bank East and Central bends.
    ["Wapping", 51.5043, -0.0558, false],
    ["Shadwell", 51.5117, -0.056, false],
    ["Limehouse", 51.5123, -0.0396, false],
    ["Silvertown", 51.503, 0.0226, false],
    ["North Woolwich", 51.4995, 0.0628, false],
    ["Pimlico", 51.4893, -0.1334, false],
    ["Chelsea", 51.4875, -0.1687, false],
    ["Fulham", 51.4749, -0.201, false],
    ["Hammersmith", 51.4927, -0.2239, false],
    ["Chiswick", 51.4912, -0.2644, false],
    ["Isleworth", 51.4713, -0.3269, false],
    ["Hampton Court Palace", 51.4036, -0.3378, false],
    ["Eton", 51.4888, -0.609, false],
    // South bank bends including Greenwich Peninsula, Rotherhithe, Barnes, Kew.
    ["Greenwich Peninsula SE10", 51.502846, -0.00315, true],
    ["North Greenwich", 51.500539, 0.004411, true],
    ["Cutty Sark", 51.482, -0.0095, true],
    ["Deptford", 51.4789, -0.0264, true],
    ["Rotherhithe SE16", 51.501591, -0.030824, true],
    ["Surrey Quays", 51.4932, -0.0478, true],
    ["Bermondsey", 51.4979, -0.0637, true],
    ["Waterloo", 51.5031, -0.1132, true],
    ["Battersea", 51.4791, -0.1565, true],
    ["Putney", 51.4613, -0.2165, true],
    ["Barnes", 51.4746, -0.2484, true],
    ["Castelnau (Barnes bend)", 51.485, -0.232, true],
    ["Kew", 51.477, -0.2955, true],
    ["Richmond", 51.4613, -0.3037, true],
    ["Kingston", 51.4123, -0.3007, true],
    ["Woolwich Arsenal", 51.49, 0.0692, true],
    ["Windsor Castle", 51.4839, -0.6044, true],
  ])("classifies %s on the right bank", (_name, lat, lng, expectedSouth) => {
    expect(isSouthOfThames(lat, lng)).toBe(expectedSouth);
  });

  it("excludes ferries, cable car, Dartford Crossing, and road tunnels", () => {
    const names = THAMES_CROSSINGS.map((c) => c.name.toLowerCase());
    expect(names.some((n) => n.includes("ferry"))).toBe(false);
    expect(names.some((n) => n.includes("cable car"))).toBe(false);
    expect(names.some((n) => n.includes("dartford"))).toBe(false);
    expect(names.some((n) => n.includes("blackwall"))).toBe(false);
    expect(names.some((n) => n.includes("rotherhithe"))).toBe(false);
    expect(names).toContain("greenwich foot tunnel");
    expect(names).toContain("woolwich foot tunnel");
    expect(names).toContain("hammersmith bridge");
  });

  it("routes opposite-bank walks through pedestrian crossings", () => {
    const [rotherhitheLat, rotherhitheLng] = cellToLatLng("89194ad22cfffff");
    const [gpLat, gpLng] = cellToLatLng("89194ad2053ffff");
    const [ngLat, ngLng] = cellToLatLng("89194ad201bffff");
    const cwLat = 51.5035;
    const cwLng = -0.0195;

    // Straight-line distances are 0.8-1.7 km, but walking via Greenwich Foot
    // Tunnel is over 4 km.
    expect(haversineMetres(rotherhitheLat, rotherhitheLng, cwLat, cwLng)).toBeLessThan(1_000);
    expect(walkingDistanceMetres(rotherhitheLat, rotherhitheLng, cwLat, cwLng)).toBeGreaterThan(4_000);
    expect(walkingDistanceMetres(gpLat, gpLng, cwLat, cwLng)).toBeGreaterThan(4_000);
    expect(walkingDistanceMetres(ngLat, ngLng, cwLat, cwLng)).toBeGreaterThan(4_000);

    // Rotherhithe <-> Wapping must detour via Tower Bridge (> 4 km), not cross the river.
    expect(walkingDistanceMetres(rotherhitheLat, rotherhitheLng, 51.5043, -0.0558)).toBeGreaterThan(4_000);

    // Waterloo <-> Embankment crosses directly via Golden Jubilee Bridges (~0.8 km).
    const waterlooEmbankment = walkingDistanceMetres(51.5031, -0.1132, 51.5074, -0.1223);
    expect(waterlooEmbankment).toBeGreaterThan(700);
    expect(waterlooEmbankment).toBeLessThan(1_000);

    // Island Gardens <-> Cutty Sark uses Greenwich Foot Tunnel (~0.86 km with overhead).
    const islandCutty = walkingDistanceMetres(51.4879, -0.0103, 51.482, -0.0095);
    expect(islandCutty).toBeGreaterThan(800);
    expect(islandCutty).toBeLessThan(1_000);

    // Same-bank pair matches straight-line haversine exactly.
    expect(walkingDistanceMetres(51.5203, -0.1053, 51.5308, -0.1238)).toBeCloseTo(
      haversineMetres(51.5203, -0.1053, 51.5308, -0.1238),
      6,
    );
  });
});
