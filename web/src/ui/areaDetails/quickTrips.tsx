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
  const main = status
    ? [tripsStatusText[status]]
    : presets
        .filter(({ times }) => getQuickTripMins(times, mode) !== null)
        .map((place) =>
          `${place.label} ${format(place)}`.replaceAll(" ", "\u00a0"),
        );
  if (
    main.length === 0 &&
    places.length === 0 &&
    saturdayHomeMins === undefined
  ) {
    return null;
  }
  const homeTime = formatSaturdayHome(saturdayHomeMins);
  // Prefer the reader's own destinations in the two-place preview.
  const preview = places.length
    ? places.slice(0, 2).map((place) => `${place.label} ${format(place)}`)
    : main.slice(0, 2);
  return {
    key,
    title: formatQuickTripLabel("Quick Trips", mode),
    // Save the short closed line for the places, unless there are none.
    line: preview.join(separator) || `${SATURDAY_HOME_LABEL} ${homeTime}`,
    value: trips.hint,
    note: [
      trips.note,
      notes.saturdayHome,
      ...(lastTrain?.saturday ? [notes.lastSaturdayTrain] : []),
    ].join("\n\n"),
    content: (
      <section className="inspector-section inspector-quick-trips">
        <strong className="inspector-quick-trips__value">
          {main.join(separator)}
        </strong>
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
            {formatLastTrain(lastTrain.saturday, "Saturday", "from Soho")}
          </div>
        )}
      </section>
    ),
  };
}
