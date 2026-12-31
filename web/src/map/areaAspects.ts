/**
 * Compare areas on what makes them pleasant to live in. Best match, the map's
 * colours and the words that describe an area all read these, so that they
 * never disagree about what counts as quiet or close.
 */
import {
  findSchoolKey,
  type AreaFigures,
  type SchoolKey,
} from "../worker/types";

interface Column {
  /** One figure for each area, where the lowest is best unless it says so. */
  readonly values: ArrayLike<number>;
  /** Say that the highest is best, such as for a count of places. */
  readonly moreIsBetter?: true;
  /** Marks an area without a figure, if any can lack one. */
  readonly unknown?: number;
  /** Marks a walk of over 5 km, which is the worst answer, not a gap. */
  readonly tooFar?: number;
}

interface Aspect {
  /** What people choose, as it reads in a list of things that matter. */
  readonly label: string;
  readonly find: (figures: AreaFigures, school: SchoolKey) => Column | undefined;
}

const walk = (values: Uint8Array | undefined): Column | undefined =>
  values && { values, tooFar: 255 };

/** Every aspect by its name in links. To add one, add its line here. */
export const ASPECTS = {
  quiet: {
    label: "Quiet streets",
    find: ({ noiseDb: values }) => values && { values, unknown: 255 },
  },
  air: {
    label: "Clean air",
    find: ({ no2Ugm3X10: values }) => values && { values, unknown: 0 },
  },
  parks: { label: "A park nearby", find: (figures) => walk(figures.parkWalkMins) },
  schools: {
    label: "A school nearby",
    find: ({ schoolWalkMins }, school) => {
      const key = findSchoolKey(schoolWalkMins, school);
      return key && walk(schoolWalkMins[key]);
    },
  },
  supermarket: {
    label: "A supermarket nearby",
    find: (figures) => walk(figures.supermarketWalkMins),
  },
  gym: { label: "A gym nearby", find: (figures) => walk(figures.gymWalkMins) },
} as const satisfies Readonly<Record<string, Aspect>>;

export type AspectKey = keyof typeof ASPECTS;
export const ASPECT_KEYS = Object.keys(ASPECTS) as AspectKey[];

export interface RankedAspect extends Column {
  /**
   * The share of other areas that each one beats, so higher is better. Areas
   * with the same figure share a rank, as if each beat half of the others, so
   * several best ones rank below 1. NaN marks an unknown figure, which is
   * neither good nor bad.
   */
  readonly ranks: Float32Array;
}

function rank({ values, unknown, moreIsBetter }: Column): Float32Array {
  // Figures are small whole numbers, so counting them is quicker than sorting.
  const counts: number[] = [];
  let known = 0;
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i]!;
    if (value === unknown) continue;
    counts[value] = (counts[value] ?? 0) + 1;
    known += 1;
  }
  const shares: number[] = [];
  let before = 0;
  counts.forEach((count, value) => {
    const lower = before + (count - 1) / 2;
    const share = known > 1 ? lower / (known - 1) : 0.5;
    shares[value] = moreIsBetter ? share : 1 - share;
    before += count;
  });
  return Float32Array.from(values, (value) =>
    value === unknown ? NaN : shares[value]!,
  );
}

const cache = new WeakMap<AreaFigures, Map<string, RankedAspect | null>>();

/**
 * Compare every area on one aspect, in the order of the figures' h3Indexes.
 * Return null if the map's data cannot answer it. The answer is kept, as it
 * never changes for the same figures.
 */
export function rankAspect(
  figures: AreaFigures,
  key: AspectKey,
  school: SchoolKey,
): RankedAspect | null {
  let kept = cache.get(figures);
  if (!kept) cache.set(figures, (kept = new Map()));
  const name = key === "schools" ? `${key} ${school}` : key;
  let ranked = kept.get(name);
  if (ranked === undefined) {
    const column = (ASPECTS[key] as Aspect).find(figures, school);
    ranked = column ? { ...column, ranks: rank(column) } : null;
    kept.set(name, ranked);
  }
  return ranked;
}
