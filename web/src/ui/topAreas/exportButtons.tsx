/** Save the list as a spreadsheet, or copy it as a table. */
import { useEffect, useRef, useState } from "react";
import {
  formatFullReliabilityLabel,
  formatRentBedroomShortLabel,
} from "../../worker/types";
import { classNames } from "../classNames";
import {
  buildExportFilename,
  copyTextToClipboard,
  downloadTextFile,
  formatShortlistCsv,
  formatShortlistMarkdown,
  type ShortlistExportContext,
} from "../exportData";
import type { ShortlistPanelViewState } from "./panel";
import { SORT_LABELS, type ShortlistArea } from "./ranking";

/** Long enough to read whether the copy worked. */
const COPY_RESULT_MS = 2000;

const describeSettings = (
  view: ShortlistPanelViewState,
): ShortlistExportContext => ({
  ...view,
  modeLabel: formatFullReliabilityLabel(view.mode),
  rentBedroomsLabel: formatRentBedroomShortLabel(view.rentBedrooms),
  sortLabel: SORT_LABELS[view.sortBy],
});

export function ExportButtons({
  view,
  areas,
}: {
  readonly view: ShortlistPanelViewState;
  readonly areas: readonly ShortlistArea[];
}) {
  const [copy, setCopy] = useState<{ readonly worked: boolean }>();
  const lastCopy = useRef(0);
  useEffect(() => {
    if (!copy) return;
    const timer = setTimeout(() => setCopy(undefined), COPY_RESULT_MS);
    return () => clearTimeout(timer);
  }, [copy]);

  function saveCsv(): void {
    downloadTextFile(
      formatShortlistCsv(areas, describeSettings(view)),
      buildExportFilename("london-commute-top-areas", view.workplaceLabel),
      "text/csv;charset=utf-8",
    );
  }

  async function copyMarkdown(): Promise<void> {
    const markdown = formatShortlistMarkdown(areas, describeSettings(view));
    const thisCopy = ++lastCopy.current;
    const worked = await copyTextToClipboard(markdown);
    // An earlier press can be answered late, and must not replace this one.
    if (thisCopy === lastCopy.current) setCopy({ worked });
  }

  const isExample = view.engineSource === "demo";
  if (isExample) {
    return (
      <div className="shortlist-drawer__footer shortlist-drawer__footer--note">
        <span>{"Made-up figures can't be exported"}</span>
      </div>
    );
  }
  const isDisabled = areas.length === 0;
  return (
    <div className="shortlist-drawer__footer">
      <button
        type="button"
        className="shortlist-export-btn"
        data-shortlist-export="csv"
        disabled={isDisabled}
        onClick={saveCsv}
      >
        Export CSV
      </button>
      <button
        type="button"
        className={classNames(
          "shortlist-export-btn",
          copy && (copy.worked ? "is-copied" : "is-error"),
        )}
        data-shortlist-export="markdown"
        disabled={isDisabled}
        onClick={() => void copyMarkdown()}
      >
        {copy ? (copy.worked ? "Copied" : "Copy failed") : "Copy list"}
      </button>
      <span className="sr-only" role="status" aria-live="polite">
        {copy &&
          (copy.worked
            ? "Top areas copied as a Markdown table."
            : "Could not copy Top areas.")}
      </span>
    </div>
  );
}
