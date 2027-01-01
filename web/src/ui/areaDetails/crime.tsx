/** The Crime section, inside the Neighbourhood group. */
import type { AreaDetailsView } from "../../app/areaDetails";
import { SCALES, findStep } from "../../map/figureScales";
import { formatCrimePeriod, formatCrimeRank } from "../crime";
import { notes } from "../figureInfo";
import { ComparedDot } from "./comparedDot";
import { loadingSection, type Section } from "./fold";

export function getCrimeSection({
  details,
  engineSource,
}: AreaDetailsView): Section | null {
  const key = "crime";
  const title = "Crime";
  const startsOpen = true;
  if (details.loading) return loadingSection(key, title, { startsOpen });
  const { crime } = details;
  if (!crime) return null;
  const period = formatCrimePeriod(crime, engineSource === "demo");
  const rate = `${crime.residentialRatePer1k.toFixed(1)} per 1,000 residents`;
  const { percentileRank } = crime;
  const rank =
    percentileRank >= 1 && percentileRank <= 100
      ? formatCrimeRank(percentileRank)
      : "";
  const breakdown = [
    `Violence ${crime.violenceRatePer1k.toFixed(1)}`,
    `Antisocial behaviour & public order ${crime.asbOrderRatePer1k.toFixed(1)}`,
    `Burglary & robbery ${crime.burglaryRobberyRatePer1k.toFixed(1)}`,
    `Vehicle ${crime.vehicleRatePer1k.toFixed(1)}`,
  ].join(" \u00b7 ");
  return {
    key,
    title,
    startsOpen,
    line: `${rank || rate}${crime.highFootfall ? " \u00b7 Busy area" : ""}`,
    note: notes.crime,
    content: (
      <section className="inspector-section inspector-crime">
        <div className="inspector-crime__head">
          {period && <span className="inspector-crime__period">{period}</span>}
        </div>
        <div className="inspector-crime__headline">
          <strong className="inspector-crime__rate">{rate}</strong>
          {rank && (
            <span className="inspector-crime__pct">
              {/* Visitors make a busy area's rate look worse than it is. */}
              {!crime.highFootfall && (
                <ComparedDot
                  level={findStep(SCALES.crime, crime.residentialRatePer1k)}
                />
              )}
              {rank}
            </span>
          )}
        </div>
        <p className="inspector-crime__breakdown">{breakdown}</p>
        {crime.totalRatePer1k > crime.residentialRatePer1k && (
          <p className="inspector-crime__total">
            {`All crime, including theft: ${crime.totalRatePer1k.toFixed(1)} per 1,000`}
          </p>
        )}
        {crime.highFootfall && (
          <p className="inspector-crime__caveat">
            Busy area: visitors can make this rate look higher
          </p>
        )}
      </section>
    ),
  };
}
