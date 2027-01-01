/** The button that explains a figure, for panels drawn with React. */
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { classNames } from "./classNames";
import { attachNote, closeTip, describeNote } from "./figureInfo";

export function Explain({
  name,
  note,
  className,
  hidden,
  children,
}: {
  readonly name: string;
  readonly note: string;
  readonly className?: string;
  readonly hidden?: boolean;
  /** Words to press in place of the icon, which also name the button. */
  readonly children?: ReactNode;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => attachNote(ref.current!), []);
  // Some notes grow once their figures are known, so show an open one's new
  // words. This does nothing at first, as no note starts open.
  useLayoutEffect(() => {
    const button = ref.current!;
    if (!button.hasAttribute("aria-describedby")) return;
    closeTip();
    if (document.activeElement === button) button.click();
  }, [note]);
  return (
    <button
      ref={ref}
      type="button"
      className={classNames(!children && "figure-info", className)}
      hidden={hidden}
      {...describeNote(name, note)}
      {...(children ? { "aria-label": undefined } : {})}
    >
      {children}
    </button>
  );
}
