import type { IMerchant, IMerchantGatewayConfigs, IMerchantGatewayRule } from '../models/Merchant.js'
import type { IResellerConfig } from '../models/ResellerConfig.js'
import { VALID_BRIDGE_PROFILES, type BridgeProfile } from '../models/SystemConfig.js'

export type GatewayConfigKey = 'marketplace' | 'leads' | 'leads_auto' | 'onepay' | 'paygate' | 'card2crypto' | 'ultimate' | 'zenvora' | 'rotator' | 'rotator_auto' | 'payeasy'

export interface PublicGatewayOption {
  id: BridgeProfile
  label: string
  description: string
}

export interface ResolvedSettlementTerms {
  platformFeeRate: number
  resellerFeeRate: number
  fixedFeeCents: number
  holdDays: number
  reserveRate: number
  reserveDays: number
  merchantTier: 1 | 2
}

const DEFAULT_GATEWAY_PRESENTATION: Record<BridgeProfile, { label: string; description: string }> = {
  marketplace: {
    label: 'Credit / Debit Card',
    description: 'Instant Visa, Mastercard, Apple Pay & Google Pay',
  },
  leads: {
    label: 'Credit / Debit Card',
    description: 'Instant Visa, Mastercard, Apple Pay & Google Pay',
  },
  leads_auto: {
    label: 'Credit / Debit Card',
    description: 'Instant Visa, Mastercard, Apple Pay & Google Pay',
  },
  '1pay': {
    label: 'Card & Crypto Express',
    description: 'Pay by Card or Crypto (BTC, USDC, USDT)',
  },
  paygate: {
    label: 'Direct Card & Wallet Checkout',
    description: 'Instant Visa, Mastercard, Apple Pay & Google Pay',
  },
  card2crypto: {
    label: 'Global Card Checkout',
    description: 'Worldwide Card, Apple Pay, Google Pay & Local Rails',
  },
  ultimate: {
    label: 'All-in-One Card & Crypto Express',
    description: 'Cards, Apple Pay, PayPal, Local Wallets & Instant Crypto',
  },
  zenvora: {
    label: 'Credit / Debit Card',
    description: 'Instant Visa, Mastercard, Apple Pay & Google Pay',
  },
  rotator: {
    label: 'Credit / Debit Card',
    description: 'Instant Visa, Mastercard, Apple Pay & Google Pay',
  },
  rotator_auto: {
    label: 'Credit / Debit Card',
    description: 'Instant Visa, Mastercard, Apple Pay & Google Pay',
  },
  payeasy: {
    label: 'Cash App',
    description: 'Pay via Cash App QR Code or App (US · USD $20–$2,000)',
  },
}

export function bridgeToConfigKey(bridge: BridgeProfile): GatewayConfigKey {
  return bridge === '1pay' ? 'onepay' : bridge
}

export function configKeyToBridge(key: GatewayConfigKey): BridgeProfile {
  return key === 'onepay' ? '1pay' : key
}

export function getMerchantGatewayRule(
  merchant: Pick<IMerchant, 'gatewayConfigs'> | null | undefined,
  bridge: BridgeProfile
): IMerchantGatewayRule | undefined {
  const key = bridgeToConfigKey(bridge)
  return merchant?.gatewayConfigs?.[key]
}

/**
 * Checks if merchant has at least one explicit gateway rule enabled in gatewayConfigs.
 */
function hasExplicitGatewayConfig(configs?: IMerchantGatewayConfigs): boolean {
  if (!configs) return false
  return VALID_BRIDGE_PROFILES.some((bridge) => Boolean(configs[bridgeToConfigKey(bridge)]?.enabled))
}

/**
 * Returns the ordered list of enabled bridges for a merchant, with the primary bridge first.
 * Falls back cleanly to merchant.assignedBridge (or resellerDefaultBridge / 'marketplace')
 * for legacy merchants that have no gatewayConfigs configured yet.
 */
