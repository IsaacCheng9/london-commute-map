import { formatClockMins, type LastTrain } from "../worker/types";

/** Round down, as leaving a little early is safer than a little late. */
export function roundLastTrain({ leaveMins }: LastTrain): number {
  return Math.floor(leaveMins / 5) * 5;
}

/** Say when to leave for the last train home, from the first of two workplaces. */
export function formatLastTrain(
  train: LastTrain,
  workplace: string | undefined,
): string {
  const from = workplace ? ` from ${workplace}` : "";
  const gap = Math.ceil((train.nightGapMins ?? 0) / 5) * 5;
  return gap
    ? `Weeknight trains home${from} run all night, up to ${gap} min apart`
    : `Last weeknight train home${from}: leave by about ${formatClockMins(roundLastTrain(train))}`;
}
