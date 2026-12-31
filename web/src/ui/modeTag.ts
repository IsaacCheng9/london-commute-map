/** Colour the label of a ride. */
import { nameService } from "../worker/services";
import type { TransitMode } from "../worker/types";
import { classNames } from "./classNames";
import { getTubeLineSlug } from "./tubeLines";

/** Give Tube lines and train companies their own colours, from styles.css. */
export function getModeTagClass(mode: TransitMode, routeName: string): string {
  const slug =
    mode === "tube"
      ? getTubeLineSlug(routeName)
      : mode === "national_rail"
        ? nameService(routeName).toLowerCase().replaceAll(" ", "-")
        : null;
  return classNames(
    `mode-tag mode-tag--${mode}`,
    slug !== null && `mode-tag--${mode}-${slug}`,
  );
}
