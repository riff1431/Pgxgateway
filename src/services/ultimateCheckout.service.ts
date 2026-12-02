import crypto from 'node:crypto'
import { SystemConfig, type IUltimateGatewayConfig } from '../models/SystemConfig.js'
import { Merchant } from '../models/Merchant.js'
import { Transaction, type ITransaction } from '../models/Transaction.js'
import { createOnePayPayment } from './onepay.service.js'
import {
  allocateWalletBridgeAddress,
  buildWalletBridgeRedirectUrl,
  checkWalletBridgeLiveHealth,
  getWalletBridgeDbConfig,
  isAmountEligibleForMinLimit,
  normalizeBaseUrl,
  sanitizeProviderIds,
} from './walletBridge.service.js'

/**
 * Rails covered more cheaply on Gateway #3 (1pay.cx ~2%).
 * When deduplication is enabled, these are excluded from Gateway #4 (PayGate/WithoutKYC) inside Ultimate.
 */
export const GATEWAY3_PREFERRED_RAIL_IDS = new Set([
  'creditcard',
  'cashapp',
  'robinhood',
  'banxa',
  'rampnetwork',
  'skrill',
  'blockchaincom',
  'meld',
  'strike',
  'topper',
])

export const PAYGATE_FRIENDLY_RAIL_LABELS: Record<string, { label: string; subtitle: string }> = {
  stripe: { label: 'Stripe Card / Link', subtitle: 'Visa, Mastercard & Instant Bank · US & EU' },
  creditcard: { label: 'Credit / Debit Card', subtitle: 'Visa, Mastercard, Apple Pay & Google Pay' },
  applepay: { label: 'Apple Pay', subtitle: 'One-tap Express Card Checkout' },
  googlepay: { label: 'Google Pay', subtitle: 'Instant Google Pay Card Checkout' },
  paypal: { label: 'PayPal Checkout', subtitle: 'Pay via PayPal Balance or Card (US)' },
  robinhood: { label: 'Robinhood Connect', subtitle: 'Fast US Card & Account Checkout' },
  revolut: { label: 'Revolut Pay', subtitle: 'EU / EEA Card & Revolut Account' },
  banxa: { label: 'Banxa Card Checkout', subtitle: 'Global Visa & Mastercard Rail' },
  meld: { label: 'Meld Multi-Rail', subtitle: 'Smart Regional Card On-Ramp' },
  rampnetwork: { label: 'Ramp Network', subtitle: 'Instant Global Card & Bank Rail' },
  moonpay: { label: 'MoonPay Card', subtitle: 'Visa, Mastercard & Apple Pay' },
  alchemypay: { label: 'Alchemy Pay', subtitle: 'Visa, Mastercard & Local Rails' },
  coinbase: { label: 'Coinbase Pay', subtitle: 'US / Global Card & Wallet Rail' },
  binance: { label: 'Binance Connect', subtitle: 'Instant Global Card & Wallet Rail' },
  particle: { label: 'Particle Checkout', subtitle: 'Direct Card Checkout' },
  venmo: { label: 'Venmo Checkout', subtitle: 'Pay with Venmo Balance or Card (US)' },
  sardine: { label: 'Sardine Checkout', subtitle: 'Instant US Card & Bank Transfer' },
  interac: { label: 'Interac e-Transfer', subtitle: 'Canadian Direct Bank Transfer (CAD)' },
  topper: { label: 'Topper Checkout', subtitle: 'Visa, Mastercard & Digital Wallets' },
  transfi: { label: 'TransFi Checkout', subtitle: 'Global Card & Local Methods' },
}

export function parseUpstreamFeePercent(feeText?: string): number {
  if (!feeText || typeof feeText !== 'string') return Number.POSITIVE_INFINITY
  const match = feeText.match(/(\d+(?:\.\d+)?)\s*%/)
  if (!match) return Number.POSITIVE_INFINITY
  const n = parseFloat(match[1])
  return isNaN(n) ? Number.POSITIVE_INFINITY : n
}

