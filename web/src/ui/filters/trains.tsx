/** Settings for the trains and buses that a commute may use. */
import type { ComponentProps, ReactNode } from "react";
import { MAX_CHANGES_OPTIONS } from "../../worker/types";
import { MenuRow } from "./fields";
import type { OptionGroup } from "./options";
import type { FilterProps } from "./view";
import { DEFAULTS, count } from "./words";

function Toggle({
  className,
  isOn,
  onToggle,
  children,
  ...row
}: Omit<ComponentProps<"label">, "onToggle"> & {
  readonly className: string;
  readonly isOn: boolean;
  readonly onToggle: (isOn: boolean) => void;
  readonly children: ReactNode;
}) {
  return (
    <label className={className} {...row}>
      <input
        type="checkbox"
        className={`${className}__input`}
        checked={isOn}
        onChange={({ currentTarget }) => onToggle(currentTarget.checked)}
      />
      {children}
    </label>
  );
}

function TrainControls({ state, handlers }: FilterProps) {
  const busesLoading = !state.busesReady;
  return (
    <>
      <MenuRow
        id="max-changes-select"
        label="Changes"
        rowTitle="Most changes on each commute"
        value={state.maxChanges ?? ""}
        onChange={({ currentTarget: { value } }) =>
          handlers.onMaxChangesChange?.(
            MAX_CHANGES_OPTIONS.find((n) => String(n) === value) ?? null,
          )
        }
      >
        <option value="">Any</option>
        {MAX_CHANGES_OPTIONS.map((n) => (
          <option key={n} value={n}>
            {n === 0 ? "Direct only" : `Up to ${n}`}
          </option>
        ))}
      </MenuRow>
      <div className="panel-toggles-row">
        <Toggle
          className="bus-toggle"
          title={
            busesLoading
              ? "Loading London bus routes in the background"
              : "Include London bus routes in door-to-door commutes"
          }
          hidden={!state.hasBuses}
          isOn={state.includeBuses}
          onToggle={handlers.onToggleIncludeBuses}
        >
          <span className="bus-toggle__copy">
            <span className="bus-toggle__label">Include buses</span>
            <span className="bus-toggle__hint" hidden={!busesLoading}>
              {busesLoading && "\u00b7 Loading..."}
            </span>
          </span>
        </Toggle>
        <Toggle
          className="bus-toggle"
          title="Include Southeastern's trains to and from St Pancras, which cost more"
          hidden={!state.hasHighSpeed}
          isOn={state.includeHighSpeed}
          onToggle={(isOn) => handlers.onToggleIncludeHighSpeed?.(isOn)}
        >
          <span className="bus-toggle__label">High-speed trains</span>
        </Toggle>
        <Toggle
          className="transit-lines-toggle"
          title="Overlay TfL and National Rail lines and stations"
          isOn={state.showTransitLines}
          onToggle={handlers.onToggleTransitLines}
        >
          <span className="transit-lines-toggle__label">
            {"Train & tube lines"}
          </span>
        </Toggle>
      </div>
    </>
  );
}

export const trains: OptionGroup = {
  title: "Trains and buses",
  settings: [
    {
      countChanged: (state) => state.maxChanges !== DEFAULTS.maxChanges,
      describe: ({ state: { maxChanges } }) =>
        maxChanges === null
          ? "Any number of changes"
          : maxChanges === 0
            ? "Direct only"
            : `Up to ${count(maxChanges, "change")}`,
    },
    {
      countChanged: (state) =>
        state.hasBuses && state.includeBuses !== DEFAULTS.includeBuses,
      describe: ({ state }) =>
        state.hasBuses &&
        (!state.includeBuses
          ? "no buses"
          : !state.busesReady
            ? "buses loading"
            : "with buses"),
    },
    {
      countChanged: (state) =>
        state.hasHighSpeed &&
        state.includeHighSpeed !== DEFAULTS.includeHighSpeed,
      describe: ({ state }) =>
        state.hasHighSpeed && !state.includeHighSpeed && "no high-speed trains",
    },
    {
      countChanged: (state) =>
        state.showTransitLines !== DEFAULTS.showTransitLines,
      describe: ({ state }) => state.showTransitLines && "lines on the map",
    },
  ],
  Controls: TrainControls,
};
