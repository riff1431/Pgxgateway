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

export interface SetupFeeAccountingInput {
  accountMode?: string | null
  applicationStatus?: string | null
  setupFeePaid?: boolean | null
  setupFeeAmount?: number | null
  setupPaidAt?: Date | string | null
  setupStatus?: string | null
  setupStripeSessionId?: string | null
  offer?: { setupFee?: string | null; tier?: number | null } | null
  cryptoPayment?: { status?: string | null } | null
}

export interface SetupFeeAccounting {
  isPaid: boolean
  countedAmountUSD: number
  /** true when the flag was explicitly set by an admin / payment event (vs. legacy inference) */
  explicit: boolean
}

/**
 * Single source of truth for whether a merchant's setup fee counts as collected revenue.
 * Going Live does NOT imply paid. An explicit `setupFeePaid` boolean always wins.
 * Legacy records (flag undefined) are inferred so existing data keeps working until toggled.
 */
export function resolveMerchantSetupFeeAccounting(m: SetupFeeAccountingInput): SetupFeeAccounting {
  const storedAmount = typeof m.setupFeeAmount === 'number' && !isNaN(m.setupFeeAmount) ? m.setupFeeAmount : 0

  if (typeof m.setupFeePaid === 'boolean') {
    if (!m.setupFeePaid) return { isPaid: false, countedAmountUSD: 0, explicit: true }
    return { isPaid: true, countedAmountUSD: Math.max(0, storedAmount), explicit: true }
  }

  // Legacy inference (flag never set)
  const verifiedCrypto = String(m.cryptoPayment?.status || '').toLowerCase() === 'verified'
  const inferredPaid =
    m.applicationStatus === 'approved' &&
    (m.accountMode === 'live' ||
      Boolean(m.setupStripeSessionId) ||
      storedAmount > 0 ||
      verifiedCrypto ||
      !isSetupPaymentPendingStatus(m.setupStatus))

  if (!inferredPaid) return { isPaid: false, countedAmountUSD: 0, explicit: false }

  if (storedAmount > 0) return { isPaid: true, countedAmountUSD: storedAmount, explicit: false }

  const offerFee = parseSetupFeeUSD(m.offer?.setupFee)
  if (offerFee !== undefined) return { isPaid: true, countedAmountUSD: offerFee, explicit: false }

  return { isPaid: true, countedAmountUSD: m.offer?.tier === 2 ? 2500 : 1499, explicit: false }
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