export function getEnabledBridgesForMerchant(
  merchant: Pick<IMerchant, 'assignedBridge' | 'gatewayConfigs'> | null | undefined,
  resellerDefaultBridge?: BridgeProfile
): PublicGatewayOption[] {
  const fallbackPrimary: BridgeProfile =
    merchant?.assignedBridge && VALID_BRIDGE_PROFILES.includes(merchant.assignedBridge)
      ? merchant.assignedBridge
      : resellerDefaultBridge && VALID_BRIDGE_PROFILES.includes(resellerDefaultBridge)
        ? resellerDefaultBridge
        : 'marketplace'

  const enabledIds: BridgeProfile[] = []

  if (hasExplicitGatewayConfig(merchant?.gatewayConfigs)) {
    for (const bridge of VALID_BRIDGE_PROFILES) {
      const rule = getMerchantGatewayRule(merchant, bridge)
      if (rule?.enabled) {
        enabledIds.push(bridge)
      }
    }
  }

  if (enabledIds.length === 0) {
    enabledIds.push(fallbackPrimary)
  }

  // Put merchant's primary bridge first when it is among enabled bridges
  enabledIds.sort((a, b) => {
    if (a === fallbackPrimary) return -1
    if (b === fallbackPrimary) return 1
    return 0
  })

  return enabledIds.map((id) => {
    const rule = getMerchantGatewayRule(merchant, id)
    const defaults = DEFAULT_GATEWAY_PRESENTATION[id]
    const customLabel = rule?.label?.trim()
    return {
      id,
      label: customLabel || defaults.label,
      description: defaults.description,
    }
  })
}

export function isBridgeAllowedForMerchant(
  merchant: Pick<IMerchant, 'assignedBridge' | 'gatewayConfigs'> | null | undefined,
  requestedBridge: BridgeProfile,
  resellerDefaultBridge?: BridgeProfile
): boolean {
  if (!VALID_BRIDGE_PROFILES.includes(requestedBridge)) return false
  const enabled = getEnabledBridgesForMerchant(merchant, resellerDefaultBridge)
  return enabled.some((opt) => opt.id === requestedBridge)
}

/**
 * Parses legacy offer strings like "9.0% + $0.30", "12.5% + .30c", "12.5% + 30c", or "12% + 0.50" into { ratePct, fixedCents }.
 */
export function parseOfferRateString(rateStr?: string): { ratePct?: number; fixedCents?: number } {
  if (!rateStr || typeof rateStr !== 'string') return {}
  const pctMatch = rateStr.match(/(\d+(?:\.\d+)?)\s*%/)
  const fixedMatch = rateStr.match(/\+\s*(\$)?\s*(\d+(?:\.\d+)?|\.\d+)\s*(cents?|¢|c)?/i)
  const fallbackSingle = !pctMatch ? rateStr.match(/(\d+(?:\.\d+)?)/) : null

  const ratePct = pctMatch
    ? parseFloat(pctMatch[1])
    : fallbackSingle
      ? parseFloat(fallbackSingle[1])
      : undefined

  let fixedCents: number | undefined
  if (fixedMatch) {
    const hasDollar = Boolean(fixedMatch[1])
    const rawNum = fixedMatch[2]
    const hasCentUnit = Boolean(fixedMatch[3])
    const parsedVal = parseFloat(rawNum)
    if (!isNaN(parsedVal) && parsedVal >= 0) {
      // Treat integer values explicitly labeled in cents (e.g. "30c", "30 cents") as cents,
      // while "$0.30", "0.30", ".30c", or "0.30c" are dollar amounts converted to cents.
      fixedCents =
        !hasDollar && hasCentUnit && !rawNum.includes('.')
          ? Math.round(parsedVal)
          : Math.round(parsedVal * 100)
    }
  }

  return {
    ratePct: ratePct !== undefined && !isNaN(ratePct) ? ratePct : undefined,
    fixedCents,
  }
}

/**
 * Resolves exact settlement terms (fee %, flat cents, hold days, reserve % & days)
 * for a specific gateway on a merchant, falling back to legacy offer / tier rules.
 */
