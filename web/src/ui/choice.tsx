import type { ComponentProps } from "react";
import { classNames } from "./classNames";

/** One of a few choices, which stays pressed while it is the chosen one. */
export function Choice({
  className,
  isChosen,
  ...button
}: ComponentProps<"button"> & { readonly isChosen: boolean }) {
  return (
    <button
      type="button"
      className={classNames(className, isChosen && "is-active")}
      aria-pressed={isChosen}
      {...button}
    />
  );
}
