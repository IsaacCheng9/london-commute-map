/** Colour the label of a ride. */
import { nameService } from "../worker/services";
import type { TransitMode } from "../worker/types";
import { classNames } from "./classNames";
import { getTubeLineSlug } from "./tubeLines";

/** Give each line and train company its own colour, from styles.css. */
export function getModeTagClass(mode: TransitMode, routeName: string): string {
  const slug =
    mode === "tube"
      ? getTubeLineSlug(routeName)
      : mode === "national_rail" || mode === "overground"
        ? nameService(routeName)
            .replace(/ line$/, "")
            .toLowerCase()
            .replaceAll(" ", "-")
        : null;
  return classNames(
    `mode-tag mode-tag--${mode}`,
    slug !== null && `mode-tag--${mode}-${slug}`,
  );
}
