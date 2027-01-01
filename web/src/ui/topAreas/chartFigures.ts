/** Work out what the chart shows, from the same areas as the map. */
import { NO_TOTALS_TITLE, lacksTotals } from "../../map/areaLimits";
import type { HexFeatureProperties } from "../../map/hexLayer";
import type { AppState } from "../../state/appState";
import { formatReliabilityLabel } from "../../worker/types";
import { labelArea } from "../areaName";
import { formatMonthlyGbp } from "../monthlyCost";
import type { AreaRow } from "./areaRows";
import {
  describeDeals,
  findBestDeals,
  formatSaving,
  type ChartDot,
} from "./deals";

export interface ChartView
  extends Pick<
    AppState,
    | "areaFigures"
    | "cells"
    | "coupleMode"
    | "loading"
    | "maxCutoffMins"
    | "mode"
  > {
  /** What the map last drew for each cell, in the same order. */
  readonly hexes: readonly HexFeatureProperties[];
}

export interface ChartFigures {
  readonly dots: readonly ChartDot[];
  readonly deals: readonly ChartDot[];
  readonly maxMins: number;
  readonly summary: string;
  readonly xLabel: string;
  readonly count: string;
}

export function getChartFigures(view: ChartView): ChartFigures {
  const { cells, hexes } = view;
  const areas = hexes.flatMap((hex, i): ChartDot[] => {
    if (!hex.fits) return [];
    const { bestStationName, nearestStationName } = cells[i]!;
    const station = bestStationName || nearestStationName;
    const { h3Index, activeMins: mins, totalGbp: gbp, totalUpTo: upTo } = hex;
    return [{ h3Index, mins, gbp, upTo, station }];
  });
  const dots = areas.filter(({ gbp }) => gbp > 0);
  const deals = findBestDeals(dots);
  const isWaiting =
    view.loading ||
    hexes.length < cells.length ||
    hexes[0]?.totalGbp === -1;
  const summary = lacksTotals(view.areaFigures)
    ? `${NO_TOTALS_TITLE}.`
    : isWaiting
      ? "Working out what every area costs\u2026"
      : dots.length === 0
        ? "No area with a known total cost matches your filters."
        : describeDeals(deals);
  const day = formatReliabilityLabel(view.mode).replace("day", "Day");
  const missing = areas.length - dots.length;
  return {
    dots,
    deals,
    maxMins: view.maxCutoffMins,
    summary,
    xLabel: `${view.coupleMode ? "Longer Commute" : "Commute"} in Minutes (${day})`,
    count: `${dots.length.toLocaleString("en-GB")} areas shown. ${missing.toLocaleString("en-GB")} left out, as their rent, council tax or fare isn't known.`,
  };
}

/** Describe a deal, and what it saves over the quicker one before it. */
export function describeDeal(deal: ChartDot, last?: ChartDot): AreaRow {
  return {
    ...labelArea(deal.h3Index, deal.station),
    facts: [
      { id: "commute", text: `${deal.mins} min` },
      last !== undefined && {
        id: "step",
        text: `${deal.mins - last.mins} min more, ${formatSaving(last, deal)} less`,
      },
    ],
    costs: [{ id: "total", text: formatMonthlyGbp(deal.gbp, deal.upTo) }],
  };
}
