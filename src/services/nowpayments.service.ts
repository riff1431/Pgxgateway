import crypto from 'node:crypto'
import { SystemConfig } from '../models/SystemConfig.js'
import { Merchant } from '../models/Merchant.js'
import { Transaction } from '../models/Transaction.js'
import { emitToMerchant, WS_EVENTS } from './socket.service.js'

const NOWPAYMENTS_API_BASE = 'https://api.nowpayments.io/v1'

let cachedJwt: { token: string; expiresAt: number } | null = null

export async function getNowPaymentsDbConfig() {
  const sysConfig = await SystemConfig.findOne()
  return { sysConfig, nowPayments: sysConfig?.nowPayments }
}

/**
 * Maps human-readable network labels saved by merchants into NOWPayments currency tickers.
 */
export function mapNetworkToNowPaymentsCurrency(network?: string, fallbackCurrency = 'usdcmatic'): string {
  const clean = (network || '').trim().toLowerCase()
  if (!clean) return fallbackCurrency.toLowerCase()

  // Already a NOWPayments ticker (e.g., usdcmatic, usdttrc20, usdcsol, usdterc20, usdc)
  if (/^usd[ct][a-z0-9]*$/i.test(clean)) {
    return clean
  }
  if (clean.includes('polygon') || clean.includes('matic')) return 'usdcmatic'
  if (clean.includes('trc') || clean.includes('tron')) return 'usdttrc20'
  if (clean.includes('sol')) return 'usdcsol'
  if (clean.includes('bep') || clean.includes('bsc') || clean.includes('bnb')) return 'usdcbsc'
  if (clean.includes('arb')) return 'usdcarb'
  if (clean.includes('base')) return 'usdcbase'
  if (clean.includes('erc') || clean.includes('eth')) return 'usdc'
  return fallbackCurrency.toLowerCase()
}

/**
 * Authenticates against NOWPayments POST /v1/auth using lowercase email + password from MongoDB.
 */
export async function getNowPaymentsJwt(forceRefresh = false): Promise<string> {
  if (!forceRefresh && cachedJwt && Date.now() < cachedJwt.expiresAt) {
    return cachedJwt.token
  }

  const { nowPayments } = await getNowPaymentsDbConfig()
  if (!nowPayments?.email || !nowPayments?.password) {
    throw new Error('NOWPayments account email and password are not configured in MongoDB Platform Settings.')
  }

  const resp = await fetch(`${NOWPAYMENTS_API_BASE}/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: nowPayments.email.trim().toLowerCase(),
      password: nowPayments.password,
    }),
    signal: AbortSignal.timeout(15000),
  })

  if (!resp.ok) {
    const errText = await resp.text()
    throw new Error(`NOWPayments auth failed (${resp.status}): ${errText || resp.statusText}`)
  }

  const data = (await resp.json()) as { token?: string }
  if (!data.token) {
    throw new Error('NOWPayments auth did not return a Bearer token.')
  }

  // NOWPayments JWT lasts ~5 minutes; cache safely for 3 minutes
  cachedJwt = {
    token: data.token,
    expiresAt: Date.now() + 3 * 60 * 1000,
  }
  return data.token
}

/**
 * Fetches live Custody balances from NOWPayments GET /v1/balance.
 */
export async function getNowPaymentsCustodyBalance(): Promise<Record<string, unknown>> {
  const { nowPayments } = await getNowPaymentsDbConfig()
  if (!nowPayments?.apiKey) {
    throw new Error('NOWPayments API key is not configured in database Platform Settings.')
  }

  const jwt = await getNowPaymentsJwt()
  const resp = await fetch(`${NOWPAYMENTS_API_BASE}/balance`, {
    method: 'GET',
    headers: {
      'x-api-key': nowPayments.apiKey.trim(),
      Authorization: `Bearer ${jwt}`,
    },
    signal: AbortSignal.timeout(15000),
  })

  if (!resp.ok) {
    const errText = await resp.text()
    throw new Error(`NOWPayments balance lookup failed (${resp.status}): ${errText || resp.statusText}`)
  }

  return (await resp.json()) as Record<string, unknown>
}

export interface CreateNowPaymentsPayoutResult {
  batchId: string
  withdrawalId: string
  status: string
  currency: string
  amount: number
  address: string
  raw: Record<string, unknown>
}

/**
 * Initiates a Custody crypto payout via NOWPayments POST /v1/payout.
 */
export async function createNowPaymentsPayout(params: {
  address: string
  amount: number
  currency?: string
  network?: string
  uniqueExternalId: string
  ipnCallbackUrl?: string
}): Promise<CreateNowPaymentsPayoutResult> {
  const { nowPayments } = await getNowPaymentsDbConfig()
  if (!nowPayments || !nowPayments.enabled) {
    throw new Error('NOWPayments payout engine is disabled in Platform Settings.')
  }
  if (!nowPayments.apiKey) {
    throw new Error('NOWPayments API key is not configured in Platform Settings.')
  }

  const cleanAddress = params.address.trim()
  if (!cleanAddress) {
    throw new Error('Recipient crypto wallet address is required.')
  }

  const resolvedCurrency = params.currency?.trim().toLowerCase()
    ? params.currency.trim().toLowerCase()
    : mapNetworkToNowPaymentsCurrency(params.network, nowPayments.defaultCurrency || 'usdcmatic')

  const jwt = await getNowPaymentsJwt()
  const callbackUrl =
    params.ipnCallbackUrl?.trim() ||
    nowPayments.ipnCallbackUrl?.trim() ||
    'https://api.pgxgateway.com/api/v1/webhooks/nowpayments'

  const payload = {
    ipn_callback_url: callbackUrl,
    withdrawals: [
      {
        address: cleanAddress,
        currency: resolvedCurrency,
        amount: Math.round(params.amount * 100) / 100,
        ipn_callback_url: callbackUrl,
        unique_external_id: params.uniqueExternalId,
      },
    ],
  }

  const resp = await fetch(`${NOWPAYMENTS_API_BASE}/payout`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': nowPayments.apiKey.trim(),
      Authorization: `Bearer ${jwt}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20000),
  })

  if (!resp.ok) {
    const errText = await resp.text()
    throw new Error(`NOWPayments payout failed (${resp.status}): ${errText || resp.statusText}`)
  }

  const data = (await resp.json()) as {
    id?: string
    withdrawals?: Array<{ id?: string; status?: string; currency?: string; amount?: string | number; address?: string }>
  }

  const first = Array.isArray(data.withdrawals) ? data.withdrawals[0] : undefined
  return {
    batchId: String(data.id || ''),
    withdrawalId: String(first?.id || data.id || ''),
    status: String(first?.status || 'CREATING'),
    currency: String(first?.currency || resolvedCurrency),
    amount: params.amount,
    address: cleanAddress,
    raw: data as unknown as Record<string, unknown>,
  }
}

