/** The Monthly cost section: rent, council tax and travel, and sold prices. */
import type { ReactNode } from "react";
import type { AreaDetailsView } from "../../app/areaDetails";
import { formatRentBedroomMetricLabel } from "../../worker/types";
import { costNote } from "../figureInfo";
import {
  formatHousing,
  formatRentTrend,
  formatSoldPriceSample,
} from "../housing";
import { formatMonthlyGbp } from "../monthlyCost";
import { DEFAULT_RAILCARD } from "../railcard";
import { TravelMenus, formatUnusualOptions } from "../travelMenus";
import { getTravelOptions, type AreaCosts } from "./figures";
import { LOADING, loadingSection, type Section } from "./fold";
import type { AreaActions } from "./panel";

/** Say how rents have changed, or nothing if the data leaves that out. */
function describeRentTrend({ details }: AreaDetailsView): string | undefined {
  const trend = details.neighbourhood?.boroughRentTrend;
  if (trend === undefined) return undefined;
  const change = trend && formatRentTrend(trend);
  if (!change) return "Borough rents: not available";
  // Keep the month together when the figures fill the first line.
  const month = `(to ${change.month})`.replaceAll(" ", "\u00a0");
  return `Borough rents: ${change.fiveYear} \u00b7 ${change.oneYear} ${month}`;
}

function Housing({
  view,
  rent,
}: {
  readonly view: AreaDetailsView;
  readonly rent: number | null;
}) {
  const { details, rentBedrooms, engineSource } = view;
  const { medianPriceKGbp } = details;
  const kind = engineSource === "demo" ? "Illustrative" : "Typical";
  const trend = describeRentTrend(view);
  const sample =
    Number.isFinite(medianPriceKGbp) &&
    medianPriceKGbp > 0 &&
    formatSoldPriceSample(details.priceSalesCount, details.lastSoldDays);
  return (
    <section className="inspector-section inspector-housing">
      <div className="housing-metric">
        <span className="housing-metric__label">
          {`${kind} ${formatRentBedroomMetricLabel(rentBedrooms)} Rent`}
        </span>
        <strong className="housing-metric__value">
          {formatHousing(rent ?? 0, "/mo")}
        </strong>
        {trend && (
          <span className="housing-metric__meta" data-metric="rent-trend">
            {trend}
          </span>
        )}
      </div>
      <div className="housing-metric">
        <span className="housing-metric__label">
          {`${kind} Sold Price (all types)`}
        </span>
        <strong className="housing-metric__value">
          {formatHousing(medianPriceKGbp, "k")}
        </strong>
        {sample && <span className="housing-metric__meta">{sample}</span>}
      </div>
    </section>
  );
}

function TaxMetric({
  className = "tax-metric",
  label,
  value,
  sub,
  note,
}: {
  readonly className?: string;
  readonly label: ReactNode;
  readonly value: string;
  readonly sub?: string | false;
  readonly note?: string | undefined;
}) {
  return (
    <div className={className}>
      <span className="tax-metric__label">{label}</span>
      <div className="tax-metric__row">
        <strong className="tax-metric__value">{value}</strong>
        {sub && <span className="tax-metric__sub">{sub}</span>}
      </div>
      {note && <span className="tax-metric__meta">{note}</span>}
    </div>
  );
}

function TaxAndTravel({
  view,
  costs: { monthlyTax, travel },
  onTravelChange,
}: {
  readonly view: AreaDetailsView;
  readonly costs: AreaCosts;
  readonly onTravelChange: AreaActions["onTravelChange"];
}) {
  const bandD = view.details.neighbourhood?.councilTaxBandDGbp;
  const hasTax = bandD !== undefined && monthlyTax !== null;
  return (
    <section className="inspector-section inspector-tax">
      <TaxMetric
        label="Council Tax (Band D)"
        value={hasTax ? formatMonthlyGbp(monthlyTax) : "No data"}
        sub={hasTax && ` \u00b7 \u00a3${bandD.toLocaleString("en-GB")}/yr`}
      />
      <TaxMetric
        className="tax-metric tax-metric--travel"
        label={
          <>
            {`Travel${view.pinB ? " to Both Workplaces" : ""} (Adult), `}
            <TravelMenus options={view.travel} onChange={onTravelChange} />
          </>
        }
        value={
          travel.gbp === null
            ? "No price"
            : formatMonthlyGbp(travel.gbp, travel.upTo)
        }
        note={travel.note}
      />
    </section>
  );
}

/** Give each part of the total in a few words, or say that it isn't known. */
function describeParts({ rent, monthlyTax, travel }: AreaCosts): string[] {
  const parts = [
    ["Rent", rent, false],
    ["Council tax", monthlyTax, false],
    ["Travel", travel.gbp, travel.upTo],
  ] as const;
  return parts.map(([label, gbp, upTo]) =>
    gbp === null
      ? `no ${label.toLowerCase()} figure`
      : `${label} ${formatMonthlyGbp(gbp, upTo).replace("/mo", "").replace("Up", "up")}`,
  );
}

/** Total the rent, council tax and travel, and list each one. */
export function getCostSection(
  view: AreaDetailsView,
  costs: AreaCosts,
  { onTravelChange }: AreaActions,
): Section {
  const parts = describeParts(costs);
  const housing = <Housing view={view} rent={costs.rent} />;
  if (view.details.loading) {
    // Only the rent is known yet.
    return loadingSection("cost", "Monthly cost", {
      line: `${parts[0]} \u00b7 ${LOADING}`,
      content: housing,
    });
  }
  const { travel, total } = costs;
  const options = getTravelOptions(view);
  const trend = view.details.neighbourhood?.boroughRentTrend;
  return {
    key: "cost",
    title: total?.complete === false ? "Partial monthly cost" : "Monthly cost",
    line: [
      parts.join(" \u00b7 "),
      ...(travel.gbp === null ? [] : formatUnusualOptions(options)),
    ].join(", "),
    note: costNote(trend !== undefined, options.railcard !== DEFAULT_RAILCARD),
    content: (
      <>
        {housing}
        <TaxAndTravel
          view={view}
          costs={costs}
          onTravelChange={onTravelChange}
        />
      </>
    ),
  };
}
