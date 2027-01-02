/** The Quick Trips section: how long trips other than the commute take. */
import type { AreaDetailsView } from "../../app/areaDetails";
import {
  SATURDAY_HOME_LABEL,
  formatQuickTripLabel,
  formatSaturdayHome,
  getQuickTripMins,
  type QuickTripPlaceTime,
} from "../../worker/types";
import { describeTrips, notes, tripsStatusText } from "../figureInfo";
import { formatLastTrain } from "../lastTrainLine";
import { loadingSection, type Section } from "./fold";

/** Time tier for preset quick-trip indicator dots. */
export type QuickTripTier = "fast" | "good" | "moderate" | "slow" | "far";

const AIRPORT_RE = /\b(heathrow|gatwick|stansted|luton|city airport)\b/i;

/** Classify a quick trip duration into a 5-step colour tier (hub vs airport). */
export function getQuickTripTier(label: string, mins: number): QuickTripTier {
  const isAirport = AIRPORT_RE.test(label);
  if (isAirport) {
    if (mins <= 50) return "fast";
    if (mins <= 70) return "good";
    if (mins <= 90) return "moderate";
    if (mins <= 110) return "slow";
    return "far";
  }
  if (mins <= 30) return "fast";
  if (mins <= 50) return "good";
  if (mins <= 65) return "moderate";
  if (mins <= 80) return "slow";
  return "far";
}

function Trip({
  kind,
  label,
  time,
}: {
  readonly kind: "place" | "saturday";
  readonly label: string;
  readonly time: string;
}) {
  return (
    <div className={`inspector-quick-trips__${kind}`}>
      <span>{label}</span>
      <strong>{time}</strong>
    </div>
  );
}

export function getQuickTripsSection({
  details,
  mode: chosen,
  lastTrain,
}: AreaDetailsView): Section | null {
  const key = "quick-trips";
  if (details.loading) return loadingSection(key, "Quick Trips");
  const { quickTrips, weekdayQuickTrips } = details;
  const trips = describeTrips(chosen, weekdayQuickTrips);
  const { mode } = trips;
  // Prefer the times it has, after failing to time only an added place.
  const status = quickTrips ? undefined : details.quickTripsStatus;
  if (!quickTrips && !status) return null;
  const { presets = [], places = [], saturdayHomeMins } = quickTrips ?? {};
  const format = (place: QuickTripPlaceTime) =>
    trips.format(getQuickTripMins(place.times, mode));
  // Keep each place, its time and the dot after it on one line.
  const separator = "\u00a0\u00b7 ";
  const shownPresets = status
    ? []
    : presets.flatMap((place) => {
        const mins = getQuickTripMins(place.times, mode);
        if (mins === null) return [];
        return [{ place, mins, timeText: trips.format(mins) }];
      });
  const main = status
    ? [tripsStatusText[status]]
    : shownPresets.map(({ place, timeText }) =>
        `${place.label} ${timeText}`.replaceAll(" ", "\u00a0"),
      );
  if (
    main.length === 0 &&
    places.length === 0 &&
    saturdayHomeMins === undefined
  ) {
    return null;
  }
  const homeTime = formatSaturdayHome(saturdayHomeMins);
  const line = [
    ...main,
    ...places.map((place) => `${place.label} ${format(place)}`),
  ].join(separator);
  const runsAllNight =
    Math.ceil((lastTrain?.saturday?.nightGapMins ?? 0) / 5) * 5 > 0;
  return {
    key,
    title:
      mode === "scheduled"
        ? "Quick Trips"
        : formatQuickTripLabel("Quick Trips", mode),
    // Save the short closed line for the places, unless there are none.
    line: line || `${SATURDAY_HOME_LABEL} ${homeTime}`,
    value: trips.hint,
    note: [
      trips.note,
      notes.saturdayHome,
      ...(lastTrain?.saturday ? [notes.lastSaturdayTrain] : []),
    ].join("\n\n"),
    content: (
      <section className="inspector-section inspector-quick-trips">
        {status ? (
          <strong className="inspector-quick-trips__value">
            {tripsStatusText[status]}
          </strong>
        ) : (
          shownPresets.length > 0 && (
            <div className="mv-qt-grid">
              {shownPresets.map(({ place, mins, timeText }) => {
                const tier = getQuickTripTier(place.label, mins);
                return (
                  <div
                    key={place.label}
                    className="mv-qt-cell"
                    data-quick-trip={place.label}
                  >
                    <span className="mv-qt-cell__place">
                      <span
                        className={`mv-dot mv-dot--qt-${tier}`}
                        data-trip-tier={tier}
                        aria-hidden="true"
                      />
                      <span className="mv-qt-cell__label">{place.label}</span>
                    </span>
                    <strong className="mv-qt-cell__time">{timeText}</strong>
                  </div>
                );
              })}
            </div>
          )
        )}
        {places.map((place, index) => (
          <Trip
            key={index}
            kind="place"
            label={place.label}
            time={format(place)}
          />
        ))}
        {!status && (
          <Trip kind="saturday" label={SATURDAY_HOME_LABEL} time={homeTime} />
        )}
        {!status && lastTrain?.saturday && (
          <div className="inspector-quick-trips__last">
            <span className="inspector-quick-trips__last-text">
              {formatLastTrain(lastTrain.saturday, "Saturday", "from Soho")}
            </span>
            {runsAllNight && (
              <span className="mv-all-night-pill">All night</span>
            )}
          </div>
        )}
      </section>
    ),
  };
}
