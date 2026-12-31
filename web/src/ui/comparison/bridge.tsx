/**
 * Show what the older panels' helpers build: the travel menus, the school
 * button and the names of nearby places. Delete this file once area details
 * use React, as those helpers can then be components too.
 */
import { useLayoutEffect, useRef } from "react";
import { redraw } from "../redraw";

export interface BuiltProps {
  readonly as: "th" | "span";
  readonly className: string;
  readonly scope?: "row";
  readonly "aria-label"?: string;
  /** Fill a new element, using `hold` for any that must stay on the page. */
  readonly build: (element: HTMLElement) => void;
}

export function Built({ as: Tag, build, ...attributes }: BuiltProps) {
  const ref = useRef<HTMLElement | null>(null);
  // Build it on every draw, as a helper can't say if its answer has changed.
  // React leaves the contents alone, because it is never given any.
  useLayoutEffect(() => {
    const next = document.createElement(Tag);
    build(next);
    redraw(ref.current!, [...next.childNodes]);
  });
  const setRef = (element: HTMLElement | null) => {
    ref.current = element;
  };
  return <Tag ref={setRef} {...attributes} />;
}
