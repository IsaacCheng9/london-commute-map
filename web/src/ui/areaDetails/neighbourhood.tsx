/** The Neighbourhood group: what is near an area, around its crime figures. */
import { Fragment, type ReactNode } from "react";
import type { AreaDetailsView } from "../../app/areaDetails";
import { SCALES, findStep } from "../../map/figureScales";
import type {
  ComparedFigure,
  NearestPlaces,
  NeighbourhoodSummary,
  PlaceKey,
  SchoolKey,
  SchoolWalks,
} from "../../worker/types";
import { AIR_UNIT, airReading, notes, rateAir } from "../figureInfo";
import {
  formatMedianSpeed,
  getAmenitiesNote,
  getBroadbandNote,
  listBroadband,
  listShops,
  roundCount,
  type NearbyWalk,
} from "../nearby";
import {
  floodNote,
  floodReading,
  noiseNote,
  noiseReading,
} from "../noiseFlood";
import {
  PlaceFigure,
  formatPlaceMins,
  formatQuickest,
} from "../placeFigure";
import { SchoolOptions, describeSchool } from "../schoolOptions";
import { ComparedDot } from "./comparedDot";
import { getCrimeSection } from "./crime";
import { ExplainedRow } from "./explainedRow";
import { loadingSection, type Section } from "./fold";
import type { AreaActions } from "./panel";
import { getPeopleSection } from "./people";

const SEPARATOR = " \u00b7 ";

/** One figure in a row. */
interface Part {
  readonly text: string;
  readonly compared?: ComparedFigure | undefined;
  /** Where a walking time leads, so that it can name the place. */
  readonly place?: PlaceKey;
  /** The nearest schools of each kind, for the school's own figure. */
  readonly schoolWalks?: SchoolWalks;
}

/** To add a row to the list, add one of these. */
interface AreaRow {
  readonly key: string;
  readonly label: string;
  /** Explain the row. */
  readonly note: string;
  /** Words that go for every figure. */
  readonly lead?: string | null;
  /** Leave out figures that are missing. */
  readonly parts: readonly (Part | false | null | undefined)[];
}

const join = (...parts: readonly (string | false | null)[]): string =>
  parts.filter(Boolean).join(SEPARATOR);

/** Write the time to a place, comparing walks only, as the map's times are. */
function timePlace(
  { compared }: NeighbourhoodSummary,
  place: PlaceKey,
  label: string,
  mins: number | null,
  drives: boolean,
): Part {
  const time = formatQuickest(mins, drives);
  const isWalk = time === formatPlaceMins(mins);
  return {
    place,
    text: `${label} ${time}`,
    compared: isWalk ? compared?.[place] : undefined,
  };
}

function getAmenities(area: NeighbourhoodSummary, drives: boolean): AreaRow {
  const walks: readonly NearbyWalk[] = [
    ["park", "Park", area.parkWalkMins],
    ...listShops(area),
    ["gym", "Gym", area.gymWalkMins],
  ];
  return {
    key: "amenities",
    label: "Amenities",
    note: getAmenitiesNote(area, drives),
    parts: walks.map(
      ([place, label, mins]) =>
        mins !== undefined && timePlace(area, place, label, mins, drives),
    ),
  };
}

function getGreenSpace({
  greenSpacePct: pct,
  compared,
}: NeighbourhoodSummary): AreaRow {
  return {
    key: "green",
    label: "Green Space",
    note: notes.green,
    parts: [
      {
        text: pct === null ? "Unavailable" : `${pct}% of nearby land`,
        compared: compared?.green,
      },
    ],
  };
}

function getGoingOut({ goingOut }: NeighbourhoodSummary): AreaRow {
  const count = (places: number, name: string) =>
    `${roundCount(places)} ${name}${places === 1 ? "" : "s"}`;
  const { pubs = 0, restaurants = 0, cafes = 0 } = goingOut ?? {};
  const counts = join(
    count(pubs, "pub"),
    count(restaurants, "restaurant"),
    count(cafes, "caf\u00e9"),
  );
  const isEmpty = pubs + restaurants + cafes === 0;
  return {
    key: "going-out",
    label: "15-Minute Walk",
    note: notes.goingOut,
    // Don't compare these, as more isn't better for everyone.
    parts: [
      goingOut && {
        text: isEmpty ? "No pubs, restaurants or caf\u00e9s" : counts,
      },
    ],
  };
}

