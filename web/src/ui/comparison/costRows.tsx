/** List the rows for what living in each column costs a month. */
import { getCouncilTaxGbp } from "../../state/councilTax";
import {
  formatRentBedroomMetricLabel,
  getMonthlyCouncilTaxGbp,
  getRentForBand,
  isHomebound,
} from "../../worker/types";
import type { Figure } from "../figure";
import { costNote } from "../figureInfo";
import {
  describeFlatRent,
  describeFlatSize,
  describeTaxBand,
  getHost,
  nameTaxBand,
} from "../flatColumn";
import { formatHousing, formatRentTrend } from "../housing";
import {
  DEFAULT_PARKING_GBP,
  formatHomeZone,
  formatMonthlyGbp,
  getMonthlyTotal,
  getRentLeft,
  getTravelCost,
} from "../monthlyCost";
import { DEFAULT_OFFICE_DAYS } from "../officeDays";
import { buildPropertyLinks } from "../propertyLinks";
import { DEFAULT_RAILCARD } from "../railcard";
import {
  TravelMenus,
  formatTravelOptions,
  formatUnusualOptions,
  type TravelOptions,
} from "../travelMenus";
import type { Column } from "./columns";
import type { ComparisonPanelViewState } from "./panel";
import type { Row } from "./rows";

const getTravelOptions = (view: ComparisonPanelViewState): TravelOptions => ({
  officeDays: view.officeDays ?? DEFAULT_OFFICE_DAYS,
  railcard: view.railcard ?? DEFAULT_RAILCARD,
  parkingGbp: view.parkingGbp ?? DEFAULT_PARKING_GBP,
});

/** Gather the choices that a route's price depends on. */
export const getRouteOptions = (view: ComparisonPanelViewState) => ({
  ...getTravelOptions(view),
  times: view.times,
  homebound: isHomebound(view.trip),
});

const isPositive = (value: number): boolean =>
  Number.isFinite(value) && value > 0;

/** Return the rent to add up, which is a flat's own or the area's typical. */
function getRent(
  { flat, exp, cell }: Column,
  { rentBedrooms }: ComparisonPanelViewState,
): number | null {
  if (flat) return flat.rentGbp;
  const source = exp ?? cell;
  if (!source) return null;
  const rent = getRentForBand(source, rentBedrooms);
  return isPositive(rent) ? rent : null;
}

/** Say that figures from the map lack this one, but wait if there are none. */
const describeMissing = ({ exp, cell }: Column): Figure | null =>
  (exp ?? cell) ? { value: "No data", isMuted: true } : null;

function describePrice(column: Column): Figure | null {
  const { exp, cell } = column;
  const price = (exp ?? cell)?.medianPriceKGbp ?? 0;
  if (!isPositive(price)) return describeMissing(column);
  const sales = exp?.priceSalesCount ?? 0;
  const hasSales = Number.isInteger(sales) && sales > 0;
  return {
    value: formatHousing(price, "k"),
    rank: price,
    sub:
      hasSales &&
      (sales === 1 ? "1 sale" : `${sales.toLocaleString("en-GB")} sales`),
  };
}

interface Link {
  readonly label: string;
  readonly href: string;
}

function Listings({ links }: { readonly links: readonly Link[] }) {
  return (
    <div className="comparison-listings">
      {links.flatMap(({ label, href }, index) => [
        index > 0 && (
          <span
            key={`before ${label}`}
            className="comparison-listings__sep"
            aria-hidden="true"
          >
            {"\u00b7"}
          </span>
        ),
        <a
          key={label}
          className="comparison-listing-link"
          href={href}
          target="_blank"
          rel="noopener noreferrer"
        >
          {label}
        </a>,
      ])}
    </div>
  );
}

function getLinks(
  { flat, exp }: Column,
  { rentBedrooms, maxRentGbp, engineSource }: ComparisonPanelViewState,
  rentLeftGbp: number | undefined,
): readonly Link[] {
  if (flat) {
    return flat.link ? [{ label: getHost(flat.link), href: flat.link }] : [];
  }
  // Made-up rents are no reason to look at real homes.
  if (engineSource === "demo") return [];
  const outcode = exp?.neighbourhood?.outcode;
  return buildPropertyLinks(outcode, rentBedrooms, maxRentGbp, rentLeftGbp);
}

/** Return whether the data covers borough rents, even if not for each area. */
const hasRentTrend = (columns: readonly Column[]): boolean =>
  columns.some(
    ({ exp }) => exp?.neighbourhood?.boroughRentTrend !== undefined,
  );

/** Explain every figure in the group in one note. */
export const getCostNote = (
  view: ComparisonPanelViewState,
  columns: readonly Column[],
): string =>
  costNote(
    hasRentTrend(columns),
    getTravelOptions(view).railcard !== DEFAULT_RAILCARD,
  );

