import { useId, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import {
  DEFAULT_SCHOOL_KEY,
  findSchoolKey,
  type SchoolKey,
  type SchoolWalks,
} from "../worker/types";
import { classNames } from "./comparison/classNames";
import { formatPlaceMins } from "./placeFigure";

// Follow the two halves of a SchoolKey. Offer each choice only when the data
// can answer its "needs" key.
const GROUPS = [
  {
    label: "Minimum rating",
    choices: [
      ["expected", "Expected standard or better", "expected_any"],
      ["good", "Good or better", "good_any"],
      ["outstanding", "Outstanding only", "outstanding_any"],
    ],
  },
  {
    label: "Type",
    choices: [
      ["any", "Any", "good_any"],
      ["primary", "Primary", "good_primary"],
      ["secondary", "Secondary", "good_secondary"],
    ],
  },
] as const;
const RATING_LABELS: Readonly<Record<string, string>> = {
  expected: "Expected+",
  good: "Good+",
  outstanding: "Outstanding",
};

/** Spell out a minimum rating in the words of its button. */
export function describeRating(rating: string): string {
  return GROUPS[0].choices.find(([value]) => value === rating)![1];
}

/** Name a kind of school, such as "School (Good+, primary)". */
export function nameSchool(key: SchoolKey): string {
  const [rating, type] = key.split("_");
  return `School (${RATING_LABELS[rating!]}${type === "any" ? "" : `, ${type}`})`;
}

export type SchoolTrigger = (walks: SchoolWalks) => HTMLElement | null;

/** Check that the data can answer more than one of a group's choices. */
function hasChoice(
  { choices }: (typeof GROUPS)[number],
  walks: SchoolWalks,
): boolean {
  return choices.filter(([, , key]) => walks[key] !== undefined).length > 1;
}

/** Split the closest choice the data can answer into its rating and type. */
function resolveChoice(
  walks: SchoolWalks | undefined,
  wanted: SchoolKey,
): [string, string] | undefined {
  return findSchoolKey(walks, wanted)?.split("_") as
    | [string, string]
    | undefined;
}

/**
 * Describe the nearest matching school. The label names the choice actually
 * shown, so older data that cannot honour a setting never looks like it did.
 */
export function describeSchool(
  walks: SchoolWalks | undefined,
  wanted: SchoolKey = DEFAULT_SCHOOL_KEY,
): {
  readonly key: SchoolKey;
  readonly label: string;
  readonly value: string;
} | null {
  const choice = resolveChoice(walks, wanted);
  if (!choice) return null;
  const key = choice.join("_") as SchoolKey;
  const mins = walks![key]!;
  return {
    key,
    label: nameSchool(key),
    value: formatPlaceMins(mins),
  };
}

/** Change the rating or the type, and keep the other. */
const changeChoice = (
  choice: readonly string[],
  part: number,
  value: string,
): SchoolKey =>
  choice.map((old, i) => (i === part ? value : old)).join("_") as SchoolKey;

/**
 * Keep the open pop-out beside its button, and close it on Escape or once the
 * button has gone. Return how to move it now, and how to stop.
 */
function followButton(panel: HTMLElement, button: HTMLElement) {
  let above: boolean | undefined; // Keep the side chosen on opening.
  function place(): void {
    if (!panel.matches(":popover-open")) return;
    // Close if the button has gone, such as when its section closes.
    if (button.offsetWidth === 0) return panel.hidePopover();
    // Follow the whole figure, not the button, which moves as wording changes.
    const anchor = button.parentElement!.getBoundingClientRect();
    const below = anchor.bottom + 5;
    above ??= below + panel.offsetHeight > innerHeight - 8;
    const top = above ? anchor.top - panel.offsetHeight - 5 : below;
    panel.style.left = `${Math.max(8, anchor.right - panel.offsetWidth)}px`;
    panel.style.top = `${Math.max(8, top)}px`;
  }
  function closeOnEscape(event: KeyboardEvent): void {
    if (event.key !== "Escape" || !panel.matches(":popover-open")) return;
    // Leave the panel behind open.
    event.preventDefault();
    event.stopImmediatePropagation();
    panel.hidePopover();
  }
  panel.addEventListener("beforetoggle", () => (above = undefined));
  // Sizes change as the pop-out opens and as its button is hidden.
  const sizes = new ResizeObserver(place);
  sizes.observe(panel);
  sizes.observe(button);
  const events = new AbortController();
  const { signal } = events;
  window.addEventListener("resize", place, { signal });
  window.addEventListener("scroll", place, { capture: true, signal });
  window.addEventListener("keydown", closeOnEscape, { capture: true, signal });
  return {
    place,
    stop(): void {
      sizes.disconnect();
      events.abort();
    },
  };
}

interface SchoolOptionsProps {
  readonly walks: SchoolWalks;
  readonly schoolKey: SchoolKey;
  readonly onChange: (key: SchoolKey) => void;
}

function SchoolMenu({ walks, schoolKey, onChange }: SchoolOptionsProps) {
  const id = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const place = useRef(() => {});
  useLayoutEffect(() => {
    const panel = panelRef.current!;
    // Focus the pop-out as it opens. React's own autoFocus does so only when
    // it adds an element.
    panel.autofocus = true;
    const follower = followButton(panel, buttonRef.current!);
    place.current = follower.place;
    return follower.stop;
  }, []);
  // The figure can move or grow with each redraw.
  useLayoutEffect(() => place.current());

  const choice = resolveChoice(walks, schoolKey)!;
  const panel = (
    <div
      ref={panelRef}
      id={id}
      className="school-options"
      popover="auto"
      tabIndex={-1}
      role="dialog"
      aria-label="School options"
    >
      <div className="school-options__head">
        <strong>School options</strong>
        <button
          type="button"
          className="inspector-card__close"
          aria-label="Close school options"
          onClick={() => panelRef.current!.hidePopover()}
        >
          {"\u00d7"}
        </button>
      </div>
      {GROUPS.map(
        (group, part) =>
          hasChoice(group, walks) && (
            <div key={group.label} role="group" aria-label={group.label}>
              {group.label}
              <div className="segmented-control segmented-control--bedrooms">
                {group.choices.map(([value, text, needs]) => {
                  if (walks[needs] === undefined) return null;
                  const isActive = choice[part] === value;
                  return (
                    <button
                      key={value}
                      type="button"
                      className={classNames(
                        "segmented-control__btn",
                        isActive && "is-active",
                      )}
                      aria-pressed={isActive}
                      onClick={() => onChange(changeChoice(choice, part, value))}
                    >
                      {text}
                    </button>
                  );
                })}
              </div>
            </div>
          ),
      )}
    </div>
  );
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="school-options-btn"
        title="School options"
        aria-label="School options"
        popoverTarget={id}
      >
        <svg
          viewBox="0 0 16 16"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M2 5h6.5M12.5 5H14M2 11h1.5M7.5 11H14" />
          <circle cx="10.5" cy="5" r="2" />
          <circle cx="5.5" cy="11" r="2" />
        </svg>
      </button>
      {/* Keep it out of the panel, which can be inert or turn a drag into a
          swipe. */}
      {createPortal(panel, document.body)}
    </>
  );
}

