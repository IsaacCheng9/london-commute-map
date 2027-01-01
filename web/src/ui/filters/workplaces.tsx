/** Name where you work in a box for each workplace, and change it there. */
import { OFFICE_HUBS, type PinInput } from "../../worker/types";
import { WorkplaceField } from "../search/workplaceField";
import type { FilterProps, LendingProps } from "./view";

/** Name an office area's station, unless the area is named after it. */
function StationUsed({ pin: { hubId } }: { readonly pin: PinInput }) {
  const hub = OFFICE_HUBS.find(({ id }) => id === hubId);
  if (!hub || hub.timetableStation.startsWith(hub.name)) return null;
  return <p className="snap-caption">{`Via ${hub.timetableStation}`}</p>;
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

/** Offer a second workplace, and put the keyboard in its box. */
export const AddWorkplace = ({ workplaces }: FilterProps) => (
  <button
    type="button"
    className="home-link work-add"
    onClick={({ currentTarget }) => {
      const parent = currentTarget.parentElement!;
      workplaces.B.open();
      parent.querySelector<HTMLElement>(".work-field--b input")!.focus();
    }}
  >
    + Add a second workplace
  </button>
);

export function Workplaces(props: LendingProps) {
  const { state, handlers, workplaces, isLent } = props;
  const { coupleMode } = state;
  const draw = (slot: "A" | "B", pin: PinInput | null) => {
    const mode = slot === "A" ? "drop_a" : "drop_b";
    const key = `pin${slot}` as const;
    return (
      <>
        <WorkplaceField
          slot={slot}
          search={workplaces[slot]}
          pin={pin}
          isPicking={state.interactionMode === mode}
          onPick={() => handlers.onToggleDropPin(mode)}
          onRemove={
            coupleMode ? () => handlers.onRemoveWorkplace(slot) : undefined
          }
        />
        {pin && (
          <>
            <StationUsed pin={pin} />
            <OfficeWalk
              pin={pin}
              onChange={(mins) => handlers.onOfficeWalkChange?.(key, mins)}
            />
          </>
        )}
      </>
    );
  };
  return (
    <section className="panel-section">
      <h2 className="panel-section__title">Where you work</h2>
      {!isLent && (
        <>
          {draw("A", state.pinA)}
          {coupleMode || workplaces.B.isOpen ? (
            draw("B", coupleMode ? state.pinB : null)
          ) : (
            <AddWorkplace {...props} />
          )}
        </>
      )}
    </section>
  );
}
