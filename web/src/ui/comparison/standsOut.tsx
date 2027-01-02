/**
 * Say what sets each column apart from the others, and by how much. Claims use
 * the same amounts that rank the rows, so that the two always agree.
 */
import { classNames } from "../classNames";
import { formatMonthlyGbp } from "../monthlyCost";
import "./standsOut.css";
import type { Column } from "./columns";
import type { ComparisonPanelViewState } from "./panel";
import type { Row } from "./rows";

interface Scale {
  /** The largest gap that is too small to matter, in the row's own unit. */
  readonly close: number;
  /** What to call the best and the worst, for a row that can settle a choice. */
  readonly best?: string;
  readonly worst?: string;
  /** Write the gap, for a unit that means something without its row. */
  readonly format?: (gap: number) => string;
}

const inMins = (gap: number) => `${gap} min`;
const inPounds = (gap: number) => formatMonthlyGbp(gap).replace("/mo", "");

// A day's commute easily varies by this much.
const commute = { close: 2, format: inMins, best: "Quickest", worst: "Slowest" };

/** Say how big a gap counts in each row. Any gap does in a row not listed. */
const SCALES: Readonly<Record<string, Scale>> = {
  scheduled: commute,
  p50: commute,
  p90: commute,
  // Typical rents are estimates, and this is under 2% of most of them.
  "est-total": { close: 25, format: inPounds, best: "Cheapest", worst: "Costs most" },
  rent: { close: 25, format: inPounds, best: "Lowest rent" },
  // These are known to the pound, but this much would not settle a move.
  travel: { close: 10 },
  "council-tax": { close: 10 },
  // In thousands, where a few sales can move the middle price this far.
  price: { close: 10 },
  // Under 5 minutes, area details don't count a stopped line as a loss.
  backups: { close: 4, format: inMins, best: "Best if a line stops", worst: "Worst if a line stops" },
  // Times are rounded down to 5 minutes, so a gap of 10 can really be 6.
  "last-train": { close: 10, format: inMins, best: "Latest train home", worst: "Earliest last train" },
  "last-saturday-train": { close: 10 },
  // The walk is an estimate from the middle of an area.
  access: { close: 2 },
  // In tenths of a crime per 1,000 residents, where a middling area in London
  // has about 650.
  crime: { close: 100, best: "Least crime", worst: "Most crime" },
  // Points out of 100, where this is one part in 25 of the land nearby.
  green: { close: 4, best: "Most green space", worst: "Least green space" },
  // Most people can't hear a change of less than 3 dB.
  "noise-flood": { close: 2, best: "Quietest streets", worst: "Noisiest streets" },
};

/** Return the largest gap in a row that is too small to matter. */
export const getCloseGap = (metric: string): number =>
  SCALES[metric]?.close ?? 0;

/** Return the amount a claim may use, or nothing if it isn't certain. */
function getAmount({ metric, figures }: Row, { exp }: Column, index: number) {
  // That row ranks nothing, as its cells hold two figures. The data has 0 for
  // anything under 40 dB, which could be just under.
  const noiseDb = exp?.neighbourhood?.noiseDb;
  if (metric === "noise-flood") return noiseDb === 0 ? 40 : noiseDb;
  const figure = figures[index];
  return figure?.isUnsure ? null : figure?.rank;
}

/** Say if a column is clearly the best or worst in a row. */
function findPoint(row: Row, columns: readonly Column[], index: number) {
  const { metric } = row;
  const { close, best, worst, format } = SCALES[metric]!;
  const amounts = columns.map((column, i) => getAmount(row, column, i));
  // The one that isn't known could be the best or the worst.
  if (!amounts.every((amount) => typeof amount === "number")) return [];

  // A flat ties with its own area on most rows, so count those as one. Both
  // are then the quickest, for example, by their gap to the next area.
  const name = (i: number) => `${columns[i]!.hexId} ${amounts[i]}`;
  const rivals = new Map(amounts.map((amount, i) => [name(i), amount]));
  rivals.delete(name(index));
  const say = (text: string, gap: number, isGood: boolean) => [
    // Leave out a gap to trains all night, or to no other way at all.
    { metric, text, isGood, gap: format && gap < 1e6 ? `, by ${format(gap)}` : "" },
  ];
  const own = amounts[index]!;
  const lead = Math.min(...rivals.values()) - own;
  if (best && rivals.size > 0 && lead > close) return say(best, lead, true);
  const lag = own - Math.max(...rivals.values());
  // Visitors make the rate in a busy area look worse than it is to live in.
  const isUnfair = metric === "crime" && columns[index]!.exp?.crime?.highFootfall;
  // Between two, naming the best already says which is worst.
  return worst && rivals.size > 1 && lag > close && !isUnfair
    ? say(worst, lag, false)
    : [];
}

export function StandsOut({
  view: { activeMode, coupleMode, engineSource, pinALabel },
  rows,
  columns,
}: {
  readonly view: ComparisonPanelViewState;
  readonly rows: readonly (Row | false)[];
  readonly columns: readonly Column[];
}) {
  // Judge the commute on the chosen kind of day alone.
  const judged = rows
    .filter((row) => row !== false)
    .filter(({ metric }) => SCALES[metric]?.best)
    .filter(({ metric }) => SCALES[metric] !== commute || metric === activeMode);
  // Wait for everything, so that no claim appears and then goes.
  const isWaiting =
    columns.some(({ exp, pending }) => !exp && pending === "\u2026") ||
    judged.some(({ figures }) => figures.some((one) => one?.value === "\u2026"));
  const lists = columns.map((_, index) => {
    if (isWaiting) return [];
    const points = judged.flatMap((row) => findPoint(row, columns, index));
    const isCheapest = points.some(({ text }) => text === "Cheapest");
    return points
      .filter(({ metric }) => !(isCheapest && metric === "rent"))
      .sort((a, b) => Number(b.isGood) - Number(a.isGood));
  });
  const isEmpty = !isWaiting && lists.every(({ length }) => length === 0);
  // The demo's figures are made up.
  if (isEmpty || engineSource === "demo" || columns.length < 2) return null;
  return (
    <tbody>
      <tr className="stands-out" data-metric="stands-out">
        <th scope="row" className="comparison-table__label">
          What stands out
        </th>
        {lists.map((points, index) => (
          <td key={columns[index]!.key} className="comparison-cell">
            {points.length === 0 ? (
              <span className="comparison-cell__value is-muted">
                {isWaiting ? "\u2026" : "No clear lead"}
              </span>
            ) : (
              <ul>
                {points.map(({ metric, text, gap, isGood }) => (
                  <li
                    key={metric}
                    className={classNames(
                      "stands-out__pill",
                      isGood ? "is-good" : "is-bad",
                    )}
                  >
                    <span className="stands-out__sign" aria-hidden="true">
                      {isGood ? "+" : "\u2212"}
                    </span>
                    <span className="stands-out__text">
                      <span className="sr-only">
                        {isGood ? "Good: " : "Bad: "}
                      </span>
                      {text}
                      {/* The row gives the last train from one workplace of two. */}
                      {metric === "last-train" &&
                        coupleMode &&
                        ` from ${pinALabel}`}
                      <span className="stands-out__gap">{gap}</span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </td>
        ))}
      </tr>
    </tbody>
  );
}
