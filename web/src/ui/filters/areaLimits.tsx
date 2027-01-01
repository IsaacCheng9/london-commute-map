/** Hide areas by nearby schools and parks, and air quality. */
import { Fragment } from "react";
import {
  AREA_LIMIT_CHOICES,
  MENU_LIMIT_KEYS,
  describeAreaLimits,
  findLimitColumn,
  type MenuLimitKey,
} from "../../map/areaLimits";
import { Explain } from "../explain";
import { notes } from "../figureInfo";
import { SchoolSelect } from "../schoolOptions";
import type { OptionGroup } from "./options";
import type { FilterProps } from "./view";

const walkField = (label: string) => ({
  label,
  note: undefined,
  nameChoice: (mins: number) => `Within ${mins} min walk`,
});

/** What each limit is called, explained with and offers. */
const FIELDS = {
  maxPrimary: walkField("Primary school"),
  maxSecondary: walkField("Secondary school"),
  maxPark: walkField("Sizeable park"),
  maxNo2: {
    label: "Air quality (NO\u2082)",
    note: notes.no2,
    nameChoice: (ugm3: number) => `Up to ${ugm3} \u00b5g/m\u00b3`,
  },
} satisfies Record<MenuLimitKey, unknown>;

/** Choose one limit. Only links set one that the map's data can't use. */
function LimitField({
  limitKey,
  limit,
  isDisabled,
  onChange,
}: {
  readonly limitKey: MenuLimitKey;
  readonly limit: number | undefined;
  readonly isDisabled: boolean;
  readonly onChange: (limit: number | undefined) => void;
}) {
  const { label, note, nameChoice } = FIELDS[limitKey];
  const id = `area-limit-${limitKey}`;
  return (
    <div className="slider-field" data-area-limit={limitKey}>
      <div className="slider-row">
        <label htmlFor={id}>{label}</label>
        {note && <Explain name={label} note={note} />}
      </div>
      <select
        id={id}
        className="time-row__select"
        disabled={isDisabled}
        value={(!isDisabled && limit) || ""}
        onChange={({ currentTarget: { value } }) =>
          onChange(value ? Number(value) : undefined)
        }
      >
        <option value="">
          {/* Say when a link's limit has no effect, as the menu clears it. */}
          {!isDisabled
            ? "Any"
            : limit === undefined
              ? "Not available"
              : "Limit not available"}
        </option>
        {AREA_LIMIT_CHOICES[limitKey].map((choice) => (
          <option key={choice} value={choice}>
            {nameChoice(choice)}
          </option>
        ))}
      </select>
    </div>
  );
}

function AreaLimitControls({ state, handlers }: FilterProps) {
  const { areaFigures: figures, areaLimits: limits, schoolKey } = state;
  // Undefined means the data is still loading, so leave the choices usable.
  const lacks = (key: MenuLimitKey) =>
    figures === null ||
    (figures !== undefined && !findLimitColumn(figures, key, schoolKey));
  if (MENU_LIMIT_KEYS.every(lacks)) {
    return (
      <div className="area-limits">
        <p className="snap-caption">Not available in this map's data</p>
      </div>
    );
  }
  return (
    <div className="area-limits">
      <div className="area-limits__fields">
        {MENU_LIMIT_KEYS.map((key) => (
          <Fragment key={key}>
            <LimitField
              limitKey={key}
              limit={limits[key]}
              isDisabled={lacks(key)}
              onChange={(limit) => {
                const { [key]: _, ...others } = limits;
                handlers.onAreaLimitsChange?.(
                  limit === undefined ? others : { ...others, [key]: limit },
                );
              }}
            />
            {/* Keep it beside the two school limits, which it applies to. */}
            {key === "maxSecondary" &&
              !(lacks("maxPrimary") && lacks("maxSecondary")) && (
                <div className="slider-field area-limits__rating">
                  <div className="slider-row">
                    <label htmlFor="school-rating">Minimum school rating</label>
                  </div>
                  <SchoolSelect
                    part="rating"
                    known={figures?.schoolWalkMins}
                    schoolKey={schoolKey}
                    onChange={(key) => handlers.onSchoolChange?.(key)}
                    id="school-rating"
                    className="time-row__select"
                  />
                </div>
              )}
          </Fragment>
        ))}
      </div>
      <p className="snap-caption">Areas without a figure are left out.</p>
    </div>
  );
}

export const areaLimits: OptionGroup = {
  title: "Schools, parks and air",
  settings: [
    {
      // Count each limit, as they are separate choices.
      countChanged: ({ areaLimits }) =>
        MENU_LIMIT_KEYS.filter((key) => areaLimits[key] !== undefined).length,
      describe: ({ state: { areaFigures, areaLimits, schoolKey } }) =>
        describeAreaLimits(
          areaFigures,
          // The slider for the budget shows this one.
          { ...areaLimits, maxTotal: undefined },
          schoolKey,
        ),
    },
  ],
  Controls: AreaLimitControls,
};
