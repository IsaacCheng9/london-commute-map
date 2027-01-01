/** What goes in one row of a list, with an 'i' that explains it underneath. */
import { useState, type ReactNode } from "react";

/**
 * Open the explanation as part of the page, instead of in a box that floats
 * over the rows below. It stays open until someone closes it.
 */
export function ExplainedRow({
  label,
  note,
  sub,
  children,
}: {
  readonly label: string;
  readonly note: string;
  /** Smaller text under the figure. */
  readonly sub?: string | undefined;
  readonly children: ReactNode;
}) {
  const [isOpen, setOpen] = useState(false);
  return (
    <>
      <dt className="neighbourhood-row__label">
        {label}
        <button
          type="button"
          className="figure-info"
          aria-label={`Explain ${label}`}
          aria-expanded={isOpen}
          onClick={() => setOpen(!isOpen)}
        />
      </dt>
      <dd className="neighbourhood-row__value">{children}</dd>
      {sub && <dd className="neighbourhood-row__sub">{sub}</dd>}
      {isOpen && <dd className="neighbourhood-row__note">{note.trim()}</dd>}
    </>
  );
}
