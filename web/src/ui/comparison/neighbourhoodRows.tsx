/** List the rows for what each column's surroundings are like. */
import { Fragment } from "react";
import {
  DEFAULT_SCHOOL_KEY,
  type CrimeSummary,
  type NearestPlaces,
  type NeighbourhoodSummary,
  type PlaceKey,
  type SchoolKey,
} from "../../worker/types";
import type { PeopleNearby } from "../../app/people";
import type { Figure } from "../figure";
import { airReading, notes } from "../figureInfo";
import { formatCrimeRank } from "../crime";
import {
  formatMedianSpeed,
  getAmenitiesNote,
  getBroadbandNote,
  listBroadband,
  listShops,
  roundCount,
} from "../nearby";
import {
  floodNote,
  floodReading,
  noiseNote,
  noiseReading,
} from "../noiseFlood";
import { PEOPLE_ROWS, joinShares } from "../peopleNearby";
import { PlaceFigure, formatQuickest } from "../placeFigure";
import { SchoolOptions, describeSchool } from "../schoolOptions";
import type { Column } from "./columns";
import type { ComparisonPanelViewState } from "./panel";
import type { Row } from "./rows";

/** Look up the names of the places near an area, once they have loaded. */
type GetPlaces = (h3Index: string) => NearestPlaces | undefined;
/** Look up who lives near an area, once that has loaded. */
type GetPeople = (h3Index: string) => PeopleNearby | undefined;

function CrimeRank({
  crime: { percentileRank, highFootfall },
}: {
  readonly crime: CrimeSummary;
}) {
  const hasRank = percentileRank >= 1 && percentileRank <= 100;
  if (!hasRank && !highFootfall) return null;
  return (
    <span className="comparison-cell__sub comparison-crime-meta">
      {hasRank && <span>{formatCrimeRank(percentileRank)}</span>}
      {highFootfall && (
        <span className="comparison-footfall-tag">Busy area</span>
      )}
    </span>
  );
}

/** A walking time, its name aloud, and which place's name goes with it. */
type Walk = readonly [
  key: PlaceKey | undefined,
  text: string,
  spokenName: string,
];

const formatTime = (
  mins: number | null | undefined,
  drives: boolean,
): string => (mins === undefined ? "\u2014" : formatQuickest(mins, drives));

/** Show walking times that name their places, separated by slashes. */
function Walks({
  walks,
  places,
  drives,
}: {
  readonly walks: readonly Walk[];
  readonly places: NearestPlaces | undefined;
  readonly drives: boolean;
}) {
  return (
    <span className="comparison-cell__value">
      {walks.map(([id, text, spokenName], index) => (
        // The order never changes, even when another kind of school is shown.
        <Fragment key={index}>
          {index > 0 && " / "}
          <PlaceFigure
            id={id}
            text={text}
            spokenName={`${spokenName} ${text}`}
            places={places}
            drives={drives}
          />
        </Fragment>
      ))}
    </span>
  );
}

/**
 * Show walks for each area that has any of these times, and leave out the row
 * if none do.
 */
function walksRow(
  row: Omit<Row, "figures">,
  columns: readonly Column[],
  times: readonly (keyof NeighbourhoodSummary)[],
  listWalks: (area: NeighbourhoodSummary) => readonly Walk[],
  getPlaces: GetPlaces | undefined,
  drives: boolean,
): Row | false {
  const figures = columns.map(({ hexId, exp }): Figure | null => {
    const area = exp?.neighbourhood;
    if (!area || times.every((time) => area[time] === undefined)) return null;
    const walks = (
      <Walks
        walks={listWalks(area)}
        places={getPlaces?.(hexId)}
        drives={drives}
      />
    );
    return { value: walks };
  });
  return figures.some(Boolean) && { ...row, figures };
}

const listShopWalks = (
  area: NeighbourhoodSummary,
  drives: boolean,
): readonly Walk[] =>
  listShops(area).map(([key, label, mins]) => [
    key,
    formatTime(mins, drives),
    label,
  ]);

