/** Set the longest commute and the highest rent or total, beside how many areas fit. */
import { useRef, type ReactNode } from "react";
import { NO_TOTALS_TITLE, lacksTotals } from "../../map/areaLimits";
import {
  MAX_RENT_UNCAPPED_GBP,
  type ReachabilitySummary,
} from "../../map/hexLayer";
import { areBusesComing } from "../../state/appState";
import { MAX_CUTOFF_MINS } from "../../state/urlState";
import {
  RENT_BEDROOM_BANDS,
  formatRentBedroomMetricLabel,
  formatRentBedroomShortLabel,
} from "../../worker/types";
import { Choice } from "../choice";
import { Explain } from "../explain";
import { notes } from "../figureInfo";
import type { LooserLimits as Looser } from "../findLooserLimits";
import { LooserLimits } from "../looserLimits";
import { TravelMenus } from "../travelMenus";
import { Slider } from "./fields";
import type { FilterProps, LendingProps } from "./view";
import { hasRoutingFailed } from "./words";

/** Set the highest rent, or the highest total if the budget covers more. */
function Budget({
  state,
  handlers,
  bedrooms,
}: Pick<FilterProps, "state" | "handlers"> & {
  readonly bedrooms: ReactNode;
}) {
  const { maxRentGbp, areaLimits, officeDays, railcard, parkingGbp } = state;
  const { maxTotal = MAX_RENT_UNCAPPED_GBP, ...otherLimits } = areaLimits;
  // Keep a link's total limit, but don't offer to change one with no effect.
  const isUnavailable = lacksTotals(state.areaFigures);
  const isTotal = state.isTotalBudget && !isUnavailable;
  const hasRentLimit = maxRentGbp < MAX_RENT_UNCAPPED_GBP;
  const limitTotal = (gbp: number) =>
    gbp < MAX_RENT_UNCAPPED_GBP ? { ...otherLimits, maxTotal: gbp } : otherLimits;
  const value = isTotal ? maxTotal : maxRentGbp;
  const size = formatRentBedroomMetricLabel(state.rentBedrooms);
  return (
    <>
      <Slider
        id="rent-slider"
        label={
          <>
            {"Max "}
            <span className="budget-slider__size">{`${size} Monthly `}</span>
            {isTotal ? "Total" : "Rent"}
          </>
        }
        headerSlot={bedrooms}
        rowClassName="slider-row--budget"
        min={1000}
        max={MAX_RENT_UNCAPPED_GBP}
        step={50}
        value={value}
        valueText={
          value < MAX_RENT_UNCAPPED_GBP
            ? `\u2264\u00a3${value.toLocaleString("en-GB")}/mo`
            : isTotal
              ? "Any total"
              : "All rents"
        }
        onMove={(gbp) =>
          isTotal
            ? handlers.onAreaLimitsChange?.(limitTotal(gbp))
            : handlers.onMaxRentChange(gbp)
        }
      />
      <div className="budget">
        <label className="budget__tick">
          <input
            type="checkbox"
            checked={isTotal}
            disabled={isUnavailable}
            onChange={({ currentTarget: { checked } }) =>
              // Move the amount to the limit it is now for.
              handlers.onBudgetChange?.({
                isTotalBudget: checked,
                areaLimits: checked ? limitTotal(maxRentGbp) : otherLimits,
                maxRentGbp: checked
                  ? MAX_RENT_UNCAPPED_GBP
                  : hasRentLimit
                    ? maxRentGbp
                    : maxTotal,
              })
            }
          />
          Include council tax and travel
        </label>
        {isUnavailable && <p>{NO_TOTALS_TITLE}</p>}
        {isTotal && (
          <p>
            <TravelMenus
              options={{ officeDays, railcard, parkingGbp }}
              onChange={(options) => handlers.onTravelChange?.(options)}
            />
            . Bills are extra.{" "}
            <Explain name="total cost" note={notes.areaTotal} />
          </p>
        )}
        {/* Only a link can hold both limits. */}
        {isTotal && hasRentLimit && (
          <p>
            {`Rent alone up to \u00a3${maxRentGbp.toLocaleString("en-GB")}. `}
            <button
              type="button"
              className="home-link"
              aria-label="Remove the rent limit"
              onClick={() => {
                // The button is about to go, so move on to the slider.
                document.getElementById("rent-slider")!.focus();
                handlers.onMaxRentChange(MAX_RENT_UNCAPPED_GBP);
              }}
            >
              Remove
            </button>
          </p>
        )}
      </div>
    </>
  );
}

/** The limits themselves, which the opening screen asks for too. */
export function CommuteAndRent({ state, handlers }: FilterProps) {
  const { maxCutoffMins, rentBedrooms } = state;
  const bedrooms = (
    <div
      className="segmented-control segmented-control--bedrooms"
      role="group"
      aria-label="Property size for monthly rent"
    >
      {RENT_BEDROOM_BANDS.map((band) => (
        <Choice
          key={band}
          className="segmented-control__btn"
          isChosen={band === rentBedrooms}
          onClick={() => handlers.onRentBedroomsChange(band)}
        >
          {formatRentBedroomShortLabel(band)}
        </Choice>
      ))}
    </div>
  );
  return (
    <>
      <Slider
        id="cutoff-slider"
        label="Max Commute"
        title="Max Commute Cutoff"
        min={15}
        max={MAX_CUTOFF_MINS}
        step={5}
        value={maxCutoffMins}
        valueText={`${maxCutoffMins} mins`}
        onMove={handlers.onCutoffChange}
      />
      <Budget state={state} handlers={handlers} bedrooms={bedrooms} />
    </>
  );
}

export function Limits({
  summary,
  looser,
  isLent,
  ...props
}: LendingProps & {
  readonly summary: ReachabilitySummary;
  readonly looser: Looser | undefined;
}) {
  const countRef = useRef<HTMLDivElement>(null);
  const { reachableHexes } = summary;
  const isUnknown = hasRoutingFailed(props.state) || props.state.loading;
  return (
    <section className="panel-section">
      {/* Keep the result in view beside the limits that change it. */}
      <div className="panel-section__row">
        <h2 className="panel-section__title">Your limits</h2>
        <div ref={countRef} className="reach-stat" tabIndex={-1}>
          <strong className="reach-stat__value">
            {isUnknown ? "\u2014" : reachableHexes.toLocaleString("en-GB")}
          </strong>
          <span className="reach-stat__label">
            {reachableHexes === 1 ? "area fits" : "areas fit"}
            {!isUnknown && areBusesComing(props.state) && " so far"}
          </span>
          <Explain
            name="areas that fit"
            note={notes.reach}
            hidden={isUnknown}
          />
        </div>
      </div>
      {!isLent && <CommuteAndRent {...props} />}
      {/* Stay below the sliders, so that neither moves while being dragged. */}
      {!isLent && looser && (
        <LooserLimits
          looser={looser}
          onLoosen={(settings) => {
            // The button is about to go, so move on to the count.
            countRef.current!.focus();
            props.handlers.onLoosen?.(settings);
          }}
        />
      )}
    </section>
  );
}