export async function getUltimateDbConfig(): Promise<{
  config: IUltimateGatewayConfig
  frontendBaseUrl: string
}> {
  const sysConfig = await SystemConfig.findOne()
  const saved = sysConfig?.ultimate
  const enabledSubBridges = sanitizeProviderIds(saved?.enabledSubBridges)

  return {
    config: {
      enabled: saved?.enabled ?? true,
      dedupeWithOnePay: saved?.dedupeWithOnePay ?? true,
      maxPaygateFeePercent:
        typeof saved?.maxPaygateFeePercent === 'number' && !isNaN(saved.maxPaygateFeePercent)
          ? Math.min(10, Math.max(1, saved.maxPaygateFeePercent))
          : 3,
      includeCard2CryptoFallback: saved?.includeCard2CryptoFallback ?? true,
      enabledSubBridges:
        enabledSubBridges.length > 0 ? enabledSubBridges : ['1pay', 'paygate', 'card2crypto'],
    },
    frontendBaseUrl: normalizeBaseUrl(
      sysConfig?.onePay?.customCheckoutFrontendBase,
      'https://pgxgateway.com'
    ),
  }
}

export function generateUltimateSessionId(): string {
  return `ult_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`
}

/**
 * Ensures Gateway #3 (1pay.cx) sub-session exists idempotently on an Ultimate Transaction
 * so the buyer's browser can fetch geo-filtered cards + crypto assets directly.
 */
async function ensureUltimateOnePaySubSession(
  txn: ITransaction,
  effectiveMode: 'test' | 'live',
  successUrl?: string,
  cancelUrl?: string
): Promise<{ paymentId: string; apiBase: string } | null> {
  const sysConfig = await SystemConfig.findOne()
  const onePayCfg = sysConfig?.onePay
  if (!onePayCfg?.enabled) return null

  const keyPresent = effectiveMode === 'live' ? Boolean(onePayCfg.liveApiKey) : Boolean(onePayCfg.testApiKey)
  if (!keyPresent) return null

  const apiBase = normalizeBaseUrl(onePayCfg.customCheckoutApiBase, 'https://pay.pgxgateway.com/api')
  const existingId = String(txn.metadata?.onePayPaymentId || '').trim()
  if (existingId) {
    return { paymentId: existingId, apiBase }
  }

  const created = await createOnePayPayment({
    amount: txn.grossAmount,
    currency: txn.currency || 'USD',
    email: txn.customerEmail,
    productName: txn.productName || (txn.orderId ? `Order #${txn.orderId.replace(/\D/g, '')}` : 'PGX Order'),
    reference: txn.paymentRef || txn.stripeSessionId,
    redirectUrl: successUrl || `${normalizeBaseUrl(onePayCfg.customCheckoutFrontendBase, 'https://pgxgateway.com')}/checkout?status=success`,
    cancelUrl: cancelUrl || `${normalizeBaseUrl(onePayCfg.customCheckoutFrontendBase, 'https://pgxgateway.com')}/checkout?status=cancelled`,
    mode: effectiveMode,
    idempotencyKey: `ult_${txn.stripeSessionId}_1pay_${effectiveMode}`,
  })

  // Atomic conditional write prevents duplicate 1pay allocations under concurrent browser reloads
  const updated = await Transaction.findOneAndUpdate(
    {
      _id: txn._id,
      $or: [
        { 'metadata.onePayPaymentId': { $exists: false } },
        { 'metadata.onePayPaymentId': '' },
      ],
    },
    {
      $set: {
        'metadata.onePayPaymentId': created.id,
        'metadata.onePayMode': effectiveMode,
      },
    },
    { new: true }
  )

  const finalId = String(updated?.metadata?.onePayPaymentId || created.id)
  return { paymentId: finalId, apiBase }
}

/**
 * Computes live, healthy, low-cost Gate 4 (PayGate) rails after verifying upstream availability,
 * order minimum thresholds, >maxFee% filtering, and Gateway #3 deduplication.
 */
