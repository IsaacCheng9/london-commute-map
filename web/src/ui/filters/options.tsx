/** Less common settings, in groups that open and close. */
import type { ComponentType } from "react";
import type { AppState } from "../../state/appState";
import { areaLimits } from "./areaLimits";
import { Fold } from "./fields";
import { places } from "./places";
import { station } from "./station";
import { trains } from "./trains";
import type { FilterView, LendingProps } from "./view";
import { list } from "./words";

/** To show a new setting, give its group one of these and a control. */
interface OptionSetting {
  /** Say if it differs from its default, or how many of its choices do. */
  readonly countChanged?: (state: AppState) => boolean | number;
  /** Say what it is set to, or leave it out if that isn't worth saying. */
  readonly describe: (view: FilterView) => string | false;
}

export interface OptionGroup {
  readonly title: string;
  /** In the order that the closed group's summary names them. */
  readonly settings: readonly OptionSetting[];
  readonly Controls: ComponentType<LendingProps>;
}

export const OPTION_GROUPS: readonly OptionGroup[] = [
  station,
  trains,
  areaLimits,
  places,
];

/** Count the settings here that differ from their defaults. */
export const countMoreOptions = (state: AppState): number =>
  OPTION_GROUPS.flatMap(({ settings }) => settings).reduce(
    (total, { countChanged }) => total + Number(countChanged?.(state) ?? 0),
    0,
  );

export function MoreOptions(props: LendingProps) {
  const changed = countMoreOptions(props.state);
  return (
    <Fold
      title="More options"
      headingTag="h2"
      value={changed > 0 ? `${changed} changed` : ""}
      line="Getting to the station, schools, home, flats"
      isGroup
    >
      {OPTION_GROUPS.map(({ title, settings, Controls }) => (
        <Fold
          key={title}
          title={title}
          line={list(...settings.map(({ describe }) => describe(props)))}
        >
          <Controls {...props} />
        </Fold>
      ))}
    </Fold>
  );
}
