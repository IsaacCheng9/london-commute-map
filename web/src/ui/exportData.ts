import type { ShortlistArea } from "./shortlistPanel";

export interface ShortlistExportContext {
  readonly workplaceLabel?: string;
  readonly secondWorkplaceLabel?: string;
  readonly modeLabel?: string;
  readonly rentBedroomsLabel?: string;
  readonly sortLabel?: string;
  readonly maxCutoffMins?: number;
  readonly maxRentGbp?: number | null;
  readonly maxCrimePer1k?: number | null;
  readonly hasCrime?: boolean;
}

export interface ComparisonExportEntry {
  readonly areaName: string;
  readonly hexId?: string;
  readonly scheduledMins?: number | null;
  readonly p50Mins?: number | null;
  readonly p90Mins?: number | null;
  readonly satLateMins?: number | null;
  readonly rentGbp?: number | null;
  readonly soldPriceKGbp?: number | null;
  readonly crimeRatePer1k?: number | null;
  readonly councilTaxBandDGbp?: number | null;
  readonly gigabitPct?: number | null;
}

export interface ComparisonExportContext {
  readonly workplaceLabel?: string;
  readonly secondWorkplaceLabel?: string;
  readonly rentBedroomsLabel?: string;
  readonly hasCrime?: boolean;
}

