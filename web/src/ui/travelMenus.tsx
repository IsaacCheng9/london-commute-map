import { DEFAULT_OFFICE_DAYS, formatOfficeDays, OFFICE_DAY_OPTIONS } from "./officeDays";
import { DEFAULT_RAILCARD, formatRailcard, RAILCARD_OPTIONS, type Railcard } from "./railcard";

/** Choices that change the travel cost without changing the route. */
export interface TravelOptions {
  readonly officeDays: number;
  readonly railcard: Railcard;
  /** Daily price of station parking, for areas that drive there. */
  readonly parkingGbp: number;
}

/** Lay a menu over the words for what it is set to. */
function LabelMenu({
  name,
  words,
  value,
  choices,
  onChange,
}: {
  readonly name: string;
  readonly words: string;
  readonly value: string;
  readonly choices: readonly (readonly [value: string, text: string])[];
  readonly onChange: (value: string) => void;
}) {
  return (
    <span className="label-menu">
      {/* Read only the menu aloud, because it already says the chosen value. */}
      <span aria-hidden="true">{words}</span>
      {/* It is see-through, to keep the device's own picker. Its 16px text
          stops iOS zooming without making the label bigger. */}
      <select
        aria-label={name}
        value={value}
        onChange={({ currentTarget }) => onChange(currentTarget.value)}
      >
        {choices.map(([choice, text]) => (
          <option key={choice} value={choice}>
            {text}
          </option>
        ))}
      </select>
    </span>
  );
}

const DAY_CHOICES = OFFICE_DAY_OPTIONS.map(
  (days) => [String(days), formatOfficeDays(days)] as const,
);
const RAILCARD_CHOICES = Object.entries(RAILCARD_OPTIONS);

/** Say what formatTravelOptions does, with a menu over each choice. */
export function TravelMenus({
  options: { officeDays, railcard },
  onChange,
}: {
  readonly options: TravelOptions;
  readonly onChange: (options: Partial<TravelOptions>) => void;
}) {
  return (
    <>
      <LabelMenu
        name="Days in the office"
        words={formatOfficeDays(officeDays)}
        value={String(officeDays)}
        choices={DAY_CHOICES}
        onChange={(value) => onChange({ officeDays: Number(value) })}
      />
      {", "}
      <LabelMenu
        name="Railcard"
        words={formatRailcard(railcard)}
        value={railcard}
        choices={RAILCARD_CHOICES}
        onChange={(value) => onChange({ railcard: value as Railcard })}
      />
    </>
  );
}

/**
 * Turn the choices in a finished row label into menus that change them. Give a
 * function to put something else where each menu goes.
 */
export type FillTravelMenus = (
  label: HTMLElement,
  options: TravelOptions,
  place?: (menu: HTMLElement) => Node,
) => void;

export function formatTravelOptions(options: TravelOptions): string {
  return `${formatOfficeDays(options.officeDays)}, ${formatRailcard(options.railcard)}`;
}

/** Name the choices that differ from the usual ones behind a total. */
export function formatUnusualOptions(options: TravelOptions): string[] {
  const { officeDays, railcard } = options;
  return [
    ...(officeDays === DEFAULT_OFFICE_DAYS ? [] : [formatOfficeDays(officeDays)]),
    ...(railcard === DEFAULT_RAILCARD ? [] : [formatRailcard(railcard)]),
  ];
}

/** Create one menu, and return a function that lays it over some words. */
function createMenu(
  name: string,
  choices: readonly (readonly [value: string, text: string])[],
  onChange: (value: string) => void,
): (
  label: HTMLElement,
  words: string,
  value: string,
  place: (menu: HTMLElement) => Node,
) => void {
  const root = document.createElement("span");
  root.className = "label-menu";
  const text = document.createElement("span");
  // Read only the menu aloud, because it already says the chosen value.
  text.setAttribute("aria-hidden", "true");
  // Lay a see-through menu over the text. It keeps the device's own picker,
  // and its 16px text stops iOS zooming without making the label bigger.
  const select = document.createElement("select");
  select.setAttribute("aria-label", name);
  for (const [value, choice] of choices) select.add(new Option(choice, value));
  select.addEventListener("change", () => onChange(select.value));
  root.append(text, select);

  return (label, words, value, place) => {
    text.textContent = words;
    select.value = value;
    // An earlier menu may have split the label, so use the text after it.
    const rest = label.lastChild as Text;
    const [before, after] = rest.data.split(words);
    rest.replaceWith(before!, place(root), after!);
  };
}

/**
 * Create one panel's menus. Reuse the same elements on every redraw, so the
 * panel can give them back their focus.
 */
export function createTravelMenus(
  onChange: (options: Partial<TravelOptions>) => void,
): FillTravelMenus {
  const showDays = createMenu(
    "Days in the office",
    OFFICE_DAY_OPTIONS.map((days) => [String(days), formatOfficeDays(days)]),
    (value) => onChange({ officeDays: Number(value) }),
  );
  const showRailcard = createMenu(
    "Railcard",
    Object.entries(RAILCARD_OPTIONS),
    (value) => onChange({ railcard: value as Railcard }),
  );
  return (label, { officeDays, railcard }, place = (menu) => menu) => {
    showDays(label, formatOfficeDays(officeDays), String(officeDays), place);
    showRailcard(label, formatRailcard(railcard), railcard, place);
  };
}
