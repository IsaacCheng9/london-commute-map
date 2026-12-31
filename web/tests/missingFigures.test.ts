import { describe, expect, it } from "vitest";
import { withoutMissingFigures } from "../src/app/missingFigures";
import { createInitialAppState } from "../src/state/appState";
import {
  DEFAULT_SHORTLIST_WEIGHTS,
  SHORTLIST_WEIGHT_PRESETS,
} from "../src/ui/topAreas/weights";
import type { AreaFigures } from "../src/worker/types";

const defaults = createInitialAppState();
const safety = SHORTLIST_WEIGHT_PRESETS.find(({ id }) => id === "safety")!;
const byCrime = {
  ...defaults,
  overlayMode: "crime" as const,
  maxCrimePer1k: 80,
  shortlistWeights: safety.weights,
};
const byTotal = {
  ...defaults,
  overlayMode: "total" as const,
  shortlistSort: "total" as const,
};
const areaFigures = { councilTaxBandDGbp: [] } as unknown as AreaFigures;

describe("choices that need missing figures", () => {
  it("keeps every choice when the data has its figures", () => {
    const has = { hasCrime: true, areaFigures };
    expect({ ...byCrime, ...withoutMissingFigures(byCrime, has) }).toEqual(
      byCrime,
    );
    expect({ ...byTotal, ...withoutMissingFigures(byTotal, has) }).toEqual(
      byTotal,
    );
  });

  it("drops only the choices whose figures are missing", () => {
    const usual = {
      overlayMode: "commute",
      maxCrimePer1k: null,
      shortlistWeights: DEFAULT_SHORTLIST_WEIGHTS,
    };
    const noCrime = { hasCrime: false, areaFigures };
    expect(withoutMissingFigures(byCrime, noCrime)).toMatchObject(usual);
    expect(withoutMissingFigures(byTotal, noCrime).overlayMode).toBe("total");
    const noTotals = { hasCrime: true, areaFigures: null };
    expect(withoutMissingFigures(byTotal, noTotals)).toMatchObject({
      overlayMode: "commute",
      shortlistSort: "best",
    });
    expect(withoutMissingFigures(byCrime, noTotals).overlayMode).toBe("crime");
  });

  it("drops an aspect only once the data has loaded without it", () => {
    const byPark = { ...defaults, overlayMode: "parks" as const };
    const colour = (figures: AreaFigures | null | undefined) =>
      withoutMissingFigures(byPark, { hasCrime: true, areaFigures: figures })
        .overlayMode;
    expect(colour(undefined)).toBe("parks");
    expect(colour({ ...areaFigures, parkWalkMins: Uint8Array.of(4) })).toBe(
      "parks",
    );
    expect(colour(areaFigures)).toBe("commute");
    expect(colour(null)).toBe("commute");
  });
});
