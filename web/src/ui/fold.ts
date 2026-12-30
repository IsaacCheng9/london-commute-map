import { explain } from "./figureInfo";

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
  const [heading, valueEl, lineEl] = fold.firstElementChild!.children;
  heading!.textContent = title;
  valueEl!.textContent = value;
  lineEl!.textContent = line;
  const body = fold.querySelector<HTMLElement>(".fold__body")!;
  // Keep the button out of the summary, which is a button itself.
  if (note) explain(body, note, title).classList.add("fold__info");
  body.append(...content);
  return fold;
}
