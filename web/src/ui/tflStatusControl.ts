import {
  formatStatusTime,
  summarizeDisruptionReason,
  type TflStatusSnapshot,
} from "./tflStatus";

export interface TflStatusControlHandlers {
  readonly onRefresh?: () => void;
  readonly onPopoverOpenChange?: (open: boolean) => void;
}

let nextTflPopoverId = 1;

const REFRESH_COOLDOWN_MS = 30_000;

/**
 * Compact floating TfL live status pill and accessible popover displaying
 * per-line official TfL swatches, severity badges, disruption reasons,
 * update time, and manual refresh.
 */
export class TflStatusControl {
  private readonly doc: Document;
  private readonly handlers: TflStatusControlHandlers | undefined;
  private readonly root: HTMLDivElement;
  private readonly toggleBtn: HTMLButtonElement;
  private readonly dotEl: HTMLSpanElement;
  private readonly labelEl: HTMLSpanElement;
  private readonly popoverEl: HTMLDivElement;
  private readonly updatedEl: HTMLSpanElement;
  private readonly refreshBtn: HTMLButtonElement;
  private readonly listEl: HTMLUListElement;

  private popoverOpen = false;
  private loading = false;
  private cooldownTimer: ReturnType<typeof setTimeout> | null = null;
  private lastRenderedSnapshot: TflStatusSnapshot | null = null;
  private disposed = false;

  private readonly handleToggleClick = (): void => {
    if (this.root.hidden) {
      return;
    }
    this.setPopoverOpen(!this.popoverOpen);
  };

