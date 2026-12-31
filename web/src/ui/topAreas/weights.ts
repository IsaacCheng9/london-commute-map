/** Say how much commute, rent and crime count towards the best match. */
export type ShortlistWeightPresetId =
  | "balanced"
  | "budget"
  | "commute"
  | "safety";

export interface ShortlistWeights {
  readonly commute: number;
  readonly rent: number;
  readonly crime: number;
}

export interface ShortlistWeightPreset {
  readonly id: ShortlistWeightPresetId;
  readonly label: string;
  readonly weights: ShortlistWeights;
}

export const DEFAULT_SHORTLIST_WEIGHTS: ShortlistWeights = {
  commute: 45,
  rent: 35,
  crime: 20,
};

export const SHORTLIST_WEIGHT_PRESETS: readonly ShortlistWeightPreset[] = [
  {
    id: "balanced",
    label: "Balanced",
    weights: DEFAULT_SHORTLIST_WEIGHTS,
  },
  {
    id: "budget",
    label: "Budget",
    weights: { commute: 25, rent: 60, crime: 15 },
  },
  {
    id: "commute",
    label: "Commute",
    weights: { commute: 65, rent: 25, crime: 10 },
  },
  {
    id: "safety",
    label: "Low crime",
    weights: { commute: 35, rent: 25, crime: 40 },
  },
];

const WEIGHT_COMMUTE_NO_CRIME = 0.55;
const WEIGHT_RENT_NO_CRIME = 0.45;

function clampWeight(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(100, Math.max(0, Math.round(value)));
}

/** Clamp Best match slider weights to integer 0..100 values. */
export function sanitizeShortlistWeights(
  weights: ShortlistWeights | undefined,
): ShortlistWeights {
  if (!weights) {
    return DEFAULT_SHORTLIST_WEIGHTS;
  }
  return {
    commute: clampWeight(weights.commute),
    rent: clampWeight(weights.rent),
    crime: clampWeight(weights.crime),
  };
}

/** Return true when two Best match weight triples have identical values. */
export function areShortlistWeightsEqual(
  a: ShortlistWeights,
  b: ShortlistWeights,
): boolean {
  return a.commute === b.commute && a.rent === b.rent && a.crime === b.crime;
}

/** Return true when weights match the default Balanced preset. */
export function isDefaultShortlistWeights(
  weights: ShortlistWeights | undefined,
): boolean {
  return areShortlistWeightsEqual(
    sanitizeShortlistWeights(weights),
    DEFAULT_SHORTLIST_WEIGHTS,
  );
}

/** Return the matching preset ID for weights, or null for custom sliders. */
export function getShortlistWeightPresetId(
  weights: ShortlistWeights | undefined,
): ShortlistWeightPresetId | null {
  const sanitized = sanitizeShortlistWeights(weights);
  for (const preset of SHORTLIST_WEIGHT_PRESETS) {
    if (areShortlistWeightsEqual(sanitized, preset.weights)) {
      return preset.id;
    }
  }
  return null;
}

/**
 * Resolve normalized Best match weights summing to 1. Preserves the exact
 * 55/45 split for Balanced when crime data is absent and falls back cleanly
 * to Balanced if all active sliders are set to 0.
 */
export function resolveEffectiveShortlistWeights(
  weights: ShortlistWeights | undefined,
  hasCrimeValues: boolean,
): ShortlistWeights {
  const sum = (w: ShortlistWeights): number =>
    w.commute + w.rent + (hasCrimeValues ? w.crime : 0);
  const sanitized = sanitizeShortlistWeights(weights);
  const active = sum(sanitized) > 0 ? sanitized : DEFAULT_SHORTLIST_WEIGHTS;
  // Keep the original split because 45:35 alone would normalize to 56/44.
  if (!hasCrimeValues && isDefaultShortlistWeights(active)) {
    return {
      commute: WEIGHT_COMMUTE_NO_CRIME,
      rent: WEIGHT_RENT_NO_CRIME,
      crime: 0,
    };
  }
  const total = sum(active);
  return {
    commute: active.commute / total,
    rent: active.rent / total,
    crime: hasCrimeValues ? active.crime / total : 0,
  };
}
