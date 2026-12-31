import type { PinInput } from "../worker/types";

// Match the longest walk to a station that a dropped workplace may have.
const WALK_MINS_RE = /^([1-9]|[12]\d|30)$/;

/**
 * Set the walk from a preset's station, or clear it with 0. Ignore it for
 * other workplaces, which already have a walk to their own address.
 */
export function withOfficeWalk(pin: PinInput, walk: string | null): PinInput {
  const { officeWalkMins: _, ...station } = pin;
  return pin.hubId && walk && WALK_MINS_RE.test(walk)
    ? { ...station, officeWalkMins: Number(walk) }
    : station;
}

export function formatWorkplaceWithWalk(pin: PinInput): string {
  const { label, officeWalkMins } = pin;
  return officeWalkMins ? `${label} (${officeWalkMins} min walk)` : label;
}

/** Name the end of a walk, which is not the preset once a walk is added. */
export function nameOffice(pin: PinInput): string {
  return pin.officeWalkMins ? "your office" : pin.label;
}

/** Build the row that adds the walk from a preset's station. */
export function buildOfficeWalkRow(onChange: (mins: string) => void) {
  const root = document.createElement("label");
  root.className = "inline-control-row office-walk";
  const name = document.createElement("span");
  name.className = "inline-control-row__label";
  name.textContent = "Walk from station to office";
  const select = document.createElement("select");
  select.className = "time-row__select";
  for (let mins = 0; mins <= 30; mins++) {
    select.append(new Option(mins ? `${mins} min` : "Not added", String(mins)));
  }
  select.addEventListener("change", () => onChange(select.value));
  root.append(name, select);
  return {
    root,
    update({ hubId, label, officeWalkMins = 0 }: PinInput): void {
      root.hidden = !hubId;
      select.value = String(officeWalkMins);
      // Tell two workplaces apart, as both rows look the same.
      select.setAttribute("aria-label", `Walk from station to office (${label})`);
      select.title = officeWalkMins
        ? ""
        : "Times stop at the station until you add the walk to your office";
    },
  };
}
