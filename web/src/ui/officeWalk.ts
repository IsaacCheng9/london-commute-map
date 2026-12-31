import type { PinInput } from "../worker/types";

// Match the longest walk to a station that a dropped workplace may have.
const WALK_MINS_RE = /^([1-9]|[12]\d|30)$/;

/**
 * Set the walk from a preset's station, or clear it with 0. Ignore it for other
 * workplaces, which already have a walk to their own address.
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

export function buildOfficeWalkSelect(
  onChange: (mins: string) => void,
): HTMLSelectElement {
  const select = document.createElement("select");
  select.className = "time-row__select office-walk";
  for (let mins = 0; mins <= 30; mins++) {
    const walk = mins ? `${mins} min` : "not added";
    select.append(new Option(`Office walk: ${walk}`, String(mins)));
  }
  select.addEventListener("change", () => onChange(select.value));
  return select;
}

export function updateOfficeWalkSelect(
  select: HTMLSelectElement,
  pin: PinInput,
  shown = true,
): void {
  select.hidden = !pin.hubId || !shown;
  select.value = String(pin.officeWalkMins ?? 0);
  select.title = `Walk from the station to your office (${pin.label}). Times stop at the station until you add it.`;
}
