import {
  resolveTflLineStyle,
  type TransitNetworkMode,
} from "../worker/transitNetwork";
import type { TransitMode } from "../worker/types";

export const DEFAULT_TFL_STATUS_URL =
  "https://api.tfl.gov.uk/Line/Mode/tube,dlr/Status";
export const DEFAULT_TFL_STATUS_TIMEOUT_MS = 5_000;
export const DEFAULT_TFL_STATUS_REFRESH_MS = 5 * 60 * 1_000;

export type LiveStatusSeverity = "good" | "minor" | "severe";

export interface LineLiveStatus {
  readonly id: string;
  readonly lineName: string;
  readonly mode: TransitNetworkMode;
  readonly color: string;
  readonly severity: LiveStatusSeverity;
  readonly severityCode: number;
  readonly statusDescription: string;
  readonly reason?: string;
}

export interface TflStatusSnapshot {
  readonly lines: readonly LineLiveStatus[];
  readonly byLine: ReadonlyMap<string, LineLiveStatus>;
  readonly updatedAt: Date;
  readonly disruptedCount: number;
  readonly worstSeverity: LiveStatusSeverity;
}

export interface FetchTflStatusOptions {
  readonly url?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

export interface TflStatusPollerOptions {
  readonly url?: string;
  readonly timeoutMs?: number;
  readonly refreshIntervalMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly doc?: Document;
  readonly now?: () => number;
  readonly onUpdate: (snapshot: TflStatusSnapshot) => void;
  readonly onLoadingChange?: (loading: boolean) => void;
}

// TfL Unified API /Line/Meta/Severity codes mapped to UI severity tiers.
const GOOD_SEVERITY_CODES = new Set<number>([
  10, // Good Service
  18, // No Issues
  19, // Information
]);

const MINOR_SEVERITY_CODES = new Set<number>([
  0, // Special Service
  7, // Reduced Service
  8, // Bus Service
  9, // Minor Delays
  12, // Exit Only
  13, // No Step Free Access
  14, // Change of frequency
  15, // Diverted
  17, // Issues Reported
]);

const SEVERE_SEVERITY_CODES = new Set<number>([
  1, // Closed
  2, // Suspended
  3, // Part Suspended
  4, // Planned Closure
  5, // Part Closure
  6, // Severe Delays
  11, // Part Closed
  16, // Not Running
  20, // Service Closed
]);

const KNOWN_TUBE_LINE_NAMES = new Set<string>([
  "Bakerloo",
  "Central",
  "Circle",
  "District",
  "Hammersmith & City",
  "Jubilee",
  "Metropolitan",
  "Northern",
  "Piccadilly",
  "Victoria",
  "Waterloo & City",
]);

const KNOWN_OVERGROUND_LINE_NAMES = new Set<string>([
  "Liberty",
  "Lioness",
  "Mildmay",
  "Suffragette",
  "Weaver",
  "Windrush",
]);

function severityTierRank(severity: LiveStatusSeverity): number {
  switch (severity) {
    case "severe":
      return 2;
    case "minor":
      return 1;
    case "good":
      return 0;
  }
}

function severityCodeRank(
  code: number,
  severity: LiveStatusSeverity,
): number {
  if (severity === "severe") {
    if (code === 1 || code === 2 || code === 16 || code === 20) return 30;
    if (code === 3 || code === 4 || code === 5 || code === 11) return 25;
    if (code === 6) return 20;
    return 15;
  }
  if (severity === "minor") {
    if (code === 7 || code === 8) return 12;
    if (code === 0) return 11;
    if (code === 9) return 10;
    if (code === 14 || code === 15 || code === 17 || code === 12 || code === 13) {
      return 8;
    }
    return 5;
  }
  if (code === 10) return 2;
  if (code === 18) return 1;
  return 0;
}

/** Classify a TfL numeric statusSeverity code into good, minor, or severe. */
export function classifyTflSeverity(
  severityCode: number,
  description?: string,
): LiveStatusSeverity {
  if (SEVERE_SEVERITY_CODES.has(severityCode)) {
    return "severe";
  }
  if (MINOR_SEVERITY_CODES.has(severityCode)) {
    return "minor";
  }
  if (GOOD_SEVERITY_CODES.has(severityCode)) {
    return "good";
  }
  const desc = description?.trim() ?? "";
  if (
    /\b(?:suspended|closed|closure|not running|no service|severe)\b/i.test(desc)
  ) {
    return "severe";
  }
  if (severityCode < 10) {
    return "minor";
  }
  return "good";
}

function defaultDescriptionForSeverity(
  code: number,
  severity: LiveStatusSeverity,
): string {
  switch (code) {
    case 0:
      return "Special Service";
    case 1:
      return "Closed";
    case 2:
      return "Suspended";
    case 3:
      return "Part Suspended";
    case 4:
      return "Planned Closure";
    case 5:
      return "Part Closure";
    case 6:
      return "Severe Delays";
    case 7:
      return "Reduced Service";
    case 8:
      return "Bus Service";
    case 9:
      return "Minor Delays";
    case 10:
      return "Good Service";
    case 11:
      return "Part Closed";
    case 14:
      return "Change of frequency";
    case 16:
      return "Not Running";
    case 18:
      return "No Issues";
    case 20:
      return "Service Closed";
    default:
      return severity === "good"
        ? "Good Service"
        : severity === "severe"
          ? "Severe Disruption"
          : "Minor Delays";
  }
}

function mapApiModeName(
  rawMode: unknown,
  rawName: string,
): TransitNetworkMode | null {
  if (typeof rawMode === "string") {
    const normalized = rawMode.trim().toLowerCase();
    if (normalized === "tube") return "tube";
    if (normalized === "dlr") return "dlr";
    if (normalized === "elizabeth-line" || normalized === "elizabeth") {
      return "elizabeth";
    }
    if (normalized === "overground" || normalized === "london-overground") {
      return "overground";
    }
    return null;
  }

  const trimmed = rawName.trim();
  if (/^(?:dlr|docklands\s+light\s+railway)\b/i.test(trimmed)) return "dlr";
  if (/^elizabeth\b/i.test(trimmed)) return "elizabeth";
  const tubeStyle = resolveTflLineStyle(trimmed, "tube");
  if (KNOWN_TUBE_LINE_NAMES.has(tubeStyle.lineName)) return "tube";
  const overgroundStyle = resolveTflLineStyle(trimmed, "overground");
  if (KNOWN_OVERGROUND_LINE_NAMES.has(overgroundStyle.lineName)) {
    return "overground";
  }
  return null;
}

function normalizeReason(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const collapsed = raw.replace(/\s+/g, " ").trim();
  return collapsed.length > 0 ? collapsed : undefined;
}

interface ParsedStatusCandidate {
  readonly severity: LiveStatusSeverity;
  readonly severityCode: number;
  readonly statusDescription: string;
  readonly reason?: string;
  readonly tierRank: number;
  readonly codeRank: number;
}

function isWorseCandidate(
  candidate: ParsedStatusCandidate,
  current: ParsedStatusCandidate,
): boolean {
  if (candidate.tierRank !== current.tierRank) {
    return candidate.tierRank > current.tierRank;
  }
  if (candidate.codeRank !== current.codeRank) {
    return candidate.codeRank > current.codeRank;
  }
  return Boolean(candidate.reason) && !current.reason;
}

/**
 * Parse a raw TfL /Line/Mode/.../Status JSON payload defensively into
 * deduplicated canonical LineLiveStatus entries sorted by worst severity first.
 */
export function parseTflStatusResponse(payload: unknown): LineLiveStatus[] {
  if (!Array.isArray(payload)) {
    return [];
  }

  const byLine = new Map<string, LineLiveStatus>();

  for (const item of payload) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const record = item as Record<string, unknown>;
    const rawName =
      typeof record.name === "string" && record.name.trim().length > 0
        ? record.name.trim()
        : typeof record.id === "string" && record.id.trim().length > 0
          ? record.id.trim()
          : null;
    if (!rawName) {
      continue;
    }

    const mode = mapApiModeName(record.modeName, rawName);
    if (!mode) {
      continue;
    }

    const rawStatuses = record.lineStatuses;
    if (!Array.isArray(rawStatuses) || rawStatuses.length === 0) {
      continue;
    }

    let worst: ParsedStatusCandidate | null = null;
    let fallbackReason: string | undefined;

    for (const statusEntry of rawStatuses) {
      if (
        !statusEntry ||
        typeof statusEntry !== "object" ||
        Array.isArray(statusEntry)
      ) {
        continue;
      }
      const statusRecord = statusEntry as Record<string, unknown>;
      const rawCode = statusRecord.statusSeverity;
      if (typeof rawCode !== "number" || !Number.isFinite(rawCode)) {
        continue;
      }
      const severityCode = Math.trunc(rawCode);
      const rawDesc =
        typeof statusRecord.statusSeverityDescription === "string"
          ? statusRecord.statusSeverityDescription.replace(/\s+/g, " ").trim()
          : "";
      const severity = classifyTflSeverity(severityCode, rawDesc);
      const statusDescription =
        rawDesc || defaultDescriptionForSeverity(severityCode, severity);
      const reason = normalizeReason(statusRecord.reason);
      if (severity !== "good" && reason && !fallbackReason) {
        fallbackReason = reason;
      }

      const candidate: ParsedStatusCandidate = {
        severity,
        severityCode,
        statusDescription,
        ...(reason ? { reason } : {}),
        tierRank: severityTierRank(severity),
        codeRank: severityCodeRank(severityCode, severity),
      };

      if (!worst || isWorseCandidate(candidate, worst)) {
        worst = candidate;
      }
    }

    if (!worst) {
      continue;
    }

    const { lineName, color } = resolveTflLineStyle(rawName, mode);
    const id =
      typeof record.id === "string" && record.id.trim().length > 0
        ? record.id.trim()
        : lineName.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const reason =
      worst.severity !== "good" ? (worst.reason ?? fallbackReason) : undefined;

    const entry: LineLiveStatus = {
      id,
      lineName,
      mode,
      color,
      severity: worst.severity,
      severityCode: worst.severityCode,
      statusDescription: worst.statusDescription,
      ...(reason ? { reason } : {}),
    };

    const existing = byLine.get(lineName);
    if (!existing) {
      byLine.set(lineName, entry);
      continue;
    }
    const existingCandidate: ParsedStatusCandidate = {
      severity: existing.severity,
      severityCode: existing.severityCode,
      statusDescription: existing.statusDescription,
      ...(existing.reason ? { reason: existing.reason } : {}),
      tierRank: severityTierRank(existing.severity),
      codeRank: severityCodeRank(existing.severityCode, existing.severity),
    };
    const nextCandidate: ParsedStatusCandidate = {
      severity: entry.severity,
      severityCode: entry.severityCode,
      statusDescription: entry.statusDescription,
      ...(entry.reason ? { reason: entry.reason } : {}),
      tierRank: severityTierRank(entry.severity),
      codeRank: severityCodeRank(entry.severityCode, entry.severity),
    };
    if (isWorseCandidate(nextCandidate, existingCandidate)) {
      byLine.set(lineName, entry);
    }
  }

