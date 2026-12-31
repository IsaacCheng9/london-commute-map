/**
 * Read who lives near each area, from the 2021 Census. The file ships with the
 * site, because its figures stay the same until the next census.
 */
import peopleUrl from "./people.json?url";

/** Follow the figures in etl's people.py, in percent except for the age. */
export type PeopleKey =
  | "under15"
  | "twenties"
  | "thirtiesForties"
  | "over65"
  | "medianAge"
  | "children"
  | "privateRent";

export interface PeopleFigure {
  readonly value: number;
  /** At least this percentage of the map's areas with a figure have a lower one. */
  readonly moreThanPct: number;
}

/**
 * Figures for one area, without any that rest on too few people. Describe them
 * as nearby, because a quiet area borrows people from its neighbours.
 */
export type PeopleNearby = Readonly<Partial<Record<PeopleKey, PeopleFigure>>>;
export type PeopleLookup = (h3Index: string) => PeopleNearby;

interface PeopleFile {
  /** Gap from the area before, counting only the digits that differ. */
  readonly areas: readonly number[];
  readonly figures: Readonly<
    Record<
      PeopleKey,
      {
        /** What each tenth of the map's areas with a figure reaches. */
        readonly tenths: readonly number[];
        readonly values: readonly (number | null)[];
      }
    >
  >;
}

/** Download the figures, or throw so that it can be tried again. */
export async function loadPeople(): Promise<PeopleLookup> {
  const response = await fetch(peopleUrl);
  if (!response.ok) throw new Error(`people.json failed: ${response.status}`);
  const { areas, figures } = (await response.json()) as PeopleFile;
  const rows = new Map<number, number>();
  let area = 0;
  areas.forEach((gap, row) => rows.set((area += gap), row));

  return (h3Index) => {
    const row = rows.get(parseInt(h3Index.slice(2, 11), 16));
    if (row === undefined) return {};
    return Object.fromEntries(
      Object.entries(figures).flatMap(([key, { tenths, values }]) => {
        const value = values[row];
        if (value == null) return [];
        const lower = tenths.filter((tenth) => tenth < value).length;
        return [[key, { value, moreThanPct: 10 * lower }]];
      }),
    );
  };
}
