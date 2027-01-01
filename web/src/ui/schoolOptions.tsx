import { useId, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import {
  DEFAULT_SCHOOL_KEY,
  findSchoolKey,
  type SchoolKey,
  type SchoolWalks,
} from "../worker/types";
import { classNames } from "./classNames";
import { formatQuickest } from "./placeFigure";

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

/** Name a kind of school, such as "School (Good+, primary)". */
export function nameSchool(key: SchoolKey): string {
  const [rating, type] = key.split("_");
  return `School (${RATING_LABELS[rating!]}${type === "any" ? "" : `, ${type}`})`;
}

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
  drives = false,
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
    value: formatQuickest(mins, drives),
  };
}

/** Change the rating or the type, and keep the other. */
const changeChoice = (
  choice: readonly string[],
  part: number,
  value: string,
): SchoolKey =>
  choice.map((old, i) => (i === part ? value : old)).join("_") as SchoolKey;

/** Offer the minimum rating or the type in a menu, without the other. */
export function SchoolSelect({
  part,
  known,
  schoolKey,
  onChange,
  ...select
}: {
  readonly part: "rating" | "type";
  /** What the data can answer, or undefined while it loads. */
  readonly known: Readonly<Partial<Record<SchoolKey, unknown>>> | undefined;
  readonly schoolKey: SchoolKey;
  readonly onChange: (key: SchoolKey) => void;
  readonly id?: string;
  readonly className: string;
  readonly "aria-label"?: string;
}) {
  const index = part === "rating" ? 0 : 1;
  const choice = (findSchoolKey(known, schoolKey) ?? schoolKey).split("_");
  return (
    <select
      {...select}
      value={choice[index]}
      onChange={({ currentTarget: { value } }) =>
        onChange(changeChoice(choice, index, value))
      }
    >
      {GROUPS[index].choices.map(
        ([value, text, needs]) =>
          // Always list the choice that shows, as older data can lack "needs".
          (!known || known[needs] !== undefined || value === choice[index]) && (
            <option key={value} value={value}>
              {/* Nothing beside the menu says what "Any" would be. */}
              {value === "any" ? "Primary or secondary" : text}
            </option>
          ),
      )}
    </select>
  );
}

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