export function resolveGatewaySettlementTerms(
  merchant: Pick<IMerchant, 'resellerId' | 'offer' | 'gatewayConfigs'>,
  bridge: BridgeProfile,
  resellerConfig: Pick<IResellerConfig, 'feeSettings' | 'pricing'> | null | undefined,
  resellerId: string
): ResolvedSettlementTerms {
  const isArxoReseller = resellerId === 'ARXO' || String(merchant.resellerId) === 'ARXO'
  const merchantTier: 1 | 2 = merchant.offer?.tier === 2 ? 2 : 1

  const wholesalePricing = resellerConfig?.pricing
  let platformFeeRate =
    typeof wholesalePricing?.wholesalePct === 'number' && !isNaN(wholesalePricing.wholesalePct)
      ? wholesalePricing.wholesalePct
      : (resellerConfig?.feeSettings?.basePlatformFee ?? 9.0)
  let holdDays =
    typeof wholesalePricing?.holdDays === 'number' && !isNaN(wholesalePricing.holdDays)
      ? Math.max(0, Math.round(wholesalePricing.holdDays))
      : 14
  let reserveRate =
    typeof wholesalePricing?.reserveRate === 'number' && !isNaN(wholesalePricing.reserveRate)
      ? wholesalePricing.reserveRate
      : 10.0
  let reserveDays =
    typeof wholesalePricing?.reserveDays === 'number' && !isNaN(wholesalePricing.reserveDays)
      ? Math.max(0, Math.round(wholesalePricing.reserveDays))
      : 60

  if (isArxoReseller) {
    if (merchantTier === 2) {
      platformFeeRate = 15.0
      holdDays = 45
      reserveRate = 20.0
      reserveDays = 90
    } else {
      platformFeeRate = 9.0
      holdDays = 14
      reserveRate = 10.0
      reserveDays = 60
    }
  }

  let merchantConfiguredRate = resellerConfig?.feeSettings?.merchantFeeRate || 12.0
  let fixedFeeCents =
    typeof wholesalePricing?.wholesaleFixedCents === 'number' && !isNaN(wholesalePricing.wholesaleFixedCents)
      ? Math.max(0, Math.round(wholesalePricing.wholesaleFixedCents))
      : 0

  const parsedOffer = parseOfferRateString(merchant.offer?.rate)
  if (parsedOffer.ratePct !== undefined && parsedOffer.ratePct >= platformFeeRate) {
    merchantConfiguredRate = parsedOffer.ratePct
  }
  if (parsedOffer.fixedCents !== undefined) {
    fixedFeeCents = Math.max(fixedFeeCents, parsedOffer.fixedCents)
  }

  let resellerFeeRate = Math.max(platformFeeRate, merchantConfiguredRate)

  // Apply explicit per-gateway underwriting overrides when configured by Super Admin
  const rule = getMerchantGatewayRule(merchant, bridge)
  if (rule) {
    if (typeof rule.feeRate === 'number' && !isNaN(rule.feeRate) && rule.feeRate >= 0) {
      resellerFeeRate = Math.min(100, rule.feeRate)
      // Allow Bridge #3 or custom merchant terms below base platform fee without silent clamping upward
      platformFeeRate = Math.min(platformFeeRate, resellerFeeRate)
    }
    if (typeof rule.fixedFeeCents === 'number' && !isNaN(rule.fixedFeeCents) && rule.fixedFeeCents >= 0) {
      fixedFeeCents = Math.round(rule.fixedFeeCents)
    }
    if (typeof rule.holdDays === 'number' && !isNaN(rule.holdDays) && rule.holdDays >= 0) {
      holdDays = Math.round(rule.holdDays)
    }
    if (typeof rule.reserveRate === 'number' && !isNaN(rule.reserveRate) && rule.reserveRate >= 0) {
      reserveRate = Math.min(100, rule.reserveRate)
    }
    if (typeof rule.reserveDays === 'number' && !isNaN(rule.reserveDays) && rule.reserveDays >= 0) {
      reserveDays = Math.round(rule.reserveDays)
    }
  }

  return {
    platformFeeRate,
    resellerFeeRate,
    fixedFeeCents,
    holdDays,
    reserveRate,
    reserveDays,
    merchantTier,
  }
}

/**
 * Sanitizes incoming gatewayConfigs payload from Super Admin API.
 */