  return [...byLine.values()].sort((a, b) => {
    const tierDiff = severityTierRank(b.severity) - severityTierRank(a.severity);
    if (tierDiff !== 0) {
      return tierDiff;
    }
    return a.lineName.localeCompare(b.lineName);
  });
}

/** Build a TflStatusSnapshot from parsed line statuses. */
export function buildTflStatusSnapshot(
  lines: readonly LineLiveStatus[],
  updatedAt: Date = new Date(),
): TflStatusSnapshot {
  const byLine = new Map<string, LineLiveStatus>();
  let disruptedCount = 0;
  let worstSeverity: LiveStatusSeverity = "good";

  for (const line of lines) {
    byLine.set(line.lineName, line);
    if (line.severity !== "good") {
      disruptedCount += 1;
      if (severityTierRank(line.severity) > severityTierRank(worstSeverity)) {
        worstSeverity = line.severity;
      }
    }
  }

  return {
    lines,
    byLine,
    updatedAt,
    disruptedCount,
    worstSeverity,
  };
}

/**
 * Resolve a route or line name into the canonical TfL line name used as keys
 * in live status maps. Returns null for National Rail, Bus, or unknown routes.
 */
export function resolveCanonicalTflLineName(
  routeName: string,
  mode?: TransitMode,
): string | null {
  const trimmed = routeName.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (mode === "national_rail" || mode === "bus") {
    return null;
  }
  if (mode === "dlr") {
    return "DLR";
  }
  if (mode === "elizabeth") {
    return "Elizabeth line";
  }
  if (mode === "overground") {
    const { lineName } = resolveTflLineStyle(trimmed, "overground");
    return lineName.length > 0 ? lineName : null;
  }
  if (mode === "tube") {
    const { lineName } = resolveTflLineStyle(trimmed, "tube");
    return KNOWN_TUBE_LINE_NAMES.has(lineName) ? lineName : null;
  }

  // Infer mode when omitted (e.g. direct lookups by route label).
  if (/^(?:dlr|docklands\s+light\s+railway)\b/i.test(trimmed)) {
    return "DLR";
  }
  if (/^elizabeth\b/i.test(trimmed)) {
    return "Elizabeth line";
  }
  const tubeName = resolveTflLineStyle(trimmed, "tube").lineName;
  if (KNOWN_TUBE_LINE_NAMES.has(tubeName)) {
    return tubeName;
  }
  const overgroundName = resolveTflLineStyle(trimmed, "overground").lineName;
  if (KNOWN_OVERGROUND_LINE_NAMES.has(overgroundName)) {
    return overgroundName;
  }
  return null;
}

