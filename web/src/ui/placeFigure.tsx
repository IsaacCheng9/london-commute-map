import { useLayoutEffect, useRef } from "react";
import type { NearbyPlace, NearestPlaces, PlaceKey } from "../worker/types";
import { attachTip, closeTip } from "./figureInfo";

const KINDS: Partial<Record<PlaceKey, string>> = {
  park: "park",
  shop: "supermarket",
  gym: "gym",
  gp: "GP or clinic",
  hospital: "hospital",
};
const RATINGS = {
  expected: "Expected standard",
  good: "Good or better",
  outstanding: "Outstanding",
};

/** Say what a place is, or how a school is rated. */
function describePlace(key: PlaceKey, { phase, rating }: NearbyPlace): string {
  const kind = KINDS[key];
  if (kind) return `Nearest ${kind}`;
  return [phase ?? "School", rating && `Ofsted: ${RATINGS[rating]}`]
    .filter(Boolean)
    .join(" \u00b7 ");
}

/** Write a walking time, where null means the 5 km search found nothing. */
export function formatPlaceMins(mins: number | null): string {
  if (mins === null) return "none within 5\u00a0km";
  return mins === 0 ? "<1m" : `${mins}m`;
}

/** Fill the box that names a place and links to a map of it. */
function fillPlaceTip(
  tip: HTMLElement,
  { name, detail, at }: { name: string; detail: string; at: string },
): void {
  const title = document.createElement("strong");
  title.textContent = name;
  const link = document.createElement("a");
  link.href = `https://www.google.com/maps/search/?api=1&query=${at}`;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.textContent = "Open in Google Maps";
  tip.classList.add("figure-tip--place");
  tip.setAttribute("role", "group");
  tip.replaceChildren(title, detail, link);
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
  const name = place.name || `Unnamed ${KINDS[id] ?? "school"}`;
  const detail = describePlace(id, place);
  const at = `${place.lat},${place.lng}`;
  // Keep the latest place here, as the box is filled when it opens.
  const words = useRef({ name, detail, at });
  useLayoutEffect(() => {
    const button = ref.current!;
    attachTip(button, (tip) => {
      fillPlaceTip(tip, words.current);
      // Follow the button, so Tab leads to the link. Old browsers can't lift
      // the box above the panel, so keep it out of the panel there.
      if ("showPopover" in tip) button.after(tip);
      else document.body.append(tip);
    });
  }, []);
  useLayoutEffect(() => {
    words.current = { name, detail, at };
    // Close an open box rather than leave the last place in it. This does
    // nothing at first, as no box starts open.
    if (ref.current!.hasAttribute("aria-describedby")) closeTip();
  }, [name, detail, at]);
  return (
    <button
      ref={ref}
      type="button"
      className="place-figure"
      // Print shows this name after the figure.
      data-name={name}
      aria-label={spokenName}
      aria-description={`${name}, ${detail}`}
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

/** Show a walking time as plain text until showPlaces knows where it leads. */
export function placeFigure(
  key: PlaceKey | undefined,
  text: string,
  label = text,
): HTMLSpanElement {
  const figure = document.createElement("span");
  figure.dataset.place = key ?? "";
  figure.dataset.label = label;
  figure.textContent = text;
  return figure;
}

/** Turn figures into buttons that name their place, in place of plain text. */
export function showPlaces(root: ParentNode, places: NearestPlaces = {}): void {
  for (const figure of root.querySelectorAll<HTMLElement>("[data-place]")) {
    const key = figure.dataset.place as PlaceKey;
    const place = places[key];
    if (!place || figure.querySelector("button")) continue;
    const name = place.name || `Unnamed ${KINDS[key] ?? "school"}`;
    const detail = describePlace(key, place);

    const button = document.createElement("button");
    button.type = "button";
    button.className = "place-figure";
    button.textContent = figure.textContent;
    button.dataset.name = name;
    button.setAttribute("aria-label", figure.dataset.label!);
    button.dataset.detail = detail;
    button.dataset.at = `${place.lat},${place.lng}`;
    button.setAttribute("aria-description", `${name}, ${detail}`);
    figure.replaceChildren(button);

    attachTip(button, (tip) => {
      // Read these again, as a redraw can give the button another place.
      const { name = "", detail = "", at = "" } = button.dataset;
      const title = document.createElement("strong");
      title.textContent = name;
      const link = document.createElement("a");
      link.href = `https://www.google.com/maps/search/?api=1&query=${at}`;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = "Open in Google Maps";
      tip.classList.add("figure-tip--place");
      tip.setAttribute("role", "group");
      tip.replaceChildren(title, detail, link);
      // Follow the button, so Tab leads to the link. Old browsers can't lift
      // the box above the panel, so keep it out of the panel there.
      if ("showPopover" in tip) button.after(tip);
      else document.body.append(tip);
    });
  }
}
