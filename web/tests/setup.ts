import { beforeEach } from "vitest";
import { WELCOME_SEEN_STORAGE_KEY } from "../src/ui/welcomeGuide";

// Start every DOM test as a returning visitor so the map is not covered.
beforeEach(() => {
  if (typeof window !== "undefined") {
    window.localStorage.setItem(WELCOME_SEEN_STORAGE_KEY, "1");
  }
});
