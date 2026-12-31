import { vi } from "vitest";

const offsetWidth = Object.getOwnPropertyDescriptor(
  globalThis.HTMLElement?.prototype ?? {},
  "offsetWidth",
);

let events = new AbortController();

/**
 * Give jsdom the browser's pop-out behaviour, which it lacks: a button's
 * popoverTargetElement toggles it and :popover-open matches while it shows.
 *
 * Returns a function that reports every observed size again, as a browser does
 * when an element appears or goes away.
 */
export function installPopovers(): () => void {
  events = new AbortController();
  const open = new Set<HTMLElement>();
  const observers = new Set<() => void>();
  const proto = HTMLElement.prototype;
  const matches = proto.matches;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        this.callback = callback;
        observers.add(callback);
      }
      callback: () => void;
      observe() {}
      disconnect() {
        observers.delete(this.callback);
      }
    },
  );
  proto.showPopover = function () {
    this.dispatchEvent(new Event("beforetoggle"));
    open.add(this);
  };
  proto.hidePopover = function () {
    open.delete(this);
  };
  proto.matches = function (this: HTMLElement, selector: string) {
    return selector === ":popover-open"
      ? open.has(this)
      : matches.call(this, selector);
  } as typeof matches;
  Object.defineProperty(proto, "offsetWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return this.isConnected && !this.closest("[hidden]") ? 100 : 0;
    },
  });
  const toggle = ({ target }: Event) => {
    const button = (target as Element).closest("button");
    const id = button?.getAttribute("popovertarget");
    // jsdom has no popoverTargetElement of its own to follow the id.
    const panel = id ? document.getElementById(id) : button?.popoverTargetElement;
    if (!(panel instanceof HTMLElement)) return;
    if (open.has(panel)) panel.hidePopover();
    else panel.showPopover();
  };
  document.body.addEventListener("click", toggle, { signal: events.signal });
  return () => observers.forEach((callback) => callback());
}

/** Undo installPopovers, leaving other tests with plain jsdom. */
export function removePopovers(): void {
  events.abort();
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  for (const name of ["showPopover", "hidePopover", "matches", "offsetWidth"]) {
    delete proto[name];
  }
  if (offsetWidth) Object.defineProperty(proto, "offsetWidth", offsetWidth);
}
