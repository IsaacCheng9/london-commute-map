/** Phone sheets, for panels drawn with React. */
import { useLayoutEffect, useRef } from "react";
import {
  attachSheetSwipeDismiss,
  createSheetHandle,
  type SheetSwipeDismissHandle,
} from "./sheetSwipe";

export interface SheetSwipeProps {
  /** The sheet's own class, which its handle and header add to. */
  readonly name: string;
  readonly isOpen: boolean;
  /** Whether it takes its taller height, until someone drags it. */
  readonly isTall?: boolean;
  /** Close the sheet. Only the one given at first is used. */
  readonly onDismiss: () => void;
}

/**
 * Let a phone's sheet be dragged taller, back down and then away. Put the
 * answer on the sheet, and keep its class the same on every draw, as dragging
 * and heights add classes of their own.
 */
export function useSheetSwipe({
  name,
  isOpen,
  isTall = false,
  onDismiss,
}: SheetSwipeProps) {
  const sheet = useRef<HTMLElement>(null);
  const swipe = useRef<SheetSwipeDismissHandle>(null);
  useLayoutEffect(() => {
    const sheetEl = sheet.current!;
    const handleEl = createSheetHandle(`sheet-handle ${name}__handle`);
    // React leaves this alone, as it only touches what it made itself.
    sheetEl.prepend(handleEl);
    swipe.current = attachSheetSwipeDismiss({
      sheetEl,
      handleEl,
      headerSelector: `.${name}__handle, .${name}__header`,
      isActive: () => !sheetEl.hidden,
      onDismiss,
    });
    return () => swipe.current!.destroy();
  }, []);
  useLayoutEffect(() => {
    if (isOpen) swipe.current!.setTall(isTall);
    // Drop a drag under way when the sheet closes, and forget its height.
    else swipe.current!.reset();
  }, [isOpen, isTall]);
  return sheet;
}
