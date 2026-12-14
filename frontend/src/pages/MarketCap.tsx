const MARKET_CAP_URL = 'https://companiesmarketcap.com/inr/'

export function MarketCap() {
  return (
    <section className="section--tight" aria-labelledby="market-cap-title">
      <div className="section__head">
        <div>
          <p className="eyebrow">Live market data · INR</p>
          <h1 className="section__title" id="market-cap-title">
            Companies by market cap
          </h1>
          <p className="section__lede">
            The CompaniesMarketCap ranking is loaded directly from its INR page. Figures and ranking are maintained by
            the source; stock prices may be delayed by minutes to hours.
          </p>
        </div>
        <a className="btn btn--primary" href={MARKET_CAP_URL} target="_blank" rel="noopener noreferrer">
          Open source page
        </a>
      </div>

      <div className="market-cap-frame">
        <iframe
          src={MARKET_CAP_URL}
          title="CompaniesMarketCap: largest companies by market capitalization in INR"
          loading="lazy"
          referrerPolicy="strict-origin-when-cross-origin"
          sandbox="allow-scripts allow-same-origin"
        />
      </div>

      <p className="market-cap-note">
        Source: <a href={MARKET_CAP_URL} target="_blank" rel="noopener noreferrer">CompaniesMarketCap INR</a>. Data is
        displayed from the source and is not stored by this dashboard.
      </p>
    </section>
  )
}
