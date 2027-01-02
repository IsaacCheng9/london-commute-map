/** Answer first: a scannable 2-metric hero strip above the area's sections. */
import "./verdictHero.css";
import type { AreaDetailsView } from "../../app/areaDetails";
import { describeArea } from "../../map/areaDescription";
import { getModeMinutes } from "../../worker/types";
import { classNames } from "../classNames";
import { Explain } from "../explain";
import {
  describeCommuteHero,
  describeCostHero,
  describeLimits,
} from "./answerText";
import type { AreaCosts } from "./figures";
import {
  getCommutePercentile,
  getRentPercentile,
  getTotalPercentile,
  type PercentileDotInfo,
} from "./percentiles";

function PercentileDot({
  dot,
  metric,
}: {
  readonly dot: PercentileDotInfo | null;
  readonly metric: "commute" | "rent" | "total";
}) {
  if (!dot) return null;
  return (
    <span
      className="verdict-dot"
      data-percentile-metric={metric}
      data-percentile-band={dot.band}
      style={{ backgroundColor: dot.color }}
      role="img"
      aria-label={dot.title}
      title={dot.title}
    />
  );
}

export function Answer({
  view,
  costs,
}: {
  readonly view: AreaDetailsView;
  readonly costs: AreaCosts;
}) {
  const { areaFigures, schoolKey, cells, areaTotals, mode, rentBedrooms } =
    view;
  const { loading, h3Index, crime } = view.details;
  const limits = describeLimits(view, costs);
  const commute = describeCommuteHero(view);
  const cost = describeCostHero(view, costs);
  const activeMins = getModeMinutes(view.details, mode);
  const commuteDot = getCommutePercentile(cells, mode, activeMins);
  const costDot = cost.isTotalPrimary
    ? loading || !costs.total?.complete
      ? null
      : getTotalPercentile(areaTotals, costs.total.gbp)
    : getRentPercentile(cells, mode, rentBedrooms, costs.rent);
  // Wait for the area's crime, or the words would change as it arrives.
  const standsOut = loading
    ? ""
    : areaFigures && describeArea(areaFigures, h3Index, schoolKey, crime);
  const showLimitsNote =
    limits !== null && (limits.isMissed === true || limits.isAddingBuses === true);

  return (
    <section className="area-answer">
      {showLimitsNote && (
        <p
          className={classNames(
            "area-answer__limits",
            limits.isMissed && "is-missed",
            limits.isAddingBuses && "is-pending",
          )}
        >
          {limits.text}
        </p>
      )}
      <div className="verdict-hero">
        <div className="verdict-tile area-answer__commute">
          <span className="verdict-tile__label">{commute.label}</span>
          <div className="verdict-tile__primary">
            <PercentileDot dot={commuteDot} metric="commute" />
            <strong
              className={classNames(
                "verdict-tile__value",
                commute.isDual && "is-compact",
                commute.isUnavailable && "is-missing",
              )}
              title={commute.primaryTitle}
            >
              {commute.primary}
            </strong>
          </div>
          {commute.secondary && (
            <span className="verdict-tile__sub">{commute.secondary}</span>
          )}
        </div>
        <div
          className="verdict-tile area-answer__cost"
          data-cost-primary={cost.isTotalPrimary ? "total" : "rent"}
        >
          <div className="verdict-tile__label-row">
            <span className="verdict-tile__label">{cost.label}</span>
            {cost.isTotalPrimary && cost.showTotalNote && (
              <Explain name="monthly total" note={cost.totalNote} />
            )}
          </div>
          <div className="verdict-tile__primary">
            <PercentileDot
              dot={costDot}
              metric={cost.isTotalPrimary ? "total" : "rent"}
            />
            <strong
              className={classNames(
                "verdict-tile__value",
                cost.isPrimaryLong && "is-compact",
                cost.isPrimaryLoading && "loading-mark",
                cost.isPrimaryMissing && "is-missing",
              )}
            >
              {cost.primaryAmount}
              {cost.primaryUnit && (
                <span className="verdict-tile__unit">{cost.primaryUnit}</span>
              )}
            </strong>
          </div>
          <span className="verdict-tile__sub">
            <span
              className={classNames(
                cost.isTotalPrimary
                  ? "verdict-tile__rent"
                  : "verdict-tile__total",
                cost.isSecondaryLoading && "loading-mark",
                cost.isSecondaryMissing && "is-missing",
              )}
            >
              {cost.secondaryText}
            </span>
            {!cost.isTotalPrimary && cost.showTotalNote && (
              <Explain name="monthly total" note={cost.totalNote} />
            )}
          </span>
        </div>
      </div>
      {/* Keep room for it meanwhile, as most areas have a sentence. */}
      {loading && areaFigures !== null && (
        <p className="area-answer__stands-out is-loading" />
      )}
      {standsOut && <p className="area-answer__stands-out">{standsOut}.</p>}
    </section>
  );
}
