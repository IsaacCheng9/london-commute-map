/** Show live TfL status on a pill, whose box lists each line. */
import {
  formatStatusTime,
  summarizeDisruptionReason,
  type LineLiveStatus,
  type TflStatusSnapshot,
} from "./tflStatus";

const POPOVER_ID = "tfl-status-popover";

function Line({
  line: { lineName, color, severity, statusDescription, reason },
}: {
  readonly line: LineLiveStatus;
}) {
  const summary =
    severity !== "good" && reason && summarizeDisruptionReason(reason, lineName);
  return (
    <li className={`tfl-status__row tfl-status__row--${severity}`}>
      <div className="tfl-status__row-main">
        <span className="tfl-status__line">
          <span
            className="tfl-status__swatch"
            style={{ backgroundColor: color }}
            aria-hidden="true"
          />
          <span className="tfl-status__line-name">{lineName}</span>
        </span>
        <span className={`tfl-status__badge tfl-status__badge--${severity}`}>
          {statusDescription}
        </span>
      </div>
      {summary && (
        <p className="tfl-status__reason" title={reason}>
          {summary}
        </p>
      )}
    </li>
  );
}

export function TflStatusControl({
  status,
  isHidden,
  isOpen,
  isLoading,
  isCoolingDown,
  onToggle,
  onRefresh,
}: {
  /** The latest answer, or null if there is none to show. */
  readonly status: TflStatusSnapshot | null;
  readonly isHidden: boolean;
  readonly isOpen: boolean;
  readonly isLoading: boolean;
  /** Whether the last load is too recent for another. */
  readonly isCoolingDown: boolean;
  readonly onToggle: () => void;
  readonly onRefresh: () => void;
}) {
  const isRefreshOff = isLoading || isCoolingDown;
  return (
    <div className="tfl-status" hidden={isHidden}>
      <button
        type="button"
        className="tfl-status__toggle"
        aria-expanded={isOpen}
        aria-controls={POPOVER_ID}
        onClick={onToggle}
      >
        <span
          className={`tfl-status__dot tfl-status__dot--${status?.worstSeverity ?? "good"}`}
          aria-hidden="true"
        />
        <span className="tfl-status__label">
          {status &&
            `TfL Live: ${status.disruptedCount === 0 ? "All good" : `${status.disruptedCount} disrupted`}`}
        </span>
      </button>
      <div
        id={POPOVER_ID}
        className="tfl-status__popover"
        role="region"
        aria-label="Live TfL line status"
        hidden={!isOpen}
      >
        <div className="tfl-status__header">
          <span className="tfl-status__title">TfL Live Status</span>
          <div className="tfl-status__meta">
            <span className="tfl-status__updated">
              {status && `Updated ${formatStatusTime(status.updatedAt)}`}
            </span>
            {/* Turn it off without disabling it, which would drop the focus. */}
            <button
              type="button"
              className="tfl-status__refresh"
              aria-disabled={isRefreshOff}
              title={isCoolingDown ? "You can refresh every 30 seconds" : ""}
              onClick={isRefreshOff ? undefined : onRefresh}
            >
              {isLoading ? "Refreshing..." : "Refresh"}
            </button>
          </div>
        </div>
        <ul className="tfl-status__list">
          {status?.lines.map((line) => <Line key={line.lineName} line={line} />)}
        </ul>
      </div>
    </div>
  );
}
