/** How the map's colours show each aspect: the scale, and what it says. */
import { notes } from "../ui/figureInfo";
import { noiseNote, noiseReading } from "../ui/noiseFlood";
import { formatPlaceMins } from "../ui/placeFigure";
import { nameSchool } from "../ui/schoolOptions";
import type { SchoolKey } from "../worker/types";
import { TOO_FAR, type AspectKey } from "./areaAspects";
import { SCALES, labelSteps, type FigureScale } from "./figureScales";

export interface AspectScale {
  /** A short name, as it reads in a list of colours. */
  readonly name: string;
  readonly scale: FigureScale;
  /** What each of the scale's five steps covers. */
  readonly labels: readonly string[];
  readonly title: (school: SchoolKey) => string;
  readonly note: string;
  /** What to call areas without a figure. */
  readonly missing: string;
  /**
   * Say one area's figure, or -1 if it is not known. Name the kind of school,
   * as a nearer one of another kind would make the words false.
   */
  readonly read: (value: number, school: SchoolKey) => string;
}

function walkTo(
  name: string,
  place: string | ((school: SchoolKey) => string),
  note: string,
): AspectScale {
  const say = (school: SchoolKey) =>
    typeof place === "string" ? place : place(school);
  return {
    name,
    scale: SCALES.walk,
    labels: labelSteps(SCALES.walk, " min"),
    title: (school) => `Walk to the nearest ${say(school)}`,
    note: `${note} The last colour includes areas with none within 5 km.`,
    missing: "Walk not known",
    read: (mins, school) => {
      const text = say(school);
      if (mins === TOO_FAR) return `No ${text} within 5 km`;
      const start = text[0]!.toUpperCase() + text.slice(1);
      // The data can leave an area out, which says nothing about its walk.
      return `${start} ${mins < 0 ? "not known" : `${formatPlaceMins(mins)} walk`}`;
    },
  };
}

/** Every aspect needs a scale here, which TypeScript checks. */
export const ASPECT_SCALES: Readonly<Record<AspectKey, AspectScale>> = {
  quiet: {
    name: "Noise",
    scale: SCALES.noise,
    labels: labelSteps(SCALES.noise, " dB"),
    title: () => "Road and rail noise in decibels (dB)",
    note: noiseNote,
    missing: "Noise not known",
    read: (db) => `Noise ${db < 0 ? "not known" : noiseReading(db)!.text}`,
  },
  air: {
    name: "Air quality",
    // The figures are in tenths.
    scale: SCALES.no2,
    labels: ["0\u20138", "8\u201310", "10\u201315", "15\u201320", "20+"],
    title: () => "NO\u2082 in the air in \u00b5g/m\u00b3",
    note: notes.no2,
    missing: "Air not known",
    read: (tenths) =>
      `NO\u2082 ${tenths < 0 ? "not known" : `${(tenths / 10).toFixed(1)} \u00b5g/m\u00b3`}`,
  },
  green: {
    name: "Green space",
    scale: SCALES.green,
    labels: labelSteps(SCALES.green, "%"),
    title: () => "Share of nearby land that is public green space",
    note: notes.green,
    missing: "Green space not known",
    read: (pct) => `Green space ${pct < 0 ? "not known" : `${pct}% of nearby land`}`,
  },
  parks: walkTo("Parks", "park", notes.amenities),
  schools: walkTo(
    "Schools",
    (school) => nameSchool(school).replace("School", "school"),
    notes.school,
  ),
  supermarket: walkTo("Supermarkets", "supermarket", notes.amenities),
  gym: walkTo("Gyms", "gym", notes.amenities),
};
