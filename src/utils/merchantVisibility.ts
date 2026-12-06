export interface RedactedOffer {
  rate: string
  volume: string
  settlement: string
  reserve: string
  setupFee?: string
  monthlyFee?: string
  isAvailable: boolean
  accepted?: boolean
}

/**
 * Returns a redacted offer object when a merchant has `hideOfferAndLedger` enabled.
 */
export function buildRedactedOffer(accepted?: boolean): RedactedOffer {
  return {
    rate: '',
    volume: '',
    settlement: '',
    reserve: '',
    setupFee: '',
    monthlyFee: '',
    isAvailable: false,
    accepted: Boolean(accepted),
  }
}

/**
 * Strips offer, fee, and balance numbers from merchant payloads returned to the merchant client.
 * Admin / Super Admin endpoints must NOT call this helper.
 */
export function sanitizeMerchantForClient<T extends Record<string, any>>(
  payload: T,
  hideOfferAndLedger?: boolean
): T & { hideOfferAndLedger: boolean } {
  const hidden = Boolean(hideOfferAndLedger)
  if (!hidden) {
    return { ...payload, hideOfferAndLedger: false }
  }

  const sanitized: Record<string, any> = {
    ...payload,
    hideOfferAndLedger: true,
    offer: buildRedactedOffer(payload.offer?.accepted),
  }

  if ('setupFeeAmount' in sanitized) {
    sanitized.setupFeeAmount = undefined
  }
  if (sanitized.arxopayWholesale?.monthlyMaintenance) {
    sanitized.arxopayWholesale = {
      ...sanitized.arxopayWholesale,
      monthlyMaintenance: {
        ...sanitized.arxopayWholesale.monthlyMaintenance,
        amount: undefined,
      },
    }
  }

  return sanitized as T & { hideOfferAndLedger: boolean }
}

/**
 * Strips fee, net settlement, reserve, and hold-schedule fields from a transaction row
 * for merchants with `hideOfferAndLedger` enabled, leaving only status and payment context.
 */
export function sanitizeTransactionForClient<T extends Record<string, any>>(txn: T): Record<string, any> {
  const {
    resellerFeeAmount: _resellerFee,
    platformFeeAmount: _platformFee,
    merchantNetAmount: _net,
    rollingReserveAmount: _reserveAmt,
    settlementStatus: _settleStatus,
    settlementEligibleAt: _settleAt,
    holdMaturesAt: _holdAt,
    rollingReserveStatus: _resStatus,
    rollingReserveReleaseAt: _resReleaseAt,
    reserveReleaseDate: _resReleaseDate,
    ...safeFields
  } = txn

  return safeFields
}