async function resolveEligibleUltimatePaygateRails(
  ultimateCfg: IUltimateGatewayConfig,
  context?: { amount?: number; currency?: string; hasExistingAddress?: boolean }
) {
  const { config: paygateCfg } = await getWalletBridgeDbConfig('paygate')
  if (!paygateCfg.enabled || !paygateCfg.isConfigured) {
    return []
  }

  const health = await checkWalletBridgeLiveHealth('paygate', {
    requireWalletAllocation: !context?.hasExistingAddress,
  }).catch(() => null)

  if (!health?.healthy || health.activeProviders.length === 0) {
    return []
  }

  const candidateItems = health.activeProviders.filter((item) => {
    const status = String(item.status || '').toLowerCase()
    if (status !== 'active') return false

    const id = item.id.toLowerCase()
    if (
      paygateCfg.routingMode === 'selected' &&
      paygateCfg.allowedProviders.length > 0 &&
      !paygateCfg.allowedProviders.includes(id)
    ) {
      return false
    }
    if (ultimateCfg.dedupeWithOnePay && GATEWAY3_PREFERRED_RAIL_IDS.has(id)) {
      return false
    }

    const parsedFee = parseUpstreamFeePercent(item.fees)
    return parsedFee <= ultimateCfg.maxPaygateFeePercent
  })

  const filteredItems = await Promise.all(
    candidateItems.map(async (item) => {
      if (typeof context?.amount === 'number' && context.amount > 0) {
        const minOk = await isAmountEligibleForMinLimit(
          context.amount,
          context.currency || 'USD',
          item.minimum_amount,
          item.minimum_currency
        )
        if (!minOk) return null
      }
      return item
    })
  )

  return filteredItems
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .map((item) => {
      const id = item.id.toLowerCase()
      const friendly = PAYGATE_FRIENDLY_RAIL_LABELS[id]
      return {
        id,
        source: 'paygate' as const,
        label: friendly?.label || item.provider_name || id.toUpperCase(),
        subtitle: friendly?.subtitle || 'Direct Card & Wallet Processing',
        minAmount: item.minimum_amount,
        minCurrency: item.minimum_currency,
      }
    })
}

export async function getUltimateCheckoutSnapshot(sessionId: string) {
  const txn = await Transaction.findOne({
    stripeSessionId: sessionId,
    bridgeProfile: 'ultimate',
  }).sort({ createdAt: -1 })

  if (!txn) {
    return null
  }

  const [{ config: ultCfg }, merchant, { config: c2cCfg }] = await Promise.all([
    getUltimateDbConfig(),
    Merchant.findById(txn.merchantId).select('legalName fullName accountMode'),
    getWalletBridgeDbConfig('card2crypto'),
  ])

  const effectiveMode: 'test' | 'live' =
    txn.metadata?.ultimateMode === 'test' || merchant?.accountMode === 'trial' ? 'test' : 'live'

  const activeSet = new Set(ultCfg.enabledSubBridges)
  const isSettled = txn.status === 'succeeded' || (txn.status as string) === 'completed'
  const hasExistingPaygateAddr = Boolean(String(txn.metadata?.paygateAddressInEnc || '').trim())
  const hasExistingC2cAddr = Boolean(String(txn.metadata?.card2cryptoAddressInEnc || '').trim())

  const shouldTryOnePay = !isSettled && activeSet.has('1pay')
  const shouldTryPaygate = !isSettled && effectiveMode === 'live' && activeSet.has('paygate')
  const shouldTryC2c = Boolean(
    !isSettled &&
      effectiveMode === 'live' &&
      activeSet.has('card2crypto') &&
      ultCfg.includeCard2CryptoFallback &&
      c2cCfg.enabled &&
      c2cCfg.isConfigured
  )

  const [onePaySession, paygateRails, c2cHealth] = await Promise.all([
    shouldTryOnePay
      ? ensureUltimateOnePaySubSession(
          txn,
          effectiveMode,
          typeof txn.metadata?.successUrl === 'string' ? txn.metadata.successUrl : undefined,
          typeof txn.metadata?.cancelUrl === 'string' ? txn.metadata.cancelUrl : undefined
        ).catch((err) => {
          console.warn(`[Ultimate] Non-fatal 1pay pre-init notice: ${err.message}`)
          return null
        })
      : Promise.resolve(null),
    shouldTryPaygate
      ? resolveEligibleUltimatePaygateRails(ultCfg, {
          amount: txn.grossAmount,
          currency: txn.currency || 'USD',
          hasExistingAddress: hasExistingPaygateAddr,
        })
      : Promise.resolve([]),
    shouldTryC2c
      ? checkWalletBridgeLiveHealth('card2crypto', {
          requireWalletAllocation: !hasExistingC2cAddr,
        }).catch(() => null)
      : Promise.resolve(null),
  ])

  const card2cryptoFallbackEnabled = Boolean(shouldTryC2c && c2cHealth?.healthy)

  return {
    sessionId,
    status: isSettled ? 'paid' : txn.status,
    amount: txn.grossAmount,
    currency: txn.currency || 'USD',
    productName: txn.productName || 'Digital Order',
    paymentRef: txn.paymentRef || sessionId,
    merchantName: merchant?.legalName || merchant?.fullName || 'PGX Merchant',
    testMode: effectiveMode === 'test',
    onePay: onePaySession,
    paygateRails,
    dedupeOverlapIds: ultCfg.dedupeWithOnePay ? Array.from(GATEWAY3_PREFERRED_RAIL_IDS) : [],
    card2cryptoFallback: card2cryptoFallbackEnabled
      ? {
          id: 'smart',
          label: 'Smart Global Card Option',
          subtitle: 'Automatically matches the best card processor for your country',
        }
      : null,
  }
}