export function sanitizeGatewayConfigs(raw: unknown): IMerchantGatewayConfigs | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const src = raw as Record<string, unknown>
  const keys: GatewayConfigKey[] = VALID_BRIDGE_PROFILES.map(bridgeToConfigKey)
  const out: IMerchantGatewayConfigs = {}

  for (const key of keys) {
    const entry = src[key]
    if (!entry || typeof entry !== 'object') continue
    const obj = entry as Record<string, unknown>
    const rule: IMerchantGatewayRule = {
      enabled: Boolean(obj.enabled),
    }

    if (typeof obj.label === 'string' && obj.label.trim()) {
      rule.label = obj.label.trim().slice(0, 60)
    }
    if (obj.feeRate !== undefined && obj.feeRate !== '' && obj.feeRate !== null) {
      const n = Number(obj.feeRate)
      if (!isNaN(n)) rule.feeRate = Math.min(100, Math.max(0, n))
    }
    if (obj.fixedFeeCents !== undefined && obj.fixedFeeCents !== '' && obj.fixedFeeCents !== null) {
      const n = Number(obj.fixedFeeCents)
      if (!isNaN(n)) rule.fixedFeeCents = Math.min(10000, Math.max(0, Math.round(n)))
    }
    if (obj.holdDays !== undefined && obj.holdDays !== '' && obj.holdDays !== null) {
      const n = Number(obj.holdDays)
      if (!isNaN(n)) rule.holdDays = Math.min(365, Math.max(0, Math.round(n)))
    }
    if (obj.reserveRate !== undefined && obj.reserveRate !== '' && obj.reserveRate !== null) {
      const n = Number(obj.reserveRate)
      if (!isNaN(n)) rule.reserveRate = Math.min(100, Math.max(0, n))
    }
    if (obj.reserveDays !== undefined && obj.reserveDays !== '' && obj.reserveDays !== null) {
      const n = Number(obj.reserveDays)
      if (!isNaN(n)) rule.reserveDays = Math.min(365, Math.max(0, Math.round(n)))
    }

    out[key] = rule
  }

  return out
}

/**
 * Syncs a merchant's single active per-gateway rule (including Ultimate #6) when underwriting updates their Offer,
 * while preserving custom multi-gateway fee splits if 2+ gateways are configured independently.
 */
export function syncPrimaryGatewayRuleFromOffer(
  merchant: { assignedBridge?: BridgeProfile; gatewayConfigs?: IMerchantGatewayConfigs },
  offer: { rate?: string; settlement?: string; reserve?: string }
): void {
  if (!merchant.gatewayConfigs || typeof merchant.gatewayConfigs !== 'object') return

  const keys: GatewayConfigKey[] = VALID_BRIDGE_PROFILES.map(bridgeToConfigKey)
  const enabledKeys = keys.filter((k) => Boolean(merchant.gatewayConfigs?.[k]?.enabled))
  if (enabledKeys.length !== 1) return

  const targetRule = merchant.gatewayConfigs[enabledKeys[0]]
  if (!targetRule) return

  const parsedRate = parseOfferRateString(offer.rate)
  if (parsedRate.ratePct !== undefined) {
    targetRule.feeRate = Math.min(100, Math.max(0, parsedRate.ratePct))
  }
  if (parsedRate.fixedCents !== undefined) {
    targetRule.fixedFeeCents = Math.min(10000, Math.max(0, parsedRate.fixedCents))
  }

  if (typeof offer.settlement === 'string' && offer.settlement.trim()) {
    const dayMatch = offer.settlement.match(/(\d+)\s*day/i)
    if (dayMatch) {
      const days = parseInt(dayMatch[1], 10)
      if (!isNaN(days)) targetRule.holdDays = Math.min(365, Math.max(0, days))
    } else if (/instant|same\s*day/i.test(offer.settlement)) {
      targetRule.holdDays = 0
    } else if (/daily|next\s*day/i.test(offer.settlement)) {
      targetRule.holdDays = 1
    }
  }

  if (typeof offer.reserve === 'string' && offer.reserve.trim()) {
    const pctMatch = offer.reserve.match(/(\d+(?:\.\d+)?)\s*%/)
    if (pctMatch) {
      const pct = parseFloat(pctMatch[1])
      if (!isNaN(pct)) {
        targetRule.reserveRate = Math.min(100, Math.max(0, pct))
        if (pct === 0) targetRule.reserveDays = 0
      }
    }
    const rDayMatch = offer.reserve.match(/(\d+)\s*day/i)
    if (rDayMatch) {
      const rDays = parseInt(rDayMatch[1], 10)
      if (!isNaN(rDays)) targetRule.reserveDays = Math.min(365, Math.max(0, rDays))
    }
  }
}

