/**
 * Decorative label strip. The duplicated group is aria-hidden so screen
 * readers hear the list once. Under prefers-reduced-motion the CSS stops the
 * loop entirely.
 */
export function Ticker({ items }: { items: readonly string[] }) {
  const group = (hidden: boolean) => (
    <div className="ticker__group" aria-hidden={hidden ? 'true' : undefined}>
      {items.map((item, index) => (
        <span className="ticker__item" key={`${item}-${index}`}>
          <span className="ticker__dot" aria-hidden="true" />
          {item}
        </span>
      ))}
    </div>
  )

  return (
    <div className="ticker" role="presentation" aria-label="Ledgerline principles">
      <div className="ticker__track">
        {group(false)}
        {group(true)}
        {group(true)}
        {group(true)}
      </div>
    </div>
  )
}
