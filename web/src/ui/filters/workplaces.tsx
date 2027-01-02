/** Name where you work in a box for each workplace, and change it there. */
import { useRef, useState, type RefObject } from "react";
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

/** Track whether an office-walk menu is open for the current pin. */
function useOfficeWalk(pin: PinInput | null) {
  const hasWalk = (pin?.officeWalkMins ?? 0) > 0;
  // Remember the pin it was opened for. Walk edits, hub switches and Reset
  // each supply a new pin, which tucks the menu away unless a walk is set.
  const [openedPin, setOpenedPin] = useState<PinInput | null>(null);
  const refocusesAdd = useRef(false);
  const isShown = Boolean(pin?.hubId) && (hasWalk || openedPin === pin);
  return { isShown, setOpenedPin, refocusesAdd };
}

function OfficeWalkAdd({
  slot,
  pin,
  coupleMode,
  refocusesAdd,
  onOpen,
}: {
  readonly slot: "A" | "B";
  readonly pin: PinInput;
  readonly coupleMode: boolean;
  readonly refocusesAdd: RefObject<boolean>;
  readonly onOpen: () => void;
}) {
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
        flushSync(onOpen);
        section
          ?.querySelector<HTMLSelectElement>(`#office-walk-${slot}`)
          ?.focus();
      }}
    >
      + Add station-to-office walk
    </button>
  );
}

function OfficeWalkMenu({
  slot,
  pin,
  refocusesAdd,
  onChoose,
}: {
  readonly slot: "A" | "B";
  readonly pin: PinInput;
  readonly refocusesAdd: RefObject<boolean>;
  readonly onChoose: (mins: string) => void;
}) {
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
  const { isShown, setOpenedPin, refocusesAdd } = useOfficeWalk(pin);
  if (!isShown) {
    return (
      <OfficeWalkAdd
        slot={slot}
        pin={pin}
        coupleMode={coupleMode}
        refocusesAdd={refocusesAdd}
        onOpen={() => setOpenedPin(pin)}
      />
    );
  }
  return (
    <OfficeWalkMenu
      slot={slot}
      pin={pin}
      refocusesAdd={refocusesAdd}
      onChoose={onChoose}
    />
  );
}

/** Offer a second workplace, and put the keyboard in its box. */
export const AddWorkplace = ({
  workplaces,
  compact = false,
}: FilterProps & { readonly compact?: boolean }) => (
  <button
    type="button"
    className={compact ? "work-add work-add--inline" : "home-link work-add"}
    aria-label={compact ? "Add a second workplace" : undefined}
    title={compact ? "Add a second workplace" : undefined}
    onClick={({ currentTarget }) => {
      // Find it from here, as the button goes once the box is there.
      const section = currentTarget.closest("section, dialog")!;
      workplaces.B.open();
      section.querySelector<HTMLElement>(".work-field--b input")!.focus();
    }}
  >
    {compact ? "+ 2nd" : "+ Add a second workplace"}
  </button>
);

export function Workplaces(props: LendingProps) {
  const { state, handlers, workplaces, isLent } = props;
  const { coupleMode, pinA } = state;
  const hasB = coupleMode || workplaces.B.isOpen;
  const walkA = useOfficeWalk(pinA);
  const pinB = coupleMode ? state.pinB : null;
  const inlineWalkAdd = !isLent && !hasB && Boolean(pinA.hubId) && !walkA.isShown;

  return (
    <section className="panel-section">
      <div className="panel-section__row">
        <h2 className="panel-section__title">Where you work</h2>
        {inlineWalkAdd && (
          <OfficeWalkAdd
            slot="A"
            pin={pinA}
            coupleMode={coupleMode}
            refocusesAdd={walkA.refocusesAdd}
            onOpen={() => walkA.setOpenedPin(pinA)}
          />
        )}
      </div>
      {!isLent && (
        <>
          <div className={hasB ? "work-row work-row--dual" : "work-row"}>
            <WorkplaceField
              slot="A"
              search={workplaces.A}
              pin={pinA}
              isPicking={state.interactionMode === "drop_a"}
              onPick={() => handlers.onToggleDropPin("drop_a")}
              onRemove={
                coupleMode ? () => handlers.onRemoveWorkplace("A") : undefined
              }
            />
            {!hasB && <AddWorkplace {...props} compact />}
            <StationUsed pin={pinA} />
          </div>
          {/* A walk starts from a preset's own station. */}
          {pinA.hubId &&
            (walkA.isShown ? (
              <OfficeWalkMenu
                slot="A"
                pin={pinA}
                refocusesAdd={walkA.refocusesAdd}
                onChoose={(mins) => handlers.onOfficeWalkChange?.("pinA", mins)}
              />
            ) : (
              hasB && (
                <OfficeWalkAdd
                  slot="A"
                  pin={pinA}
                  coupleMode={coupleMode}
                  refocusesAdd={walkA.refocusesAdd}
                  onOpen={() => walkA.setOpenedPin(pinA)}
                />
              )
            ))}
        </>
      )}
      {!isLent && hasB && (
        <>
          <WorkplaceField
            slot="B"
            search={workplaces.B}
            pin={pinB}
            isPicking={state.interactionMode === "drop_b"}
            onPick={() => handlers.onToggleDropPin("drop_b")}
            onRemove={
              coupleMode ? () => handlers.onRemoveWorkplace("B") : undefined
            }
          />
          {pinB && (
            <>
              <StationUsed pin={pinB} />
              {pinB.hubId && (
                <OfficeWalk
                  slot="B"
                  pin={pinB}
                  coupleMode={coupleMode}
                  onChoose={(mins) =>
                    handlers.onOfficeWalkChange?.("pinB", mins)
                  }
                />
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
