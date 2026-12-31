export const WELCOME_SEEN_STORAGE_KEY = "lcm.welcomeSeen.v1";

/** Return whether the guide was closed before, or false if storage fails. */
export function hasSeenWelcome(): boolean {
  try {
    return window.localStorage.getItem(WELCOME_SEEN_STORAGE_KEY) !== null;
  } catch {
    return false;
  }
}

export function rememberWelcomeSeen(): void {
  try {
    window.localStorage.setItem(WELCOME_SEEN_STORAGE_KEY, "1");
  } catch {
    // Ignore blocked or full storage: the question only shows again.
  }
}
