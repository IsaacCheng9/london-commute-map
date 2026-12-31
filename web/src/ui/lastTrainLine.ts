import { formatClockMins, type LastTrain } from "../worker/types";

/** Round down, as leaving a little early is safer than a little late. */
export function roundLastTrain({ leaveMins }: LastTrain): number {
  return Math.floor(leaveMins / 5) * 5;
}

/** Say when to leave for the last train, such as 'home' or 'from Soho'. */
export function formatLastTrain(
  train: LastTrain,
  night: "Saturday" | "weeknight",
  where: string,
): string {
  const gap = Math.ceil((train.nightGapMins ?? 0) / 5) * 5;
  return gap
    ? `${night[0]!.toUpperCase()}${night.slice(1)} trains ${where} run all night, up to ${gap} min apart`
    : `Last ${night} train ${where}: leave by about ${formatClockMins(roundLastTrain(train))}`;
}
