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

export interface CryptoPaymentLike {
  currency?: string | null
  txHash?: string | null
  submittedAt?: Date | string | null
  status?: string | null
  amount?: number | null
}

/**
 * Returns true only when a merchant actually submitted crypto payment proof,
 * filtering out legacy empty Mongoose subdocument defaults ({ status: 'pending', network: '', notes: '' }).
 */
export function hasSubmittedCryptoPayment(cp?: CryptoPaymentLike | null): boolean {
  if (!cp || typeof cp !== 'object') return false
  return Boolean(
    (typeof cp.txHash === 'string' && cp.txHash.trim().length > 0) ||
      (typeof cp.currency === 'string' && cp.currency.trim().length > 0) ||
      cp.submittedAt
  )
}
