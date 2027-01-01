// @vitest-environment jsdom
import { latLngToCell } from "h3-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ASPECT_KEYS } from "../src/map/areaAspects";
import { createInitialAppState, type AppState } from "../src/state/appState";
import {
  URL_STATE_PARAMS,
  hasUrlState,
  nameSearch,
  parseUrlState,
  serializeUrlState,
  writeUrlState,
} from "../src/state/urlState";
import {
  DEFAULT_COMMUTE_TIMES,
  DEFAULT_RENT_BEDROOM_BAND,
  EVENING_DEPART_OPTIONS,
  MORNING_ARRIVE_OPTIONS,
  OFFICE_HUBS,
  SCHOOL_KEYS,
  formatClockMins,
  formatFullReliabilityLabel,
  formatReliabilityLabel,
  formatRentBedroomMetricLabel,
  formatRentBedroomShortLabel,
  getOfficeHub,
  getRentForBand,
  hubToPinInput,
} from "../src/worker/types";

const SAMPLE_HEX = latLngToCell(51.515, -0.118, 9);

function withPatch(patch: Partial<AppState>): AppState {
  return { ...createInitialAppState(), ...patch };
}

describe("urlState", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState(null, "", "/");
  });

  it("serializes default state to an empty query string and round-trips", () => {
    const initial = createInitialAppState();
    const qs = serializeUrlState(initial);
    expect(qs).toBe("");
    expect(parseUrlState(qs, initial)).toEqual(initial);
  });

  it("round-trips preset hubs, evening mode, rent overlay, filters, and hex", () => {
    const base = createInitialAppState();
    const state = withPatch({
      mode: "scheduled",
      trip: "evening",
      maxCutoffMins: 45,
      maxRentGbp: 2200,
      overlayMode: "rent",
      coupleMode: true,
      pinA: hubToPinInput(getOfficeHub("bank_monument")),
      pinB: hubToPinInput(getOfficeHub("victoria")),
      selectedHexId: SAMPLE_HEX,
    });

    const qs = serializeUrlState(state);
    expect(qs).toBe(
      `?mode=scheduled&trip=evening&cutoff=45&rent=2200&overlay=rent&a=bank_monument&couple=1&b=victoria&hex=${SAMPLE_HEX}`,
    );

    const parsed = parseUrlState(qs, base);
    expect(parsed).toEqual(state);
  });

  it("accepts primary station ID aliases such as bank and oxford_circus", () => {
    const parsed = parseUrlState(
      "?a=bank&couple=true&b=oxford_circus",
      createInitialAppState(),
    );
    expect(parsed.pinA).toEqual(hubToPinInput(getOfficeHub("bank_monument")));
    expect(parsed.pinB).toEqual(hubToPinInput(getOfficeHub("mayfair")));
    expect(parsed.coupleMode).toBe(true);
  });

  it("round-trips custom lat/lng pins with 5-decimal rounding and optional labels", () => {
    const base = createInitialAppState();
    const state = withPatch({
      coupleMode: true,
      pinA: {
        lat: 51.5123456,
        lng: -0.1234567,
        label: "Custom Pin",
      },
      pinB: {
        lat: 51.52,
        lng: -0.08,
        label: "Partner HQ",
      },
    });

    const qs = serializeUrlState(state);
    expect(qs).toBe(
      "?a=51.51235,-0.12346&couple=1&b=51.52,-0.08&bl=Partner%20HQ",
    );

    const parsed = parseUrlState(qs, base);
    expect(parsed.pinA).toEqual({
      lat: 51.51235,
      lng: -0.12346,
      label: "Custom Pin",
    });
    expect(parsed.pinB).toEqual({
      lat: 51.52,
      lng: -0.08,
      label: "Partner HQ",
    });
  });

  it("omits auto-generated dropped pin labels and ignores labels on preset hubs", () => {
    const legacyDropped = withPatch({
      pinA: {
        lat: 51.47,
        lng: -0.454,
        label: "Custom Pin A (51.470, -0.454)",
      },
    });
    expect(serializeUrlState(legacyDropped)).toBe("?a=51.47,-0.454");

    const dropped = withPatch({
      pinA: {
        lat: 51.47,
        lng: -0.454,
        label: "Pinned location (51.470, -0.454)",
      },
    });
    expect(serializeUrlState(dropped)).toBe("?a=51.47,-0.454");

    const parsedPreset = parseUrlState(
      "?a=soho&al=Ignored+Label",
      createInitialAppState(),
    );
    expect(parsedPreset.pinA).toEqual(
      hubToPinInput(getOfficeHub("soho")),
    );
  });

  it("exposes exactly the 7 core office hub presets and rejects retired IDs in getOfficeHub", () => {
    expect(OFFICE_HUBS.map((hub) => hub.id)).toEqual([
      "bank_monument",
      "liverpool_street",
      "soho",
      "mayfair",
      "canary_wharf",
      "kings_cross",
      "victoria",
    ]);

    for (const retired of [
      "farringdon",
      "london_bridge",
      "old_street",
      "paddington",
      "soho_mayfair",
      "stratford",
    ]) {
      expect(() => getOfficeHub(retired)).toThrow(/Unknown office hub/);
    }
  });

  it("resolves legacy hub URL slugs into custom pins without hubId and re-serializes cleanly", () => {
    const base = createInitialAppState();
    const cases = [
      {
        slug: "farringdon",
        expected: { lat: 51.5203, lng: -0.1053, label: "Farringdon" },
        encodedLabel: "Farringdon",
      },
      {
        slug: "london_bridge",
        expected: { lat: 51.5052, lng: -0.0864, label: "London Bridge" },
        encodedLabel: "London%20Bridge",
      },
      {
        slug: "old_street",
        expected: { lat: 51.5263, lng: -0.0873, label: "Old Street" },
        encodedLabel: "Old%20Street",
      },
      {
        slug: "paddington",
        expected: { lat: 51.5154, lng: -0.1759, label: "Paddington" },
        encodedLabel: "Paddington",
      },
      {
        slug: "stratford",
        expected: { lat: 51.5427, lng: -0.0013, label: "Stratford" },
        encodedLabel: "Stratford",
      },
    ] as const;

    for (const { slug, expected, encodedLabel } of cases) {
      const parsedA = parseUrlState(`?a=${slug}&al=Ignored`, base);
      expect(parsedA.pinA).toEqual(expected);
      expect(parsedA.pinA.hubId).toBeUndefined();

      const serializedA = serializeUrlState(parsedA);
      expect(serializedA).toBe(
        `?a=${expected.lat},${expected.lng}&al=${encodedLabel}`,
      );
      expect(parseUrlState(serializedA, base).pinA).toEqual(expected);
    }

    const coupleLegacy = parseUrlState(
      "?a=farringdon&couple=1&b=london_bridge",
      base,
    );
    expect(coupleLegacy.coupleMode).toBe(true);
    expect(coupleLegacy.pinA).toEqual({
      lat: 51.5203,
      lng: -0.1053,
      label: "Farringdon",
    });
    expect(coupleLegacy.pinA.hubId).toBeUndefined();
    expect(coupleLegacy.pinB).toEqual({
      lat: 51.5052,
      lng: -0.0864,
      label: "London Bridge",
    });
    expect(coupleLegacy.pinB.hubId).toBeUndefined();
    expect(serializeUrlState(coupleLegacy)).toBe(
      "?a=51.5203,-0.1053&al=Farringdon&couple=1&b=51.5052,-0.0864&bl=London%20Bridge",
    );

    // Prototype keys must not resolve as legacy hubs.
    expect(parseUrlState("?a=toString&b=constructor", base)).toEqual(base);
  });

  it("opens links to the old Soho / Mayfair preset as Mayfair", () => {
    const base = createInitialAppState();
    const mayfair = hubToPinInput(getOfficeHub("mayfair"));

    for (const query of [
      "?a=soho_mayfair",
      "?a=soho_mayfair&al=Soho%20%2F%20Mayfair",
    ]) {
      const parsed = parseUrlState(query, base);
      expect(parsed.pinA).toEqual(mayfair);
      expect(serializeUrlState(parsed)).toBe("?a=mayfair");
    }
    const couple = parseUrlState("?couple=1&b=soho_mayfair", base);
    expect(couple.pinB).toEqual(mayfair);
    expect(serializeUrlState(couple)).toBe("?couple=1&b=mayfair");

    // Coordinates are a pin the user placed, so keep the spot and its label.
    const coords = "?a=51.5152,-0.1415&al=Soho%20%2F%20Mayfair";
    const pinned = parseUrlState(coords, base);
    expect(pinned.pinA).toEqual({
      lat: 51.5152,
      lng: -0.1415,
      label: "Soho / Mayfair",
    });
    expect(serializeUrlState(pinned)).toBe(coords);
  });

  it("omits Pin B when couple mode is disabled or Pin B matches default", () => {
    const disabledWithCustomB = withPatch({
      coupleMode: false,
      pinB: hubToPinInput(getOfficeHub("victoria")),
    });
    expect(serializeUrlState(disabledWithCustomB)).toBe("");

    const enabledWithDefaultB = withPatch({
      coupleMode: true,
    });
    expect(serializeUrlState(enabledWithDefaultB)).toBe("?couple=1");
    expect(parseUrlState("?couple=1", createInitialAppState())).toEqual(
      enabledWithDefaultB,
    );

    const explicitlyDisabled = parseUrlState(
      "?couple=false",
      withPatch({ coupleMode: true }),
    );
    expect(explicitlyDisabled.coupleMode).toBe(false);
  });

  it("clamps out-of-range numeric values and ignores malformed inputs", () => {
    const base = createInitialAppState();

    const clampedLow = parseUrlState("?cutoff=5&rent=400", base);
    expect(clampedLow.maxCutoffMins).toBe(15);
    expect(clampedLow.maxRentGbp).toBe(1000);

    const clampedHigh = parseUrlState("?cutoff=180&rent=9999", base);
    expect(clampedHigh.maxCutoffMins).toBe(120);
    expect(clampedHigh.maxRentGbp).toBe(4000);

    const malformed = parseUrlState(
      "?mode=turbo&trip=midnight&cutoff=NaN&rent=lots&overlay=shops&couple=maybe&a=atlantis&b=99.9,99.9&hex=zzzzzzzzzzzzzzz&unknown=1",
      base,
    );
    expect(malformed).toEqual(base);

    const badCoordsAndHex = parseUrlState(
      "?a=51.5,NaN&b=48.9,-0.1&hex=000000000000000",
      base,
    );
    expect(badCoordsAndHex).toEqual(base);

    const badEncoding = parseUrlState("?a=%E0%A4%A&cutoff=45.5", base);
    expect(badEncoding).toEqual(base);
  });

  it("updates window.location via replaceState only when query changes and preserves path and hash", () => {
    window.history.replaceState(null, "", "/explore#details");
    const spy = vi.spyOn(window.history, "replaceState");

    // Default state produces an empty query string, matching current location.
    writeUrlState(serializeUrlState(createInitialAppState()));
    expect(spy).not.toHaveBeenCalled();

    const updated = withPatch({
      mode: "p50",
      maxCutoffMins: 40,
    });
    writeUrlState(serializeUrlState(updated));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(
      { isOwn: false },
      "",
      "/explore?mode=p50&cutoff=40#details",
    );
    expect(window.location.pathname).toBe("/explore");
    expect(window.location.search).toBe("?mode=p50&cutoff=40");
    expect(window.location.hash).toBe("#details");

    // Calling again with identical state is a no-op.
    writeUrlState(serializeUrlState(updated));
    expect(spy).toHaveBeenCalledTimes(1);

    // Returning to defaults clears the query string while keeping path and hash.
    writeUrlState(serializeUrlState(createInitialAppState()));
    expect(spy).toHaveBeenCalledTimes(2);
    expect(window.location.pathname).toBe("/explore");
    expect(window.location.search).toBe("");
    expect(window.location.hash).toBe("#details");
  });

  it("percent-encodes apostrophes in custom pin labels so writeUrlState stays idempotent", () => {
    const state = withPatch({
      pinA: {
        lat: 51.5138,
        lng: -0.0984,
        label: "St. Paul's",
      },
    });
    const spy = vi.spyOn(window.history, "replaceState");

    writeUrlState(serializeUrlState(state));
    writeUrlState(serializeUrlState(state));

    expect(spy).toHaveBeenCalledTimes(1);
    expect(window.location.search).toBe("?a=51.5138,-0.0984&al=St.%20Paul%27s");
    expect(parseUrlState(window.location.search, createInitialAppState()).pinA).toEqual(
      state.pinA,
    );
  });

  it("rejects valid H3 cells that are not resolution 9", () => {
    const base = createInitialAppState();
    const res8Hex = latLngToCell(51.515, -0.118, 8);
    const res10Hex = latLngToCell(51.515, -0.118, 10);

    expect(parseUrlState(`?hex=${res8Hex}`, base).selectedHexId).toBeNull();
    expect(parseUrlState(`?hex=${res10Hex}`, base).selectedHexId).toBeNull();
    expect(serializeUrlState(withPatch({ selectedHexId: res8Hex }))).toBe("");
    expect(serializeUrlState(withPatch({ selectedHexId: res10Hex }))).toBe("");
  });

  it("truncates custom pin labels by Unicode code point without splitting surrogate pairs", () => {
    const label = "a".repeat(79) + "\u{1F3E0}";
    const base = createInitialAppState();
    const qs = `?a=51.5138,-0.0984&al=${encodeURIComponent(label)}`;

    const parsed = parseUrlState(qs, base);
    expect(parsed.pinA.label).toBe(label);
    expect(serializeUrlState(parsed)).toBe(qs);

    const overlongQs = `?a=51.5138,-0.0984&al=${encodeURIComponent(`  ${label}extra  `)}&couple=1&b=51.52,-0.08&bl=${encodeURIComponent(`${"b".repeat(80)}\u{1F3E0}`)}`;
    const parsedOverlong = parseUrlState(overlongQs, base);
    expect(parsedOverlong.pinA.label).toBe(label);
    expect(parsedOverlong.pinB.label).toBe("b".repeat(80));
    expect(serializeUrlState(parsedOverlong)).toBe(
      `${qs}&couple=1&b=51.52,-0.08&bl=${"b".repeat(80)}`,
    );

    const whitespaceOnly = parseUrlState("?a=51.5138,-0.0984&al=%20%20%09", base);
    expect(whitespaceOnly.pinA.label).toBe("Custom Pin");

    const overlong = withPatch({
      pinA: {
        lat: 51.5138,
        lng: -0.0984,
        label: `${label}extra`,
      },
    });
    expect(serializeUrlState(overlong)).toBe(qs);
  });

  it("swallows history.replaceState SecurityError without throwing", () => {
    const securityError = new DOMException(
      "Attempt to use history.replaceState() more than 100 times per 30 seconds",
      "SecurityError",
    );
    const spy = vi
      .spyOn(window.history, "replaceState")
      .mockImplementation(() => {
        throw securityError;
      });

    expect(() =>
      writeUrlState(serializeUrlState(withPatch({ mode: "scheduled", maxCutoffMins: 45 }))),
    ).not.toThrow();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("names every workplace for a link, and no other default", () => {
    expect(nameSearch(createInitialAppState())).toBe("?a=kings_cross");
    const search = nameSearch(withPatch({ maxCutoffMins: 45 }));
    expect(search).toBe("?a=kings_cross&cutoff=45");
    expect(nameSearch(parseUrlState(search, createInitialAppState()))).toBe(search);
    const pinA = hubToPinInput(getOfficeHub("bank_monument"));
    expect(nameSearch(withPatch({ pinA }))).toBe("?a=bank_monument");
  });

  it("serializes non-default commute times as compact HHMM and omits defaults", () => {
    const base = createInitialAppState();
    expect(serializeUrlState(base)).toBe("");

    const morningChanged = withPatch({ morningArriveMins: 510 });
    expect(serializeUrlState(morningChanged)).toBe("?am=0830");
    expect(parseUrlState("?am=0830", base)).toEqual(morningChanged);

    const allChanged = withPatch({
      mode: "scheduled",
      trip: "evening",
      morningArriveMins: 450,
      eveningDepartMins: 1080,
    });
    const qs = serializeUrlState(allChanged);
    expect(qs).toBe("?mode=scheduled&trip=evening&am=0730&pm=1800");
    expect(qs).not.toContain("%3A");
    expect(parseUrlState(qs, base)).toEqual(allChanged);
  });

  it("opens old late Saturday links as the default trip", () => {
    const base = createInitialAppState();
    for (const query of [
      "?mode=sat_late",
      "?mode=sat_late&sat=0000",
      "?mode=sat_late&trip=evening&sat=2230",
      "?sat=0030",
    ]) {
      expect(parseUrlState(query, base)).toEqual(base);
    }
    // Everything else in the link still applies.
    const rest = parseUrlState("?mode=sat_late&sat=0000&cutoff=45", base);
    expect(serializeUrlState(rest)).toBe("?cutoff=45");
    expect(hasUrlState("?mode=sat_late")).toBe(true);
  });

  it("parses both HHMM and HH:MM clock strings and rejects invalid or off-step times", () => {
    const base = createInitialAppState();

    const colonParsed = parseUrlState("?am=08:30&pm=19:30", base);
    expect(colonParsed.morningArriveMins).toBe(510);
    expect(colonParsed.eveningDepartMins).toBe(1170);

    const invalidCases = [
      "?am=0700&pm=1600",
      "?am=1015&pm=1945",
      "?am=0835&pm=1740",
      "?am=830&pm=18:5",
      "?am=2500&pm=1860",
    ];
    for (const qs of invalidCases) {
      expect(parseUrlState(qs, base)).toEqual(base);
    }

    // Out-of-set state values are omitted on serialization.
    expect(
      serializeUrlState(
        withPatch({
          morningArriveMins: 515,
          eveningDepartMins: 1200,
        }),
      ),
    ).toBe("");
  });

  it("formats clock minutes and commute labels cleanly across midnight", () => {
    expect(MORNING_ARRIVE_OPTIONS[0]).toBe(450);
    expect(MORNING_ARRIVE_OPTIONS.at(-1)).toBe(600);
    expect(MORNING_ARRIVE_OPTIONS).toHaveLength(11);
    expect(EVENING_DEPART_OPTIONS[0]).toBe(990);
    expect(EVENING_DEPART_OPTIONS.at(-1)).toBe(1170);
    expect(EVENING_DEPART_OPTIONS).toHaveLength(13);

    expect(formatClockMins(450)).toBe("07:30");
    expect(formatClockMins(DEFAULT_COMMUTE_TIMES.morningArriveMins)).toBe(
      "09:00",
    );
    expect(formatClockMins(1440)).toBe("00:00");
    expect(formatClockMins(1470)).toBe("00:30");

    expect(formatReliabilityLabel("p90")).toBe("Bad day");
    expect(formatFullReliabilityLabel("p50")).toBe("Typical day (P50)");
    expect(formatFullReliabilityLabel("scheduled")).toBe("Scheduled");
  });

  it("serializes non-default bedroom bands, parses aliases, and rejects invalid values", () => {
    const base = createInitialAppState();
    expect(base.rentBedrooms).toBe(DEFAULT_RENT_BEDROOM_BAND);
    expect(base.rentBedrooms).toBe("1bed");
    expect(serializeUrlState(base)).toBe("");

    expect(serializeUrlState(withPatch({ rentBedrooms: "2bed" }))).toBe(
      "?beds=2",
    );
    expect(serializeUrlState(withPatch({ rentBedrooms: "3bed" }))).toBe(
      "?beds=3",
    );
    expect(serializeUrlState(withPatch({ rentBedrooms: "all" }))).toBe(
      "?beds=all",
    );

    expect(parseUrlState("?beds=1", withPatch({ rentBedrooms: "3bed" })).rentBedrooms).toBe(
      "1bed",
    );
    expect(parseUrlState("?beds=1bed", withPatch({ rentBedrooms: "all" })).rentBedrooms).toBe(
      "1bed",
    );
    expect(parseUrlState("?beds=2", base).rentBedrooms).toBe("2bed");
    expect(parseUrlState("?beds=2BED", base).rentBedrooms).toBe("2bed");
    expect(parseUrlState("?beds=3", base).rentBedrooms).toBe("3bed");
    expect(parseUrlState("?beds=3bed", base).rentBedrooms).toBe("3bed");
    expect(parseUrlState("?beds=ALL", base).rentBedrooms).toBe("all");

    for (const invalid of ["?beds=0", "?beds=4", "?beds=studio", "?beds="]) {
      expect(parseUrlState(invalid, base)).toEqual(base);
    }

    const combined = withPatch({
      rentBedrooms: "2bed",
      maxRentGbp: 2400,
      overlayMode: "rent",
    });
    const qs = serializeUrlState(combined);
    expect(qs).toBe("?beds=2&rent=2400&overlay=rent");
    expect(parseUrlState(qs, base)).toEqual(combined);
  });

  it("formats bedroom band labels and reads exact band rent without falling back to all", () => {
    expect(formatRentBedroomShortLabel("1bed")).toBe("1-bed");
    expect(formatRentBedroomShortLabel("2bed")).toBe("2-bed");
    expect(formatRentBedroomShortLabel("3bed")).toBe("3-bed");
    expect(formatRentBedroomShortLabel("all")).toBe("All");

    expect(formatRentBedroomMetricLabel("1bed")).toBe("1-Bed");
    expect(formatRentBedroomMetricLabel("2bed")).toBe("2-Bed");
    expect(formatRentBedroomMetricLabel("3bed")).toBe("3-Bed");
    expect(formatRentBedroomMetricLabel("all")).toBe("All-Sizes");

    const v2Cell = {
      medianRentGbp: 2200,
      medianRent1BedGbp: 1720,
      medianRent2BedGbp: 2310,
      medianRent3BedGbp: 2970,
    };
    expect(getRentForBand(v2Cell, "1bed")).toBe(1720);
    expect(getRentForBand(v2Cell, "2bed")).toBe(2310);
    expect(getRentForBand(v2Cell, "3bed")).toBe(2970);
    expect(getRentForBand(v2Cell, "all")).toBe(2200);

    // Legacy v1 cells without bedroom bands return 0 rather than substituting all-sizes rent.
    const v1Cell = { medianRentGbp: 2200 };
    expect(getRentForBand(v1Cell, "1bed")).toBe(0);
    expect(getRentForBand(v1Cell, "2bed")).toBe(0);
    expect(getRentForBand(v1Cell, "3bed")).toBe(0);
    expect(getRentForBand(v1Cell, "all")).toBe(2200);
  });

  it("round-trips station access mode and max access minutes while omitting defaults and clamping bounds", () => {
    const base = createInitialAppState();
    expect(base.accessMode).toBe("walk");
    expect(base.maxAccessMins).toBe(30);
    expect(serializeUrlState(base)).toBe("");

    const cycleState = withPatch({ accessMode: "cycle", maxAccessMins: 15 });
    expect(serializeUrlState(cycleState)).toBe("?access=cycle&walk=15");
    expect(parseUrlState("?access=cycle&walk=15", base)).toEqual(cycleState);

    const bothState = withPatch({ accessMode: "walk,cycle", maxAccessMins: 20 });
    expect(serializeUrlState(bothState)).toBe("?access=walk,cycle&walk=20");
    expect(parseUrlState("?access=walk,cycle&walk=20", base)).toEqual(bothState);

    expect(
      serializeUrlState(withPatch({ accessMode: "walk", maxAccessMins: 10 })),
    ).toBe("?walk=10");
    expect(
      serializeUrlState(withPatch({ accessMode: "cycle", maxAccessMins: 30 })),
    ).toBe("?access=cycle");

    // Explicit ?access=walk overrides a non-walk base state.
    expect(
      parseUrlState("?access=walk&walk=30", cycleState),
    ).toEqual(base);

    // Walks clamp to [5, 45], and cycling to [5, 30].
    expect(parseUrlState("?walk=0", base).maxAccessMins).toBe(5);
    expect(parseUrlState("?walk=-10", base).maxAccessMins).toBe(5);
    expect(parseUrlState("?cutoff=45", base).maxAccessMins).toBe(30);
    expect(parseUrlState("?walk=45", base).maxAccessMins).toBe(45);
    expect(parseUrlState("?walk=99", base).maxAccessMins).toBe(45);
    expect(parseUrlState("?access=cycle&walk=45", base).maxAccessMins).toBe(30);
    expect(parseUrlState("?access=both&walk=45", base).maxAccessMins).toBe(45);

    // Out-of-range values clamp on serialization too.
    expect(serializeUrlState(withPatch({ maxAccessMins: 2 }))).toBe("?walk=5");
    expect(serializeUrlState(withPatch({ maxAccessMins: 45 }))).toBe("?walk=45");
    expect(serializeUrlState(withPatch({ maxAccessMins: 60 }))).toBe("?walk=45");

    // Malformed values are ignored.
    for (const invalid of [
      "?access=train",
      "?access=WALK",
      "?walk=abc",
      "?walk=12.5",
      "?walk=",
    ]) {
      expect(parseUrlState(invalid, base)).toEqual(base);
    }
  });

  it("round-trips buses=0 when includeBuses is false and omits the parameter by default", () => {
    const base = createInitialAppState();
    expect(base.includeBuses).toBe(true);
    expect(serializeUrlState(base)).toBe("");

    const noBuses = withPatch({ includeBuses: false });
    expect(serializeUrlState(noBuses)).toBe("?buses=0");
    expect(parseUrlState("?buses=0", base)).toEqual(noBuses);
    expect(parseUrlState("?buses=false", base)).toEqual(noBuses);

    // Explicit buses=1 overrides a false base state.
    expect(parseUrlState("?buses=1", noBuses)).toEqual(base);
    expect(parseUrlState("?buses=true", noBuses)).toEqual(base);

    // Invalid values fall back to base state.
    expect(parseUrlState("?buses=maybe", base)).toEqual(base);
  });

  it("round-trips overlay=crime in URL state", () => {
    const base = createInitialAppState();
    const crimeState = withPatch({ overlayMode: "crime" });
    expect(serializeUrlState(crimeState)).toBe("?overlay=crime");
    expect(parseUrlState("?overlay=crime", base)).toEqual(crimeState);
  });

  it.each(ASPECT_KEYS)("round-trips overlay=%s in URL state", (key) => {
    const base = createInitialAppState();
    const chosen = { ...base, overlayMode: key };
    expect(serializeUrlState(chosen)).toBe(`?overlay=${key}`);
    expect(parseUrlState(`?overlay=${key}`, base)).toEqual(chosen);
  });

  it("round-trips overlay=fragility and lines=1 in URL state while omitting defaults", () => {
    const base = createInitialAppState();
    expect(base.showTransitLines).toBe(false);
    expect(serializeUrlState(base)).toBe("");

    const fragilityAndLines = withPatch({
      overlayMode: "fragility",
      showTransitLines: true,
    });
    expect(serializeUrlState(fragilityAndLines)).toBe(
      "?overlay=fragility&lines=1",
    );
    expect(parseUrlState("?overlay=fragility&lines=1", base)).toEqual(
      fragilityAndLines,
    );
    expect(parseUrlState("?lines=true", base).showTransitLines).toBe(true);
    expect(
      parseUrlState("?lines=0", fragilityAndLines).showTransitLines,
    ).toBe(false);
    expect(
      parseUrlState("?lines=false", fragilityAndLines).showTransitLines,
    ).toBe(false);
    expect(parseUrlState("?lines=maybe", base)).toEqual(base);
  });

  it("round-trips cmp pinned comparison hexes, deduplicates, caps at 5, and omits when empty", () => {
    const base = createInitialAppState();
    const hex1 = latLngToCell(51.515, -0.118, 9);
    const hex2 = latLngToCell(51.5427, -0.0013, 9);
    const hex3 = latLngToCell(51.4613, -0.1145, 9);
    const hex4 = latLngToCell(51.5308, -0.1238, 9);
    const hex5 = latLngToCell(51.3925, -0.3045, 9);
    const hex6 = latLngToCell(51.5152, -0.3017, 9);
    const five = [hex1, hex2, hex3, hex4, hex5];
    const res8Hex = latLngToCell(51.515, -0.118, 8);

    expect(serializeUrlState(base)).toBe("");

    const twoPinned = withPatch({ comparedHexIds: [hex1, hex2] });
    expect(serializeUrlState(twoPinned)).toBe(`?cmp=${hex1},${hex2}`);
    expect(parseUrlState(`?cmp=${hex1},${hex2}`, base)).toEqual(twoPinned);

    const threeWithSelected = withPatch({
      selectedHexId: hex1,
      comparedHexIds: [hex1, hex2, hex3],
    });
    expect(serializeUrlState(threeWithSelected)).toBe(
      `?hex=${hex1}&cmp=${hex1},${hex2},${hex3}`,
    );
    expect(
      parseUrlState(`?hex=${hex1}&cmp=${hex1},${hex2},${hex3}`, base),
    ).toEqual(threeWithSelected);

    // Deduplicates, filters invalid/wrong-res cells, and keeps the first 5.
    const messyParsed = parseUrlState(
      `?cmp=${hex1},invalid,${res8Hex},${hex2},${hex1},${hex3},${hex4},${hex5},${hex6}`,
      base,
    );
    expect(messyParsed.comparedHexIds).toEqual(five);

    // Serialization also deduplicates, filters invalid cells, and keeps the first 5.
    expect(
      serializeUrlState(
        withPatch({
          comparedHexIds: [hex1, "bad", res8Hex, ...five, hex6],
        }),
      ),
    ).toBe(`?cmp=${five.join(",")}`);

    // All-invalid or empty cmp leaves base state unchanged.
    expect(parseUrlState("?cmp=bad,000000000000000", base)).toEqual(base);
    expect(parseUrlState("?cmp=", base)).toEqual(base);
  });

  it("round-trips maxCrime and sort while omitting defaults, clamping positive ints, and ignoring invalid values", () => {
    const base = createInitialAppState();
    expect(base.maxCrimePer1k).toBeNull();
    expect(base.shortlistSort).toBe("best");
    expect(serializeUrlState(base)).toBe("");

    const rentAndCrime = withPatch({
      maxCrimePer1k: 80,
      shortlistSort: "rent",
    });
    expect(serializeUrlState(rentAndCrime)).toBe("?maxCrime=80&sort=rent");
    expect(parseUrlState("?maxCrime=80&sort=rent", base)).toEqual(rentAndCrime);

    const commuteOnly = withPatch({ shortlistSort: "commute" });
    expect(serializeUrlState(commuteOnly)).toBe("?sort=commute");
    expect(parseUrlState("?sort=commute", base)).toEqual(commuteOnly);

    // Explicit ?sort=best overrides a non-default base state.
    expect(parseUrlState("?sort=best", rentAndCrime).shortlistSort).toBe(
      "best",
    );

    // Positive integers clamp to 10..300 on both parse and serialize.
    expect(parseUrlState("?maxCrime=5", base).maxCrimePer1k).toBe(10);
    expect(parseUrlState("?maxCrime=999", base).maxCrimePer1k).toBe(300);
    expect(serializeUrlState(withPatch({ maxCrimePer1k: 4 }))).toBe(
      "?maxCrime=10",
    );
    expect(serializeUrlState(withPatch({ maxCrimePer1k: 450 }))).toBe(
      "?maxCrime=300",
    );

    // Zero, negative, non-integer, and unknown sort values are ignored.
    for (const invalid of [
      "?maxCrime=0",
      "?maxCrime=-50",
      "?maxCrime=50.5",
      "?maxCrime=low",
      "?maxCrime=",
      "?sort=fastest",
      "?sort=BEST",
      "?sort=",
    ]) {
      expect(parseUrlState(invalid, base)).toEqual(base);
    }
  });

  it("round-trips every school choice, omits the default, and ignores invalid values", () => {
    const base = createInitialAppState();
    expect(base.schoolKey).toBe("good_any");
    expect(parseUrlState("?school=expected_any", base).schoolKey).toBe(
      "expected_any",
    );
    for (const schoolKey of SCHOOL_KEYS) {
      const query = serializeUrlState(withPatch({ schoolKey }));
      expect(query).toBe(
        schoolKey === "good_any" ? "" : `?school=${schoolKey}`,
      );
      expect(parseUrlState(query, base).schoolKey).toBe(schoolKey);
    }
    for (const invalid of ["", "outstanding", "good_nursery", "toString"]) {
      expect(parseUrlState(`?school=${invalid}`, base)).toEqual(base);
    }
    expect(hasUrlState("?school=outstanding_any")).toBe(true);
  });

  it("round-trips office days, omits five, and treats anything else as five", () => {
    const base = createInitialAppState();
    expect(base.officeDays).toBe(5);
    for (const officeDays of [1, 2, 3, 4, 5]) {
      const query = serializeUrlState(withPatch({ officeDays }));
      expect(query).toBe(officeDays === 5 ? "" : `?days=${officeDays}`);
      expect(parseUrlState(query, base).officeDays).toBe(officeDays);
    }
    for (const invalid of ["", "0", "6", "-1", "2.5", "3e0", "three"]) {
      expect(parseUrlState(`?days=${invalid}`, base)).toEqual(base);
    }
    expect(hasUrlState("?days=3")).toBe(true);
  });

  it("round-trips the limit on changes, omits Any, and ignores unknown ones", () => {
    const base = createInitialAppState();
    expect(base.maxChanges).toBeNull();
    for (const maxChanges of [0, 1, 2] as const) {
      const query = serializeUrlState(withPatch({ maxChanges }));
      expect(query).toBe(`?changes=${maxChanges}`);
      expect(parseUrlState(query, base).maxChanges).toBe(maxChanges);
    }
    for (const invalid of ["", "3", "-1", "1.0", "01", "any"]) {
      expect(parseUrlState(`?changes=${invalid}`, base)).toEqual(base);
    }
    expect(hasUrlState("?changes=0")).toBe(true);
  });

  it("round-trips the railcard, omits none, and ignores unknown ones", () => {
    const base = createInitialAppState();
    expect(serializeUrlState(base)).toBe("");
    for (const railcard of ["anytime", "senior", "disabled"] as const) {
      const query = serializeUrlState(withPatch({ railcard }));
      expect(query).toBe(`?railcard=${railcard}`);
      expect(parseUrlState(query, base).railcard).toBe(railcard);
    }
    // Links from 0.85.0 used "standard" for Senior and Gold cards as well.
    for (const invalid of ["", "yes", "toString", "standard"]) {
      expect(parseUrlState(`?railcard=${invalid}`, base)).toEqual(base);
    }
  });

  it("keeps what matters in links, and leaves old links as they were", () => {
    const base = createInitialAppState();
    const chosen = withPatch({ whatMatters: ["quiet", "parks"] });
    expect(serializeUrlState(chosen)).toBe("?matters=quiet,parks");
    expect(parseUrlState("?matters=quiet,parks", base)).toEqual(chosen);
    expect(parseUrlState("?matters=parks,lakes, quiet,parks", base)).toEqual(
      chosen,
    );
    expect(parseUrlState("?matters=", base)).toEqual(base);
    expect(hasUrlState("?matters=quiet")).toBe(true);
    expect(parseUrlState("?w=budget", base).whatMatters).toEqual([]);
  });

  it("round-trips Best match weight presets and custom triples via w= while omitting Balanced", () => {
    const base = createInitialAppState();
    expect(base.shortlistWeights).toEqual({
      commute: 45,
      rent: 35,
      crime: 20,
    });
    expect(serializeUrlState(base)).toBe("");

    // Named presets serialize to concise slugs.
    const budgetState = withPatch({
      shortlistWeights: { commute: 25, rent: 60, crime: 15 },
    });
    expect(serializeUrlState(budgetState)).toBe("?w=budget");
    expect(parseUrlState("?sort=best&w=budget", base)).toEqual(budgetState);
    expect(parseUrlState("?w=25,60,15", base)).toEqual(budgetState);

    const commuteState = withPatch({
      shortlistWeights: { commute: 65, rent: 25, crime: 10 },
    });
    expect(serializeUrlState(commuteState)).toBe("?w=commute");
    expect(parseUrlState("?w=commute", base)).toEqual(commuteState);

    const safetyState = withPatch({
      shortlistWeights: { commute: 35, rent: 25, crime: 40 },
    });
    expect(serializeUrlState(safetyState)).toBe("?w=safety");
    expect(parseUrlState("?w=SAFETY", base)).toEqual(safetyState);

    // Custom weights serialize as comma-separated integer triples.
    const customState = withPatch({
      shortlistWeights: { commute: 60, rent: 30, crime: 10 },
    });
    expect(serializeUrlState(customState)).toBe("?w=60,30,10");
    expect(parseUrlState("?w=60,30,10", base)).toEqual(customState);

    // Explicit balanced overrides a non-default base and serializes cleanly to "".
    expect(parseUrlState("?w=balanced", budgetState).shortlistWeights).toEqual(
      base.shortlistWeights,
    );
    expect(parseUrlState("?w=45,35,20", budgetState).shortlistWeights).toEqual(
      base.shortlistWeights,
    );

    // Out-of-range component values clamp to 0..100 on parse; all-zero omits on serialize and ignores on parse.
    expect(parseUrlState("?w=150,20,0", base).shortlistWeights).toEqual({
      commute: 100,
      rent: 20,
      crime: 0,
    });
    expect(
      serializeUrlState(
        withPatch({ shortlistWeights: { commute: 0, rent: 0, crime: 0 } }),
      ),
    ).toBe("");

    for (const invalid of [
      "?w=",
      "?w=unknown",
      "?w=0,0,0",
      "?w=50,50",
      "?w=50,30,10,10",
      "?w=-10,50,50",
      "?w=50.5,30,20",
      "?w=a,b,c",
    ]) {
      expect(parseUrlState(invalid, base)).toEqual(base);
    }
  });

  it("shares a walking speed other than normal, and ignores unknown ones", () => {
    const base = createInitialAppState();
    const parsed = parseUrlState("?speed=slower", base);
    expect(parsed.walkSpeed).toBe("slower");
    expect(serializeUrlState(parsed)).toBe("?speed=slower");
    for (const speed of ["", "normal", "Slower", "4.2", "fast"]) {
      expect(parseUrlState(`?speed=${speed}`, base)).toEqual(base);
    }
  });

  it("shares the walk to an office only with the preset it was added to", () => {
    const base = createInitialAppState();
    const query = "?aw=6&a=bank_monument&couple=1&bw=12";
    const parsed = parseUrlState(query, base);
    expect(parsed.pinA).toMatchObject({
      hubId: "bank_monument",
      officeWalkMins: 6,
    });
    expect(parsed.pinB).toEqual({ ...base.pinB, officeWalkMins: 12 });
    expect(serializeUrlState(parsed)).toBe(query);

    for (const walk of ["", "0", "31", "-6", "6.5", "06", "6x", "1e1"]) {
      expect(parseUrlState(`?aw=${walk}`, base)).toEqual(base);
    }
    // Neither an address nor a workplace that can't be read takes the walk.
    expect(parseUrlState("?a=51.47,-0.454&aw=6", base).pinA).not.toHaveProperty(
      "officeWalkMins",
    );
    expect(parseUrlState("?a=nowhere&aw=6", base)).toEqual(base);
  });

  it("recognises every parameter it reads and ignores unrelated ones", () => {
    const read = vi.spyOn(URLSearchParams.prototype, "get");
    const repeated = vi.spyOn(URLSearchParams.prototype, "getAll");
    parseUrlState("", createInitialAppState());
    const calls = [...read.mock.calls, ...repeated.mock.calls];
    expect(calls.map(([name]) => name).sort()).toEqual([...URL_STATE_PARAMS].sort());
    for (const name of URL_STATE_PARAMS) {
      expect(hasUrlState(`?${name}=1`)).toBe(true);
    }
    expect(hasUrlState("")).toBe(false);
    expect(hasUrlState("?utm_source=newsletter&fbclid=1")).toBe(false);
  });
});
