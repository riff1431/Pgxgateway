/**
 * Parses a setup fee value (e.g. "$0", "0", "Free", "Waived", "$1,499") into a non-negative USD number.
 * Returns undefined only when the input is blank or unparseable, preserving 0 as a valid waived fee.
 */
export function parseSetupFeeUSD(raw?: string | number | null): number | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'number') {
    return !isNaN(raw) && raw >= 0 ? raw : undefined
  }
  const trimmed = String(raw).trim()
  if (!trimmed) return undefined
  if (/^(free|waived|none|included|\$?\s*0+(?:\.0+)?)$/i.test(trimmed)) {
    return 0
  }
  const cleaned = trimmed.replace(/[^0-9.]/g, '')
  if (!cleaned) return undefined
  const parsed = parseFloat(cleaned)
  return !isNaN(parsed) && parsed >= 0 ? parsed : undefined
}

export function isSetupPaymentPendingStatus(status?: string | null): boolean {
  const normalized = String(status || 'pending_payment').trim().toLowerCase()
  return normalized === 'pending_payment' || normalized === 'payment_pending'
}
