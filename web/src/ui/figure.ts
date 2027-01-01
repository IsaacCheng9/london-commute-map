import type { ReactElement } from "react";

/** What one column says in a row. An element brings its own style. */
export interface Figure {
  readonly value: string | ReactElement;
  /** Smaller text under the value. */
  readonly sub?: string | ReactElement | false | undefined;
  readonly title?: string;
  readonly isMuted?: boolean;
  /** Amount to rank, where the lowest is best. Leave it out to not compare. */
  readonly rank?: number | null;
  /** Whether the real amount could differ, as with 'At most 40 min'. */
  readonly isUnsure?: boolean;
}

/** A figure in words alone, for helpers that know nothing of React. */
export interface TextFigure extends Figure {
  readonly value: string;
  readonly sub?: string;
}
