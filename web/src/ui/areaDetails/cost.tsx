/** The Monthly cost section: rent, council tax and travel, and sold prices. */
import type { ReactNode } from "react";
import type { AreaDetailsView } from "../../app/areaDetails";
import { formatRentBedroomMetricLabel } from "../../worker/types";
import { Explain } from "../explain";
import { notes } from "../figureInfo";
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
          <Explain
            name="rent"
            note={trend ? `${notes.rent}\n\n${notes.rentTrend}` : notes.rent}
          />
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
          <Explain name="sold price" note={notes.price} />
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
  name,
  explanation,
}: {
  readonly className?: string;
  readonly label: ReactNode;
  readonly value: string;
  readonly sub?: string | false;
  readonly note?: string | undefined;
  /** What the explanation is of, and its words. */
  readonly name: string;
  readonly explanation: string;
}) {
  return (
    <div className={className}>
      <span className="tax-metric__label">{label}</span>
      <div className="tax-metric__row">
        <strong className="tax-metric__value">{value}</strong>
        {sub && <span className="tax-metric__sub">{sub}</span>}
        <Explain name={name} note={explanation} />
      </div>
      {note && <span className="tax-metric__meta">{note}</span>}
    </div>
  );
}

function TaxAndTravel({
  view,
  costs: { monthlyTax, travel },
}: {
  readonly view: AreaDetailsView;
  readonly costs: AreaCosts;
}) {
  const bandD = view.details.neighbourhood?.councilTaxBandDGbp;
  const hasTax = bandD !== undefined && monthlyTax !== null;
  return (
    <section className="inspector-section inspector-tax">
      <TaxMetric
        label="Council Tax (Band D)"
        value={hasTax ? formatMonthlyGbp(monthlyTax) : "No data"}
        sub={hasTax && ` \u00b7 \u00a3${bandD.toLocaleString("en-GB")}/yr`}
        name="council tax"
        explanation={notes.tax}
      />
      <TaxMetric
        className="tax-metric tax-metric--travel"
        label={`Travel${view.pinB ? " to Both Workplaces" : ""} (Adult)`}
        value={
          travel.gbp === null
            ? "No price"
            : formatMonthlyGbp(travel.gbp, travel.upTo)
        }
        note={travel.note}
        name="travel"
        explanation={[
          notes.travel,
          ...(view.travel.railcard === DEFAULT_RAILCARD ? [] : [notes.railcard]),
          notes.zone,
        ].join("\n\n")}
      />
    </section>
  );
}

/** Let the reader change office days and railcard below the cost grid. */
function TravelAssumptions({
  view,
  onTravelChange,
}: {
  readonly view: AreaDetailsView;
  readonly onTravelChange: AreaActions["onTravelChange"];
}) {
  return (
    <div className="cost-assumptions">
      <span className="cost-assumptions__label">Travel assumes</span>
      <span className="cost-assumptions__menus">
        <TravelMenus options={view.travel} onChange={onTravelChange} />
      </span>
    </div>
  );
}

const COST_COLOURS = {
  rent: "#0b6e6e",
  tax: "#d98a12",
  travel: "#7b4b94",
} as const;

interface CostPart {
  readonly key: "rent" | "tax" | "travel";
  readonly label: string;
  readonly missingLabel: string;
  readonly gbp: number | null;
  readonly upTo: boolean;
  readonly colour: string;
}

/** Build the structured rent, council tax, and travel cost entries. */
function listCostParts({ rent, monthlyTax, travel }: AreaCosts): CostPart[] {
  return [
    {
      key: "rent",
      label: "Rent",
      missingLabel: "rent",
      gbp: rent,
      upTo: false,
      colour: COST_COLOURS.rent,
    },
    {
      key: "tax",
      label: "Tax",
      missingLabel: "council tax",
      gbp: monthlyTax,
      upTo: false,
      colour: COST_COLOURS.tax,
    },
    {
      key: "travel",
      label: "Travel",
      missingLabel: "travel",
      gbp: travel.gbp,
      upTo: Boolean(travel.upTo),
      colour: COST_COLOURS.travel,
    },
  ];
}

/** Format a single monthly amount without the trailing /mo suffix. */
function formatPartAmount(gbp: number, upTo: boolean): string {
  return formatMonthlyGbp(gbp, upTo).replace("/mo", "").replace("Up", "up");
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
      : `${label} ${formatPartAmount(gbp, Boolean(upTo))}`,
  );
}

/** Build the stacked proportional bar and colour key when 2+ positive parts exist. */
function buildCostSummaryContent(
  costs: AreaCosts,
  unusualOptions: readonly string[],
): ReactNode | undefined {
  const items = listCostParts(costs);
  const positive = items.filter(
    (item): item is CostPart & { readonly gbp: number } =>
      item.gbp !== null && item.gbp > 0,
  );
  if (positive.length < 2) return undefined;
  return (
    <span className="mv-cost-summary">
      <span className="mv-cost-bar" aria-hidden="true">
        {positive.map(({ key, label, gbp, upTo, colour }) => (
          <span
            key={key}
            className="mv-cost-bar__seg"
            data-cost-part={key}
            style={{ flexGrow: gbp, backgroundColor: colour }}
            title={`${label}: ${formatPartAmount(gbp, upTo)}`}
          />
        ))}
      </span>
      <span className="mv-cost-legend">
        {items.map(({ key, label, missingLabel, gbp, upTo, colour }) =>
          gbp === null ? (
            <span key={key} className="mv-cost-key mv-cost-key--missing">
              {`no ${missingLabel} figure`}
            </span>
          ) : (
            <span key={key} className="mv-cost-key" data-cost-part={key}>
              {gbp > 0 && (
                <span
                  className="mv-swatch"
                  style={{ backgroundColor: colour }}
                  aria-hidden="true"
                />
              )}
              {`${label} ${formatPartAmount(gbp, upTo)}`}
            </span>
          ),
        )}
        {unusualOptions.length > 0 && (
          <span className="mv-cost-note">{unusualOptions.join(", ")}</span>
        )}
      </span>
    </span>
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
  const unusual = travel.gbp === null ? [] : formatUnusualOptions(options);
  const summaryValue = total
    ? formatMonthlyGbp(total.gbp, travel.upTo && travel.gbp !== null)
    : "";
  return {
    key: "cost",
    title: total?.complete === false ? "Partial monthly cost" : "Monthly cost",
    line: [parts.join(" \u00b7 "), ...unusual].join(", "),
    summaryContent: buildCostSummaryContent(costs, unusual),
    value: summaryValue,
    note: notes.total,
    content: (
      <>
        {housing}
        <TaxAndTravel view={view} costs={costs} />
        <TravelAssumptions view={view} onTravelChange={onTravelChange} />
      </>
    ),
  };
}
