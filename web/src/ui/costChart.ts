import { NO_TOTALS_TITLE, lacksTotals } from "../map/areaLimits";
import type { HexFeatureProperties } from "../map/hexLayer";
import type { AppState } from "../state/appState";
import { formatReliabilityLabel } from "../worker/types";
import { tidyAreaName } from "./areaName";
import "./costChart.css";
import { explain } from "./figureInfo";
import { formatMonthlyGbp } from "./monthlyCost";

/** Few enough to list on a phone. */
const MAX_DEALS = 5;
/** Ignore a lone hexagon by a station but just inside a cheaper borough. */
const MIN_AREAS = 3;
/** Ignore small savings, as rents are estimates for a whole district. */
const MIN_SAVING_GBP = 50;
const MIN_SAVING_PER_MIN_GBP = 5;
/** Treat commutes closer than this as much the same. */
const MIN_GAP_MINS = 5;

const NOTE = `Each dot is an area on the map. The numbered best deals are the quickest places at each price, where at least ${MIN_AREAS} areas around the station do as well. A longer commute must save at least \u00a3${MIN_SAVING_GBP} a month, and \u00a3${MIN_SAVING_PER_MIN_GBP} for each extra minute. Rents are estimates for a whole borough or postcode district, so savings are only a rough guide.`;

export interface ChartDot {
  readonly h3Index: string;
  readonly mins: number;
  readonly gbp: number;
  readonly upTo: boolean;
  readonly station?: string;
}

/** Pick the quickest places at each price, where every step saves enough. */
export function findBestDeals(dots: readonly ChartDot[]): ChartDot[] {
  const cheapest = new Map<string, number[]>();
  const steps: ChartDot[] = [];
  // Sort by time, cost and position as one number, as comparing dots is slow.
  const keys = dots.map(({ mins, gbp }, i) => (mins * 1e5 + gbp) * 1e5 + i);
  for (const key of Float64Array.from(keys).sort()) {
    const dot = dots[key % 1e5]!;
    if (!dot.station) continue;
    const nearby = [...(cheapest.get(dot.station) ?? []), dot.gbp];
    nearby.sort((a, b) => a - b).splice(MIN_AREAS);
    cheapest.set(dot.station, nearby);
    if (nearby.length < MIN_AREAS || dot.gbp < nearby.at(-1)!) continue;
    const last = steps.at(-1) ?? { mins: dot.mins, gbp: Infinity };
    const needed = (dot.mins - last.mins) * MIN_SAVING_PER_MIN_GBP;
    if (last.gbp - dot.gbp >= Math.max(MIN_SAVING_GBP, needed)) steps.push(dot);
  }
  // Keep the cheaper of two close deals, and space them out until they fit.
  for (let gap = MIN_GAP_MINS; ; gap += 1) {
    const deals: ChartDot[] = [];
    for (const step of [...steps].reverse()) {
      if (!deals[0] || deals[0].mins - step.mins >= gap) deals.unshift(step);
    }
    if (deals.length <= MAX_DEALS) return deals;
  }
}

/** Name the station or bus stop that an area uses. */
const formatPlace = ({ station = "" }: ChartDot) => tidyAreaName(station);

/** Format what a step saves, to the nearest 10 pounds. */
const formatSaving = (from: ChartDot, to: ChartDot) =>
  `\u00a3${(Math.round((from.gbp - to.gbp) / 10) * 10).toLocaleString("en-GB")}`;

/** Describe the longer commute that saves the most for each minute. */
export function describeDeals(deals: readonly ChartDot[]): string {
  const [first] = deals;
  if (!first) return "There are too few areas here to pick out the best deals.";
  const steps = deals.slice(1).map((to, i) => {
    const from = deals[i]!;
    return { from, to, rate: (from.gbp - to.gbp) / (to.mins - from.mins) };
  });
  const [best] = steps.sort((a, b) => b.rate - a.rate);
  if (!best) {
    return `Within your limits, a longer commute doesn't save much. The best deal is ${first.mins} min, near ${formatPlace(first)}.`;
  }
  const { from, to } = best;
  return `${to.mins - from.mins} more minutes saves about ${formatSaving(from, to)} a month: ${to.mins} min near ${formatPlace(to)}, against ${from.mins} min near ${formatPlace(from)}.`;
}

