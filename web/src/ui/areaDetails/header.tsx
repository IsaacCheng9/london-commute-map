/** Name the area, with buttons to compare it, close it or call it home. */
import type { ReactNode } from "react";
import type { AreaDetailsView } from "../../app/areaDetails";
import { isHomebound } from "../../worker/types";
import { isBusStop, tidyAreaName } from "../areaName";
import { classNames } from "../classNames";
import { formatHomeZone } from "../monthlyCost";
import { getAreaNames, isShownWalkOnly } from "./figures";
import { LOADING } from "./fold";
import type { AreaActions } from "./panel";

/** Whether the area is in the comparison, and how full that is. */
export interface CompareState {
  readonly pinned: boolean;
  readonly count: number;
  readonly max: number;
}

function Heading({ view }: { readonly view: AreaDetailsView }) {
  const { areaName, details, trip } = view;
  const { bestStationName, walkMins, accessMode = "walk" } = details;
  if (details.loading) {
    return (
      <div className="inspector-card__heading">
        <h2 className="inspector-card__title loading-mark">{LOADING}</h2>
        <div className="inspector-card__meta">
          {/* Hold the space of the two lines that most areas have here. */}
          <span className="is-line">{"\u00a0"}</span>
          <span className="is-line">{"\u00a0"}</span>
        </div>
      </div>
    );
  }
  const homebound = isHomebound(trip);
  const names = getAreaNames(view);
  // Without a route there is no station to name it after, so use the borough.
  const station = tidyAreaName(
    bestStationName ?? names.shift() ?? "No route available",
  );
  const title = (bestStationName && areaName) || station;
  const zone = formatHomeZone(details);
  const stop =
    title !== station
      ? station
      : isBusStop(bestStationName)
        ? "the bus stop"
        : "station";
  const access = isShownWalkOnly(view)
    ? `direct walk${homebound ? " home" : ""}`
    : `${accessMode} ${homebound ? "home" : `to ${stop}`}`;
  return (
    <div className="inspector-card__heading">
      <h2 className="inspector-card__title">
        {title}
      </h2>
      <div className="inspector-card__meta">
        {names.length > 0 && (
          <span className="inspector-card__area">{names.join(" \u00b7 ")}</span>
        )}
        {walkMins !== undefined && <span>{`${walkMins} min ${access}`}</span>}
        {zone !== null && <span className="inspector-card__zone">{zone}</span>}
      </div>
    </div>
  );
}

export function CompareButton({
  compare: { pinned, count, max },
  area,
  onToggle,
}: {
  readonly compare: CompareState;
  /** Name the area aloud, where several have this button. */
  readonly area?: string;
  readonly onToggle: () => void;
}) {
  const isFull = !pinned && count >= max;
  const [text, title] = pinned
    ? ["\u2713 Compare", "Take this area out of Compare"]
    : isFull
      ? [
          "Compare is full",
          // A phone can show more areas than it adds.
          `Take ${count > max ? "areas" : "an area"} out of Compare to add another`,
        ]
      : ["+ Compare", "Put this area beside others"];
  return (
    <button
      type="button"
      className={classNames("inspector-card__compare", pinned && "is-pinned")}
      aria-label={area && `${text} ${area}`}
      aria-pressed={pinned}
      disabled={isFull}
      title={title}
      onClick={onToggle}
    >
      {text}
    </button>
  );
}

/** Name an area to use as home. */
function nameHome(view: AreaDetailsView): string {
  if (view.areaName) return view.areaName;
  const { bestStationName } = view.details;
  // A route that is only a walk names the workplace, not a station here.
  const station =
    !isShownWalkOnly(view) && bestStationName && tidyAreaName(bestStationName);
  return station || (getAreaNames(view)[0] ?? "This area");
}

export function Header({
  view,
  actions,
  children,
}: {
  readonly view: AreaDetailsView;
  readonly actions: AreaActions;
  /** Another button, beside the one that closes the details. */
  readonly children: ReactNode;
}) {
  const { h3Index, loading } = view.details;
  return (
    <header className="inspector-card__header">
      <Heading view={view} />
      <div className="inspector-card__actions">
        <CompareButton
          compare={view.compare}
          onToggle={() => actions.onToggleCompare(h3Index)}
        />
        {children}
        <button
          type="button"
          className="inspector-card__close"
          aria-label="Close area details"
          onClick={actions.onClose}
        >
          {"\u00d7"}
        </button>
        {!view.home.home && !loading && (
          <button
            type="button"
            className="home-link home-link--set"
            title="Compare other areas with this one. Kept only in this browser."
            onClick={() => actions.onSetHome(h3Index, nameHome(view))}
          >
            Set as home
          </button>
        )}
      </div>
    </header>
  );
}
