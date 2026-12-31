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
import type { Figure } from "../figure";
import { airReading, notes } from "../figureInfo";
import { formatCrimeRank } from "../crime";
import {
  floodNote,
  floodReading,
  noiseNote,
  noiseReading,
} from "../noiseFlood";
import { PlaceFigure, formatPlaceMins } from "../placeFigure";
import { SchoolOptions, describeSchool } from "../schoolOptions";
import type { Column } from "./columns";
import type { ComparisonPanelViewState } from "./panel";
import type { Row } from "./rows";

/** Look up the names of the places near an area, once they have loaded. */
type GetPlaces = (h3Index: string) => NearestPlaces | undefined;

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

const formatWalk = (mins: number | null | undefined): string =>
  mins === undefined ? "\u2014" : formatPlaceMins(mins);

/** Show walking times that name their places, separated by slashes. */
function Walks({
  walks,
  places,
}: {
  readonly walks: readonly Walk[];
  readonly places: NearestPlaces | undefined;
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
): Row | false {
  const figures = columns.map(({ hexId, exp }): Figure | null => {
    const area = exp?.neighbourhood;
    if (!area || times.every((time) => area[time] === undefined)) return null;
    const walks = <Walks walks={listWalks(area)} places={getPlaces?.(hexId)} />;
    return { value: walks };
  });
  return figures.some(Boolean) && { ...row, figures };
}

function describeBroadbandAndAir(
  area: NeighbourhoodSummary | undefined,
): Figure | null {
  const { gigabitPct, medianDownloadMbps = 0, no2Ugm3 } = area ?? {};
  const hasSpeed = Number.isFinite(medianDownloadMbps) && medianDownloadMbps > 0;
  const gigabit = Number.isFinite(gigabitPct) ? `${gigabitPct}%` : null;
  const speed = hasSpeed
    ? `${medianDownloadMbps.toLocaleString("en-GB")} Mbps`
    : null;
  const air = airReading("no2", no2Ugm3);
  if (gigabit === null && speed === null && air === null) return null;
  const broadband =
    gigabit !== null && speed !== null
      ? `${gigabit} (${speed})`
      : (gigabit ?? speed ?? "\u2014");
  return { value: `${broadband} \u00b7 ${air ?? "\u2014"}` };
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

const hasNoise = (columns: readonly Column[]): boolean =>
  columns.some(({ exp }) => exp?.neighbourhood?.noiseDb !== undefined);

/** Explain most of the group's figures in one note. */
export function getNeighbourhoodNote(columns: readonly Column[]): string {
  const hasSpeed = columns.some(
    ({ exp }) => (exp?.neighbourhood?.medianDownloadMbps ?? 0) > 0,
  );
  return [
    notes.amenities,
    notes.broadband + (hasSpeed ? notes.speed : ""),
    notes.no2,
    ...(hasNoise(columns) ? [noiseNote, floodNote] : []),
  ].join("\n\n");
}

export function listNeighbourhoodRows(
  view: ComparisonPanelViewState,
  columns: readonly Column[],
  onSchoolChange: ((key: SchoolKey) => void) | undefined,
  getPlaces: GetPlaces | undefined,
): readonly (Row | false)[] {
  const { schoolKey = DEFAULT_SCHOOL_KEY } = view;
  const schoolWalks = columns
    .map(({ exp }) => exp?.neighbourhood?.schoolWalks)
    .find(Boolean);
  const schoolLabel =
    describeSchool(schoolWalks, schoolKey)?.label ?? "School";
  const broadbandAndAir = columns.map(({ exp }) =>
    describeBroadbandAndAir(exp?.neighbourhood),
  );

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
        const rate = crime.residentialRatePer1k;
        return {
          value: rate.toFixed(1),
          rank: rate,
          sub: <CrimeRank crime={crime} />,
        };
      }),
    },
    walksRow(
      { metric: "amenities", label: "Park / Shop / Gym" },
      columns,
      ["parkWalkMins", "supermarketWalkMins", "gymWalkMins"],
      ({ parkWalkMins, supermarketWalkMins, gymWalkMins }) => [
        ["park", formatWalk(parkWalkMins), "Park"],
        ["shop", formatWalk(supermarketWalkMins), "Shop"],
        ["gym", formatWalk(gymWalkMins), "Gym"],
      ],
      getPlaces,
    ),
    walksRow(
      {
        metric: "school-health",
        label: `${schoolLabel} / GP / Hospital`,
        note: notes.services,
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
        const school = describeSchool(area.schoolWalks, schoolKey);
        return [
          [school?.key, school?.value ?? "\u2014", `${school?.label}`],
          ["gp", formatWalk(area.gpWalkMins), "GP"],
          ["hospital", formatWalk(area.hospitalWalkMins), "Hospital"],
        ];
      },
      getPlaces,
    ),
    broadbandAndAir.some(Boolean) && {
      metric: "broadband-air",
      label: "Gigabit / Air (NO\u2082)",
      figures: broadbandAndAir,
    },
    hasNoise(columns) && {
      metric: "noise-flood",
      label: "Road & rail noise / Flood risk",
      empty: "Unavailable",
      figures: columns.map(({ exp }) =>
        describeNoiseAndFlood(exp?.neighbourhood),
      ),
    },
  ];
}