/** Chart commute against total cost, in place of the Top areas list. */
export class CostChart {
  private readonly root = document.createElement("div");
  private readonly canvas: HTMLCanvasElement;
  private view?: AppState & { hexes: readonly HexFeatureProperties[] };
  private dots: ChartDot[] = [];
  private deals: ChartDot[] = [];
  private toXY = (_: ChartDot): [x: number, y: number] => [0, 0];

  /** Ask for totals with onShow, as nothing prices areas until it is open. */
  constructor(
    private readonly drawer: HTMLElement,
    private readonly onShow: () => void,
    private readonly onPick: (h3Index: string) => void,
  ) {
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "shortlist-export-btn cost-chart-toggle";
    toggle.textContent = "Show chart";
    toggle.addEventListener("click", () => {
      const open = drawer.classList.toggle("shortlist-drawer--chart");
      toggle.textContent = open ? "Show list" : "Show chart";
      this.setTall(open);
      this.show();
    });
    drawer.querySelector(".shortlist-drawer__close")!.before(toggle);

    this.root.className = "cost-chart";
    this.root.innerHTML = `<p class="cost-chart__summary" role="status"></p><div><p class="cost-chart__y">Total Monthly Cost</p><canvas role="img"></canvas><p class="cost-chart__x"></p><p class="cost-chart__count"></p><ol class="shortlist-list" aria-label="Best deals"></ol></div>`;
    drawer.append(this.root);
    explain(this.find(".cost-chart__y"), NOTE, "this chart");
    this.canvas = this.root.querySelector("canvas")!;
    this.canvas.addEventListener("click", (event) => {
      const dot = this.findDot(event as PointerEvent);
      if (dot) onPick(dot.h3Index);
    });
    new ResizeObserver(() => this.draw()).observe(this.canvas);
  }

  /** Whether the chart is on screen, so that it needs totals. */
  public get shown(): boolean {
    return this.drawer.matches(".shortlist-drawer--chart:not([hidden])");
  }

  public show(): void {
    if (!this.shown) return;
    this.setTall(true);
    this.update(this.view);
    this.onShow();
  }

  /** Cover a phone's map, which the chart doesn't need. */
  private setTall(tall: boolean): void {
    const handle = this.drawer.querySelector<HTMLElement>(".sheet-handle");
    if (handle?.getAttribute("aria-pressed") === String(!tall)) handle.click();
  }

  /** Show the same areas and figures as the map, given what it last drew. */
  public update(view: CostChart["view"]): void {
    this.view = view;
    if (!view || !this.shown) return;
    const areas = view.hexes.flatMap((hex, i): ChartDot[] => {
      if (!hex.reachable || !hex.withinBudget) return [];
      const { bestStationName, nearestStationName } = view.cells[i]!;
      const station = bestStationName || nearestStationName;
      const { h3Index, activeMins: mins, totalGbp: gbp, totalUpTo: upTo } = hex;
      return [{ h3Index, mins, gbp, upTo, station }];
    });
    this.dots = areas.filter(({ gbp }) => gbp > 0);
    this.deals = findBestDeals(this.dots);
    const { length } = this.dots;
    const summary = lacksTotals(view.areaFigures)
      ? `${NO_TOTALS_TITLE}.`
      : view.loading ||
          view.hexes.length < view.cells.length ||
          view.hexes[0]?.totalGbp === -1
        ? "Working out what every area costs\u2026"
        : length === 0
          ? "No area with a known total cost matches your filters."
          : describeDeals(this.deals);
    const heading = this.find(".cost-chart__summary");
    // Screen readers may repeat even the same words when they are set again.
    if (heading.textContent !== summary) heading.textContent = summary;
    this.find("div").hidden = length === 0;
    this.canvas.setAttribute("aria-label", `Commute against cost. ${summary}`);
    this.find(".cost-chart__x").textContent =
      `${view.coupleMode ? "Longer Commute" : "Commute"} in Minutes (${formatReliabilityLabel(view.mode).replace("day", "Day")})`;
    this.find(".cost-chart__count").textContent =
      `${length.toLocaleString("en-GB")} areas shown. ${(areas.length - length).toLocaleString("en-GB")} left out, as their rent, council tax or fare isn't known.`;
    const rows = this.deals.map((deal, i) => this.buildRow(deal, i));
    this.find("ol").replaceChildren(...rows);
    this.draw();
  }