export async function resolveUltimateUpstreamRail(params: {
  sessionId: string
  targetBridge: 'paygate' | 'card2crypto'
  providerId?: string
  buyerEmail?: string
}): Promise<{ url: string; providerId: string }> {
  const txn = await Transaction.findOne({
    stripeSessionId: params.sessionId,
    bridgeProfile: 'ultimate',
  }).sort({ createdAt: -1 })

  if (!txn) {
    throw new Error('Checkout session not found.')
  }
  if (txn.status === 'succeeded' || (txn.status as string) === 'completed') {
    throw new Error('ALREADY_PAID')
  }

  const { config: ultCfg } = await getUltimateDbConfig()
  if (!ultCfg.enabledSubBridges.includes(params.targetBridge)) {
    throw new Error('Selected payment channel is not active in Ultimate Gateway.')
  }

  const bridge = params.targetBridge
  const metaPrefix = bridge === 'paygate' ? 'paygate' : 'card2crypto'
  let addressInEnc = String(txn.metadata?.[`${metaPrefix}AddressInEnc`] || '').trim()

  let targetProvider = (params.providerId || 'smart').trim().toLowerCase()
  if (bridge === 'paygate') {
    const eligible = await resolveEligibleUltimatePaygateRails(ultCfg, {
      amount: txn.grossAmount,
      currency: txn.currency || 'USD',
      hasExistingAddress: Boolean(addressInEnc),
    })
    if (!eligible.some((r) => r.id === targetProvider)) {
      throw new Error(
        'This payment option is temporarily busy due to upstream maintenance. Please choose another Express option or Pay with Crypto.'
      )
    }
  } else {
    targetProvider = 'smart'
  }

  const { config: bridgeCfg } = await getWalletBridgeDbConfig(bridge)

  if (!addressInEnc) {
    const alloc = await allocateWalletBridgeAddress({
      provider: bridge,
      merchantRefId: txn.merchantRefId,
      orderId: txn.orderId,
    })

    const claim = await Transaction.findOneAndUpdate(
      {
        _id: txn._id,
        $or: [
          { [`metadata.${metaPrefix}AddressInEnc`]: { $exists: false } },
          { [`metadata.${metaPrefix}AddressInEnc`]: '' },
        ],
      },
      {
        $set: {
          [`metadata.${metaPrefix}Nonce`]: alloc.sessionId,
          [`metadata.${metaPrefix}AddressInEnc`]: alloc.addressInEnc,
          [`metadata.${metaPrefix}PolygonAddressIn`]: alloc.polygonAddressIn,
          [`metadata.${metaPrefix}IpnToken`]: alloc.ipnToken,
          [`metadata.${metaPrefix}CallbackSecret`]: alloc.callbackSecret,
        },
      },
      { new: true }
    )

    addressInEnc = String(claim?.metadata?.[`${metaPrefix}AddressInEnc`] || alloc.addressInEnc).trim()
  }

  const resolved = await buildWalletBridgeRedirectUrl({
    provider: bridge,
    config: bridgeCfg,
    addressInEnc,
    amount: txn.grossAmount,
    currency: txn.currency || 'USD',
    customerEmail: params.buyerEmail || txn.customerEmail,
    targetProviderId: bridge === 'paygate' ? targetProvider : undefined,
  })

  return {
    url: resolved.url,
    providerId: bridge === 'paygate' ? resolved.providerUsed : 'smart',
  }
}
