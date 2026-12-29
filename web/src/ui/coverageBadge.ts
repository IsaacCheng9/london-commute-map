import type { EngineSource } from "../worker/types";

export interface CoverageGap {
  readonly label: string;
  readonly detail: string;
}

export interface CoverageBadgeHandlers {
  readonly onPopoverOpenChange?: (open: boolean) => void;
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

let nextPopoverId = 1;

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
  const detail = `${missingPhrase} ${verb} loaded yet, so areas more than a 30-minute walk from ${article} ${presentOrPhrase} station appear blank.`;

  return { label, detail };
}

/**
 * Subtle floating transit-coverage pill and popover that explains why areas
 * served only by unloaded modes appear blank on the map.
 */
export class CoverageBadge {
  private readonly doc: Document;
  private readonly handlers: CoverageBadgeHandlers | undefined;
  private readonly root: HTMLDivElement;
  private readonly toggleBtn: HTMLButtonElement;
  private readonly labelEl: HTMLSpanElement;
  private readonly dismissBtn: HTMLButtonElement;
  private readonly popoverEl: HTMLDivElement;
  private readonly detailEl: HTMLParagraphElement;
  private popoverOpen = false;
  private dismissed = false;

  private readonly handleToggleClick = (): void => {
    if (this.root.hidden) {
      return;
    }
    this.setPopoverOpen(!this.popoverOpen);
  };

  private readonly handleDismissClick = (): void => {
    this.dismissed = true;
    this.setPopoverOpen(false);
    this.root.hidden = true;
  };

  private readonly handleOutsideClick = (event: MouseEvent): void => {
    if (!this.popoverOpen) {
      return;
    }
    const target = event.target;
    if (target instanceof Node && this.root.contains(target)) {
      return;
    }
    this.setPopoverOpen(false);
  };

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    if (!this.popoverOpen || event.key !== "Escape") {
      return;
    }
    const focusWasInside =
      this.doc.activeElement instanceof Node &&
      this.root.contains(this.doc.activeElement);
    this.setPopoverOpen(false);
    if (focusWasInside) {
      this.toggleBtn.focus();
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  constructor(container: HTMLElement, handlers?: CoverageBadgeHandlers) {
    this.doc = container.ownerDocument;
    this.handlers = handlers;

    const popoverId = `coverage-badge-popover-${nextPopoverId++}`;

    this.root = this.doc.createElement("div");
    this.root.className = "coverage-badge";
    this.root.hidden = true;

    const pill = this.doc.createElement("div");
    pill.className = "coverage-badge__pill";

    this.toggleBtn = this.doc.createElement("button");
    this.toggleBtn.type = "button";
    this.toggleBtn.className = "coverage-badge__toggle";
    this.toggleBtn.setAttribute("aria-expanded", "false");
    this.toggleBtn.setAttribute("aria-controls", popoverId);

    const dot = this.doc.createElement("span");
    dot.className = "coverage-badge__dot";
    dot.setAttribute("aria-hidden", "true");

    this.labelEl = this.doc.createElement("span");
    this.labelEl.className = "coverage-badge__label";

    const infoIcon = this.doc.createElement("span");
    infoIcon.className = "coverage-badge__info";
    infoIcon.setAttribute("aria-hidden", "true");
    infoIcon.textContent = "i";

    this.toggleBtn.append(dot, this.labelEl, infoIcon);

    this.dismissBtn = this.doc.createElement("button");
    this.dismissBtn.type = "button";
    this.dismissBtn.className = "coverage-badge__dismiss";
    this.dismissBtn.setAttribute("aria-label", "Dismiss coverage notice");
    this.dismissBtn.title = "Dismiss";
    this.dismissBtn.textContent = "\u00d7";

    pill.append(this.toggleBtn, this.dismissBtn);

    this.popoverEl = this.doc.createElement("div");
    this.popoverEl.id = popoverId;
    this.popoverEl.className = "coverage-badge__popover";
    this.popoverEl.setAttribute("role", "region");
    this.popoverEl.setAttribute("aria-label", "Transit coverage notice");
    this.popoverEl.hidden = true;

    this.detailEl = this.doc.createElement("p");
    this.detailEl.className = "coverage-badge__detail";
    this.popoverEl.appendChild(this.detailEl);

    this.root.append(pill, this.popoverEl);
    container.appendChild(this.root);

    this.toggleBtn.addEventListener("click", this.handleToggleClick);
    this.dismissBtn.addEventListener("click", this.handleDismissClick);
    this.doc.addEventListener("click", this.handleOutsideClick);
    this.doc.addEventListener("keydown", this.handleKeyDown);
  }

  /** Update badge visibility and copy from the current engine and modes. */
  public update(
    engineSource: EngineSource,
    snapshotModes?: readonly string[],
    suppressed = false,
  ): void {
    if (this.dismissed || suppressed) {
      this.setPopoverOpen(false);
      this.root.hidden = true;
      return;
    }
    const gap = describeCoverageGap(engineSource, snapshotModes);
    if (!gap) {
      this.setPopoverOpen(false);
      this.root.hidden = true;
      return;
    }
    this.labelEl.textContent = gap.label;
    this.detailEl.textContent = gap.detail;
    this.root.hidden = false;
  }

  /** Close the coverage detail popover without dismissing the badge. */
  public closePopover(): void {
    this.setPopoverOpen(false);
  }

  /** Remove DOM elements and global event listeners. */
  public dispose(): void {
    this.popoverOpen = false;
    this.toggleBtn.removeEventListener("click", this.handleToggleClick);
    this.dismissBtn.removeEventListener("click", this.handleDismissClick);
    this.doc.removeEventListener("click", this.handleOutsideClick);
    this.doc.removeEventListener("keydown", this.handleKeyDown);
    this.root.remove();
  }

  private setPopoverOpen(open: boolean): void {
    const changed = this.popoverOpen !== open;
    this.popoverOpen = open;
    this.popoverEl.hidden = !open;
    this.toggleBtn.setAttribute("aria-expanded", String(open));
    if (changed) {
      this.handlers?.onPopoverOpenChange?.(open);
    }
  }
}