/** Match a route leg or transit line feature against the live status map. */
export function matchLineLiveStatus(
  routeName: string,
  mode: TransitMode | undefined,
  liveStatuses: ReadonlyMap<string, LineLiveStatus> | undefined | null,
): LineLiveStatus | null {
  if (!liveStatuses || liveStatuses.size === 0) {
    return null;
  }
  const canonical = resolveCanonicalTflLineName(routeName, mode);
  if (!canonical) {
    return null;
  }
  return liveStatuses.get(canonical) ?? null;
}

/**
 * Trim a TfL disruption reason into a concise single-line summary for the
 * popover, stripping redundant "<Line> Line:" prefixes when present.
 */
export function summarizeDisruptionReason(
  reason: string,
  lineName?: string,
  maxLength = 140,
): string {
  let cleaned = reason.replace(/\s+/g, " ").trim();
  if (!cleaned) {
    return "";
  }
  if (lineName) {
    const escaped = lineName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const prefixPattern = new RegExp(
      `^${escaped}(?:\\s+line)?\\s*:\\s*`,
      "i",
    );
    cleaned = cleaned.replace(prefixPattern, "").trim();
  }
  if (cleaned.length <= maxLength) {
    return cleaned;
  }
  const slice = cleaned.slice(0, Math.max(1, maxLength - 3));
  const lastSpace = slice.lastIndexOf(" ");
  const truncated =
    lastSpace > maxLength * 0.5 ? slice.slice(0, lastSpace) : slice;
  return `${truncated.replace(/[,;:\s]+$/, "")}...`;
}