export function formatOfferTermsFromGatewayRule(rule: IMerchantGatewayRule): {
  rate?: string
  settlement?: string
  reserve?: string
} {
  const out: { rate?: string; settlement?: string; reserve?: string } = {}

  if (typeof rule.feeRate === 'number' && !isNaN(rule.feeRate)) {
    const pctStr = Number.isInteger(rule.feeRate) ? `${rule.feeRate}.0%` : `${rule.feeRate}%`
    const fixedCents = typeof rule.fixedFeeCents === 'number' && !isNaN(rule.fixedFeeCents) ? rule.fixedFeeCents : 0
    out.rate = fixedCents > 0 ? `${pctStr} + $${(fixedCents / 100).toFixed(2)}` : `${pctStr} + $0.00`
  }

  if (typeof rule.holdDays === 'number' && !isNaN(rule.holdDays)) {
    const hd = Math.max(0, Math.round(rule.holdDays))
    if (hd === 0) out.settlement = 'Instant (Same Day)'
    else if (hd === 1) out.settlement = 'Daily (Next Day)'
    else if (hd === 7) out.settlement = 'Weekly (7 Days Hold)'
    else if (hd === 14) out.settlement = 'Weekly (14 Days Hold)'
    else out.settlement = `Custom (${hd} Days Hold)`
  }

  if (typeof rule.reserveRate === 'number' && !isNaN(rule.reserveRate)) {
    const rr = Math.max(0, rule.reserveRate)
    const rd = typeof rule.reserveDays === 'number' && !isNaN(rule.reserveDays) ? Math.max(0, Math.round(rule.reserveDays)) : 60
    out.reserve = rr === 0 ? '0% (No Reserve)' : `${rr}% (${rd} Days)`
  }

  return out
}

/**
 * Syncs the merchant's primary enabled gateway rule back into merchant.offer
 * (rate, settlement schedule, rolling reserve) so admins do not have to re-type values twice.
 */
export function syncOfferFromPrimaryGatewayRule(merchant: {
  assignedBridge?: BridgeProfile
  gatewayConfigs?: IMerchantGatewayConfigs
  offer?: {
    rate?: string
    volume?: string
    settlement?: string
    reserve?: string
    setupFee?: string
    monthlyFee?: string
    isAvailable?: boolean
    accepted?: boolean
    acceptedAt?: Date
    tier?: 1 | 2
  }
}): void {
  if (!merchant.gatewayConfigs) return
  const enabledBridges = getEnabledBridgesForMerchant(merchant)
  const primaryBridge = enabledBridges[0]?.id || merchant.assignedBridge || 'marketplace'
  const rule = getMerchantGatewayRule(merchant, primaryBridge)
  if (!rule) return

  const formatted = formatOfferTermsFromGatewayRule(rule)
  if (!merchant.offer) {
    merchant.offer = {
      rate: formatted.rate || '9.0% + $0.30',
      volume: 'Up to $250,000',
      settlement: formatted.settlement || 'Weekly (14 Days Hold)',
      reserve: formatted.reserve || '10% (60 Days)',
      setupFee: '$1,499',
      monthlyFee: '$499 / month',
      isAvailable: false,
      accepted: false,
    }
    return
  }

  if (formatted.rate) merchant.offer.rate = formatted.rate
  if (formatted.settlement) merchant.offer.settlement = formatted.settlement
  if (formatted.reserve) merchant.offer.reserve = formatted.reserve
}
