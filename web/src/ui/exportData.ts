import { DEFAULT_OFFICE_DAYS, formatOfficeDays } from "./officeDays";
import { formatParkingGbp } from "./parkingPrice";
import { DEFAULT_RAILCARD, formatRailcard, type Railcard } from "./railcard";
import type { WhatMattersRanking } from "../map/whatMatters";
import { formatMaxChanges, type MaxChanges } from "../worker/types";
import { labelArea } from "./areaName";
import type { ShortlistArea } from "./topAreas/ranking";

export interface ShortlistExportContext {
  readonly workplaceLabel?: string;
  readonly secondWorkplaceLabel?: string;
  readonly modeLabel?: string;
  readonly rentBedroomsLabel?: string;
  readonly sortLabel?: string;
  readonly officeDays?: number;
  readonly railcard?: Railcard;
  /** Daily parking price, while driving is on. */
  readonly parkingGbp?: number;
  readonly maxCutoffMins?: number;
  readonly maxChanges?: MaxChanges;
  readonly maxRentGbp?: number | null;
  readonly maxCrimePer1k?: number | null;
  readonly hasCrime?: boolean;
  readonly areaLimitsLabel?: string;
  /** What people said matters, and how each area does on it. */
  readonly whatMatters?: Pick<WhatMattersRanking, "label" | "explain"> | null;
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
    .replace(/\\/g, "\\\\")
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

/** Name an area and the others in its place, as the list does. */
function formatShortlistAreaLabel(area: ShortlistArea): string {
  const { name, near } = labelArea(area.hexId, area.stationName);
  const stations = [
    near && `near ${near}`,
    area.nearby.length > 0 && `also ${area.nearby.join(", ")}`,
  ].filter(Boolean);
  return stations.length > 0 ? `${name} (${stations.join(", ")})` : name;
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

function formatShortlistHeaders(
  includeTotal: boolean,
  includeCrime: boolean,
  whatMatters?: string,
): string[] {
  return [
    "Rank",
    "Area",
    "Commute (min)",
    "Rent (GBP/mo)",
    ...(includeTotal ? ["Total cost (GBP/mo)"] : []),
    ...(includeCrime ? ["Crime (/1k/yr)"] : []),
    ...(whatMatters ? [`What matters: ${whatMatters}`] : []),
  ];
}

/** Mark a total that may well be less, as it is on screen. */
function formatTotal(
  { totalGbp, upTo }: ShortlistArea,
  format: (gbp: number) => string,
): string | undefined {
  if (totalGbp === undefined) return undefined;
  return `${upTo ? "Up to " : ""}${format(totalGbp)}`;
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
  const includeTotal = areas.some((area) => area.totalGbp !== undefined);
  const headers = formatShortlistHeaders(
    includeTotal,
    includeCrime,
    context?.whatMatters?.label,
  );

  const rows: string[] = [formatCsvRow(headers)];
  areas.forEach((area, index) => {
    const baseCells: (string | number | null)[] = [
      index + 1,
      formatShortlistAreaLabel(area),
      area.activeMins,
      area.rentGbp > 0 ? area.rentGbp : "",
      ...(includeTotal ? [formatTotal(area, String) ?? ""] : []),
    ];
    if (includeCrime) {
      const crime = formatCrimeInt(area.crimeRatePer1k);
      baseCells.push(crime ?? "");
    }
    if (context?.whatMatters) {
      baseCells.push(context.whatMatters.explain(area.hexId));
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
  const includeTotal = areas.some((area) => area.totalGbp !== undefined);
  const headers = formatShortlistHeaders(
    includeTotal,
    includeCrime,
    context?.whatMatters?.label,
  );
  const divider = `| ${headers.map((name) => (name === "Area" ? "---" : "---:")).join(" | ")} |`;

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
  if (context?.maxChanges != null) {
    metaParts.push(formatMaxChanges(context.maxChanges));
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
  if (context?.areaLimitsLabel) {
    metaParts.push(context.areaLimitsLabel);
  }
  const officeDays = context?.officeDays ?? DEFAULT_OFFICE_DAYS;
  if (officeDays !== DEFAULT_OFFICE_DAYS) {
    metaParts.push(formatOfficeDays(officeDays));
  }
  const railcard = context?.railcard ?? DEFAULT_RAILCARD;
  if (includeTotal && railcard !== DEFAULT_RAILCARD) {
    metaParts.push(formatRailcard(railcard));
  }
  if (includeTotal && context?.parkingGbp !== undefined) {
    metaParts.push(
      `Station parking \u00a3${formatParkingGbp(context.parkingGbp)} a day`,
    );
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
      ...(includeTotal
        ? [formatTotal(area, (gbp) => gbp.toLocaleString("en-GB")) ?? "-"]
        : []),
    ];
    if (includeCrime) {
      const crime = formatCrimeInt(area.crimeRatePer1k);
      cells.push(crime !== null ? String(crime) : "-");
    }
    if (context?.whatMatters) {
      cells.push(context.whatMatters.explain(area.hexId));
    }
    lines.push(formatMarkdownRow(cells));
  });

  return lines.join("\n");
}

/** Build a clean ASCII CSV filename derived from prefix and optional workplace label. */
export function buildExportFilename(
  prefix: string,
  workplaceLabel?: string,
): string {
  const slug = (workplaceLabel ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug ? `${prefix}-${slug}.csv` : `${prefix}.csv`;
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
