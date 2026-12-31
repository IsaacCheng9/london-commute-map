import { formatClockMins, type LastTrain } from "../worker/types";
import { explain, notes } from "./figureInfo";

/** Round down, as leaving a little early is safer than a little late. */
export function roundLastTrain({ leaveMins }: LastTrain): number {
  return Math.floor(leaveMins / 5) * 5;
}

/** Fill the line for the last train home, or hide it if none is known. */
export function showLastTrain(
  line: HTMLElement,
  train: LastTrain | undefined,
  workplace: string | undefined,
): void {
  line.hidden = !train;
  if (!train) return line.replaceChildren();
  const from = workplace ? ` from ${workplace}` : "";
  const gap = Math.ceil((train.nightGapMins ?? 0) / 5) * 5;
  line.textContent = gap
    ? `Weeknight trains home${from} run all night, up to ${gap} min apart`
    : `Last weeknight train home${from}: leave by about ${formatClockMins(roundLastTrain(train))}`;
  explain(line, notes.lastTrain, "last train home");
}
