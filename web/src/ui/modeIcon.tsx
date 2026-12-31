import type { ReactNode } from "react";
import type { TransitMode } from "../worker/types";

/** Our own drawings, as the National Rail and TfL logos need permission. */
const ICONS: Partial<Record<TransitMode, { name: string; drawing: ReactNode }>> = {
  national_rail: {
    name: "National Rail",
    drawing: (
      <>
        <rect x="3" y="1.5" width="10" height="10.5" rx="2.5" />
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
        <rect x="1.5" y="2" width="13" height="10" rx="1.5" />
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