const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;
const CSV_QUOTE_REQUIRED_RE = /[",\r\n]/;

/**
 * Neutralize potential spreadsheet formula injection by prefixing cells
 * beginning with =, +, -, @, tab, or carriage return with a single quote.
 */
export function neutralizeSpreadsheetFormula(value: string): string {
  return FORMULA_PREFIX_RE.test(value) ? `'${value}` : value;
}

/**
 * Format a single CSV cell according to RFC-4180 with spreadsheet
 * formula-injection neutralization.
 */
export function escapeCsvCell(
  value: string | number | null | undefined,
): string {
  if (value === null || value === undefined) {
    return "";
  }
  const raw = typeof value === "number" ? String(value) : value;
  const safe = neutralizeSpreadsheetFormula(raw);
  if (CSV_QUOTE_REQUIRED_RE.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

/** Escape pipe characters and line breaks for GitHub Flavored Markdown cells. */
export function escapeMarkdownCell(
  value: string | number | null | undefined,
): string {
  if (value === null || value === undefined) {
    return "";
  }
  return String(value)
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/\|/g, "\\|");
}

function formatCsvRow(
  cells: readonly (string | number | null | undefined)[],
): string {
  return cells.map((cell) => escapeCsvCell(cell)).join(",");
}

function formatMarkdownRow(
  cells: readonly (string | number | null | undefined)[],
): string {
  return `| ${cells.map((cell) => escapeMarkdownCell(cell)).join(" | ")} |`;
}

function formatShortlistAreaLabel(area: ShortlistArea): string {
  return area.isApproximateStation
    ? `Near ${area.stationName}`
    : area.stationName;
}

function formatCrimeInt(crimeRatePer1k: number | null | undefined): number | null {
  if (
    crimeRatePer1k === null ||
    crimeRatePer1k === undefined ||
    !Number.isFinite(crimeRatePer1k) ||
    crimeRatePer1k <= 0
  ) {
    return null;
  }
  return Math.max(1, Math.round(crimeRatePer1k));
}

function formatWorkplaceSummary(
  workplaceLabel?: string,
  secondWorkplaceLabel?: string,
): string | null {
  const first = workplaceLabel?.trim();
  const second = secondWorkplaceLabel?.trim();
  if (first && second) {
    return `${first} + ${second}`;
  }
  return first || null;
}

/**
 * Format ranked Top areas shortlist rows as an RFC-4180 CSV document.
 */
export function formatShortlistCsv(
  areas: readonly ShortlistArea[],
  context?: ShortlistExportContext,
): string {
  const includeCrime =
    context?.hasCrime ?? areas.some((area) => area.crimeRatePer1k > 0);
  const headers = includeCrime
    ? ["Rank", "Area", "Commute (min)", "Rent (GBP/mo)", "Crime (/1k/yr)"]
    : ["Rank", "Area", "Commute (min)", "Rent (GBP/mo)"];

  const rows: string[] = [formatCsvRow(headers)];
  areas.forEach((area, index) => {
    const baseCells: (string | number | null)[] = [
      index + 1,
      formatShortlistAreaLabel(area),
      area.activeMins,
      area.rentGbp > 0 ? area.rentGbp : "",
    ];
    if (includeCrime) {
      const crime = formatCrimeInt(area.crimeRatePer1k);
      baseCells.push(crime ?? "");
    }
    rows.push(formatCsvRow(baseCells));
  });

  return rows.join("\r\n");
}

/**
 * Format ranked Top areas shortlist rows as a GitHub Flavored Markdown table.
 */
export function formatShortlistMarkdown(
  areas: readonly ShortlistArea[],
  context?: ShortlistExportContext,
): string {
  const includeCrime =
    context?.hasCrime ?? areas.some((area) => area.crimeRatePer1k > 0);
  const headers = includeCrime
    ? ["Rank", "Area", "Commute (min)", "Rent (GBP/mo)", "Crime (/1k/yr)"]
    : ["Rank", "Area", "Commute (min)", "Rent (GBP/mo)"];
  const divider = includeCrime
    ? "| ---: | --- | ---: | ---: | ---: |"
    : "| ---: | --- | ---: | ---: |";

  const lines: string[] = [];
  const metaParts: string[] = [];
  const workplace = formatWorkplaceSummary(
    context?.workplaceLabel,
    context?.secondWorkplaceLabel,
  );
  if (workplace) {
    metaParts.push(workplace);
  }
  if (context?.modeLabel) {
    metaParts.push(context.modeLabel);
  }
  if (context?.rentBedroomsLabel) {
    metaParts.push(context.rentBedroomsLabel);
  }
  if (context?.maxCutoffMins !== undefined) {
    metaParts.push(`<=${context.maxCutoffMins}m`);
  }
  if (context?.maxRentGbp !== undefined && context.maxRentGbp !== null) {
    metaParts.push(`<=GBP ${context.maxRentGbp.toLocaleString("en-GB")}/mo`);
  }
  if (
    includeCrime &&
    context?.maxCrimePer1k !== undefined &&
    context.maxCrimePer1k !== null
  ) {
    metaParts.push(`<=${context.maxCrimePer1k}/1k`);
  }
  if (context?.sortLabel) {
    metaParts.push(context.sortLabel);
  }

  if (metaParts.length > 0) {
    lines.push(
      `### Top areas (${escapeMarkdownCell(metaParts.join(" | "))})`,
    );
    lines.push("");
  }

  lines.push(formatMarkdownRow(headers));
  lines.push(divider);

  areas.forEach((area, index) => {
    const cells: (string | number)[] = [
      index + 1,
      formatShortlistAreaLabel(area),
      area.activeMins,
      area.rentGbp > 0 ? area.rentGbp.toLocaleString("en-GB") : "-",
    ];
    if (includeCrime) {
      const crime = formatCrimeInt(area.crimeRatePer1k);
      cells.push(crime !== null ? String(crime) : "-");
    }
    lines.push(formatMarkdownRow(cells));
  });

  return lines.join("\n");
}

function getComparisonColumns(
  entries: readonly ComparisonExportEntry[],
  context?: ComparisonExportContext,
): {
  readonly includeSoldPrice: boolean;
  readonly includeCrime: boolean;
  readonly includeCouncilTax: boolean;
  readonly includeGigabit: boolean;
} {
  return {
    includeSoldPrice: entries.some(
      (entry) =>
        entry.soldPriceKGbp !== undefined &&
        entry.soldPriceKGbp !== null &&
        entry.soldPriceKGbp > 0,
    ),
    includeCrime:
      context?.hasCrime ??
      entries.some((entry) => formatCrimeInt(entry.crimeRatePer1k) !== null),
    includeCouncilTax: entries.some(
      (entry) =>
        entry.councilTaxBandDGbp !== undefined &&
        entry.councilTaxBandDGbp !== null &&
        entry.councilTaxBandDGbp > 0,
    ),
    includeGigabit: entries.some(
      (entry) =>
        entry.gigabitPct !== undefined &&
        entry.gigabitPct !== null &&
        Number.isFinite(entry.gigabitPct),
    ),
  };
}

/**
 * Format pinned area comparison entries as an RFC-4180 CSV document.
 */
export function formatComparisonCsv(
  entries: readonly ComparisonExportEntry[],
  context?: ComparisonExportContext,
): string {
  const cols = getComparisonColumns(entries, context);
  const headers: string[] = [
    "Area",
    "Scheduled (min)",
    "P50 (min)",
    "P90 (min)",
    "Sat Late (min)",
    "Rent (GBP/mo)",
  ];
  if (cols.includeSoldPrice) headers.push("Sold Price (k GBP)");
  if (cols.includeCrime) headers.push("Crime (/1k/yr)");
  if (cols.includeCouncilTax) headers.push("Council Tax Band D (GBP/yr)");
  if (cols.includeGigabit) headers.push("Gigabit (%)");

  const rows: string[] = [formatCsvRow(headers)];
  for (const entry of entries) {
    const cells: (string | number | null | undefined)[] = [
      entry.areaName,
      entry.scheduledMins ?? "",
      entry.p50Mins ?? "",
      entry.p90Mins ?? "",
      entry.satLateMins ?? "",
      entry.rentGbp !== undefined && entry.rentGbp !== null && entry.rentGbp > 0
        ? entry.rentGbp
        : "",
    ];
    if (cols.includeSoldPrice) {
      cells.push(
        entry.soldPriceKGbp !== undefined &&
          entry.soldPriceKGbp !== null &&
          entry.soldPriceKGbp > 0
          ? entry.soldPriceKGbp
          : "",
      );
    }
    if (cols.includeCrime) {
      cells.push(formatCrimeInt(entry.crimeRatePer1k) ?? "");
    }
    if (cols.includeCouncilTax) {
      cells.push(
        entry.councilTaxBandDGbp !== undefined &&
          entry.councilTaxBandDGbp !== null &&
          entry.councilTaxBandDGbp > 0
          ? entry.councilTaxBandDGbp
          : "",
      );
    }
    if (cols.includeGigabit) {
      cells.push(
        entry.gigabitPct !== undefined &&
          entry.gigabitPct !== null &&
          Number.isFinite(entry.gigabitPct)
          ? Math.round(entry.gigabitPct)
          : "",
      );
    }
    rows.push(formatCsvRow(cells));
  }

  return rows.join("\r\n");
}

/**
 * Format pinned area comparison entries as a GitHub Flavored Markdown table.
 */
export function formatComparisonMarkdown(
  entries: readonly ComparisonExportEntry[],
  context?: ComparisonExportContext,
): string {
  const cols = getComparisonColumns(entries, context);
  const headers: string[] = [
    "Area",
    "Scheduled (min)",
    "P50 (min)",
    "P90 (min)",
    "Sat Late (min)",
    "Rent (GBP/mo)",
  ];
  const alignments: string[] = ["---", "---:", "---:", "---:", "---:", "---:"];
  if (cols.includeSoldPrice) {
    headers.push("Sold Price (k GBP)");
    alignments.push("---:");
  }
  if (cols.includeCrime) {
    headers.push("Crime (/1k/yr)");
    alignments.push("---:");
  }
  if (cols.includeCouncilTax) {
    headers.push("Council Tax Band D (GBP/yr)");
    alignments.push("---:");
  }
  if (cols.includeGigabit) {
    headers.push("Gigabit (%)");
    alignments.push("---:");
  }

  const lines: string[] = [];
  const metaParts: string[] = [];
  const workplace = formatWorkplaceSummary(
    context?.workplaceLabel,
    context?.secondWorkplaceLabel,
  );
  if (workplace) {
    metaParts.push(workplace);
  }
  if (context?.rentBedroomsLabel) {
    metaParts.push(context.rentBedroomsLabel);
  }
  if (metaParts.length > 0) {
    lines.push(
      `### Area comparison (${escapeMarkdownCell(metaParts.join(" | "))})`,
    );
    lines.push("");
  }

  lines.push(formatMarkdownRow(headers));
  lines.push(`| ${alignments.join(" | ")} |`);

  const fmtMins = (value: number | null | undefined): string =>
    value === null || value === undefined ? "-" : String(value);

  for (const entry of entries) {
    const cells: string[] = [
      entry.areaName,
      fmtMins(entry.scheduledMins),
      fmtMins(entry.p50Mins),
      fmtMins(entry.p90Mins),
      fmtMins(entry.satLateMins),
      entry.rentGbp !== undefined && entry.rentGbp !== null && entry.rentGbp > 0
        ? entry.rentGbp.toLocaleString("en-GB")
        : "-",
    ];
    if (cols.includeSoldPrice) {
      cells.push(
        entry.soldPriceKGbp !== undefined &&
          entry.soldPriceKGbp !== null &&
          entry.soldPriceKGbp > 0
          ? entry.soldPriceKGbp.toLocaleString("en-GB")
          : "-",
      );
    }
    if (cols.includeCrime) {
      const crime = formatCrimeInt(entry.crimeRatePer1k);
      cells.push(crime !== null ? String(crime) : "-");
    }
    if (cols.includeCouncilTax) {
      cells.push(
        entry.councilTaxBandDGbp !== undefined &&
          entry.councilTaxBandDGbp !== null &&
          entry.councilTaxBandDGbp > 0
          ? entry.councilTaxBandDGbp.toLocaleString("en-GB")
          : "-",
      );
    }
    if (cols.includeGigabit) {
      cells.push(
        entry.gigabitPct !== undefined &&
          entry.gigabitPct !== null &&
          Number.isFinite(entry.gigabitPct)
          ? `${Math.round(entry.gigabitPct)}%`
          : "-",
      );
    }
    lines.push(formatMarkdownRow(cells));
  }

  return lines.join("\n");
}

/** Build a clean ASCII export filename derived from prefix and optional workplace label. */
export function buildExportFilename(
  prefix: string,
  extension: "csv" | "md",
  workplaceLabel?: string,
): string {
  const slug = (workplaceLabel ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug ? `${prefix}-${slug}.${extension}` : `${prefix}.${extension}`;
}

/**
 * Trigger a browser file download using a temporary Blob object URL and
 * immediately revoke the object URL after initiating the download.
 */
export function downloadTextFile(
  content: string,
  filename: string,
  mimeType: string,
): boolean {
  if (
    typeof document === "undefined" ||
    typeof Blob === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return false;
  }

  const blob = new Blob([content], { type: mimeType });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  link.style.display = "none";
  document.body.appendChild(link);
  try {
    link.click();
    return true;
  } catch {
    return false;
  } finally {
    link.remove();
    if (typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(objectUrl);
    }
  }
}

/** Copy text to the system clipboard with an execCommand fallback. */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === "function"
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy execCommand copy when Clipboard API is denied.
    }
  }
  if (
    typeof document === "undefined" ||
    typeof document.execCommand !== "function"
  ) {
    return false;
  }
  const previousFocus =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
    previousFocus?.focus();
  }
}
