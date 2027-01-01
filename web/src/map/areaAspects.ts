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
import { SCALES } from "./figureScales";

// Only praise a figure with a blue or green dot, or warn of one with an orange
// or red one, as area details show both.
const { green, no2, noise, walk } = SCALES;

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

/** Words for an area that stands out, if its figure also bears them out. */
export interface Claim {
  /** How the words read in a sentence, and which others they can join. */
  readonly form: "plain" | "near" | "far" | "none" | "compared" | "little";
  readonly words: string | ((figures: AreaFigures, school: SchoolKey) => string);
  /** The last figure for which the words are true by themselves. */
  readonly limit: number;
}

export interface Aspect {
  /** What people choose, as it reads in a list of things that matter. */
  readonly label: string;
  /** What it leaves out, in a few words to put beside the label. */
  readonly caveat?: string;
  readonly find: (figures: AreaFigures, school: SchoolKey) => Column | undefined;
  readonly good: Claim;
  readonly bad: Claim;
  /** How to write a figure beside a result. Walks leave this out. */
  readonly figure?: {
    readonly name: string;
    readonly format: (value: number) => string;
  };
}

/** Marks a place whose nearest one is over 5 km away. */
export const TOO_FAR = 255;

export const getWords = (
  { words }: Claim,
  figures: AreaFigures,
  school: SchoolKey,
): string => (typeof words === "string" ? words : words(figures, school));

/** Turn 'a park' into 'park', for lists such as 'no park or gym'. */
export const dropArticle = (words: string): string => words.replace(/^an? /, "");

const findWalk = (values: Uint8Array | undefined): Column | undefined =>
  values && { values, tooFar: TOO_FAR };

/** Call a walk close where its dot is blue or green, and long from 25 minutes. */
const walkTo = (words: Claim["words"]) => ({
  good: { form: "near", words, limit: walk.starts[1] - 1 } as const,
  bad: { form: "far", words, limit: 25 } as const,
});

const SCHOOL_RATINGS: Readonly<Record<string, string>> = {
  expected: "a school of at least the expected standard",
  good: "a good school",
  outstanding: "an outstanding school",
};

/** Name the kind of school measured, such as 'a good primary school'. */
function describeSchoolKind(
  { schoolWalkMins }: AreaFigures,
  school: SchoolKey,
): string {
  const [rating, type] = findSchoolKey(schoolWalkMins, school)!.split("_");
  const words = SCHOOL_RATINGS[rating!]!;
  return type === "any" ? words : words.replace("school", `${type} school`);
}

/** Every aspect by its name in links. To add one, add its line here. */
export const ASPECTS = {
  quiet: {
    label: "Quiet streets",
    caveat: "aircraft not counted",
    find: ({ noiseDb: values }) => values && { values, unknown: 255 },
    // Match the Low and High that area details show. Don't say quiet, as they
    // leave out aircraft.
    good: { form: "little", words: "road or rail noise", limit: noise.starts[1] - 1 },
    bad: { form: "plain", words: "noisy roads or railways", limit: noise.starts[3] },
    figure: {
      name: "noise",
      format: (db) => (db === 0 ? "under 40 dB" : `${db} dB`),
    },
  },
  air: {
    label: "Clean air",
    find: ({ no2Ugm3X10: values }) => values && { values, unknown: 0 },
    good: { form: "plain", words: "clean air", limit: no2.starts[1] - 1 },
    bad: { form: "compared", words: "more air pollution", limit: no2.starts[2] },
    figure: {
      name: "air quality",
      format: (tenths) => `NO\u2082 ${tenths / 10} \u00b5g/m\u00b3`,
    },
  },
  green: {
    label: "Green space",
    find: ({ greenSpacePct: values }) =>
      values && { values, unknown: 255, moreIsBetter: true },
    good: { form: "plain", words: "lots of green space", limit: green.starts[0] },
    // Say public, as such an area can still be surrounded by farmland.
    bad: { form: "little", words: "public green space", limit: green.starts[3] },
    figure: { name: "green space", format: (pct) => `${pct}% green space` },
  },
  parks: {
    label: "Park",
    find: (figures) => findWalk(figures.parkWalkMins),
    ...walkTo("a park"),
  },
  schools: {
    label: "School",
    find: ({ schoolWalkMins }, school) => {
      const key = findSchoolKey(schoolWalkMins, school);
      return key && findWalk(schoolWalkMins[key]);
    },
    ...walkTo(describeSchoolKind),
  },
  supermarket: {
    label: "Supermarket",
    find: (figures) => findWalk(figures.supermarketWalkMins),
    ...walkTo("a supermarket"),
  },
  gym: {
    label: "Gym",
    find: (figures) => findWalk(figures.gymWalkMins),
    ...walkTo("a gym"),
  },
} as const satisfies Readonly<Record<string, Aspect>>;

