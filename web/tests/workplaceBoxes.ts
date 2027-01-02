/** Use the workplaces' boxes as someone at a computer would. */

export const workplaceBox = (slot: "A" | "B" = "A"): HTMLInputElement | null =>
  document.querySelector(`input[aria-label="Workplace ${slot}"]`);

const press = (box: ParentNode, name: string) =>
  [...box.querySelectorAll("button")]
    .find(({ textContent }) => textContent === name)!
    .click();

/** Open a workplace's box, adding the second workplace's if it isn't there. */
function open(slot: "A" | "B"): HTMLElement {
  if (!workplaceBox(slot)) {
    document.querySelector<HTMLButtonElement>(".work-add")!.click();
  }
  const input = workplaceBox(slot)!;
  input.click();
  return input.closest(".work-field")!;
}

export const chooseOffice = (name: string, slot: "A" | "B" = "A"): void =>
  press(open(slot), name);

/** Start picking on the map, or cancel it. */
export function pickOnMap(slot: "A" | "B" = "A"): void {
  const box = open(slot);
  box.querySelector<HTMLElement>(".work-field__choices .home-link")!.click();
}

export function typeWorkplace(text: string, slot: "A" | "B" = "A"): void {
  open(slot);
  const input = workplaceBox(slot)!;
  input.value = text;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

export const removeWorkplace = (slot: "A" | "B"): void =>
  document
    .querySelector<HTMLElement>(`[aria-label="Remove Workplace ${slot}"]`)!
    .click();
