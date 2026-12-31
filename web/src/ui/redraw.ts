/** Draw part of a page again, changing only what differs from last time. */
import { closeTip } from "./figureInfo";

/** The elements that stand-ins are for. */
const held = new WeakMap<Node, Element>();

/**
 * Return a stand-in for an element that is used again on every redraw. Moving
 * the element itself would take its focus, or lose a press under way.
 */
export function hold(element: Element): Element {
  const standIn = document.createElement("template");
  held.set(standIn, element);
  return standIn;
}

/** Create an element, leaving out empty children. */
export function make<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  ...children: readonly (Node | string | null | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  for (const child of children) if (child) element.append(child);
  return element;
}

/** Swap stand-ins for their elements in something new to the page. */
function settle(node: Node): Node {
  const element = held.get(node);
  if (element) return element;
  if (node instanceof Element) {
    for (const standIn of node.querySelectorAll("template")) {
      standIn.replaceWith(held.get(standIn)!);
    }
  }
  return node;
}

/** Return whether one node only needs new words to become another. */
function canBecome(old: Node, next: Node): boolean {
  const element = held.get(next);
  if (element) return old === element;
  if (old.nodeName !== next.nodeName) return false;
  if (!(old instanceof HTMLElement && next instanceof HTMLElement)) return true;
  return (
    old.classList[0] === next.classList[0] &&
    old.dataset.section === next.dataset.section &&
    // What will fill itself in must be the one on the page, and must not
    // become something else, which it would then write over.
    !("pending" in old.dataset || "pending" in next.dataset)
  );
}

/** What the reader changes on the page, by opening a section or a note. */
const READERS = new Set(["open", "aria-describedby"]);

function update(old: Node, next: Node): void {
  if (!(old instanceof Element && next instanceof Element)) {
    if (old.nodeValue !== next.nodeValue) old.nodeValue = next.nodeValue;
    return;
  }
  for (const { name, value } of next.attributes) {
    if (!READERS.has(name) && old.getAttribute(name) !== value) {
      // Close an open note rather than leave its old words on screen.
      if (name === "aria-description" && old.hasAttribute("aria-describedby")) {
        closeTip();
      }
      old.setAttribute(name, value);
    }
  }
  for (const { name } of [...old.attributes]) {
    if (!READERS.has(name) && !next.hasAttribute(name)) old.removeAttribute(name);
  }
  redraw(old, [...next.childNodes]);
}

/**
 * Make an element's children match newly built ones, keeping those that can
 * become them. Listeners are kept too, so they must not depend on the figures
 * they were built with.
 */
export function redraw(parent: Element, children: readonly Node[]): void {
  // Leave the box that a place's button opens beside it.
  const rest = [...parent.childNodes].filter(
    (node) => !(node instanceof Element && node.matches(".figure-tip")),
  );
  const shown = children.map((next) => {
    const index = rest.findIndex((old) => canBecome(old, next));
    if (index < 0) return settle(next);
    const old = rest[index]!;
    // Skipping some keeps the order, so nothing that stays has to move.
    for (const gone of rest.splice(0, index + 1)) {
      if (gone !== old) parent.removeChild(gone);
    }
    if (!held.has(next)) update(old, next);
    return old;
  });
  for (const gone of rest) gone.parentNode?.removeChild(gone);
  let place = parent.firstChild;
  for (const node of shown) {
    if (node === place) place = place.nextSibling;
    else parent.insertBefore(node, place);
  }
}
