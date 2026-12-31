import { explain } from "./figureInfo";
import { readOpenFolds, saveFold } from "./fold";

/** Rows that settle most choices, so they show in a closed group too. */
const KEY_ROWS = ["est-total", "rent", "crime", "flat-notes"];

/** Start a group of rows under a heading that shows or hides most of them. */
export function startGroup(
  table: HTMLTableElement,
  title: string,
  columns: number,
  note?: string,
): HTMLTableSectionElement {
  const tbody = table.createTBody();
  const tr = tbody.insertRow();
  tr.className = "comparison-group";
  tr.dataset.metric = `group-${title}`;
  tr.innerHTML = `<th scope="rowgroup"><div class="comparison-group__head"><button type="button" class="comparison-group__toggle"><span class="inspector-section__title"></span><span class="comparison-group__line"></span></button></div></th>`;
  const th = tr.cells[0]!;
  th.colSpan = columns + 1;
  // Name the group without the list of rows that it hides.
  th.setAttribute("aria-label", title);
  const button = th.querySelector("button")!;
  button.id = `compare-group-${title}`;
  button.setAttribute("aria-label", title);
  button.firstElementChild!.textContent = title;
  button.addEventListener("click", () => {
    const open = !tbody.classList.toggle("is-closed");
    button.setAttribute("aria-expanded", String(open));
    saveFold(button.id, open);
  });
  if (note) explain(th.querySelector("div")!, note, title);
  return tbody;
}

/** Close each group unless it was left open, and list what it hides. */
export function foldGroups(table: HTMLTableElement): void {
  const openFolds = readOpenFolds();
  for (const button of table.querySelectorAll<HTMLButtonElement>(
    ".comparison-group__toggle",
  )) {
    const tbody = button.closest("tbody")!;
    const names: string[] = [];
    for (const row of [...tbody.rows].slice(1)) {
      if (KEY_ROWS.includes(row.dataset.metric!)) continue;
      row.classList.add("comparison-row--extra");
      const name = row.cells[0]!.textContent;
      names.push(name.replace(/ ?\([^)]*\)/g, "").replace(/,.*/, ""));
    }
    button.lastElementChild!.textContent = names.join(" \u00b7 ");
    const open = openFolds.has(button.id);
    tbody.classList.toggle("is-closed", !open);
    button.setAttribute("aria-expanded", String(open));
    // Leave a plain heading if every row shows anyway.
    button.disabled = names.length === 0;
  }
}
