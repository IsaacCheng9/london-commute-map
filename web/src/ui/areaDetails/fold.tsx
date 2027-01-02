/** Draw a section that opens and closes. The other files say what is in it. */
import { useEffect, useState, type ReactNode } from "react";
import { classNames } from "../classNames";
import { Explain } from "../explain";
import { closedKey, readOpenFolds, saveFold } from "../fold";

export const LOADING = "Loading\u2026";

/** To add a section to the area details, return one of these. */
export interface Section {
  /** Name it in the page, and remember under this name if it is open. */
  readonly key: string;
  readonly title: string;
  /** Show a one-line summary while the section is closed. */
  readonly line?: string;
  /** Optional rich summary elements shown inside .fold__line while closed. */
  readonly summaryContent?: ReactNode;
  /** Show a key figure or status in the heading, open or closed. */
  readonly value?: string;
  /** Show that figure or status as a warning. */
  readonly isWarning?: boolean;
  /** Say how often trains run, in a second line while the section is closed. */
  readonly frequency?: string;
  /** Explain the figures behind an 'i' in the heading. */
  readonly note?: string;
  readonly content?: ReactNode;
  /** The sections of a group, below what the group holds itself. */
  readonly sections?: readonly (Section | null)[];
  /** Show it as soon as the group around it opens, until someone closes it. */
  readonly startsOpen?: boolean;
  /** Show with calmer styling below the primary section of a group. */
  readonly isSecondary?: boolean;
  /** Name it now, though what else it holds is still on its way. */
  readonly isLoading?: boolean;
}

/** Name a section that is still on its way, with what is known already. */
export const loadingSection = (
  key: string,
  title: string,
  known: Partial<Section> = {},
): Section => ({ key, title, line: LOADING, isLoading: true, ...known });

/** How tall the last area's sections were, by key. */
export type LastHeights = ReadonlyMap<string, number>;

/**
 * Measure what each section holds, so that the next area's can hold the same
 * space while they load. A group leaves out the sections in it, which hold
 * their own.
 */
export function measureSections(root: HTMLElement): LastHeights {
  const folds = [...root.querySelectorAll<HTMLElement>(".fold")];
  return new Map(
    folds.map((fold) => {
      const own = fold.classList.contains("fold--group")
        ? " > :not(.fold, .figure-info)"
        : "";
      const part = fold.querySelector<HTMLElement>(
        `:scope > .fold__body${own}`,
      );
      return [fold.dataset.section!, part?.offsetHeight ?? 0];
    }),
  );
}

export function Fold({
  section,
  lastHeights,
  isExpanded,
  headingTag: Heading = "h3",
}: {
  readonly section: Section;
  readonly lastHeights: LastHeights;
  /** Whether the card is expanded, which opens every section. */
  readonly isExpanded: boolean;
  readonly headingTag?: "h3" | "h4";
}) {
  const { key, title, line, summaryContent, value, frequency, note, content } =
    section;
  const { sections, startsOpen = false, isSecondary = false, isLoading } = section;
  // Only what differs from how a section starts is worth remembering.
  const savedKey = startsOpen ? closedKey(key) : key;
  const [isChosenOpen, setChosenOpen] = useState(
    () => readOpenFolds().has(savedKey) !== startsOpen,
  );
  // Closing one while the card is expanded lasts until the card shrinks, which
  // brings back what was open before.
  const [isClosedForNow, setClosedForNow] = useState(false);
  useEffect(() => setClosedForNow(false), [isExpanded]);
  const isOpen = isExpanded ? !isClosedForNow : isChosenOpen;
  const minHeight = (isLoading && lastHeights.get(key)) || undefined;
  return (
    <details
      className={classNames(
        "fold",
        sections && "fold--group",
        isSecondary && "fold--secondary",
        section.isWarning && "fold--warning",
      )}
      data-section={key}
      open={isOpen}
      // The browser opens it, and says so afterwards. React also calls this
      // for the sections inside, and those leave this one as it was.
      onToggle={({ currentTarget: { open } }) => {
        if (open === isOpen) return;
        if (isExpanded) {
          setClosedForNow(!open);
          return;
        }
        setChosenOpen(open);
        saveFold(savedKey, open !== startsOpen);
      }}
    >
      <summary className="fold__summary">
        <Heading className="inspector-section__title">{title}</Heading>
        <strong className="fold__value">{value}</strong>
        <span
          className={classNames(
            "fold__line",
            Boolean(summaryContent) && "fold__line--rich",
            isLoading && line === LOADING && "loading-mark",
          )}
        >
          {summaryContent ?? line}
        </span>
        {frequency && <span className="fold__frequency">{frequency}</span>}
      </summary>
      <div className="fold__body" style={{ minHeight: sections ? undefined : minHeight }}>
        {/* Keep it out of the summary, which is a button itself. */}
        {note && <Explain name={title} note={note} className="fold__info" />}
        {content}
        {isLoading && (
          <p
            className="snap-caption loading-mark"
            style={{ minHeight: sections && minHeight }}
          >
            {LOADING}
          </p>
        )}
        {sections?.map(
          (part) =>
            part && (
              <Fold
                key={part.key}
                section={part}
                lastHeights={lastHeights}
                isExpanded={isExpanded}
                headingTag="h4"
              />
            ),
        )}
      </div>
    </details>
  );
}