function getServices(
  area: NeighbourhoodSummary,
  schoolKey: SchoolKey,
  drives: boolean,
): AreaRow {
  const { schoolWalks, gpWalkMins, hospitalWalkMins } = area;
  const school = describeSchool(schoolWalks, schoolKey);
  const health = [
    ["gp", "GP", gpWalkMins],
    ["hospital", "Hospital", hospitalWalkMins],
  ] as const;
  const healthWalks = health.flatMap(([place, label, mins]) =>
    mins === undefined ? [] : [timePlace(area, place, label, mins, drives)],
  );
  const [label, note] = !school
    ? ["Health", notes.health]
    : healthWalks.length > 0
      ? ["Schools & Health", notes.services]
      : ["Schools", notes.school];
  return {
    key: "schools-health",
    label,
    note: drives ? note + notes.driving : note,
    parts: [
      school && {
        ...timePlace(
          area,
          school.key,
          school.label,
          schoolWalks![school.key]!,
          drives,
        ),
        schoolWalks,
      },
      ...healthWalks,
    ],
  };
}

function getBroadband(area: NeighbourhoodSummary): AreaRow {
  const median = formatMedianSpeed(area);
  return {
    key: "broadband",
    label: "Broadband",
    note: getBroadbandNote(area),
    parts: [
      ...listBroadband(area).map(([speed, pct, key]) => ({
        text: `${speed} ${pct}`,
        compared: area.compared?.[key],
      })),
      median !== null && { text: median },
    ],
  };
}

function getAir({
  no2Ugm3,
  pm25Ugm3,
  compared,
}: NeighbourhoodSummary): AreaRow {
  const no2 = rateAir("no2", no2Ugm3);
  const pm25 = rateAir("pm25", pm25Ugm3);
  // Say a rating that they share only once.
  const shared = no2 && no2.rating === pm25?.rating ? no2.rating : null;
  return {
    key: "air",
    label: "Air Quality",
    note: notes.air,
    lead: shared && `${shared}: `,
    parts: [
      no2 && {
        text: `NO\u2082 ${shared ? no2.amount : airReading("no2", no2Ugm3)}`,
        compared: compared?.no2,
      },
      pm25 && {
        text: `PM2.5 ${shared ? `${pm25.amount} ${AIR_UNIT}` : airReading("pm25", pm25Ugm3)}`,
        compared: compared?.pm25,
      },
    ],
  };
}

function getNoise({ noiseDb, compared }: NeighbourhoodSummary): AreaRow {
  const noise = noiseReading(noiseDb);
  return {
    key: "noise",
    label: "Road & Rail Noise",
    note: noiseNote,
    parts: noise
      ? [
          { text: `${noise.band} (${noise.text})`, compared: compared?.noise },
          { text: "excludes aircraft" },
        ]
      : [{ text: "Unavailable" }],
  };
}

function getFlood({ floodPct, compared }: NeighbourhoodSummary): AreaRow {
  const flood = floodReading(floodPct);
  return {
    key: "flood",
    label: "Flood Risk",
    note: floodNote,
    parts: [
      {
        text: flood ? `${flood.band} (${flood.text})` : "Unavailable",
        compared: compared?.flood,
      },
    ],
  };
}

/** List the everyday rows shown directly inside Neighbourhood. */
function listPrimaryRows(
  area: NeighbourhoodSummary,
  schoolKey: SchoolKey,
  drives: boolean,
): AreaRow[] {
  return [
    getAmenities(area, drives),
    // Older data files leave some out. Say so when only this area is unknown.
    ...(area.greenSpacePct === undefined ? [] : [getGreenSpace(area)]),
    getGoingOut(area),
    getServices(area, schoolKey, drives),
  ].filter((row) => listParts(row).length > 0);
}

/** List the technical and environmental rows grouped in a sub-fold. */
function listSecondaryRows(area: NeighbourhoodSummary): AreaRow[] {
  return [
    getBroadband(area),
    getAir(area),
    ...(area.noiseDb === undefined ? [] : [getNoise(area)]),
    ...(area.floodPct === undefined ? [] : [getFlood(area)]),
  ].filter((row) => listParts(row).length > 0);
}

