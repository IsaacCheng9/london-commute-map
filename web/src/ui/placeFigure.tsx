import { useLayoutEffect, useRef } from "react";
import type { NearbyPlace, NearestPlaces, PlaceKey } from "../worker/types";
import { attachTip, closeTip } from "./figureInfo";

const KINDS: Partial<Record<PlaceKey, string>> = {
  park: "park",
  shop: "supermarket",
  convenience: "convenience store",
  gym: "gym",
  gp: "GP",
  hospital: "hospital",
};
const RATINGS = {
  expected: "Expected standard",
  good: "Good or better",
  outstanding: "Outstanding",
};

const namePlace = (key: PlaceKey, { name }: NearbyPlace): string =>
  name || `Unnamed ${KINDS[key] ?? "school"}`;

/** Say what a school is for and how it is rated. Other places need no more. */
function describeSchool(key: PlaceKey, { phase, rating }: NearbyPlace): string {
  if (KINDS[key]) return "";
  return [phase ?? "School", rating && `Ofsted: ${RATINGS[rating]}`]
    .filter(Boolean)
    .join(" \u00b7 ");
}

/** Write a walking time, where null means the 5 km search found nothing. */
export function formatPlaceMins(mins: number | null): string {
  if (mins === null) return "none within 5\u00a0km";
  return mins === 0 ? "<1m" : `${mins}m`;
}

/** List a place and the next nearest ones, each linked to a map of it. */
function fillPlaceTip(tip: HTMLElement, key: PlaceKey, nearest: NearbyPlace): void {
  const places = [nearest, ...(nearest.alternatives ?? [])];
  const title = document.createElement("strong");
  const kind = KINDS[key] ?? "school";
  title.textContent = `Nearest ${kind}${places.length > 1 ? "s" : ""} on Google Maps`;
  const list = document.createElement("ol");
  // Safari stops calling it a list once its numbers are hidden.
  list.setAttribute("role", "list");
  for (const place of places) {
    const link = document.createElement("a");
    link.href = `https://www.google.com/maps/search/?api=1&query=${place.lat},${place.lng}`;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = namePlace(key, place);
    const item = document.createElement("li");
    item.append(link);
    // Older data has one place, and its time is already on the page.
    if (place.mins !== undefined) item.append(" ", formatPlaceMins(place.mins));
    const detail = describeSchool(key, place);
    if (detail) {
      const small = document.createElement("small");
      small.textContent = detail;
      item.append(" ", small);
    }
    list.append(item);
  }
  tip.classList.add("figure-tip--place");
  tip.setAttribute("role", "group");
  tip.replaceChildren(title, list);
}

function PlaceButton({
  id,
  place,
  text,
  spokenName,
}: {
  readonly id: PlaceKey;
  readonly place: NearbyPlace;
  readonly text: string;
  readonly spokenName: string;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const name = namePlace(id, place);
  // Keep the latest places here, as the box is filled when it opens.
  const latest = useRef({ id, place });
  const contents = JSON.stringify([id, place]);
  useLayoutEffect(() => {
    const button = ref.current!;
    attachTip(button, (tip) => {
      fillPlaceTip(tip, latest.current.id, latest.current.place);
      // Follow the button, so Tab leads to the link. Old browsers can't lift
      // the box above the panel, so keep it out of the panel there.
      if ("showPopover" in tip) button.after(tip);
      else document.body.append(tip);
    });
  }, []);
  useLayoutEffect(() => {
    latest.current = { id, place };
    // Close an open box rather than leave the last places in it. This does
    // nothing at first, as no box starts open.
    if (ref.current!.hasAttribute("aria-describedby")) closeTip();
  }, [contents]);
  return (
    <button
      ref={ref}
      type="button"
      className="place-figure"
      // Print shows this name after the figure.
      data-name={name}
      aria-label={spokenName}
      aria-description={`${name}, ${describeSchool(id, place) || `nearest ${KINDS[id]}`}`}
    >
      {text}
    </button>
  );
}

/** Show a walking time, as a button once the name of its place is known. */
export function PlaceFigure({
  id,
  text,
  spokenName = text,
  places,
}: {
  readonly id: PlaceKey | undefined;
  readonly text: string;
  readonly spokenName?: string;
  readonly places: NearestPlaces | undefined;
}) {
  const place = id && places?.[id];
  return (
    <span data-place={id ?? ""}>
      {place ? (
        <PlaceButton id={id} place={place} text={text} spokenName={spokenName} />
      ) : (
        text
      )}
    </span>
  );
}
