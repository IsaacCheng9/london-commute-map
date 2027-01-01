/** Say that the map can't be shown, in place of everything else. */
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { LoadFailure } from "../worker/types";

const WORDS = {
  data: ["The map didn't load", "Check your connection, then try again."],
  browser: ["Your browser is too old", "Update it to see this map."],
} as const;

/** Show the card until someone asks for the example, if there is one. */
export function showLoadFailed(
  host: HTMLElement,
  failure: LoadFailure,
  onExample?: () => void,
): void {
  const [title, advice] = WORDS[failure];
  const card = document.createElement("section");
  card.className = "load-failed";
  card.tabIndex = -1;
  // Taking the focus makes screen readers read out the title and the advice.
  card.setAttribute("role", "alertdialog");
  card.setAttribute("aria-labelledby", "load-failed-title");
  card.setAttribute("aria-describedby", "load-failed-advice");
  host.append(card);
  host.classList.add("app-shell--load-failed");
  const react = createRoot(card);

  function showExample(): void {
    react.unmount();
    card.remove();
    host.classList.remove("app-shell--load-failed");
    onExample!();
  }

  flushSync(() =>
    react.render(
      <>
        <h2 id="load-failed-title">{title}</h2>
        <p id="load-failed-advice">{advice}</p>
        {failure === "data" && (
          <button
            type="button"
            className="welcome-guide__open"
            // The address has every setting, so they all come back.
            onClick={() => window.location.reload()}
          >
            Try again
          </button>
        )}
        {onExample && (
          <button type="button" className="home-link" onClick={showExample}>
            See an example with made-up figures
          </button>
        )}
      </>,
    ),
  );
  card.focus();
}