/** Read a figure from each area, and leave out the row if none has one. */
function figuresRow(
  row: Omit<Row, "figures">,
  columns: readonly Column[],
  read: (area: NeighbourhoodSummary) => Figure | null,
): Row | false {
  const figures = columns.map(({ exp }) =>
    exp?.neighbourhood ? read(exp.neighbourhood) : null,
  );
  return figures.some(Boolean) && { ...row, figures };
}

/** Write every share in the same order, as only the row's label names them. */
function describeBroadband(
  area: NeighbourhoodSummary,
  speeds: readonly string[],
): Figure | null {
  const shares = new Map(
    listBroadband(area).map(([speed, pct]) => [speed, pct]),
  );
  const median = formatMedianSpeed(area);
  if (shares.size === 0 && !median) return null;
  return {
    value: speeds.map((speed) => shares.get(speed) ?? "\u2014").join(" / "),
    sub: median ?? "",
  };
}

function describeNoiseAndFlood(
  area: NeighbourhoodSummary | undefined,
): Figure | null {
  const noise = noiseReading(area?.noiseDb);
  const flood = floodReading(area?.floodPct);
  if (!noise && !flood) return null;
  return {
    value: `${noise?.band ?? "\u2014"} / ${flood?.band ?? "\u2014"}`,
    sub: [noise?.text, flood?.text].filter(Boolean).join(" \u00b7 "),
  };
}

/** Tell whether the data has a figure, even one that is unknown here. */
const hasFigure = (
  columns: readonly Column[],
  key: keyof NeighbourhoodSummary,
): boolean =>
  columns.some(({ exp }) => exp?.neighbourhood?.[key] !== undefined);

/** Give no figure a rank, so that none is ever marked as best. */
const listPeopleRows = (
  columns: readonly Column[],
  getPeople: GetPeople | undefined,
): readonly Row[] =>
  PEOPLE_ROWS.map(([metric, label, keys]) => ({
    metric,
    label,
    figures: columns.map(({ hexId }) => {
      const value = joinShares(getPeople?.(hexId), keys);
      return value ? { value } : null;
    }),
  })).filter(({ figures }) => figures.some(Boolean));

/** Explain most of the group's figures in one note. */
export function getNeighbourhoodNote(
  columns: readonly Column[],
  drives: boolean,
  getPeople?: GetPeople,
): string {
  const areas = columns.flatMap(({ exp }) => exp?.neighbourhood ?? []);
  // Explain a figure if any of the areas has it.
  const all: NeighbourhoodSummary = Object.assign({}, ...areas);
  return [
    getAmenitiesNote(all, drives),
    ...(hasFigure(columns, "greenSpacePct") ? [notes.green] : []),
    ...(areas.some(({ goingOut }) => goingOut) ? [notes.goingOut] : []),
    getBroadbandNote(all),
    notes.no2,
    ...(hasFigure(columns, "noiseDb") ? [noiseNote, floodNote] : []),
    ...(listPeopleRows(columns, getPeople).length > 0 ? [notes.people] : []),
  ].join("\n\n");
}

