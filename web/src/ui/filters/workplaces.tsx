/** Name where you work in a box for each workplace, and change it there. */
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { OFFICE_HUBS, type PinInput } from "../../worker/types";
import { WorkplaceField } from "../search/workplaceField";
import { MenuRow } from "./fields";
import type { FilterProps, LendingProps } from "./view";

/** Name an office area's station, unless the area is named after it. */
function StationUsed({ pin: { hubId } }: { readonly pin: PinInput }) {
  const hub = OFFICE_HUBS.find(({ id }) => id === hubId);
  if (!hub || hub.timetableStation.startsWith(hub.name)) return null;
  return <p className="snap-caption">{`Via ${hub.timetableStation}`}</p>;
}

const WALK_CHOICES = Array.from(
  { length: 31 },
  (_, mins) => [String(mins), mins ? `${mins} min` : "Not added"] as const,
);

/** Keep the office-walk menu tucked away until asked for or active. */
function OfficeWalk({
  slot,
  pin,
  coupleMode,
  onChoose,
}: {
  readonly slot: "A" | "B";
  readonly pin: PinInput;
  readonly coupleMode: boolean;
  readonly onChoose: (mins: string) => void;
}) {
  const hasWalk = (pin.officeWalkMins ?? 0) > 0;
  // Remember the pin it was opened for. Walk edits, hub switches and Reset
  // each supply a new pin, which tucks the menu away unless a walk is set.
  const [openedPin, setOpenedPin] = useState<PinInput | null>(null);
  const isShown = hasWalk || openedPin === pin;
  /** Whether choosing no walk in the menu should focus the button for it. */
  const refocusesAdd = useRef(false);

  if (!isShown) {
    return (
      <button
        ref={(button) => {
          // The menu that had the focus has gone, so keep the keyboard here.
          if (button && refocusesAdd.current) button.focus();
          refocusesAdd.current = false;
        }}
        type="button"
        className="home-link office-walk-add"
        aria-label={
          coupleMode ? `Add station-to-office walk (${pin.label})` : undefined
        }
        title="Times stop at the station until you add the walk to your office"
        onClick={({ currentTarget }) => {
          const section = currentTarget.closest("section, dialog");
          flushSync(() => setOpenedPin(pin));
          section
            ?.querySelector<HTMLSelectElement>(`#office-walk-${slot}`)
            ?.focus();
        }}
      >
        + Add station-to-office walk
      </button>
    );
  }

  return (
    <MenuRow
      id={`office-walk-${slot}`}
      label="Walk from station to office"
      // Tell two workplaces apart, as both rows look the same.
      aria-label={`Walk from station to office (${pin.label})`}
      title={
        pin.officeWalkMins
          ? undefined
          : "Times stop at the station until you add the walk to your office"
      }
      value={String(pin.officeWalkMins ?? 0)}
      choices={WALK_CHOICES}
      onChoose={(mins) => {
        refocusesAdd.current = mins === "0";
        onChoose(mins);
      }}
    />
  );
}

/** Offer a second workplace, and put the keyboard in its box. */
export const AddWorkplace = ({ workplaces }: FilterProps) => (
  <button
    type="button"
    className="home-link work-add"
    onClick={({ currentTarget }) => {
      // Find it from here, as the button goes once the box is there.
      const section = currentTarget.closest("section, dialog")!;
      workplaces.B.open();
      section.querySelector<HTMLElement>(".work-field--b input")!.focus();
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
            {/* A walk starts from a preset's own station. */}
            {pin.hubId && (
              <OfficeWalk
                slot={slot}
                pin={pin}
                coupleMode={coupleMode}
                onChoose={(mins) => handlers.onOfficeWalkChange?.(key, mins)}
              />
            )}
          </>
        )}
      </>
    );
  };
  const hasB = coupleMode || workplaces.B.isOpen;
  return (
    <section className="panel-section">
      <div className="panel-section__row">
        <h2 className="panel-section__title">Where you work</h2>
        {!isLent && !hasB && <AddWorkplace {...props} />}
      </div>
      {!isLent && draw("A", state.pinA)}
      {!isLent && hasB && draw("B", coupleMode ? state.pinB : null)}
    </section>
  );
}