  private readonly handleRefreshClick = (): void => {
    if (this.loading || this.cooldownTimer !== null) {
      return;
    }
    this.handlers?.onRefresh?.();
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
    const active = this.doc.activeElement;
    const shouldRestoreFocus =
      active === null ||
      active === this.doc.body ||
      (active instanceof Node && this.root.contains(active));
    this.setPopoverOpen(false);
    if (shouldRestoreFocus) {
      this.toggleBtn.focus();
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  constructor(container: HTMLElement, handlers?: TflStatusControlHandlers) {
    this.doc = container.ownerDocument;
    this.handlers = handlers;

    const popoverId = `tfl-status-popover-${nextTflPopoverId++}`;

    this.root = this.doc.createElement("div");
    this.root.className = "tfl-status";
    this.root.hidden = true;

    this.toggleBtn = this.doc.createElement("button");
    this.toggleBtn.type = "button";
    this.toggleBtn.className = "tfl-status__toggle";
    this.toggleBtn.setAttribute("aria-expanded", "false");
    this.toggleBtn.setAttribute("aria-controls", popoverId);

    this.dotEl = this.doc.createElement("span");
    this.dotEl.className = "tfl-status__dot tfl-status__dot--good";
    this.dotEl.setAttribute("aria-hidden", "true");

    this.labelEl = this.doc.createElement("span");
    this.labelEl.className = "tfl-status__label";

    this.toggleBtn.append(this.dotEl, this.labelEl);

    this.popoverEl = this.doc.createElement("div");
    this.popoverEl.id = popoverId;
    this.popoverEl.className = "tfl-status__popover";
    this.popoverEl.setAttribute("role", "region");
    this.popoverEl.setAttribute("aria-label", "Live TfL line status");
    this.popoverEl.hidden = true;

    const header = this.doc.createElement("div");
    header.className = "tfl-status__header";

    const title = this.doc.createElement("span");
    title.className = "tfl-status__title";
    title.textContent = "TfL Live Status";

    const meta = this.doc.createElement("div");
    meta.className = "tfl-status__meta";

    this.updatedEl = this.doc.createElement("span");
    this.updatedEl.className = "tfl-status__updated";

    this.refreshBtn = this.doc.createElement("button");
    this.refreshBtn.type = "button";
    this.refreshBtn.className = "tfl-status__refresh";
    this.refreshBtn.setAttribute("aria-disabled", "false");
    this.refreshBtn.textContent = "Refresh";

    meta.append(this.updatedEl, this.refreshBtn);
    header.append(title, meta);

    this.listEl = this.doc.createElement("ul");
    this.listEl.className = "tfl-status__list";

    this.popoverEl.append(header, this.listEl);
    this.root.append(this.toggleBtn, this.popoverEl);
    container.appendChild(this.root);

    this.toggleBtn.addEventListener("click", this.handleToggleClick);
    this.refreshBtn.addEventListener("click", this.handleRefreshClick);
    this.doc.addEventListener("click", this.handleOutsideClick);
    this.doc.addEventListener("keydown", this.handleKeyDown);
  }

  /** Update the pill and popover from the latest live TfL snapshot. */
  public update(
    snapshot: TflStatusSnapshot | null,
    suppressed = false,
  ): void {
    if (this.disposed) {
      return;
    }

    if (!snapshot || snapshot.lines.length === 0) {
      this.setPopoverOpen(false);
      this.root.hidden = true;
      if (this.lastRenderedSnapshot !== null) {
        this.lastRenderedSnapshot = null;
        this.listEl.replaceChildren();
      }
      return;
    }

    if (suppressed) {
      this.setPopoverOpen(false);
      this.root.hidden = true;
      return;
    }

    const severity = snapshot.worstSeverity;
    this.dotEl.className = `tfl-status__dot tfl-status__dot--${severity}`;
    this.labelEl.textContent =
      snapshot.disruptedCount === 0
        ? "TfL Live: All good"
        : `TfL Live: ${snapshot.disruptedCount} disrupted`;
    this.updatedEl.textContent = `Updated ${formatStatusTime(snapshot.updatedAt)}`;

    this.renderLineList(snapshot);
    this.root.hidden = false;
  }

  /**
   * Update the Refresh button without dropping keyboard focus. Keep it off for
   * a short time after each load so repeated clicks cannot flood TfL.
   */
  public setLoading(loading: boolean): void {
    if (this.disposed) {
      return;
    }
    if (this.loading && !loading) {
      this.clearCooldown();
      this.cooldownTimer = setTimeout(() => {
        this.cooldownTimer = null;
        this.renderRefreshButton();
      }, REFRESH_COOLDOWN_MS);
    }
    this.loading = loading;
    this.renderRefreshButton();
  }

  private renderRefreshButton(): void {
    const coolingDown = this.cooldownTimer !== null;
    this.refreshBtn.setAttribute(
      "aria-disabled",
      String(this.loading || coolingDown),
    );
    this.refreshBtn.textContent = this.loading ? "Refreshing..." : "Refresh";
    this.refreshBtn.title = coolingDown
      ? "You can refresh every 30 seconds"
      : "";
  }

  private clearCooldown(): void {
    if (this.cooldownTimer !== null) {
      clearTimeout(this.cooldownTimer);
      this.cooldownTimer = null;
    }
  }

  /** Close the popover without hiding the pill. */
  public closePopover(): void {
    this.setPopoverOpen(false);
  }

  /** Remove DOM elements and global event listeners. */
  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.popoverOpen = false;
    this.clearCooldown();
    this.toggleBtn.removeEventListener("click", this.handleToggleClick);
    this.refreshBtn.removeEventListener("click", this.handleRefreshClick);
    this.doc.removeEventListener("click", this.handleOutsideClick);
    this.doc.removeEventListener("keydown", this.handleKeyDown);
    this.root.remove();
  }

  private renderLineList(snapshot: TflStatusSnapshot): void {
    if (snapshot === this.lastRenderedSnapshot) {
      return;
    }
    this.lastRenderedSnapshot = snapshot;
    const items: HTMLLIElement[] = [];

    for (const line of snapshot.lines) {
      const row = this.doc.createElement("li");
      row.className = `tfl-status__row tfl-status__row--${line.severity}`;

      const main = this.doc.createElement("div");
      main.className = "tfl-status__row-main";

      const lineInfo = this.doc.createElement("span");
      lineInfo.className = "tfl-status__line";

      const swatch = this.doc.createElement("span");
      swatch.className = "tfl-status__swatch";
      swatch.style.backgroundColor = line.color;
      swatch.setAttribute("aria-hidden", "true");

      const name = this.doc.createElement("span");
      name.className = "tfl-status__line-name";
      name.textContent = line.lineName;

      lineInfo.append(swatch, name);

      const badge = this.doc.createElement("span");
      badge.className = `tfl-status__badge tfl-status__badge--${line.severity}`;
      badge.textContent = line.statusDescription;

      main.append(lineInfo, badge);
      row.append(main);

      if (line.severity !== "good" && line.reason) {
        const summary = summarizeDisruptionReason(line.reason, line.lineName);
        if (summary) {
          const reasonEl = this.doc.createElement("p");
          reasonEl.className = "tfl-status__reason";
          reasonEl.textContent = summary;
          reasonEl.title = line.reason;
          row.append(reasonEl);
        }
      }

      items.push(row);
    }

    this.listEl.replaceChildren(...items);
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