export function listNeighbourhoodRows(
  view: ComparisonPanelViewState,
  columns: readonly Column[],
  onSchoolChange: ((key: SchoolKey) => void) | undefined,
  getPlaces: GetPlaces | undefined,
  getPeople?: GetPeople,
): readonly (Row | false)[] {
  const { schoolKey = DEFAULT_SCHOOL_KEY, drives = false } = view;
  const schoolWalks = columns
    .map(({ exp }) => exp?.neighbourhood?.schoolWalks)
    .find(Boolean);
  const schoolLabel =
    describeSchool(schoolWalks, schoolKey)?.label ?? "School";
  const hasStores = hasFigure(columns, "convenienceWalkMins");
  const speeds = hasFigure(columns, "broadband100Pct")
    ? ["Gigabit", "100 Mbps", "30 Mbps"]
    : ["Gigabit"];

  return [
    columns.some(({ exp }) => exp?.crime) && {
      metric: "crime",
      label: "Crime per 1,000 residents",
      note: notes.crime,
      isKey: true,
      empty: "No data",
      figures: columns.map(({ exp }) => {
        const crime = exp?.crime;
        if (!crime) return null;
        const rate = crime.residentialRatePer1k.toFixed(1);
        return {
          value: rate,
          // Judge what is shown, in whole tenths, as 64.4 - 54.4 isn't quite 10.
          rank: Math.round(Number(rate) * 10),
          sub: <CrimeRank crime={crime} />,
        };
      }),
    },
    walksRow(
      {
        metric: "amenities",
        label: hasStores ? "Park / Gym" : "Park / Shop / Gym",
      },
      columns,
      hasStores
        ? ["parkWalkMins", "gymWalkMins"]
        : ["parkWalkMins", "supermarketWalkMins", "gymWalkMins"],
      (area) => [
        ["park", formatTime(area.parkWalkMins, drives), "Park"],
        ...(hasStores ? [] : listShopWalks(area, drives)),
        ["gym", formatTime(area.gymWalkMins, drives), "Gym"],
      ],
      getPlaces,
      drives,
    ),
    figuresRow(
      { metric: "green", label: "Green space", hint: "of nearby land" },
      columns,
      ({ greenSpacePct: pct }) =>
        // The lowest rank is best, but more green space is better.
        pct === null || pct === undefined ? null : { value: `${pct}%`, rank: -pct },
    ),
    // Four times in one cell would be hard to tell apart.
    walksRow(
      { metric: "shops", label: "Supermarket / Convenience store" },
      columns,
      ["convenienceWalkMins"],
      (area) => listShopWalks(area, drives),
      getPlaces,
      drives,
    ),
    figuresRow(
      {
        metric: "going-out",
        label: "Pubs / Restaurants / Caf\u00e9s",
        hint: "within 15 min",
      },
      columns,
      ({ goingOut }) =>
        goingOut
          ? {
              value: [goingOut.pubs, goingOut.restaurants, goingOut.cafes]
                .map(roundCount)
                .join(" / "),
            }
          : null,
    ),
    walksRow(
      {
        metric: "school-health",
        label: `${schoolLabel} / GP / Hospital`,
        note: drives ? notes.services + notes.driving : notes.services,
        labelContent: (
          <>
            <span>{schoolLabel}</span>
            {schoolWalks && onSchoolChange && (
              <SchoolOptions
                walks={schoolWalks}
                schoolKey={schoolKey}
                onChange={onSchoolChange}
              />
            )}
            {" / GP / Hospital"}
          </>
        ),
      },
      columns,
      ["schoolWalks", "gpWalkMins", "hospitalWalkMins"],
      (area) => {
        const school = describeSchool(area.schoolWalks, schoolKey, drives);
        return [
          [school?.key, school?.value ?? "\u2014", `${school?.label}`],
          ["gp", formatTime(area.gpWalkMins, drives), "GP"],
          ["hospital", formatTime(area.hospitalWalkMins, drives), "Hospital"],
        ];
      },
      getPlaces,
      drives,
    ),
    figuresRow(
      { metric: "broadband", label: speeds.join(" / ") },
      columns,
      (area) => describeBroadband(area, speeds),
    ),
    figuresRow(
      { metric: "air", label: "Air (NO\u2082)" },
      columns,
      ({ no2Ugm3 }) => {
        const value = airReading("no2", no2Ugm3);
        return value ? { value } : null;
      },
    ),
    hasFigure(columns, "noiseDb") && {
      metric: "noise-flood",
      label: "Road & rail noise / Flood risk",
      empty: "Unavailable",
      figures: columns.map(({ exp }) =>
        describeNoiseAndFlood(exp?.neighbourhood),
      ),
    },
    ...listPeopleRows(columns, getPeople),
  ];
}
