/**
 * Formatting helpers.
 *
 * Percent values in the dataset are already expressed in percent units
 * (3.61 means 3.61%), so they must never be multiplied by 100 again.
 * USD values always go through Intl.NumberFormat.
 */

const usd = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
})

const integer = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })

const decimal = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })

export function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

export function formatUsd(value: number | null | undefined): string {
  if (!isNumber(value)) return 'pending'
  return usd.format(value)
}

/** Whole-dollar headline figure, e.g. `$70,136`. */
export function formatUsdCompact(value: number | null | undefined): string {
  if (!isNumber(value)) return 'pending'
  return usd.format(value).replace(/\.00$/, '')
}

export function formatNumber(value: number | null | undefined): string {
  if (!isNumber(value)) return 'pending'
  return integer.format(value)
}

/** Percent already in percent units: 3.61 -> "3.61%". */
export function formatPercent(value: number | null | undefined): string {
  if (!isNumber(value)) return 'pending'
  return `${decimal.format(value)}%`
}

/**
 * A metric value with its declared unit. `null` is genuinely pending data,
 * while zero is a measured result and must read as "0".
 */
export function formatMetricValue(value: number | null | undefined, unit?: string | null): string {
  if (!isNumber(value)) return 'pending'
  if (unit && /usd|dollar/i.test(unit)) return formatUsd(value)
  if (unit && /percent|%/i.test(unit)) return formatPercent(value)
  if (Number.isInteger(value)) return formatNumber(value)
  return decimal.format(value)
}

export function formatRatio(part: number, whole: number): string {
  if (!isNumber(part) || !isNumber(whole) || whole === 0) return '0%'
  return formatPercent((part / whole) * 100)
}
