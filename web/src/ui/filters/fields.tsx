/** The kinds of control that the filters are made of. */
import {
  useLayoutEffect,
  useRef,
  type ComponentProps,
  type ReactNode,
} from "react";
import { classNames } from "../classNames";
import { Explain } from "../explain";
import { Menu } from "../menu";

export function Slider({
  id,
  label,
  title,
  valueText,
  onMove,
  headerSlot,
  rowClassName,
  ...range
}: Pick<ComponentProps<"input">, "min" | "max" | "step"> & {
  readonly id: string;
  readonly label: ReactNode;
  readonly title?: string;
  readonly value: number;
  readonly valueText: string;
  readonly headerSlot?: ReactNode;
  readonly rowClassName?: string;
  readonly onMove: (value: number) => void;
}) {
  return (
    <div className="slider-field">
      <div className={classNames("slider-row", rowClassName)}>
        <label htmlFor={id} title={title}>
          {label}
        </label>
        {headerSlot}
        <span className="slider-value">{valueText}</span>
      </div>
      <input
        id={id}
        type="range"
        className="range-input"
        onChange={({ currentTarget }) => onMove(Number(currentTarget.value))}
        {...range}
      />
    </div>
  );
}

/** A menu on the right of a row, with its name on the left. */
export function MenuRow({
  label,
  note,
  rowTitle,
  ...menu
}: ComponentProps<typeof Menu> & {
  readonly id: string;
  readonly label: string;
  /** Explain the setting. */
  readonly note?: string | undefined;
  readonly rowTitle?: string;
}) {
  return (
    <div className="inline-control-row" title={rowTitle}>
      <label htmlFor={menu.id}>{label}</label>
      {note && <Explain name={label} note={note} />}
      <Menu {...menu} />
    </div>
  );
}

interface TickBox<T> {
  readonly value: T;
  readonly label: ReactNode;
  readonly isTicked: boolean;
  readonly disabled?: boolean;
  /** Keep its tick, though this map's data can't use it. */
  readonly hidden?: boolean;
}

/** A group of tick boxes, which reports every ticked one in their order. */
export function TickBoxes<T extends string>({
  boxes,
  boxClassName,
  onTick,
  ...group
}: Omit<ComponentProps<"div">, "children"> & {
  readonly boxes: readonly TickBox<T>[];
  readonly boxClassName: string;
  readonly onTick: (ticked: readonly T[]) => void;
}) {
  return (
    <div role="group" {...group}>
      {boxes.map(({ value, label, isTicked, disabled, hidden }) => (
        <label key={value} className={boxClassName} hidden={hidden}>
          <input
            type="checkbox"
            value={value}
            checked={isTicked}
            disabled={disabled}
            onChange={({ currentTarget: { checked } }) =>
              onTick(
                boxes
                  .filter((box) =>
                    box.value === value ? checked : box.isTicked,
                  )
                  .map((box) => box.value),
              )
            }
          />
          <span>{label}</span>
        </label>
      ))}
    </div>
  );
}

/** A text box that waits until the reader leaves it or presses Enter. */
export function TypedBox({
  text,
  onTyped,
  ...input
}: ComponentProps<"input"> & {
  /** The words in use, which a rejected entry goes back to. */
  readonly text: string;
  readonly onTyped: (typed: string) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  // Keep this out of React's hands, as it would undo a half-typed entry
  // whenever other settings redraw the panel.
  useLayoutEffect(() => {
    ref.current!.value = text;
  }, [text]);
  // React's own `onChange` runs for every key.
  useLayoutEffect(() => {
    const box = ref.current!;
    const onLeave = () => {
      const typed = box.value;
      // Go back to the words in use, so a rejected entry never looks accepted.
      box.value = text;
      onTyped(typed);
    };
    box.addEventListener("change", onLeave);
    return () => box.removeEventListener("change", onLeave);
  });
  return (
    <span className="typed-box">
      <input
        ref={ref}
        type="text"
        autoComplete="off"
        className="saved-searches-form__input"
        onKeyDown={({ key, currentTarget }) => {
          if (key === "Enter") currentTarget.blur();
        }}
        {...input}
      />
    </span>
  );
}

/** A section that opens and closes, using the browser's own controls. */
export function Fold({
  title,
  headingTag: Heading = "h3",
  value,
  line,
  isGroup = false,
  children,
}: {
  readonly title: string;
  readonly headingTag?: "h2" | "h3";
  /** Show this beside the heading, open or closed. */
  readonly value?: string;
  /** Show a one-line summary while the section is closed. */
  readonly line: string;
  readonly isGroup?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <details className={classNames("fold", isGroup && "fold--group")}>
      <summary className="fold__summary">
        <Heading className="inspector-section__title">{title}</Heading>
        <strong className="fold__value">{value}</strong>
        <span className="fold__line">{line}</span>
      </summary>
      <div className="fold__body">{children}</div>
    </details>
  );
}
