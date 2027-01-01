/** Say which trains the map lacks, and why some areas are blank. */
import type { EngineSource } from "../worker/types";

export interface CoverageGap {
  readonly label: string;
  readonly detail: string;
}

interface ExpectedModeSpec {
  readonly id: string;
  readonly label: string;
  readonly aliases: readonly string[];
}

const EXPECTED_LONDON_MODES: readonly ExpectedModeSpec[] = [
  {
    id: "tube",
    label: "Tube",
    aliases: ["tube", "underground", "london underground"],
  },
  {
    id: "dlr",
    label: "DLR",
    aliases: ["dlr", "docklands light railway"],
  },
  {
    id: "overground",
    label: "Overground",
    aliases: ["overground", "london overground"],
  },
  {
    id: "elizabeth",
    label: "Elizabeth line",
    aliases: ["elizabeth", "elizabeth line"],
  },
  {
    id: "national_rail",
    label: "National Rail",
    aliases: ["national rail"],
  },
] as const;

const OPTIONAL_LONDON_MODES: readonly ExpectedModeSpec[] = [
  {
    id: "bus",
    label: "Bus",
    aliases: ["bus", "buses", "tfl bus", "tfl buses", "london bus", "london buses"],
  },
] as const;

function normalizeModeToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ");
}

function findExpectedMode(normalized: string): ExpectedModeSpec | undefined {
  return EXPECTED_LONDON_MODES.find((spec) =>
    spec.aliases.includes(normalized),
  );
}

function findOptionalMode(normalized: string): ExpectedModeSpec | undefined {
  return OPTIONAL_LONDON_MODES.find((spec) =>
    spec.aliases.includes(normalized),
  );
}

function joinWithConjunction(
  items: readonly string[],
  conjunction: string,
): string {
  if (items.length === 0) {
    return "";
  }
  if (items.length === 1) {
    return items[0]!;
  }
  if (items.length === 2) {
    return `${items[0]} ${conjunction} ${items[1]}`;
  }
  return `${items.slice(0, -1).join(", ")} ${conjunction} ${items[items.length - 1]}`;
}

function indefiniteArticleFor(phrase: string): "a" | "an" {
  return /^[aeiou]/i.test(phrase.trim()) ? "an" : "a";
}

/**
 * Describe any missing London rail/rapid-transit modes in a live WASM snapshot.
 * Returns null in demo mode, when mode metadata is absent, or when all five
 * expected London rail modes are present.
 */
export function describeCoverageGap(
  engineSource: EngineSource,
  snapshotModes?: readonly string[],
): CoverageGap | null {
  if (engineSource !== "wasm" || !snapshotModes || snapshotModes.length === 0) {
    return null;
  }

  const matchedIds = new Set<string>();
  const matchedOptionalIds = new Set<string>();
  const extraModes: string[] = [];
  const seenExtra = new Set<string>();

  for (const raw of snapshotModes) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const normalized = normalizeModeToken(trimmed);
    const matched = findExpectedMode(normalized);
    if (matched) {
      matchedIds.add(matched.id);
      continue;
    }
    const optional = findOptionalMode(normalized);
    if (optional) {
      matchedOptionalIds.add(optional.id);
      continue;
    }
    if (!seenExtra.has(normalized)) {
      seenExtra.add(normalized);
      extraModes.push(trimmed);
    }
  }

  if (
    matchedIds.size === 0 &&
    matchedOptionalIds.size === 0 &&
    extraModes.length === 0
  ) {
    return null;
  }

  const missingLabels = EXPECTED_LONDON_MODES.filter(
    (spec) => !matchedIds.has(spec.id),
  ).map((spec) => spec.label);

  if (missingLabels.length === 0) {
    return null;
  }

  const presentLabels = [
    ...EXPECTED_LONDON_MODES.filter((spec) => matchedIds.has(spec.id)).map(
      (spec) => spec.label,
    ),
    ...OPTIONAL_LONDON_MODES.filter((spec) =>
      matchedOptionalIds.has(spec.id),
    ).map((spec) => spec.label),
    ...extraModes,
  ];

  const label = `${joinWithConjunction(presentLabels, "&")} only`;
  const missingPhrase = joinWithConjunction(missingLabels, "and");
  const verb = missingLabels.length === 1 ? "isn't" : "aren't";
  const presentOrPhrase = joinWithConjunction(presentLabels, "or");
  const article = indefiniteArticleFor(presentOrPhrase);
  const detail = `${missingPhrase} ${verb} loaded yet, so areas beyond walking distance of ${article} ${presentOrPhrase} station appear blank.`;

  return { label, detail };
}

const POPOVER_ID = "coverage-badge-popover";

/** Name what the map covers on a pill, whose box says what that leaves out. */
export function CoverageBadge({
  gap,
  isOpen,
  onToggle,
  onDismiss,
}: {
  readonly gap: CoverageGap | null;
  readonly isOpen: boolean;
  readonly onToggle: () => void;
  readonly onDismiss: () => void;
}) {
  return (
    <div className="coverage-badge" hidden={!gap}>
      <div className="coverage-badge__pill">
        <button
          type="button"
          className="coverage-badge__toggle"
          aria-expanded={isOpen}
          aria-controls={POPOVER_ID}
          onClick={onToggle}
        >
          <span className="coverage-badge__dot" aria-hidden="true" />
          <span className="coverage-badge__label">{gap?.label}</span>
          <span className="coverage-badge__info" aria-hidden="true">
            i
          </span>
        </button>
        <button
          type="button"
          className="coverage-badge__dismiss"
          aria-label="Dismiss coverage notice"
          title="Dismiss"
          onClick={onDismiss}
        >
          {"\u00d7"}
        </button>
      </div>
      <div
        id={POPOVER_ID}
        className="coverage-badge__popover"
        role="region"
        aria-label="Transit coverage notice"
        hidden={!isOpen}
      >
        <p className="coverage-badge__detail">{gap?.detail}</p>
      </div>
    </div>
  );
}
