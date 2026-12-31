/**
 * Bring the reader back to an explanation whose row drops out while details
 * reload, in the same place and open only if it was before.
 *
 * This is a class because only a class can look at the page just before React
 * changes it, when the button still has the focus.
 */
import { Component, type ReactNode, type RefObject } from "react";

interface KeepNoteProps {
  readonly scroller: RefObject<HTMLElement | null>;
  /** Whether every row that will come back is there. */
  readonly isLoaded: boolean;
  readonly children: ReactNode;
}

interface Note {
  readonly metric: string;
  readonly isOpen: boolean;
  readonly scrollTop: number;
}

export class KeepNote extends Component<KeepNoteProps> {
  private note: Note | undefined;
  private readonly forget = (): void => {
    this.note = undefined;
  };

  override componentDidMount(): void {
    // A press elsewhere dismisses an explanation that is waiting to return.
    window.addEventListener("pointerdown", this.forget, true);
  }

  override componentWillUnmount(): void {
    window.removeEventListener("pointerdown", this.forget, true);
  }

  override getSnapshotBeforeUpdate(): null {
    const active = document.activeElement;
    // Nothing has the focus once a row has dropped out, so keep waiting.
    if (!active || active === document.body) return null;
    const scroller = this.props.scroller.current!;
    const isNote = scroller.contains(active) && active.matches(".figure-info");
    this.note = isNote
      ? {
          metric: active.closest("tr")!.dataset.metric!,
          isOpen: active.hasAttribute("aria-describedby"),
          scrollTop: scroller.scrollTop,
        }
      : undefined;
    return null;
  }

  override componentDidUpdate(): void {
    if (!this.note) return;
    const { metric, isOpen, scrollTop } = this.note;
    const scroller = this.props.scroller.current!;
    const button = scroller.querySelector<HTMLButtonElement>(
      `[data-metric="${metric}"] .figure-info`,
    );
    if (button || this.props.isLoaded) this.note = undefined;
    if (!button || button === document.activeElement) return;
    scroller.scrollTop = scrollTop;
    // The first press focuses and opens it, and the second closes it.
    button.click();
    if (!isOpen) button.click();
  }

  override render(): ReactNode {
    return this.props.children;
  }
}
