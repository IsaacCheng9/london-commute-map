import { Menu } from "./menu";
import { DEFAULT_OFFICE_DAYS, formatOfficeDays, OFFICE_DAY_OPTIONS } from "./officeDays";
import { DEFAULT_RAILCARD, formatRailcard, RAILCARD_OPTIONS, type Railcard } from "./railcard";

/** Choices that change the travel cost without changing the route. */
export interface TravelOptions {
  readonly officeDays: number;
  readonly railcard: Railcard;
  /** Daily price of station parking, for areas that drive there. */
  readonly parkingGbp: number;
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
        <Menu
          aria-label="Days in the office"
          value={String(officeDays)}
          choices={DAY_CHOICES}
          onChoose={(value) => onChange({ officeDays: Number(value) })}
        />
        ,
      </span>{" "}
      <Menu
        aria-label="Railcard"
        words={formatRailcard(railcard)}
        value={railcard}
        choices={RAILCARD_CHOICES}
        onChoose={(value) => onChange({ railcard: value as Railcard })}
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
