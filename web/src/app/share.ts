/** Share a link to what is on screen. Home, flats and quick trips never are. */
import { nameSearch } from "../state/urlState";
import { copyTextToClipboard } from "../ui/exportData";
import type { ShareResult } from "../ui/shareButton";
import { state } from "./store";
import { isMobileViewport } from "./viewport";

/** Open a phone's own share menu, or copy the link. */
export async function share(
  shared: "area" | "comparison" | "view",
): Promise<ShareResult> {
  // Leave out what would cover the thing shared.
  const query = {
    area: () => nameSearch({ ...state, comparedHexIds: [] }),
    comparison: () =>
      `${nameSearch({ ...state, selectedHexId: null })}&show=compare`,
    view: () => nameSearch(state),
  }[shared]();
  const url = new URL(query, window.location.href).href;
  if (isMobileViewport() && navigator.share) {
    try {
      await navigator.share({ title: document.title, url });
      return "sent";
    } catch (error) {
      // Closing the menu is a choice, but copy the link if it can't open.
      if ((error as Error).name === "AbortError") return "idle";
    }
  }
  return (await copyTextToClipboard(url)) ? "copied" : "error";
}
