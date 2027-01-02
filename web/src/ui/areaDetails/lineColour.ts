/** Map each transit mode and line slug to its mode-tag colour token. */
import type { TransitMode } from "../../worker/types";
import { getModeTagClass } from "../modeTag";

/** Muted neutral colour for walks and unbranded interchanges. */
export const WALK_COLOUR = "#9aa4b0";

/**
 * Exact foreground hex colours matching every `.mode-tag--*` rule in
 * `styles/areaDetails.css`. Each meets WCAG AA (>= 4.5:1) on `#ffffff` and
 * stays visually distinct from `WALK_COLOUR`.
 */
export const MODE_TAG_COLOURS: Readonly<Record<string, string>> = {
  "mode-tag--national_rail": "#9e2f23",
  "mode-tag--national_rail-c2c": "#9f187a",
  "mode-tag--national_rail-chiltern": "#005a9b",
  "mode-tag--national_rail-crosscountry": "#660f21",
  "mode-tag--national_rail-emr": "#703e69",
  "mode-tag--national_rail-gatwick-express": "#ae0a17",
  "mode-tag--national_rail-great-northern": "#43165c",
  "mode-tag--national_rail-great-western-railway": "#0a493e",
  "mode-tag--national_rail-greater-anglia": "#ac0320",
  "mode-tag--national_rail-heathrow-express": "#5d226c",
  "mode-tag--national_rail-london-northwestern": "#00673c",
  "mode-tag--national_rail-south-western-railway": "#24398c",
  "mode-tag--national_rail-southeastern": "#1e1e50",
  "mode-tag--national_rail-southern": "#476520",
  "mode-tag--national_rail-thameslink": "#b40553",
  "mode-tag--tube": "#113880",
  "mode-tag--tube-bakerloo": "#7d4503",
  "mode-tag--tube-central": "#b81811",
  "mode-tag--tube-circle": "#6e5600",
  "mode-tag--tube-district": "#006422",
  "mode-tag--tube-hammersmith-city": "#942b4c",
  "mode-tag--tube-jubilee": "#4b5258",
  "mode-tag--tube-metropolitan": "#7c0045",
  "mode-tag--tube-northern": "#14171a",
  "mode-tag--tube-piccadilly": "#003688",
  "mode-tag--tube-victoria": "#006791",
  "mode-tag--tube-waterloo-city": "#195f4b",
  "mode-tag--elizabeth": "#533a8a",
  "mode-tag--overground": "#a15204",
  "mode-tag--overground-liberty": "#555c5e",
  "mode-tag--overground-lioness": "#82560e",
  "mode-tag--overground-mildmay": "#0057b3",
  "mode-tag--overground-suffragette": "#0f6739",
  "mode-tag--overground-weaver": "#823a62",
  "mode-tag--overground-windrush": "#ac1c18",
  "mode-tag--dlr": "#0b6e6e",
  "mode-tag--bus": "#c62828",
  "mode-tag--tram": "#4a6b08",
  "mode-tag--river_bus": "#006494",
};

/** Return the line or mode colour for a transit ride, or the walk neutral. */
export function getLineColour(
  mode: TransitMode | undefined,
  routeName: string,
): string {
  if (!mode) return WALK_COLOUR;
  const classes = getModeTagClass(mode, routeName).split(" ");
  for (let i = classes.length - 1; i >= 0; i -= 1) {
    const colour = MODE_TAG_COLOURS[classes[i]!];
    if (colour) return colour;
  }
  return WALK_COLOUR;
}
