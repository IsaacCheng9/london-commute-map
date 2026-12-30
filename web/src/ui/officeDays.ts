export const DEFAULT_OFFICE_DAYS = 5;
const OFFICE_DAY_OPTIONS = [1, 2, 3, 4, 5] as const;

/** Read a number of office days, or return null unless it is 1 to 5. */
export function parseOfficeDays(raw: string | null): number | null {
  return OFFICE_DAY_OPTIONS.find((days) => String(days) === raw) ?? null;
}

export function formatOfficeDays(days: number): string {
  return `${days} ${days === 1 ? "day" : "days"} a week`;
}

/** Turn the days in a finished row label into a menu that changes them. */
export type OfficeDaysControl = (label: HTMLElement, days: number) => void;

/**
 * Create one panel's menu. Reuse the same element on every redraw, so the
 * panel can give it back its focus.
 */
export function createOfficeDaysControl(
  onChange: (days: number) => void,
): OfficeDaysControl {
  const root = document.createElement("span");
  root.className = "office-days";
  const text = document.createElement("span");
  // Read only the menu aloud, because it already says the chosen days.
  text.setAttribute("aria-hidden", "true");
  // Lay a see-through menu over the text. It keeps the device's own picker,
  // and its 16px text stops iOS zooming without making the label bigger.
  const select = document.createElement("select");
  select.setAttribute("aria-label", "Days in the office");
  for (const days of OFFICE_DAY_OPTIONS) {
    select.add(new Option(formatOfficeDays(days), String(days)));
  }
  select.addEventListener("change", () => onChange(Number(select.value)));
  root.append(text, select);

  return (label, days) => {
    text.textContent = formatOfficeDays(days);
    select.value = String(days);
    const words = label.firstChild as Text;
    const [before, after] = words.data.split(text.textContent);
    words.replaceWith(before!, root, after!);
  };
}
