import type { ReactNode } from "react";
import type { TransitMode } from "../worker/types";
import { MODE_LABELS } from "./areaDetails/journeyText";

/**
 * Our own drawings, as the National Rail and TfL logos need permission. Each
 * has its own outline, as they are only about 9 pixels wide. Use paths, not
 * `<rect>`, which the print styles' `height: auto` would flatten.
 */
const DRAWINGS: Readonly<Record<TransitMode, ReactNode>> = {
  // The front of a train, on track running towards you.
  national_rail: (
    <>
      <Solid d="M5 .5h6a2.6 2.6 0 0 1 2.6 2.6v7.2H2.4V3.1A2.6 2.6 0 0 1 5 .5zM4.1 5.8h7.8V3.4a1.3 1.3 0 0 0-1.3-1.3H5.4a1.3 1.3 0 0 0-1.3 1.3zM4 8a.9.9 0 1 0 1.8 0 .9.9 0 1 0-1.8 0zM10.2 8a.9.9 0 1 0 1.8 0 .9.9 0 1 0-1.8 0z" />
      <path
        d="M4.4 11.4l-2.2 3.8M11.6 11.4l2.2 3.8M3.6 13.3h8.8"
        strokeWidth="1.4"
      />
    </>
  ),
  // The domed front of a Tube train, with its middle door.
  tube: (
    <>
      <Solid d="M2 13V7.5a6 6 0 0 1 12 0V13zM3.6 9h2.7V3.5a4.4 4.4 0 0 0-2.7 3.9zM12.4 9H9.7V3.5a4.4 4.4 0 0 1 2.7 3.9zM7.3 3.6h1.4v5.4h-1.4zM3.7 11a.9.9 0 1 0 1.8 0 .9.9 0 1 0-1.8 0zM10.5 11a.9.9 0 1 0 1.8 0 .9.9 0 1 0-1.8 0z" />
      <path d="M1.5 15h13" strokeWidth="1.4" />
    </>
  ),
  // The sloping nose of a long train, from the side.
  elizabeth: (
    <>
      <Solid d="M.8 3h6.7c4.2 0 7.7 3 7.7 7.2v1.3H.8zM9.3 5v3h4c-.8-1.7-2.3-2.8-4-3zM2.3 5v2.5h4.5V5z" />
      <path d="M1 14.2h14" />
    </>
  ),
  // The square front of a full-size train, with its power arm up.
  overground: (
    <>
      <Solid d="M4 3.4h8a1.8 1.8 0 0 1 1.8 1.8V13H2.2V5.2A1.8 1.8 0 0 1 4 3.4zM3.8 5.1v3.5h8.4V5.1zM3.7 10.9a.9.9 0 1 0 1.8 0 .9.9 0 1 0-1.8 0zM10.5 10.9a.9.9 0 1 0 1.8 0 .9.9 0 1 0-1.8 0z" />
      <path d="M5.2.8L8 2.8 10.8.8" strokeWidth="1.3" />
      <path d="M1.5 15h13" strokeWidth="1.4" />
    </>
  ),
  // A train crossing a bridge, as much of the DLR is above the street.
  dlr: (
    <>
      <Solid d="M2.2.6h11.6a1.8 1.8 0 0 1 1.8 1.8v5H.4v-5A1.8 1.8 0 0 1 2.2.6zM2.2 2.4h3v2.6h-3zM6.5 2.4h3v2.6h-3zM10.8 2.4h3v2.6h-3z" />
      <Solid d="M.2 8.9h15.6v6.6h-2.6a5.2 4.6 0 0 0-10.4 0H.2z" />
    </>
  ),
  // The front of a double-decker, with its mirrors out.
  bus: (
    <Solid d="M4 .3h8a1.7 1.7 0 0 1 1.7 1.7v5h1.8v3.4h-1.8V14h-.9v1.8h-2.6V14H5.8v1.8H3.2V14h-.9v-3.6H.5V7h1.8V2A1.7 1.7 0 0 1 4 .3zM4 2v3h8V2zM4 7.2v3.2h8V7.2zM4 12.2a.8.8 0 0 0 1.6 0 .8.8 0 0 0-1.6 0zM10.4 12.2a.8.8 0 0 0 1.6 0 .8.8 0 0 0-1.6 0z" />
  ),
  // A long, low tram with its power arm up, on rails set into the road.
  tram: (
    <>
      <Solid d="M4 5h8c2.2 0 3.3 2 3.8 4.6v3.2H.2V9.6C.7 7 1.8 5 4 5zM2 9.6h3v-3H4c-1 0-1.6 1.2-2 3zM6.2 6.6v3h1.2v-3zM8.6 6.6v3h1.2v-3zM14 9.6c-.4-1.8-1-3-2-3h-1v3z" />
      <path d="M8 5L5.6 3.2l2.8-2" strokeWidth="1.2" />
      <path d="M.9 15h3M6.5 15h3M12.1 15h3" strokeWidth="1.4" />
    </>
  ),
  // A fast ferry with its wheelhouse on top.
  river_bus: (
    <>
      <Solid d="M6.2 1h4l1.2 2.6h1l2.2 4.6h1.2L14 12.4H2L.4 8.2h1V3.6h4.8zM3 5.2v2.2h2V5.2zM6.4 5.2v2.2h2V5.2zM9.8 5.2v2.2h2.4l-1-2.2z" />
      <path
        d="M1 15c1.2 0 1.2-.8 2.4-.8s1.2.8 2.3.8 1.2-.8 2.3-.8 1.2.8 2.3.8 1.2-.8 2.3-.8 1.2.8 2.4.8"
        strokeWidth="1.3"
      />
    </>
  ),
};

/** Fill a shape, leaving its windows clear. */
function Solid({ d }: { readonly d: string }) {
  return <path d={d} fill="currentColor" fillRule="evenodd" stroke="none" />;
}

/**
 * Draw the kind of train, bus or boat before a ride's label, and say which it
 * is unless the label already does. Without it, Southern and Great Northern are
 * easy to mistake for the Northern line.
 */
export function ModeIcon({
  mode,
  label,
}: {
  readonly mode: TransitMode;
  readonly label: string;
}) {
  const name = MODE_LABELS[mode];
  // The comparison shortens names, such as Elizabeth for Elizabeth Line.
  const isSaid = name.toLowerCase().startsWith(label.toLowerCase());
  return (
    <svg
      className="mode-icon"
      viewBox="0 0 16 16"
      {...(isSaid ? { "aria-hidden": true } : { role: "img" })}
    >
      {!isSaid && <title>{name}</title>}
      {DRAWINGS[mode]}
    </svg>
  );
}
