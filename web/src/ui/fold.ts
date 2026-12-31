import { explain } from "./figureInfo";

const OPEN_FOLDS_STORAGE_KEY = "lcm.openSections.v1";

interface FoldParts {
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
  headingTag: "h2" | "h3" = "h3",
): HTMLDetailsElement {
  const fold = document.createElement("details");
  fold.className = "fold";
  fold.innerHTML = `<summary class="fold__summary"><${headingTag} class="inspector-section__title"></${headingTag}><strong class="fold__value"></strong><span class="fold__line"></span></summary><div class="fold__body"></div>`;
  setFoldSummary(fold, title, value, line);
  const body = fold.querySelector<HTMLElement>(".fold__body")!;
  // Keep the button out of the summary, which is a button itself.
  if (note) explain(body, note, title).classList.add("fold__info");
  body.append(...content);
  return fold;
}

/** Change what the heading says, without replacing it under the pointer. */
export function setFoldSummary(
  fold: HTMLDetailsElement,
  ...texts: readonly [title: string, value: string, line: string]
): void {
  const parts = fold.firstElementChild!.children;
  texts.forEach((text, i) => {
    parts[i]!.textContent = text;
  });
  const info = fold.querySelector(":scope > .fold__body > .fold__info");
  info?.setAttribute("aria-label", `Explain ${texts[0]}`);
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

/** Open the section if it was left open, and remember later changes. */
export function rememberFold(
  fold: HTMLDetailsElement,
  key: string,
  openFolds: Set<string>,
): HTMLDetailsElement {
  fold.dataset.section = key;
  fold.open = openFolds.has(key);
  fold.addEventListener("toggle", () => {
    if (fold.open === openFolds.has(key)) return;
    if (fold.open) openFolds.add(key);
    else openFolds.delete(key);
    saveFold(key, fold.open);
  });
  return fold;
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
