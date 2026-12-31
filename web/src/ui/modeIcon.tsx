import type { ReactNode } from "react";
import type { TransitMode } from "../worker/types";

/**
 * Our own drawings, as the National Rail and TfL logos need permission. Use
 * paths, not `<rect>`, which the print styles' `height: auto` would flatten.
 */
const ICONS: Partial<Record<TransitMode, { name: string; drawing: ReactNode }>> = {
  national_rail: {
    name: "National Rail",
    drawing: (
      <>
        <path d="M5.5 1.5h5A2.5 2.5 0 0 1 13 4v5.5a2.5 2.5 0 0 1-2.5 2.5h-5A2.5 2.5 0 0 1 3 9.5V4a2.5 2.5 0 0 1 2.5-2.5z" />
        <path d="M3 7h10M5.5 9.5h.01M10.5 9.5h.01M5 12l-1.5 2.5M11 12l1.5 2.5" />
      </>
    ),
  },
  // A train in a tunnel, so that its outline differs from the one above.
  tube: {
    name: "Tube",
    drawing: (
      <>
        <path d="M1.5 14.5V8a6.5 6.5 0 0 1 13 0v6.5" />
        <path
          d="M4.5 14V8.5a3.5 3.5 0 0 1 7 0V14zM6 10.5h4V8.3H6z"
          fill="currentColor"
          fillRule="evenodd"
          stroke="none"
        />
      </>
    ),
  },
  bus: {
    name: "Bus",
    drawing: (
      <>
        <path d="M3 2h10a1.5 1.5 0 0 1 1.5 1.5v7A1.5 1.5 0 0 1 13 12H3a1.5 1.5 0 0 1-1.5-1.5v-7A1.5 1.5 0 0 1 3 2z" />
        <path d="M1.5 5.5h13M1.5 8.8h13" />
        <path d="M4.7 13.2h.01M11.3 13.2h.01" strokeWidth="2.8" />
      </>
    ),
  },
};

/**
 * Draw a train, Tube train or bus before a ride's label, and say which it is
 * unless the label already does. Without it, Southern and Great Northern are
 * easy to mistake for the Northern line. Other kinds of ride have no drawing.
 */
export function ModeIcon({
  mode,
  label,
}: {
  readonly mode: TransitMode;
  readonly label: string;
}) {
  const icon = ICONS[mode];
  if (!icon) return null;
  const isSaid = label === icon.name;
  return (
    <svg
      className="mode-icon"
      viewBox="0 0 16 16"
      {...(isSaid ? { "aria-hidden": true } : { role: "img" })}
    >
      {!isSaid && <title>{icon.name}</title>}
      {icon.drawing}
    </svg>
  );
}