/** Format a local HH:MM timestamp for the live status popover footer. */
export function formatStatusTime(date: Date): string {
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

/** Resolve the TfL status endpoint URL from override, env var, or default. */
export function resolveTflStatusUrl(overrideUrl?: string): string {
  const explicit = overrideUrl?.trim();
  if (explicit) {
    return explicit;
  }
  const envUrl = import.meta.env.VITE_TFL_STATUS_URL?.trim();
  if (envUrl) {
    return envUrl;
  }
  return DEFAULT_TFL_STATUS_URL;
}

/**
 * Fetch and parse live TfL line status with an AbortController timeout.
 * Returns null silently on network error, timeout, non-2xx HTTP status,
 * malformed JSON, or empty results.
 */
export async function fetchTflStatus(
  options: FetchTflStatusOptions = {},
): Promise<TflStatusSnapshot | null> {
  const fetchImpl =
    options.fetchImpl ??
    (typeof globalThis.fetch === "function"
      ? globalThis.fetch.bind(globalThis)
      : null);
  if (!fetchImpl) {
    return null;
  }
  if (options.signal?.aborted) {
    return null;
  }

  const url = resolveTflStatusUrl(options.url);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TFL_STATUS_TIMEOUT_MS;
  const controller = new AbortController();
  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  const onExternalAbort = (): void => {
    controller.abort();
  };

  if (options.signal) {
    options.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  if (timeoutMs > 0) {
    timeoutId = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
  }

  try {
    const response = await fetchImpl(url, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!response.ok) {
      return null;
    }
    const payload: unknown = await response.json();
    const lines = parseTflStatusResponse(payload);
    if (lines.length === 0) {
      return null;
    }
    const updatedAt = new Date((options.now ?? Date.now)());
    return buildTflStatusSnapshot(lines, updatedAt);
  } catch {
    return null;
  } finally {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
    }
    if (options.signal) {
      options.signal.removeEventListener("abort", onExternalAbort);
    }
  }
}

/**
 * Visibility-aware background poller for live TfL disruption statuses.
 * Refreshes at most every 5 minutes while the document is visible and cleans
 * up timers, listeners, and in-flight fetches on dispose().
 */
export class TflStatusPoller {
  private readonly url?: string;
  private readonly timeoutMs: number;
  private readonly refreshIntervalMs: number;
  private readonly fetchImpl?: typeof fetch;
  private readonly doc: Document | undefined;
  private readonly now: () => number;
  private readonly onUpdate: (snapshot: TflStatusSnapshot) => void;
  private readonly onLoadingChange?: (loading: boolean) => void;

  private started = false;
  private disposed = false;
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<TflStatusSnapshot | null> | null = null;
  private inFlightController: AbortController | null = null;
  private lastAttemptAt: number | null = null;

  private readonly handleVisibilityChange = (): void => {
    if (this.disposed || !this.started) {
      return;
    }
    if (this.isDocumentHidden()) {
      return;
    }
    if (
      this.lastAttemptAt === null ||
      this.now() - this.lastAttemptAt >= this.refreshIntervalMs
    ) {
      void this.refresh();
    }
  };

  constructor(options: TflStatusPollerOptions) {
    this.url = options.url;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TFL_STATUS_TIMEOUT_MS;
    this.refreshIntervalMs =
      options.refreshIntervalMs ?? DEFAULT_TFL_STATUS_REFRESH_MS;
    this.fetchImpl = options.fetchImpl;
    this.doc =
      options.doc ?? (typeof document !== "undefined" ? document : undefined);
    this.now = options.now ?? Date.now;
    this.onUpdate = options.onUpdate;
    this.onLoadingChange = options.onLoadingChange;
  }

  /** Begin polling (idempotent). Does nothing if already started or disposed. */
  public start(): void {
    if (this.started || this.disposed) {
      return;
    }
    this.started = true;
    this.doc?.addEventListener("visibilitychange", this.handleVisibilityChange);
    if (!this.isDocumentHidden()) {
      void this.refresh();
    }
    this.intervalId = setInterval(() => {
      if (this.disposed || this.isDocumentHidden()) {
        return;
      }
      if (
        this.lastAttemptAt !== null &&
        this.now() - this.lastAttemptAt < this.refreshIntervalMs
      ) {
        return;
      }
      void this.refresh();
    }, this.refreshIntervalMs);
  }

  /** Trigger a live status fetch immediately, coalescing concurrent calls. */
  public refresh(): Promise<TflStatusSnapshot | null> {
    if (this.disposed) {
      return Promise.resolve(null);
    }
    if (this.inFlight) {
      return this.inFlight;
    }

    this.lastAttemptAt = this.now();
    const controller = new AbortController();
    this.inFlightController = controller;
    this.onLoadingChange?.(true);

    const request = fetchTflStatus({
      url: this.url,
      timeoutMs: this.timeoutMs,
      signal: controller.signal,
      fetchImpl: this.fetchImpl,
      now: this.now,
    })
      .then((snapshot) => {
        if (!this.disposed && snapshot !== null) {
          this.onUpdate(snapshot);
        }
        return this.disposed ? null : snapshot;
      })
      .finally(() => {
        if (this.inFlightController === controller) {
          this.inFlightController = null;
        }
        if (this.inFlight === request) {
          this.inFlight = null;
        }
        if (!this.disposed) {
          this.onLoadingChange?.(false);
        }
      });

    this.inFlight = request;
    return request;
  }

  /** Stop polling, abort any in-flight request, and release listeners. */
  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.started = false;
    if (this.intervalId !== null) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    this.inFlightController?.abort();
    this.inFlightController = null;
    this.inFlight = null;
    this.doc?.removeEventListener(
      "visibilitychange",
      this.handleVisibilityChange,
    );
  }

  private isDocumentHidden(): boolean {
    return this.doc?.visibilityState === "hidden";
  }
}