  private find(selector: string): HTMLElement {
    return this.root.querySelector<HTMLElement>(`:scope ${selector}`)!;
  }

  private buildRow(deal: ChartDot, i: number): HTMLLIElement {
    const row = document.createElement("li");
    const last = this.deals[i - 1];
    const step = last
      ? ` \u00b7 ${deal.mins - last.mins}m more, ${formatSaving(last, deal)} less`
      : "";
    row.innerHTML = `<button type="button" class="shortlist-row"><span class="shortlist-row__rank">${i + 1}</span><span class="shortlist-row__main"><span class="shortlist-row__station"></span><span class="shortlist-row__meta">${deal.mins}m${step}</span></span><span class="shortlist-row__rent">${formatMonthlyGbp(deal.gbp, deal.upTo)}</span></button>`;
    row.querySelector(".shortlist-row__station")!.textContent = `Near ${formatPlace(deal)}`;
    row.firstElementChild!.addEventListener("click", () => this.onPick(deal.h3Index));
    return row;
  }

  /** Find the dot under a mouse, or the deal nearest to a finger. */
  private findDot(event: PointerEvent): ChartDot | undefined {
    const isMouse = event.pointerType === "mouse";
    const [near] = [this.deals, isMouse ? this.dots : []].flatMap((dots) =>
      dots
        .map((dot) => {
          const [x, y] = this.toXY(dot);
          return { dot, away: Math.hypot(x - event.offsetX, y - event.offsetY) };
        })
        .filter(({ away }) => !isMouse || away <= 9)
        .sort((a, b) => a.away - b.away),
    );
    return near?.dot;
  }

  private draw(): void {
    const { clientWidth: width, clientHeight: height } = this.canvas;
    if (width === 0 || this.dots.length === 0) return;
    this.canvas.width = width * devicePixelRatio;
    this.canvas.height = height * devicePixelRatio;
    const context = this.canvas.getContext("2d")!;
    context.scale(devicePixelRatio, devicePixelRatio);
    const style = getComputedStyle(this.canvas);
    const setColour = (name: string) =>
      (context.fillStyle = style.getPropertyValue(`--${name}`));
    const maxMins = this.view!.maxCutoffMins;
    const costs = Float64Array.from(this.dots, ({ gbp }) => gbp).sort();
    const [low, high] = [costs[0]!, costs.at(-1)!];
    const step = high - low > 3000 ? 1000 : 500;
    const bottom = Math.floor(low / step) * step;
    const top = Math.floor(high / step + 1) * step;
    const toX = (mins: number) => 42 + (mins / maxMins) * (width - 54);
    const toY = (gbp: number) =>
      height - 20 - ((gbp - bottom) / (top - bottom)) * (height - 28);
    this.toXY = ({ mins, gbp }) => [toX(mins), toY(gbp)];
    context.font = `11px ${style.fontFamily}`;
    context.textBaseline = "middle";
    context.textAlign = "right";
    setColour("ink-secondary");
    for (let gbp = bottom; gbp <= top; gbp += step) {
      context.fillRect(42, toY(gbp), width - 54, 0.25);
      context.fillText(`\u00a3${gbp.toLocaleString("en-GB")}`, 37, toY(gbp));
    }
    context.textAlign = "center";
    for (let mins = 0; mins <= maxMins; mins += maxMins > 60 ? 20 : 10) {
      context.fillText(String(mins), toX(mins), height - 7);
    }
    // Let dots build up, so that crowded parts look darker.
    context.globalAlpha = 0.5;
    for (const dot of this.dots) {
      const [x, y] = this.toXY(dot);
      context.fillRect(x - 1.25, y - 1.25, 2.5, 2.5);
    }
    context.globalAlpha = 1;
    this.deals.forEach((deal, i) => {
      const [x, y] = this.toXY(deal);
      setColour("accent-primary");
      context.beginPath();
      context.arc(x, y, 9, 0, Math.PI * 2);
      context.fill();
      setColour("bg-card");
      context.fillText(String(i + 1), x, y);
    });
  }
}
