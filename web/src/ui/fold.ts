import { explain } from "./figureInfo";

const OPEN_FOLDS_STORAGE_KEY = "lcm.openSections.v1";

export interface FoldParts {
  /** Show a one-line summary while the section is closed. */
  readonly line?: string;
  /** Show a key figure or status in the heading, open or closed. */
  readonly value?: string;
  readonly note?: string;
  readonly content: readonly (Node | string)[];
}

/** Build a section that opens and closes, using the browser's own controls. */
export function buildFold(
  title: string,
  { line = "", value = "", note, content }: FoldParts,
  headingTag: "h2" | "h3" | "h4" = "h3",
): HTMLDetailsElement {
  const fold = document.createElement("details");
  fold.className = "fold";
  fold.innerHTML = `<summary class="fold__summary"><${headingTag} class="inspector-section__title"></${headingTag}><strong class="fold__value"></strong><span class="fold__line"></span></summary><div class="fold__body"></div>`;
  const parts = fold.firstElementChild!.children;
  [title, value, line].forEach((text, i) => (parts[i]!.textContent = text));
  const body = fold.querySelector<HTMLElement>(".fold__body")!;
  // Keep the button out of the summary, which is a button itself.
  if (note) explain(body, note, title).classList.add("fold__info");
  body.append(...content);
  return fold;
}

/** Open every section around a field, as a closed one keeps it from focus. */
export function openFoldsAround(field: Element): void {
  let fold = field.closest("details");
  while (fold) {
    fold.open = true;
    fold = fold.parentElement!.closest("details");
  }
}

/** Hold the choices here if the browser cannot store them. */
let unsavedFolds: ReadonlySet<string> | undefined;

/** Read which sections were left open. */
export function readOpenFolds(): Set<string> {
  if (unsavedFolds) return new Set(unsavedFolds);
  try {
    const saved: unknown = JSON.parse(
      window.localStorage.getItem(OPEN_FOLDS_STORAGE_KEY) ?? "[]",
    );
    return new Set(Array.isArray(saved) ? saved : []);
  } catch {
    return new Set();
  }
}

/** Name the note that someone closed a section which starts open. */
export const closedKey = (key: string): string => `${key}:closed`;

/** Remember each section that is opened or closed inside an element. */
export function rememberFolds(root: HTMLElement, openFolds: Set<string>): void {
  // This event reaches the elements around a section only on its way in.
  const onToggle = ({ target }: Event) => {
    const { dataset, open } = target as HTMLDetailsElement;
    const { section, startsOpen } = dataset;
    if (!section) return;
    // Only what differs from how a section starts is worth remembering.
    const key = startsOpen === undefined ? section : closedKey(section);
    const changed = startsOpen === undefined ? open : !open;
    if (changed === openFolds.has(key)) return;
    if (changed) openFolds.add(key);
    else openFolds.delete(key);
    saveFold(key, changed);
  };
  root.addEventListener("toggle", onToggle, true);
}

/** Remember one section, keeping what other panels have saved since. */
export function saveFold(key: string, open: boolean): void {
  const openFolds = readOpenFolds();
  if (open) openFolds.add(key);
  else openFolds.delete(key);
  try {
    const saved = JSON.stringify([...openFolds]);
    window.localStorage.setItem(OPEN_FOLDS_STORAGE_KEY, saved);
    unsavedFolds = undefined;
  } catch {
    // With storage blocked or full, the choice lasts until a reload.
    unsavedFolds = openFolds;
  }
}
