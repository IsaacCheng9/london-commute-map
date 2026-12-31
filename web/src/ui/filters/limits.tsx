/** Set the longest commute and the highest rent, beside how many areas fit. */
import {
  MAX_RENT_UNCAPPED_GBP,
  type ReachabilitySummary,
} from "../../map/hexLayer";
import { MAX_CUTOFF_MINS } from "../../state/urlState";
import {
  RENT_BEDROOM_BANDS,
  formatRentBedroomMetricLabel,
  formatRentBedroomShortLabel,
} from "../../worker/types";
import { Choice } from "../choice";
import { Explain } from "../explain";
import { notes } from "../figureInfo";
import { Slider } from "./fields";
import type { FilterProps, LendingProps } from "./view";
import { hasRoutingFailed } from "./words";

/** The limits themselves, which the opening screen asks for too. */
export function CommuteAndRent({ state, handlers }: FilterProps) {
  const { maxCutoffMins, maxRentGbp, rentBedrooms } = state;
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
      <Slider
        id="rent-slider"
        label={`Max ${formatRentBedroomMetricLabel(rentBedrooms)} Monthly Rent`}
        min={1000}
        max={MAX_RENT_UNCAPPED_GBP}
        step={100}
        value={maxRentGbp}
        valueText={
          maxRentGbp >= MAX_RENT_UNCAPPED_GBP
            ? "All rents"
            : `\u2264\u00a3${maxRentGbp.toLocaleString("en-GB")}/mo`
        }
        onMove={handlers.onMaxRentChange}
      />
    </>
  );
}

export function Limits({
  summary,
  isLent,
  ...props
}: LendingProps & { readonly summary: ReachabilitySummary }) {
  const { reachableHexes } = summary;
  const isUnknown = hasRoutingFailed(props.state) || props.state.loading;
  return (
    <section className="panel-section">
      {/* Keep the result in view beside the limits that change it. */}
      <div className="panel-section__row">
        <h2 className="panel-section__title">Your limits</h2>
        <div className="reach-stat">
          <strong className="reach-stat__value">
            {isUnknown ? "\u2014" : reachableHexes.toLocaleString("en-GB")}
          </strong>
          <span className="reach-stat__label">
            {reachableHexes === 1 ? "area fits" : "areas fit"}
          </span>
          <Explain
            name="areas that fit"
            note={notes.reach}
            hidden={isUnknown}
          />
        </div>
      </div>
      {!isLent && <CommuteAndRent {...props} />}
    </section>
  );
}
