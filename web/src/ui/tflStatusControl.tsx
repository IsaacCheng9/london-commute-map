/** Show live TfL status on a pill, whose box groups disrupted and good lines. */
import "./tflStatusControl.css";
import {
  formatStatusTime,
  summarizeDisruptionReason,
  type LineLiveStatus,
  type TflStatusSnapshot,
} from "./tflStatus";

const POPOVER_ID = "tfl-status-popover";
const GOOD_HEADING_ID = "tfl-status-good-heading";

function DisruptedCard({
  line: { lineName, color, severity, statusDescription, reason },
}: {
  readonly line: LineLiveStatus;
}) {
  const summary = reason ? summarizeDisruptionReason(reason, lineName) : "";
  return (
    <li
      className={`tfl-status__disrupted-card tfl-status__disrupted-card--${severity}`}
      style={{ borderLeftColor: color }}
    >
      <div className="tfl-status__disrupted-head">
        <span className="tfl-status__line-name">{lineName}</span>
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

function GoodChip({
  line: { lineName, color, statusDescription },
}: {
  readonly line: LineLiveStatus;
}) {
  return (
    <li
      className="tfl-status__good-chip"
      title={`${lineName}: ${statusDescription}`}
    >
      <span
        className="tfl-status__good-dot"
        style={{ backgroundColor: color }}
        aria-hidden="true"
      />
      <span className="tfl-status__good-name">{lineName}</span>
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
  const disrupted: LineLiveStatus[] = [];
  const good: LineLiveStatus[] = [];
  if (status) {
    for (const line of status.lines) {
      if (line.severity === "good") {
        good.push(line);
      } else {
        disrupted.push(line);
      }
    }
  }
  const allGood = disrupted.length === 0;
  const goodHeading = allGood
    ? `All lines running well (${good.length})`
    : `Running well (${good.length})`;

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
        {disrupted.length > 0 && (
          <ul
            className="tfl-status__disrupted-list"
            aria-label="Disrupted lines"
          >
            {disrupted.map((line) => (
              <DisruptedCard key={line.lineName} line={line} />
            ))}
          </ul>
        )}
        {good.length > 0 && (
          <div
            className={`tfl-status__good-section${allGood ? " tfl-status__good-section--all-good" : ""}`}
          >
            <p className="tfl-status__good-heading" id={GOOD_HEADING_ID}>
              {goodHeading}
            </p>
            <ul
              className="tfl-status__good-chips"
              aria-labelledby={GOOD_HEADING_ID}
            >
              {good.map((line) => (
                <GoodChip key={line.lineName} line={line} />
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}
