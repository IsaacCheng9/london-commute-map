// @vitest-environment jsdom
import { latLngToCell } from "h3-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInitialAppState, type AppState } from "../src/state/appState";
import {
  parseUrlState,
  serializeUrlState,
  writeUrlState,
} from "../src/state/urlState";
import { getOfficeHub, hubToPinInput } from "../src/worker/types";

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
      pinB: hubToPinInput(getOfficeHub("farringdon")),
      selectedHexId: SAMPLE_HEX,
    });

    const qs = serializeUrlState(state);
    expect(qs).toBe(
      `?mode=scheduled&trip=evening&cutoff=45&rent=2200&overlay=rent&a=bank_monument&couple=1&b=farringdon&hex=${SAMPLE_HEX}`,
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
    expect(parsed.pinB).toEqual(hubToPinInput(getOfficeHub("soho_mayfair")));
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
      "?a=soho_mayfair&al=Ignored+Label",
      createInitialAppState(),
    );
    expect(parsedPreset.pinA).toEqual(
      hubToPinInput(getOfficeHub("soho_mayfair")),
    );
  });

  it("omits Pin B when couple mode is disabled or Pin B matches default", () => {
    const disabledWithCustomB = withPatch({
      coupleMode: false,
      pinB: hubToPinInput(getOfficeHub("farringdon")),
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
    expect(clampedHigh.maxCutoffMins).toBe(90);
    expect(clampedHigh.maxRentGbp).toBe(4000);

    const malformed = parseUrlState(
      "?mode=turbo&trip=midnight&cutoff=NaN&rent=lots&overlay=crime&couple=maybe&a=atlantis&b=99.9,99.9&hex=zzzzzzzzzzzzzzz&unknown=1",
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
    writeUrlState(createInitialAppState());
    expect(spy).not.toHaveBeenCalled();

    const updated = withPatch({
      mode: "p50",
      maxCutoffMins: 40,
    });
    writeUrlState(updated);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(
      null,
      "",
      "/explore?mode=p50&cutoff=40#details",
    );
    expect(window.location.pathname).toBe("/explore");
    expect(window.location.search).toBe("?mode=p50&cutoff=40");
    expect(window.location.hash).toBe("#details");

    // Calling again with identical state is a no-op.
    writeUrlState(updated);
    expect(spy).toHaveBeenCalledTimes(1);

    // Returning to defaults clears the query string while keeping path and hash.
    writeUrlState(createInitialAppState());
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

    writeUrlState(state);
    writeUrlState(state);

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
      writeUrlState(withPatch({ mode: "scheduled", maxCutoffMins: 45 })),
    ).not.toThrow();
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