export function listCostRows(
  view: ComparisonPanelViewState,
  columns: readonly Column[],
  onTravelChange: ((options: Partial<TravelOptions>) => void) | undefined,
): readonly (Row | false)[] {
  const travelOptions = getTravelOptions(view);
  const routeOptions = getRouteOptions(view);
  const hasFlat = columns.some(({ flat }) => flat);

  // Work out what makes up each total before the rows, as several share them.
  const rents = columns.map((column) => getRent(column, view));
  const taxes = columns.map(({ exp }) =>
    getMonthlyCouncilTaxGbp(getCouncilTaxGbp(exp)),
  );
  const travelCosts = columns.map(({ exp }) =>
    exp ? getTravelCost(exp, view.coupleMode, routeOptions) : null,
  );
  const totals = columns.map(({ exp }, index) =>
    getMonthlyTotal(
      rents[index] ?? 0,
      getCouncilTaxGbp(exp),
      travelCosts[index]?.gbp ?? null,
    ),
  );
  // Totals made of different parts cannot be ranked against each other.
  const canRankTotals =
    new Set(totals.flatMap((total) => total?.parts ?? [])).size === 1;
  const travelLabel = `Travel${view.coupleMode ? " to both workplaces" : ""} (adult), `;

  const sizes = columns.map(({ flat }) => flat && describeFlatSize(flat));
  const trends = columns.map(({ exp }) => {
    const trend = exp?.neighbourhood?.boroughRentTrend;
    return trend ? formatRentTrend(trend) : null;
  });
  const trendMonth = trends.find((trend) => trend !== null)?.month;
  const links = columns.map((column, index) => {
    const travelGbp = travelCosts[index]?.gbp ?? null;
    const left = getRentLeft(view.maxTotalGbp, taxes[index]!, travelGbp);
    return getLinks(column, view, left);
  });

  return [
    totals.some((total) => total !== null) && {
      metric: "est-total",
      label: "Total cost",
      isKey: true,
      hint: [
        "rent + council tax + travel",
        ...formatUnusualOptions(travelOptions),
      ].join(", "),
      figures: totals.map((total, index) => {
        if (!total) return null;
        const { flat } = columns[index]!;
        return {
          value: formatMonthlyGbp(total.gbp, travelCosts[index]?.upTo),
          // The row's name lists the parts, so only say if one is missing, or
          // which band a flat's council tax is for.
          sub: (!total.complete || flat) && nameTaxBand(total.parts, flat),
          rank: canRankTotals ? total.gbp : null,
          isUnsure: !total.complete || travelCosts[index]?.upTo,
        };
      }),
    },
    {
      metric: "rent",
      // Each flat names its own bedrooms.
      label:
        view.comparedHexIds.length > 0
          ? `${formatRentBedroomMetricLabel(view.rentBedrooms)} Rent`
          : "Rent",
      isKey: true,
      figures: columns.map((column, index) => {
        const rent = rents[index] ?? null;
        if (rent === null) return describeMissing(column);
        const { flat, typical } = column;
        return {
          value: formatMonthlyGbp(rent),
          sub: flat && describeFlatRent(flat, typical),
          rank: rent,
        };
      }),
    },
    sizes.some(Boolean) && {
      metric: "flat-size",
      label: "Rent per m\u00b2",
      figures: sizes.map((size) =>
        size
          ? { value: size.text, sub: size.sub, rank: size.rank }
          : { value: "\u2014" },
      ),
    },
    hasRentTrend(columns) && {
      metric: "rent-trend",
      label: `Borough rents${trendMonth ? ` (to ${trendMonth})` : ""}`,
      empty: "Not available",
      figures: trends.map(
        (trend) => trend && { value: trend.fiveYear, sub: trend.oneYear },
      ),
    },
    travelCosts.some(Boolean) && {
      metric: "travel",
      label: travelLabel + formatTravelOptions(travelOptions),
      labelContent: onTravelChange && (
        <>
          {travelLabel}
          <TravelMenus options={travelOptions} onChange={onTravelChange} />
        </>
      ),
      figures: travelCosts.map(
        (travel) =>
          travel && {
            value:
              travel.gbp === null
                ? "No price"
                : formatMonthlyGbp(travel.gbp, travel.upTo),
            sub: travel.note,
            rank: travel.gbp,
          },
      ),
    },
    travelCosts.some(Boolean) && {
      metric: "fare-zone",
      label: "Home station zone",
      figures: columns.map(({ exp }) => {
        const zone = exp ? formatHomeZone(exp) : null;
        return zone === null ? null : { value: zone };
      }),
    },
    taxes.some((tax) => tax !== null) && {
      metric: "council-tax",
      // Each column names its own band once a flat may have another.
      label: hasFlat ? "Council tax" : "Council tax (Band D)",
      empty: "No data",
      figures: taxes.map((tax, index) =>
        tax === null
          ? null
          : {
              value: formatMonthlyGbp(tax),
              sub: hasFlat && describeTaxBand(columns[index]!.flat),
              rank: tax,
            },
      ),
    },
    {
      metric: "price",
      label: "Sold Price",
      figures: columns.map(describePrice),
    },
    links.some(({ length }) => length > 0) && {
      metric: "listings",
      label: "Listings",
      cellClassName: "comparison-cell--listings",
      figures: links.map((list) =>
        list.length > 0 ? { value: <Listings links={list} /> } : null,
      ),
    },
    columns.some(({ flat }) => flat?.notes) && {
      metric: "flat-notes",
      label: "Your notes",
      isKey: true,
      figures: columns.map(({ flat }) => ({ value: flat?.notes ?? "" })),
    },
  ];
}
