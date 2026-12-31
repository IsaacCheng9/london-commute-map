/** The button that explains a figure, for panels drawn with React. */
import { useLayoutEffect, useRef } from "react";
import { attachNote, closeTip, describeNote } from "./figureInfo";

export function Explain({
  name,
  note,
}: {
  readonly name: string;
  readonly note: string;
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
      className="figure-info"
      {...describeNote(name, note)}
    />
  );
}
