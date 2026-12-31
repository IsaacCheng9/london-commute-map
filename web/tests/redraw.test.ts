// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { explain } from "../src/ui/figureInfo";
import { hold, make, redraw } from "../src/ui/redraw";

const root = document.createElement("main");
document.body.append(root);
const draw = (...children: Node[]) => redraw(root, children);
const find = (selector: string) => root.querySelector<HTMLElement>(selector)!;

/** Build a part that opens, as the area details do. */
function fold(key: string, text: string, open = false): HTMLElement {
  const details = make("details", "fold", make("summary", "", key), text);
  details.dataset.section = key;
  details.open = open;
  return details;
}

describe("redraw", () => {
  beforeEach(() => root.replaceChildren());

  it("keeps an element, its focus and its listener, and changes its words", () => {
    const press = vi.fn();
    const button = (text: string, title: string) => {
      const element = make("button", "time", text);
      if (title) element.title = title;
      element.addEventListener("click", press);
      return element;
    };
    draw(make("p", "", "a", button("30 min", "Old")));
    const shown = find("button");
    shown.focus();
    draw(make("p", "", "b", button("35 min", "")));
    expect(find("button")).toBe(shown);
    expect(document.activeElement).toBe(shown);
    expect(root.innerHTML).toBe('<p>b<button class="time">35 min</button></p>');
    shown.click();
    expect(press).toHaveBeenCalledOnce();
  });

  it("never moves what stays when something is added or taken away", () => {
    draw(fold("cost", "1"), fold("journey", "2"), fold("crime", "3"));
    const [cost, journey, crime] = root.children;
    const moved = vi.spyOn(root, "insertBefore");
    draw(fold("cost", "1"), fold("crime", "4"));
    expect([...root.children]).toEqual([cost, crime]);
    expect(moved).not.toHaveBeenCalled();
    draw(fold("cost", "1"), fold("journey", "2"), fold("crime", "4"));
    expect([root.children[0], root.children[2]]).toEqual([cost, crime]);
    expect(root.children[1]).not.toBe(journey);
    expect(moved).toHaveBeenCalledOnce();
    expect(crime!.textContent).toBe("crime4");
  });

  it("leaves a part open or closed, as the reader left it", () => {
    draw(fold("cost", "1", true), fold("crime", "1"));
    const [cost, crime] = root.querySelectorAll("details");
    cost!.open = false;
    crime!.open = true;
    draw(fold("cost", "2", true), fold("crime", "2"));
    expect([cost!.open, crime!.open]).toEqual([false, true]);
    expect(root.textContent).toBe("cost2crime2");
  });

  it("uses a held element again without taking it off the page", () => {
    const menu = make("select", "");
    const build = (text: string) =>
      make("p", "", text, make("span", "", hold(menu)), "!");
    draw(build("a"));
    menu.focus();
    const removed = vi.fn();
    menu.addEventListener("blur", removed);
    draw(build("b"));
    expect(removed).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(menu);
    expect(root.innerHTML).toBe("<p>b<span><select></select></span>!</p>");
    // It can still go somewhere new.
    draw(make("div", "", hold(menu)));
    expect(root.innerHTML).toBe("<div><select></select></div>");
  });

  it("puts in whole what will fill itself in later", () => {
    const line = () => {
      const element = make("p", "", "\u2026");
      element.dataset.pending = "";
      return element;
    };
    const [first, second] = [line(), line()];
    draw(first);
    draw(second);
    expect(root.firstChild).toBe(second);
  });

  it("leaves a note open beside its button", () => {
    draw(make("span", "", make("button", "place", "Park 6m")));
    const tip = make("div", "figure-tip", "Hyde Park");
    find("button").after(tip);
    find("button").setAttribute("aria-describedby", "figure-tip");
    draw(make("span", "", make("button", "place", "Park 6m")));
    expect(tip.isConnected).toBe(true);
    expect(find("button").getAttribute("aria-describedby")).toBe("figure-tip");
  });

  it("closes a note when its button has something new to say", () => {
    const label = (text: string) => {
      const element = make("p", "", "Journey");
      explain(element, text);
      return element;
    };
    const tip = () => document.querySelector(".figure-tip")?.textContent;
    draw(label("Every 30 min"));
    find("button").focus();
    draw(label("Every 30 min"));
    expect(tip()).toBe("Every 30 min");
    draw(label("Every 10 min"));
    expect(tip()).toBeUndefined();
    find("button").click();
    expect(tip()).toBe("Every 10 min");
  });
});
