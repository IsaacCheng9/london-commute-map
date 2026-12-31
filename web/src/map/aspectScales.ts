/** How the map's colours show each aspect: the scale, and what it says. */
import { notes } from "../ui/figureInfo";
import { noiseNote, noiseReading } from "../ui/noiseFlood";
import { formatPlaceMins } from "../ui/placeFigure";
import { nameSchool } from "../ui/schoolOptions";
import type { SchoolKey } from "../worker/types";
import { TOO_FAR, type AspectKey } from "./areaAspects";

export interface AspectScale {
  /** A short name, as it reads in a list of colours. */
  readonly name: string;
  /** Five figures, as stored and from best to worst, with their labels. */
  readonly stops: readonly (readonly [value: number, label: string])[];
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
    stops: [
      [5, "5 min"],
      [10, "10 min"],
      [15, "15 min"],
      [20, "20 min"],
      [30, "30+ min"],
    ],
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
    // Keep the middle at 55, where area details stop calling noise Low.
    stops: [
      [45, "45 dB"],
      [50, "50 dB"],
      [55, "55 dB"],
      [60, "60 dB"],
      [65, "65+ dB"],
    ],
    title: () => "Road and rail noise in decibels (dB)",
    note: noiseNote,
    missing: "Noise not known",
    read: (db) => `Noise ${db < 0 ? "not known" : noiseReading(db)!.text}`,
  },
  air: {
    name: "Air quality",
    // Start at the WHO guideline of 10. The figures are in tenths.
    stops: [
      [100, "10"],
      [140, "14"],
      [180, "18"],
      [220, "22"],
      [260, "26+"],
    ],
    title: () => "NO\u2082 in the air in \u00b5g/m\u00b3",
    note: notes.no2,
    missing: "Air not known",
    read: (tenths) =>
      `NO\u2082 ${tenths < 0 ? "not known" : `${(tenths / 10).toFixed(1)} \u00b5g/m\u00b3`}`,
  },
  green: {
    name: "Green space",
    // Half of areas are at 11% or less, and a fifth at 21% or more.
    stops: [
      [40, "40%+"],
      [20, "20%"],
      [10, "10%"],
      [5, "5%"],
      [2, "0\u20132%"],
    ],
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
