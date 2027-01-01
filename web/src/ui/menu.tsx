/** The device's own menu, unseen over the words for what it is set to. */
import type { ComponentProps } from "react";

type Choice = readonly [value: string, text: string];

export function Menu({
  choices,
  onChoose,
  words,
  ...select
}: Omit<ComponentProps<"select">, "children" | "onChange"> & {
  readonly value: string;
  readonly choices: readonly Choice[];
  readonly onChoose: (value: string) => void;
  /** What to show for the choice, if not the menu's own words. */
  readonly words?: string;
}) {
  // A link can set what isn't offered, and the menu then shows the first.
  const [, text] =
    choices.find(([value]) => value === select.value) ?? choices[0]!;
  return (
    <span className="label-menu" hidden={select.hidden}>
      {/* Read only the menu aloud, because it already says the chosen value. */}
      <span aria-hidden="true">{words ?? text}</span>
      {/* It is see-through, to keep the device's own picker. Its 16px text
          stops iOS zooming without making the words bigger. */}
      <select
        {...select}
        onChange={({ currentTarget }) => onChoose(currentTarget.value)}
      >
        {choices.map(([value, text]) => (
          <option key={value} value={value}>
            {text}
          </option>
        ))}
      </select>
    </span>
  );
}
