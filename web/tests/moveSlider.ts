/**
 * Move a slider as a browser does. React ignores an event whose value a script
 * set on the element itself, as it takes that for its own work.
 */
export function moveSlider(slider: HTMLInputElement, value: number): void {
  const { set } = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!;
  set!.call(slider, String(value));
  slider.dispatchEvent(new Event("input", { bubbles: true }));
}
