export type FailureStatusCategory = 'blocked' | 'incomplete' | 'declined'

export interface FailedTransactionClassification {
  failureCategory: FailureStatusCategory
  failureLabel: 'Blocked' | 'Incomplete' | 'Declined'
  failureReason: string
  declineCode?: string
}

/**
 * Classifies a failed transaction into `declined`, `blocked`, or `incomplete`
 * using stored Stripe / bridge metadata, matching the admin & merchant dashboard logic.
 */
export function classifyFailedTransaction(txn: {
  status?: string
  metadata?: Record<string, unknown>
}): FailedTransactionClassification | null {
  if (txn.status !== 'failed') return null

  const code = typeof txn.metadata?.declineCode === 'string' ? txn.metadata.declineCode.trim() : ''
  const reason = typeof txn.metadata?.failureReason === 'string' ? txn.metadata.failureReason.trim() : ''
  const combined = `${code} ${reason}`.toLowerCase()

  if (/(fraud|radar|block|highest_risk|elevated_risk|risk_level|manual_review|security_violation)/.test(combined)) {
    return {
      failureCategory: 'blocked',
      failureLabel: 'Blocked',
      failureReason: reason || 'Payment blocked by risk filter',
      ...(code ? { declineCode: code } : {}),
    }
  }

  if (
    !/(expired_card|card has expired)/.test(combined) &&
    /(expired|incomplete|abandon|authentication_incomplete|requires_action|not completed|canceled|cancelled)/.test(
      combined
    )
  ) {
    return {
      failureCategory: 'incomplete',
      failureLabel: 'Incomplete',
      failureReason: reason || 'Checkout incomplete / expired without payment',
      ...(code ? { declineCode: code } : {}),
    }
  }

  return {
    failureCategory: 'declined',
    failureLabel: 'Declined',
    failureReason: reason || (code ? code.replace(/_/g, ' ') : 'Payment declined by issuer or processor'),
    ...(code ? { declineCode: code } : {}),
  }
}