const AIR_SUMMARY: Readonly<Record<string, readonly [rank: number, text: string]>> = {
  "Meets WHO guideline": [0, "Air meets WHO"],
  "Above WHO guideline": [1, "Air above WHO"],
  "Above 2040 target": [2, "Air above 2040 target"],
  "Above UK limit": [3, "Air above UK limit"],
};

/** Pick the worst available air rating for the closed sub-fold summary. */
function summariseAir({ no2Ugm3, pm25Ugm3 }: NeighbourhoodSummary): {
  readonly text: string;
  readonly notable: boolean;
} | null {
  const ratings = [rateAir("no2", no2Ugm3), rateAir("pm25", pm25Ugm3)]
    .map((reading) => reading && AIR_SUMMARY[reading.rating])
    .filter((entry): entry is readonly [number, string] => Boolean(entry));
  if (ratings.length === 0) return null;
  const [rank, text] = ratings.reduce((worst, next) =>
    next[0] > worst[0] ? next : worst,
  );
  // Highlight air ahead of noise/flood when it meets WHO or breaches UK limits.
  return { text, notable: rank === 0 || rank === 3 };
}

/** Summarise broadband, air, noise and flood in up to three scannable highlights. */
function summariseEnvironment(area: NeighbourhoodSummary): string {
  const [fastest] = listBroadband(area);
  const broadband = fastest
    ? `${fastest[0]} ${fastest[1]}`
    : formatMedianSpeed(area);
  const air = summariseAir(area);
  const noise = noiseReading(area.noiseDb);
  const flood = floodReading(area.floodPct);
  const highlights = [
    broadband,
    air?.notable ? air.text : null,
    noise && `${noise.band} noise`,
    flood && `${flood.band} flood risk`,
    air && !air.notable ? air.text : null,
  ].filter((part): part is string => Boolean(part));
  return highlights.length > 0 ? join(...highlights.slice(0, 3)) : "Unavailable";
}

const listParts = ({ parts }: AreaRow): Part[] =>
  parts.flatMap((part) => part || []);

const readRow = (row: AreaRow): string =>
  (row.lead ?? "") + join(...listParts(row).map(({ text }) => text));

function Figures({
  row,
  places,
  drives,
  schoolKey,
  onSchoolChange,
}: {
  readonly row: AreaRow;
  readonly places: NearestPlaces | undefined;
  readonly drives: boolean;
  readonly schoolKey: SchoolKey;
  readonly onSchoolChange: AreaActions["onSchoolChange"];
}) {
  return listParts(row).map(({ text, compared, place, schoolWalks }, index) => {
    const figure = (
      <span className="compared-figure">
        {compared && <ComparedDot {...compared} />}
        {place ? (
          <PlaceFigure id={place} text={text} places={places} drives={drives} />
        ) : (
          text
        )}
      </span>
    );
    return (
      // Another kind of school takes the place of the last one, so keep the
      // same elements for it.
      <Fragment key={schoolWalks ? "school" : (place ?? index)}>
        {/* A dot already sets a figure apart from the one before. */}
        {index === 0 ? row.lead : compared ? " " : SEPARATOR}
        {schoolWalks ? (
          <>
            <span className="school-figure">{figure}</span>
            <SchoolOptions
              walks={schoolWalks}
              schoolKey={schoolKey}
              onChange={onSchoolChange}
            />
          </>
        ) : (
          figure
        )}
      </Fragment>
    );
  });
}

function RowList({
  rows,
  className,
  places,
  drives,
  schoolKey,
  onSchoolChange,
}: {
  readonly rows: readonly AreaRow[];
  readonly className: string;
  readonly places: NearestPlaces | undefined;
  readonly drives: boolean;
  readonly schoolKey: SchoolKey;
  readonly onSchoolChange: AreaActions["onSchoolChange"];
}) {
  return (
    <section className={className}>
      <dl className="neighbourhood-list">
        {rows.map((row) => (
          <div
            key={row.key}
            className="neighbourhood-row"
            data-neighbourhood-row={row.key}
          >
            <ExplainedRow label={row.label} note={row.note}>
              <Figures
                row={row}
                places={places}
                drives={drives}
                schoolKey={schoolKey}
                onSchoolChange={onSchoolChange}
              />
            </ExplainedRow>
          </div>
        ))}
      </dl>
    </section>
  );
}

