/** Join the class names that apply, leaving out the rest. */
export const classNames = (
  ...names: readonly (string | false | undefined)[]
): string => names.filter(Boolean).join(" ");