/**
 * Offer other kinds of school in a small pop-out, or nothing if the data has
 * no others. The browser closes it on an outside press and keeps it above
 * panels that would clip it.
 */
export function SchoolOptions(props: SchoolOptionsProps) {
  // Keep the figure but not the choices in browsers from before 2024.
  const canPopOut = "showPopover" in HTMLElement.prototype;
  const hasChoices = GROUPS.some((group) => hasChoice(group, props.walks));
  return canPopOut && hasChoices ? <SchoolMenu {...props} /> : null;
}

/**
 * Create one panel's button and its small pop-out. The browser closes the
 * pop-out on an outside press and keeps it above panels that would clip it.
 *
 * The returned function gives the same button on every redraw, so the pop-out
 * stays attached, or null when the data offers nothing to choose.
 */
export function createSchoolOptions(
  getKey: () => SchoolKey,
  onChange: (key: SchoolKey) => void,
): SchoolTrigger {
  const panel = document.createElement("div");
  // Keep the figure but not the choices in browsers from before 2024.
  if (!panel.showPopover) return () => null;
  panel.className = "school-options";
  panel.popover = "auto";
  panel.tabIndex = -1;
  panel.autofocus = true;
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "School options");
  panel.innerHTML =
    '<div class="school-options__head"><strong>School options</strong><button type="button" class="inspector-card__close" aria-label="Close school options">\u00d7</button></div>';
  const closeButton = panel.querySelector("button")!;
  closeButton.addEventListener("click", () => panel.hidePopover());

  const button = document.createElement("button");
  button.type = "button";
  button.className = "school-options-btn";
  button.title = "School options";
  button.setAttribute("aria-label", "School options");
  button.popoverTargetElement = panel;
  button.innerHTML =
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M2 5h6.5M12.5 5H14M2 11h1.5M7.5 11H14"/><circle cx="10.5" cy="5" r="2"/><circle cx="5.5" cy="11" r="2"/></svg>';

  let walks: SchoolWalks = {};
  const groups = GROUPS.map(({ label, choices }, part) => {
    const group = document.createElement("div");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", label);
    const row = document.createElement("div");
    row.className = "segmented-control segmented-control--bedrooms";
    const options = choices.map(([value, text, needs]) => {
      const option = document.createElement("button");
      option.type = "button";
      option.className = "segmented-control__btn";
      option.textContent = text;
      option.addEventListener("click", () => {
        const choice = resolveChoice(walks, getKey())!;
        choice[part] = value;
        onChange(choice.join("_") as SchoolKey);
        refresh();
        place();
      });
      return { option, value, needs };
    });
    row.append(...options.map(({ option }) => option));
    group.append(label, row);
    panel.append(group);
    return { group, options };
  });

  function refresh(): void {
    const choice = resolveChoice(walks, getKey());
    groups.forEach(({ group, options }, part) => {
      group.hidden = !hasChoice(GROUPS[part]!, walks);
      for (const { option, value, needs } of options) {
        option.hidden = walks[needs] === undefined;
        const active = choice?.[part] === value;
        option.classList.toggle("is-active", active);
        option.setAttribute("aria-pressed", String(active));
      }
    });
  }

  let above: boolean | undefined; // Keep the side chosen on opening.
  function place(): void {
    if (!panel.matches(":popover-open")) return;
    // Close if the button has gone, such as when its panel closes.
    if (button.offsetWidth === 0) return panel.hidePopover();
    // Follow the whole figure, not the button, which moves as wording changes.
    const anchor = button.parentElement!.getBoundingClientRect();
    const below = anchor.bottom + 5;
    above ??= below + panel.offsetHeight > innerHeight - 8;
    const top = above ? anchor.top - panel.offsetHeight - 5 : below;
    panel.style.left = `${Math.max(8, anchor.right - panel.offsetWidth)}px`;
    panel.style.top = `${Math.max(8, top)}px`;
  }

  panel.addEventListener("beforetoggle", refresh);
  panel.addEventListener("beforetoggle", () => (above = undefined));
  // Sizes change as the pop-out opens and as its button is hidden.
  const sizes = new ResizeObserver(place);
  sizes.observe(panel);
  sizes.observe(button);
  window.addEventListener("resize", place);
  window.addEventListener("scroll", place, true);
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || !panel.matches(":popover-open")) return;
      // Leave the panel behind open.
      event.preventDefault();
      event.stopImmediatePropagation();
      panel.hidePopover();
    },
    true,
  );
  document.body.append(panel);

  return (latest) => {
    walks = latest;
    return GROUPS.some((group) => hasChoice(group, walks)) ? button : null;
  };
}
