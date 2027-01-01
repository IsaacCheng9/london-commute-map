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
      <span className="label-menu-start">
        <LabelMenu
          name="Days in the office"
          words={formatOfficeDays(officeDays)}
          value={String(officeDays)}
          choices={DAY_CHOICES}
          onChange={(value) => onChange({ officeDays: Number(value) })}
        />
        ,
      </span>{" "}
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
