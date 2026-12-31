/** Let a panel grow over most of the map, and shrink again. */

/** Narrower windows would gain little width. Matches styles.css. */
export const EXPAND_QUERY = "(min-width: 1280px)";

/** Add this class to a panel to give it the larger size. */
export const EXPANDED_CLASS = "expanded-panel";

/** Shrink a panel once the window is too narrow for the larger size. */
export function onTooNarrowToExpand(
  shrink: () => void,
  signal: AbortSignal,
): void {
  window.matchMedia?.(EXPAND_QUERY).addEventListener?.(
    "change",
    ({ matches }) => {
      // Paper is often narrower than the window, but the panel is still open.
      if (!matches && !window.matchMedia("print").matches) shrink();
    },
    { signal },
  );
}

export function ExpandButton({
  isExpanded,
  onToggle,
}: {
  readonly isExpanded: boolean;
  readonly onToggle: () => void;
}) {
  const name = isExpanded ? "Shrink" : "Expand";
  return (
    <button
      type="button"
      className="expand-button"
      aria-label={name}
      title={name}
      onClick={onToggle}
    >
      {/* Point both arrowheads out to expand, and in to shrink. */}
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path
          d={
            isExpanded
              ? "M14.5 1.5 9.5 6.5m0-4v4h4M1.5 14.5l5-5m0 4v-4h-4"
              : "M2.5 13.5l11-11m-4.5 0h4.5V7M2.5 9v4.5H7"
          }
        />
      </svg>
    </button>
  );
}
