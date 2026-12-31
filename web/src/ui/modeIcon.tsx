import type { ReactNode } from "react";
import type { TransitMode } from "../worker/types";
import { MODE_LABELS } from "./areaDetails/journeyText";

/**
 * Our own drawings, as the National Rail and TfL logos need permission. Each
 * has its own outline, as they are only about 9 pixels wide. Use paths, not
 * `<rect>`, which the print styles' `height: auto` would flatten.
 */
const DRAWINGS: Readonly<Record<TransitMode, ReactNode>> = {
  national_rail: (
    <>
      <path d="M5.5 1.5h5A2.5 2.5 0 0 1 13 4v5.5a2.5 2.5 0 0 1-2.5 2.5h-5A2.5 2.5 0 0 1 3 9.5V4a2.5 2.5 0 0 1 2.5-2.5z" />
      <path d="M3 7h10M5.5 9.5h.01M10.5 9.5h.01M5 12l-1.5 2.5M11 12l1.5 2.5" />
    </>
  ),
  // A train in a tunnel.
  tube: (
    <>
      <path d="M1.5 14.5V8a6.5 6.5 0 0 1 13 0v6.5" />
      <Solid d="M4.5 14V8.5a3.5 3.5 0 0 1 7 0V14zM6 10.5h4V8.3H6z" />
    </>
  ),
  // The sloping nose of a long train, from the side.
  elizabeth: (
    <>
      <Solid d="M.8 3h6.7c4.2 0 7.7 3 7.7 7.2v1.3H.8zM9.3 5v3h4c-.8-1.7-2.3-2.8-4-3zM2.3 5v2.5h4.5V5z" />
      <path d="M1 14.2h14" />
    </>
  ),
  // A train with its power arms up.
  overground: (
    <>
      <path d="M5 1l3 2.5L11 1M3 8.5h10M1.5 15.2h13" />
      <path d="M5.5 4h5A2.5 2.5 0 0 1 13 6.5v4a2.5 2.5 0 0 1-2.5 2.5h-5A2.5 2.5 0 0 1 3 10.5v-4A2.5 2.5 0 0 1 5.5 4z" />
    </>
  ),
  // A train on a raised track.
  dlr: (
    <>
      <Solid d="M4.5 1h7A1.5 1.5 0 0 1 13 2.5v6H3v-6A1.5 1.5 0 0 1 4.5 1zM4.8 3v2.5h6.4V3z" />
      <path d="M1 10.8h14M8 11v4" />
    </>
  ),
  // The front of a double-decker, with its mirrors out.
  bus: (
    <Solid d="M4 .3h8a1.7 1.7 0 0 1 1.7 1.7v5h1.8v3.4h-1.8V14h-.9v1.8h-2.6V14H5.8v1.8H3.2V14h-.9v-3.6H.5V7h1.8V2A1.7 1.7 0 0 1 4 .3zM4 2v3h8V2zM4 7.2v3.2h8V7.2zM4 12.2a.8.8 0 0 0 1.6 0 .8.8 0 0 0-1.6 0zM10.4 12.2a.8.8 0 0 0 1.6 0 .8.8 0 0 0-1.6 0z" />
  ),
  // A tram under its wire.
  tram: (
    <>
      <Solid d="M2.5 4.5h11L15 9v3.5H1V9zM3.6 6l-.8 2.7h4V6zM8.4 6v2.7h4.8L12.4 6z" />
      <path d="M1 1h14M10 1L7 4.5" />
      <path d="M4.5 14h.01M11.5 14h.01" strokeWidth="2.6" />
    </>
  ),
  river_bus: (
    <>
      <Solid d="M1 8.5h14l-2 4H3zM4.5 4.5h7v3h-7z" />
      <path
        d="M8 1.5v3M1 15c1.2 0 1.2-.8 2.4-.8s1.2.8 2.3.8 1.2-.8 2.3-.8 1.2.8 2.3.8 1.2-.8 2.3-.8 1.2.8 2.4.8"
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
  const isSaid = name.startsWith(label);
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
