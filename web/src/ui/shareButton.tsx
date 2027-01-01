/** A button that shares a link to what it sits beside. */
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { classNames } from "./classNames";

/** What came of sharing, or idle if there is nothing to say. */
export type ShareResult = "idle" | "sent" | "copied" | "error";

const WORDS = {
  idle: ["Share", ""],
  sent: ["Share", ""],
  copied: ["Link copied", "Link copied to clipboard."],
  error: ["Copy failed", "Could not copy link to clipboard."],
} as const;

/** Share, and say for a moment whether that worked. */
export function useShare(
  onShare: () => Promise<ShareResult>,
  shownMs = 2000,
) {
  const [result, setResult] = useState<ShareResult>("idle");
  // Ignore a late answer to anything but the last press.
  const press = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  async function share(): Promise<void> {
    clearTimeout(timer.current);
    const thisPress = ++press.current;
    const newResult = await onShare().catch(() => "error" as const);
    if (thisPress !== press.current) return;
    flushSync(() => setResult(newResult));
    timer.current = setTimeout(
      () => flushSync(() => setResult("idle")),
      shownMs,
    );
  }
  const [label, status] = WORDS[result];
  return { result, label, status, share };
}

interface ShareButtonProps {
  readonly sharing: ReturnType<typeof useShare>;
  /** Show an icon until there is something to say, with this as its name. */
  readonly iconName?: string;
  /** What the link lacks, to say aloud too. */
  readonly leftOut?: string;
}

export function ShareButton({ sharing, iconName, leftOut }: ShareButtonProps) {
  const { result, label, status, share } = sharing;
  const name = status ? undefined : iconName;
  return (
    <>
      <button
        type="button"
        className={classNames(
          "header-action-btn share-button",
          name && "share-button--icon",
          status && `is-${result}`,
        )}
        title={name}
        aria-label={name}
        onClick={() => void share()}
      >
        {name ? (
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 10V1.8M5 4.6l3-3 3 3M4.5 7H3v7.2h10V7h-1.5" />
          </svg>
        ) : (
          label
        )}
      </button>
      <span className="sr-only" role="status" aria-live="polite">
        {[status, leftOut].filter(Boolean).join(" ")}
      </span>
    </>
  );
}