/**
 * Verifies a pending NOWPayments payout batch using a 6-digit 2FA verification code.
 */
export async function verifyNowPaymentsPayout(
  batchId: string,
  verificationCode: string
): Promise<Record<string, unknown>> {
  const { nowPayments } = await getNowPaymentsDbConfig()
  if (!nowPayments?.apiKey) {
    throw new Error('NOWPayments API key is not configured in Platform Settings.')
  }

  const jwt = await getNowPaymentsJwt()
  const resp = await fetch(`${NOWPAYMENTS_API_BASE}/payout/${encodeURIComponent(batchId.trim())}/verify`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': nowPayments.apiKey.trim(),
      Authorization: `Bearer ${jwt}`,
    },
    body: JSON.stringify({ verification_code: verificationCode.trim() }),
    signal: AbortSignal.timeout(15000),
  })

  if (!resp.ok) {
    const errText = await resp.text()
    throw new Error(`NOWPayments 2FA verification failed (${resp.status}): ${errText || resp.statusText}`)
  }

  const text = await resp.text()
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    return { status: 'OK', raw: text }
  }
}

function sortObjectKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortObjectKeysDeep)
  }
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = sortObjectKeysDeep((value as Record<string, unknown>)[key])
    }
    return sorted
  }
  return value
}

/**
 * Verifies NOWPayments IPN webhook signature (`x-nowpayments-sig`: HMAC-SHA512 over sorted JSON).
 */
export function verifyNowPaymentsIpnSignature(
  body: Record<string, unknown>,
  receivedSig: string | undefined,
  ipnSecret: string | undefined
): boolean {
  if (!receivedSig?.trim() || !ipnSecret?.trim()) return false
  const sortedJson = JSON.stringify(sortObjectKeysDeep(body))
  const expected = crypto.createHmac('sha512', ipnSecret.trim()).update(sortedJson, 'utf8').digest('hex')
  const candidate = receivedSig.trim().toLowerCase()
  if (!/^[0-9a-f]+$/.test(candidate) || expected.length !== candidate.length) {
    return false
  }
  return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(candidate, 'hex'))
}