export type AspectKey = keyof typeof ASPECTS;
export const ASPECT_KEYS = Object.keys(ASPECTS) as AspectKey[];

/** Tell the aspects from the map's other colours. */
export const isAspect = (name: string): name is AspectKey =>
  Object.hasOwn(ASPECTS, name);

/** Return true once the data has loaded without this aspect. */
export const lacksAspect = (
  figures: AreaFigures | null | undefined,
  key: AspectKey,
  school: SchoolKey,
): boolean =>
  figures !== undefined && !(figures && ASPECTS[key].find(figures, school));

const positions = new WeakMap<AreaFigures, ReadonlyMap<string, number>>();

/** Find an area's place in every column, or undefined if it has none. */
export function findArea(
  figures: AreaFigures,
  h3Index: string,
): number | undefined {
  let kept = positions.get(figures);
  if (!kept) {
    kept = new Map(figures.h3Indexes.map((id, i) => [id, i]));
    positions.set(figures, kept);
  }
  return kept.get(h3Index);
}

/** Look up areas' figures for one aspect, giving -1 where it is not known. */
export function readAspect(
  figures: AreaFigures,
  key: AspectKey,
  school: SchoolKey,
): (h3Index: string) => number {
  const column: Column | undefined = ASPECTS[key].find(figures, school);
  return (h3Index) => {
    const value = column?.values[findArea(figures, h3Index) ?? -1];
    return value === undefined || value === column?.unknown ? -1 : value;
  };
}

export interface RankedAspect extends Column {
  /**
   * The share of other areas that each one beats, so higher is better. Areas
   * with the same figure share a rank, as if each beat half of the others, so
   * several best ones rank below 1. NaN marks an unknown figure, which is
   * neither good nor bad.
   */
  readonly ranks: Float32Array;
}

/**
 * Count the areas with each known figure. Figures are small whole numbers, so
 * this is quicker than sorting them.
 */
export function countFigures({ values, unknown }: Column): {
  readonly counts: readonly number[];
  readonly known: number;
} {
  const counts: number[] = [];
  let known = 0;
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i]!;
    if (value === unknown) continue;
    counts[value] = (counts[value] ?? 0) + 1;
    known += 1;
  }
  return { counts, known };
}

function rank(column: Column): Float32Array {
  const { values, unknown, moreIsBetter } = column;
  const { counts, known } = countFigures(column);
  const shares: number[] = [];
  let before = 0;
  counts.forEach((count, value) => {
    const lower = before + (count - 1) / 2;
    const share = known > 1 ? lower / (known - 1) : 0.5;
    shares[value] = moreIsBetter ? share : 1 - share;
    before += count;
  });
  // Fill these in a loop, as Float32Array.from is several times slower here, and
  // the first area opened waits for every aspect.
  const ranks = new Float32Array(values.length);
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i]!;
    ranks[i] = value === unknown ? NaN : shares[value]!;
  }
  return ranks;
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
