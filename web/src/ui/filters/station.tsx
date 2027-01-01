/** Settings for getting from home to the station. */
import {
  MIN_ACCESS_MINS,
  WALK_SPEED_OPTIONS,
  defaultMaxAccessMinsFor,
  hasWay,
  maxAccessMinsFor,
  type WalkSpeed,
} from "../../worker/types";
import { WALK_SPEEDS_KMH } from "../../worker/walkSpeed";
import { formatParkingGbp, parseParkingGbp } from "../parkingPrice";
import { AccessWays, formatWays } from "./accessWays";
import { MenuRow, Slider, TypedBox } from "./fields";
import type { OptionGroup } from "./options";
import type { LendingProps } from "./view";
import { DEFAULTS } from "./words";

function StationControls({ isLent, ...props }: LendingProps) {
  const { state, handlers } = props;
  const isDemo = state.engineSource === "demo";
  return (
    <>
      {!isLent && <AccessWays {...props} />}
      <Slider
        id="max-access-slider"
        label="Max Time to Station"
        min={MIN_ACCESS_MINS}
        max={maxAccessMinsFor(state.accessMode)}
        step={5}
        value={state.maxAccessMins}
        valueText={`${state.maxAccessMins} mins`}
        onMove={handlers.onMaxAccessMinsChange}
      />
      <label
        className="current-home__row"
        hidden={!hasWay(state.accessMode, "drive")}
      >
        <span>{"Station parking, \u00a3 a day (0 for a lift)"}</span>
        <TypedBox
          text={formatParkingGbp(state.parkingGbp)}
          inputMode="decimal"
          maxLength={10}
          onTyped={(typed) => {
            const gbp = parseParkingGbp(typed);
            if (gbp !== undefined) handlers.onParkingChange?.(gbp);
          }}
        />
      </label>
      <MenuRow
        id="walk-speed-select"
        label="Walking"
        disabled={isDemo}
        title={isDemo ? "The example has one walking speed" : undefined}
        value={state.walkSpeed}
        onChange={({ currentTarget }) =>
          handlers.onWalkSpeedChange?.(currentTarget.value as WalkSpeed)
        }
      >
        {WALK_SPEED_OPTIONS.map((speed) => (
          <option key={speed} value={speed}>
            {`${speed[0]!.toUpperCase()}${speed.slice(1)} (${WALK_SPEEDS_KMH[speed]} km/h)`}
          </option>
        ))}
      </MenuRow>
    </>
  );
}

export const station: OptionGroup = {
  title: "Getting to the station",
  settings: [
    {
      countChanged: (state) => state.accessMode !== DEFAULTS.accessMode,
      describe: ({ state }) => formatWays(state.accessMode),
    },
    {
      countChanged: (state) =>
        state.maxAccessMins !== defaultMaxAccessMinsFor(state.accessMode),
      describe: ({ state }) => `up to ${state.maxAccessMins} min`,
    },
    {
      countChanged: (state) => state.walkSpeed !== DEFAULTS.walkSpeed,
      describe: ({ state }) =>
        state.walkSpeed !== "normal" && `${state.walkSpeed} walking`,
    },
    {
      countChanged: ({ accessMode, parkingGbp }) =>
        hasWay(accessMode, "drive") && parkingGbp !== DEFAULTS.parkingGbp,
      describe: ({ state: { accessMode, parkingGbp } }) =>
        hasWay(accessMode, "drive") &&
        parkingGbp !== DEFAULTS.parkingGbp &&
        `\u00a3${formatParkingGbp(parkingGbp)} a day parking`,
    },
  ],
  Controls: StationControls,
};