/**
 * Automated daily payout sweep: finds merchants with matured `available` balances
 * exceeding minAutoPayoutUSD and dispatches Custody crypto payouts via NOWPayments.
 */
export async function runAutomatedNowPaymentsPayoutCycle(): Promise<{
  evaluatedMerchants: number
  dispatched: number
  skipped: number
  errors: Array<{ merchantRefId: string; error: string }>
}> {
  const { nowPayments } = await getNowPaymentsDbConfig()
  if (!nowPayments?.enabled || !nowPayments?.autoPayoutEnabled) {
    return { evaluatedMerchants: 0, dispatched: 0, skipped: 0, errors: [] }
  }

  const minPayout = Math.max(1, Number(nowPayments.minAutoPayoutUSD || 10))
  const merchants = await Merchant.find({
    applicationStatus: 'approved',
    accountMode: 'live',
    'payoutSettings.preferredMethod': 'crypto_usdc',
    'payoutSettings.cryptoUsdc.address': { $exists: true, $ne: '' },
  })

  let dispatched = 0
  let skipped = 0
  const errors: Array<{ merchantRefId: string; error: string }> = []

  for (const merchant of merchants) {
    if (merchant.payoutSettings?.autoPayoutEnabled === false) {
      skipped++
      continue
    }

    const walletAddr = merchant.payoutSettings?.cryptoUsdc?.address?.trim()
    if (!walletAddr || !merchant.refId) {
      skipped++
      continue
    }

    const txns = await Transaction.find({
      merchantRefId: merchant.refId,
      status: 'succeeded',
      settlementStatus: { $in: ['available', 'paid_out'] },
    })

    let grossAvailable = 0
    for (const t of txns) {
      const gross = t.grossAmount || 0
      const fee = t.resellerFeeAmount || t.platformFeeAmount || 0
      const reserve = t.rollingReserveAmount || 0
      const netSettlement = Math.max(0, gross - fee - reserve)
      if (t.settlementStatus === 'available') {
        grossAvailable += netSettlement
      }
      if (t.rollingReserveStatus === 'released' && t.settlementStatus !== 'paid_out') {
        grossAvailable += reserve
      }
    }

    const alreadyCommitted = (merchant.payoutHistory || []).reduce(
      (sum, p) => (p.status === 'failed' ? sum : sum + (p.amount || 0)),
      0
    )

    const payable = Math.floor(Math.max(0, grossAvailable - alreadyCommitted) * 100) / 100
    if (payable < minPayout) {
      skipped++
      continue
    }

    const payoutId = `NP_AUTO_${Date.now().toString().slice(-6)}_${crypto.randomBytes(2).toString('hex').toUpperCase()}`
    try {
      const result = await createNowPaymentsPayout({
        address: walletAddr,
        amount: payable,
        network: merchant.payoutSettings?.cryptoUsdc?.network,
        uniqueExternalId: payoutId,
      })

      if (!merchant.balance) {
        merchant.balance = { grossVolume: 0, netBalance: 0, totalFeesPaid: 0, pendingPayout: 0 }
      }
      merchant.balance.netBalance = Math.max(0, Math.round(((merchant.balance.netBalance || 0) - payable) * 100) / 100)
      merchant.balance.pendingPayout = 0
      if (!merchant.payoutHistory) merchant.payoutHistory = []
      merchant.payoutHistory.push({
        payoutId,
        amount: payable,
        method: 'crypto_usdc',
        destination: walletAddr,
        reference: result.batchId || payoutId,
        status: 'processing',
        provider: 'nowpayments',
        externalBatchId: result.batchId,
        externalWithdrawalId: result.withdrawalId,
        currency: result.currency,
        notes: `Automated crypto payout (${result.currency.toUpperCase()})`,
        adminName: 'Auto-Payout Engine',
        depositedAt: new Date(),
      })
      await merchant.save()

      emitToMerchant(String(merchant._id), WS_EVENTS.NEW_NOTIFICATION, {
        title: 'Automated Crypto Payout Initiated',
        message: `Your matured balance of $${payable.toFixed(2)} (${result.currency.toUpperCase()}) has been dispatched to ${walletAddr}.`,
        type: 'payment',
        priority: 'high',
      })
      dispatched++
    } catch (err: any) {
      console.error(`[NOWPayments Auto-Payout] Failed for ${merchant.refId}: ${err.message}`)
      errors.push({ merchantRefId: merchant.refId, error: err.message })
    }
  }

  return {
    evaluatedMerchants: merchants.length,
    dispatched,
    skipped,
    errors,
  }
}
