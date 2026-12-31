/**
 * Draw the front of a train, which marks National Rail companies: Southern and
 * Great Northern are easy to mistake for the Northern line. It isn't the
 * National Rail logo, which needs a licence.
 */
export function TrainIcon({ label }: { readonly label?: string }) {
  return (
    <svg
      className="train-icon"
      viewBox="0 0 16 16"
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
    >
      <rect x="3" y="1.5" width="10" height="10.5" rx="2.5" />
      <path d="M3 7h10M5.5 9.5h.01M10.5 9.5h.01M5 12l-1.5 2.5M11 12l1.5 2.5" />
    </svg>
  );
}
