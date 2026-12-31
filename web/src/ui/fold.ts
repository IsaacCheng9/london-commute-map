const OPEN_FOLDS_STORAGE_KEY = "lcm.openSections.v1";

export interface FoldParts {
  /** Show a one-line summary while the section is closed. */
  readonly line?: string;
  readonly content: readonly (Node | string)[];
}

/** Build a section that opens and closes, using the browser's own controls. */
export function buildFold(
  title: string,
  { line = "", content }: FoldParts,
  headingTag: "h2" | "h3" | "h4" = "h3",
): HTMLDetailsElement {
  const fold = document.createElement("details");
  fold.className = "fold";
  fold.innerHTML = `<summary class="fold__summary"><${headingTag} class="inspector-section__title"></${headingTag}><strong class="fold__value"></strong><span class="fold__line"></span></summary><div class="fold__body"></div>`;
  const parts = fold.firstElementChild!.children;
  parts[0]!.textContent = title;
  parts[2]!.textContent = line;
  fold.querySelector(".fold__body")!.append(...content);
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
