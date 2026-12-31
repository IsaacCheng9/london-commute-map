const link = (href: string, attributes: string, content: string) =>
  `<a href="${href}" target="_blank" rel="noopener noreferrer" ${attributes}>${content}</a>`;

/**
 * Credit the developer and link to the code, in the About dialog and beside the
 * map's sources. The stylesheet draws the logos, as MapLibre takes any `<svg>`
 * out of its line.
 */
export const MADE_BY_HTML = `Developed by ${link(
  "https://www.linkedin.com/in/isaaccheng9",
  'class="credit__name" aria-label="Isaac Cheng on LinkedIn"',
  'Isaac Cheng<span class="credit__logo credit__logo--linkedin"></span>',
)}${link(
  "https://github.com/IsaacCheng9/london-commute-map",
  'class="credit__github" aria-label="London Commute Map on GitHub"',
  '<span class="credit__logo credit__logo--github"></span>',
)}`;