interface SummaryItem {
  readonly key: string;
  readonly text: string;
  readonly compared?: ComparedFigure | undefined;
  readonly level?: ComparedFigure["level"] | undefined;
}

/** Build the collapsed Neighbourhood summary with inline ComparedDots when available. */
function buildNeighbourhoodSummaryContent(
  items: readonly SummaryItem[],
): ReactNode | undefined {
  const hasDot = items.some(
    (item) => item.compared !== undefined || item.level !== undefined,
  );
  if (!hasDot || items.length === 0) return undefined;
  return (
    <span className="mv-nbhd-summary">
      {items.map(({ key, text, compared, level }) => (
        <span key={key} className="mv-nbhd-item">
          {compared ? (
            <ComparedDot {...compared} />
          ) : level !== undefined ? (
            <ComparedDot level={level} />
          ) : null}
          <span className="mv-nbhd-item__text">{text}</span>
        </span>
      ))}
    </span>
  );
}

export function getNeighbourhoodSection(
  view: AreaDetailsView,
  { onSchoolChange }: AreaActions,
): Section | null {
  const { details, schoolKey, engineSource, places, drives } = view;
  const key = "neighbourhood";
  const title = "Neighbourhood";
  const envKey = "environment";
  const envTitle = "Environment & broadband";
  const crime = getCrimeSection(view);
  const people = getPeopleSection(view);
  if (details.loading) {
    const sections = [loadingSection(envKey, envTitle), crime, people];
    return loadingSection(key, title, { sections });
  }
  const crimeLine =
    crime && `Crime ${crime.line![0]!.toLowerCase()}${crime.line!.slice(1)}`;
  const crimeLevel: ComparedFigure["level"] | undefined =
    details.crime && !details.crime.highFootfall
      ? findStep(SCALES.crime, details.crime.residentialRatePer1k)
      : undefined;
  const area = details.neighbourhood;
  const primaryRows = area ? listPrimaryRows(area, schoolKey, drives) : [];
  const secondaryRows = area ? listSecondaryRows(area) : [];
  const environment: Section | null =
    area && secondaryRows.length > 0
      ? {
          key: envKey,
          title: envTitle,
          line: summariseEnvironment(area),
          content: (
            <RowList
              rows={secondaryRows}
              className="inspector-section"
              places={places}
              drives={drives}
              schoolKey={schoolKey}
              onSchoolChange={onSchoolChange}
            />
          ),
        }
      : null;
  const sections = [environment, crime, people];
  if (primaryRows.length === 0) {
    const line = join(environment?.line ?? null, crimeLine) || people?.line;
    if (line === undefined) return null;
    const summaryItems: SummaryItem[] = [
      ...(environment?.line ? [{ key: "env", text: environment.line }] : []),
      ...(crimeLine
        ? [{ key: "crime", text: crimeLine, level: crimeLevel }]
        : []),
    ];
    return {
      key,
      title,
      line,
      summaryContent: buildNeighbourhoodSummaryContent(summaryItems),
      ...(environment
        ? {
            value: engineSource === "demo" ? "Illustrative" : "",
            note: area?.compared ? notes.compared : "",
          }
        : {}),
      sections,
    };
  }
  const first = primaryRows.find((row) => row.key !== "schools-health");
  const primaryItems: SummaryItem[] = first
    ? listParts(first).map((part, index) => ({
        key: part.place ?? `part-${index}`,
        text: index === 0 && first.lead ? `${first.lead}${part.text}` : part.text,
        compared: part.compared,
      }))
    : [{ key: "primary", text: primaryRows[0]!.label }];
  const summaryItems: SummaryItem[] = [
    ...primaryItems,
    ...(crimeLine
      ? [{ key: "crime", text: crimeLine, level: crimeLevel }]
      : []),
  ];
  return {
    key,
    title,
    line: join(first ? readRow(first) : primaryRows[0]!.label, crimeLine),
    summaryContent: buildNeighbourhoodSummaryContent(summaryItems),
    value: engineSource === "demo" ? "Illustrative" : "",
    note: area?.compared ? notes.compared : "",
    content: (
      <RowList
        rows={primaryRows}
        className="inspector-section inspector-neighbourhood"
        places={places}
        drives={drives}
        schoolKey={schoolKey}
        onSchoolChange={onSchoolChange}
      />
    ),
    sections,
  };
}
