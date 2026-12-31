/** Choose where to work, with a second workplace for couples. */
import type { MapInteractionMode } from "../../map/mapController";
import {
  OFFICE_HUBS,
  type OfficeHub,
  type PinInput,
  type ResolvedPin,
} from "../../worker/types";
import { classNames } from "../classNames";
import type { FilterProps, LendingProps } from "./view";

function PickOnMap({
  className,
  isPicking,
  onPick,
}: {
  readonly className?: string;
  readonly isPicking: boolean;
  readonly onPick: () => void;
}) {
  return (
    <button
      type="button"
      className={classNames("pin-drop-btn", className, isPicking && "is-armed")}
      aria-pressed={isPicking}
      onClick={onPick}
    >
      {isPicking ? "Cancel map pick" : "Pick on map"}
    </button>
  );
}

function Hubs({
  className,
  chosen,
  onChoose,
}: {
  readonly className?: string;
  readonly chosen: PinInput;
  readonly onChoose: (hub: OfficeHub) => void;
}) {
  return (
    <div className="hub-grid">
      {OFFICE_HUBS.map((hub) => (
        <button
          key={hub.id}
          type="button"
          className={classNames(
            "hub-chip",
            className,
            chosen.hubId === hub.id && "is-active",
          )}
          onClick={() => onChoose(hub)}
        >
          {hub.shortName}
        </button>
      ))}
    </div>
  );
}

/** The ready-made workplaces, for the first or only one. */
export const WorkplaceHubs = ({ state, handlers }: FilterProps) => (
  <Hubs chosen={state.pinA} onChoose={handlers.onSelectHubA} />
);

function formatWorkplaceCaption(
  pin: PinInput,
  resolved: ResolvedPin | null,
  prefix: string | null,
): string {
  const head = prefix ? `${prefix}: ` : "";
  if (!resolved) {
    return `${head}${pin.label}`;
  }
  // The menu beside a preset already shows a walk added to it.
  const walkMins = pin.officeWalkMins ? 0 : resolved.snapWalkMins;
  const { label, snappedStationName: station } = resolved;
  // Don't repeat a name, as in "King's Cross (via King's Cross St. Pancras)".
  if (walkMins <= 0 && station.startsWith(label)) return `${head}${label}`;
  const walk = walkMins > 0 ? `, ${walkMins} min walk` : "";
  return `${head}${label} (via ${station}${walk})`;
}

/** Name the first or only workplace, and the station used for it. */
export function WorkplaceCaption({ state }: Pick<FilterProps, "state">) {
  const caption = formatWorkplaceCaption(
    state.pinA,
    state.resolvedPinA,
    state.coupleMode ? "Workplace A" : null,
  );
  // The chosen button already names a preset, unless its station is called
  // something else. Go by the preset, so that nothing moves while it loads.
  const hub = OFFICE_HUBS.find(({ id }) => id === state.pinA.hubId);
  const isRepeat =
    hub !== undefined &&
    caption === hub.name &&
    hub.timetableStation.startsWith(hub.name);
  return (
    <p className={classNames("snap-caption", isRepeat && "is-repeat")}>
      {caption}
    </p>
  );
}

// Keep these out of each redraw, as they never change.
const WALK_CHOICES = Array.from({ length: 31 }, (_, mins) => (
  <option key={mins} value={mins}>
    {mins ? `${mins} min` : "Not added"}
  </option>
));

/** Add the walk from a preset's station. */
function OfficeWalk({
  pin: { hubId, label, officeWalkMins = 0 },
  onChange,
}: {
  readonly pin: PinInput;
  readonly onChange: (mins: string) => void;
}) {
  return (
    <label className="inline-control-row office-walk" hidden={!hubId}>
      <span className="inline-control-row__label">
        Walk from station to office
      </span>
      <select
        className="time-row__select"
        value={officeWalkMins}
        // Tell two workplaces apart, as both rows look the same.
        aria-label={`Walk from station to office (${label})`}
        title={
          officeWalkMins
            ? undefined
            : "Times stop at the station until you add the walk to your office"
        }
        onChange={({ currentTarget }) => onChange(currentTarget.value)}
      >
        {WALK_CHOICES}
      </select>
    </label>
  );
}

export function Workplaces({ state, handlers, isLent }: LendingProps) {
  const { pinA, pinB, coupleMode } = state;
  const isPicking = (mode: MapInteractionMode) =>
    state.interactionMode === mode;
  return (
    <section className="panel-section">
      <div className="panel-section__row">
        <h2 className="panel-section__title">Where you work</h2>
        <PickOnMap
          isPicking={isPicking("drop_a")}
          onPick={() => handlers.onToggleDropPin("drop_a")}
        />
      </div>
      {!isLent && (
        <>
          <WorkplaceHubs state={state} handlers={handlers} />
          <WorkplaceCaption state={state} />
        </>
      )}
      <OfficeWalk
        pin={pinA}
        onChange={(mins) => handlers.onOfficeWalkChange?.("pinA", mins)}
      />
      <label
        className="couple-toggle"
        title="Shows the longer commute of the two"
      >
        <input
          type="checkbox"
          checked={coupleMode}
          onChange={({ currentTarget }) =>
            handlers.onToggleCoupleMode(currentTarget.checked)
          }
        />
        <span className="couple-toggle__copy">
          <span className="couple-toggle__label">Add a second workplace</span>
          <span className="couple-toggle__hint">
            {"\u00b7 shows the longer commute"}
          </span>
        </span>
      </label>
      <div className="pin-b-section" hidden={!coupleMode}>
        <div className="panel-section__row">
          <h3 className="panel-subsection__title">Second Workplace</h3>
          <PickOnMap
            className="pin-drop-btn--b"
            isPicking={isPicking("drop_b")}
            onPick={() => handlers.onToggleDropPin("drop_b")}
          />
        </div>
        <Hubs
          className="hub-chip--b"
          chosen={pinB}
          onChoose={handlers.onSelectHubB}
        />
        <p className="snap-caption">
          {formatWorkplaceCaption(pinB, state.resolvedPinB, "Workplace B")}
        </p>
        <OfficeWalk
          pin={pinB}
          onChange={(mins) => handlers.onOfficeWalkChange?.("pinB", mins)}
        />
      </div>
    </section>
  );
}
