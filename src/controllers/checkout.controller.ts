import { Request, Response, NextFunction } from 'express'
import crypto from 'crypto'
import mongoose from 'mongoose'
import { config } from '../config/env.js'
import { Merchant, type IMerchant } from '../models/Merchant.js'
import { ResellerConfig } from '../models/ResellerConfig.js'
import { Transaction } from '../models/Transaction.js'
import { Lead } from '../models/Lead.js'
import { SystemConfig, VALID_BRIDGE_PROFILES, type BridgeProfile } from '../models/SystemConfig.js'
import { createOnePayPayment } from '../services/onepay.service.js'
import {
  buildWalletBridgeRedirectUrl,
  checkWalletBridgeLiveHealth,
  createWalletBridgePayment,
  getWalletBridgeDbConfig,
  isAmountEligibleForMinLimit,
  isWalletBridgeProviderId,
  WALLET_BRIDGE_PROVIDERS,
} from '../services/walletBridge.service.js'
import {
  generateUltimateSessionId,
  getUltimateCheckoutSnapshot,
  getUltimateDbConfig,
  resolveUltimateUpstreamRail,
} from '../services/ultimateCheckout.service.js'
import {
  buildRotatorInitiateUrl,
  getOrderedRotatorTargetsForCheckout,
} from '../services/stripeRotator.service.js'
import {
  notifyStripeBridgeFailure,
  notifyStripeBridgeHealthy,
} from '../services/bridgeAlert.service.js'
import { getEnabledBridgesForMerchant, isBridgeAllowedForMerchant } from '../utils/gatewayRules.js'
import { classifyFailedTransaction } from '../utils/transactionStatus.js'

export interface BridgeCheckoutParams {
  amount: number
  currency?: string
  orderId?: string
  customerEmail?: string
  customerName?: string
  customerPhone?: string
  marketingConsent?: boolean
  consentTextVersion?: string
  leadSource?: string
  productName?: string
  successUrl: string
  cancelUrl: string
  requestedMode?: string
  requestedBridge?: BridgeProfile
  extraMetadata?: Record<string, unknown>
}

export type BridgeCheckoutResult =
  | {
      ok: true
      data: {
        success: true
        paymentRef: string
        sessionId: string
        checkoutUrl: string
        mode: 'test' | 'live'
      }
    }
  | {
      ok: false
      status: number
      body: {
        success: false
        code?: string
        message: string
      }
    }

/**
 * Validates merchant trial/live guardrails, routes checkout through the
 * assigned e-commerce bridge, and records a pending Transaction.
 */
export async function executeBridgeCheckoutForMerchant(
  merchant: IMerchant,
  params: BridgeCheckoutParams
): Promise<BridgeCheckoutResult> {
  const numericAmount = Number(params.amount)
  if (isNaN(numericAmount) || numericAmount < 0.5) {
    return {
      ok: false,
      status: 400,
      body: { success: false, message: 'Amount must be a valid number of at least $0.50.' },
    }
  }

  // Check 24-Hour Trial & Account Status Guardrails
  if (merchant.accountMode !== 'live') {
    if (merchant.accountMode === 'suspended') {
      return {
        ok: false,
        status: 403,
        body: {
          success: false,
          code: 'ACCOUNT_SUSPENDED',
          message: 'This merchant account is suspended. Please contact underwriting support.',
        },
      }
    }

    if (merchant.accountMode === 'trial') {
      if (!merchant.trial?.isActive || merchant.trial?.status !== 'active' || !merchant.trial?.expiresAt) {
        return {
          ok: false,
          status: 403,
          body: {
            success: false,
            code: 'TRIAL_NOT_ACTIVATED',
            message:
              '24-Hour Integration Trial has not been activated yet by underwriting. Please await approval before initiating transactions.',
          },
        }
      }

      const isExpired = new Date() > new Date(merchant.trial.expiresAt)
      if (isExpired) {
        merchant.trial.status = 'expired'
        merchant.trial.isActive = false
        await merchant.save()
        return {
          ok: false,
          status: 403,
          body: {
            success: false,
            code: 'TRIAL_EXPIRED',
            message:
              'Your 24-hour PGX integration trial has expired. Integration access and checkout sessions are disabled.',
          },
        }
      }

      const maxAllowed = merchant.trial?.maxTestAmount || 100
      if (numericAmount > maxAllowed) {
        return {
          ok: false,
          status: 400,
          body: {
            success: false,
            code: 'TRIAL_LIMIT_EXCEEDED',
            message: `Trial sandbox mode is limited to orders up to $${maxAllowed}.00. Settle your setup fee to activate unlimited volume.`,
          },
        }
      }
    } else {
      return {
        ok: false,
        status: 403,
        body: {
          success: false,
          code: 'ACCOUNT_NOT_LIVE',
          message: 'Merchant account is not active for live or trial processing.',
        },
      }
    }
  }

  const resellerId = merchant.resellerId || 'admin_root'
  const currency = (params.currency || 'USD').toUpperCase()

  let resellerDefaultBridge: BridgeProfile | undefined
  if (!merchant.assignedBridge) {
    const resellerConfig = await ResellerConfig.findOne({ resellerId })
    if (resellerConfig?.defaultBridge && VALID_BRIDGE_PROFILES.includes(resellerConfig.defaultBridge)) {
      resellerDefaultBridge = resellerConfig.defaultBridge
    }
  }

  let assignedBridgeKey: BridgeProfile
  if (params.requestedBridge) {
    if (!isBridgeAllowedForMerchant(merchant, params.requestedBridge, resellerDefaultBridge)) {
      return {
        ok: false,
        status: 400,
        body: {
          success: false,
          message: 'Selected payment option is not enabled for this merchant.',
        },
      }
    }
    assignedBridgeKey = params.requestedBridge
  } else {
    const enabledBridges = getEnabledBridgesForMerchant(merchant, resellerDefaultBridge)
    assignedBridgeKey = enabledBridges[0]?.id || 'marketplace'
  }

  const effectiveMode: 'test' | 'live' =
    params.requestedMode === 'test' || params.requestedMode === 'sandbox'
      ? 'test'
      : merchant.accountMode === 'trial'
        ? 'test'
        : 'live'

  const rawOrderId = String(params.orderId || '').trim()
  const digitsOnly = rawOrderId.replace(/\D/g, '')
  let cleanOrderNum = ''
  if (digitsOnly.length >= 4) {
    cleanOrderNum = digitsOnly.slice(-4)
  } else if (digitsOnly.length > 0) {
    cleanOrderNum = digitsOnly.padStart(4, '0')
  } else {
    cleanOrderNum = Date.now().toString().slice(-4)
  }
  const cleanProductName = `Order #${cleanOrderNum}`
  const paymentRef = `pgx_${cleanOrderNum || Date.now().toString(36)}`

  let checkoutUrl = ''
  let rawSessionId = ''
  let extraTxnMeta: Record<string, unknown> = {}

  if (assignedBridgeKey === 'ultimate') {
    try {
      const { config: ultCfg, frontendBaseUrl } = await getUltimateDbConfig()
      if (!ultCfg.enabled) {
        return {
          ok: false,
          status: 503,
          body: {
            success: false,
            message: 'PGX Ultimate Gateway is currently disabled in Platform Settings.',
          },
        }
      }

      let derivedFrontendOrigin = frontendBaseUrl
      try {
        derivedFrontendOrigin = new URL(params.successUrl).origin
      } catch {
        // Keep SystemConfig frontendBaseUrl fallback
      }

      const ultSessionId = generateUltimateSessionId()
      checkoutUrl = `${derivedFrontendOrigin.replace(/\/+$/, '')}/checkout/ultimate/${encodeURIComponent(ultSessionId)}`
      rawSessionId = ultSessionId
      extraTxnMeta = {
        processor: 'ultimate',
        ultimateMode: effectiveMode,
        successUrl: params.successUrl,
        cancelUrl: params.cancelUrl,
      }
    } catch (ultErr: any) {
      return {
        ok: false,
        status: 502,
        body: {
          success: false,
          message: `PGX Ultimate Gateway error: ${ultErr.message}`,
        },
      }
    }
  } else if (isWalletBridgeProviderId(assignedBridgeKey)) {
    const providerMeta = WALLET_BRIDGE_PROVIDERS[assignedBridgeKey]
    if (effectiveMode === 'test') {
      return {
        ok: false,
        status: 400,
        body: {
          success: false,
          code: 'LIVE_MODE_REQUIRED',
          message: `${providerMeta.displayName} is a live-only Card-to-Crypto gateway with no sandbox mode. Switch merchant to Live mode to process payments.`,
        },
      }
    }

    try {
      console.log(
        `[Checkout] Routing payment through ${providerMeta.displayName} (${assignedBridgeKey}) for merchant ${merchant.refId}`
      )
      let derivedFrontendOrigin: string | undefined
      try {
        derivedFrontendOrigin = new URL(params.successUrl).origin
      } catch {
        // Use Platform Settings fallback
      }
      const wbResult = await createWalletBridgePayment({
        provider: assignedBridgeKey,
        amount: numericAmount,
        currency,
        merchantRefId: merchant.refId,
        orderId: `ORD-${cleanOrderNum}`,
        customerEmail: params.customerEmail,
        frontendOrigin: derivedFrontendOrigin,
      })
      checkoutUrl = wbResult.checkoutUrl
      rawSessionId = wbResult.sessionId
      extraTxnMeta = {
        processor: assignedBridgeKey,
        walletBridgeProvider: assignedBridgeKey,
        addressInEnc: wbResult.addressInEnc,
        polygonAddressIn: wbResult.polygonAddressIn,
        ipnToken: wbResult.ipnToken,
        callbackSecret: wbResult.callbackSecret,
        routingMode: wbResult.routingMode,
        providerUsed: wbResult.providerUsed,
      }
    } catch (wbErr: any) {
      console.error(`[Checkout] Failed to initiate ${providerMeta.displayName} payment: ${wbErr.message}`)
      return {
        ok: false,
        status: 502,
        body: {
          success: false,
          message: `${providerMeta.displayName} processor error: ${wbErr.message}`,
        },
      }
    }
  } else if (assignedBridgeKey === '1pay') {
    try {
      console.log(
        `[Checkout] Routing payment through 1pay.cx Card-to-Crypto (${effectiveMode}) for merchant ${merchant.refId}`
      )
      const onePayResult = await createOnePayPayment({
        amount: numericAmount,
        currency,
        email: params.customerEmail,
        productName: cleanProductName,
        reference: paymentRef,
        redirectUrl: params.successUrl,
        cancelUrl: params.cancelUrl,
        mode: effectiveMode,
        idempotencyKey: `${merchant.refId || merchant._id}_${rawOrderId || paymentRef}_${effectiveMode}`,
      })
      checkoutUrl = onePayResult.checkoutUrl
      rawSessionId = onePayResult.id
      extraTxnMeta = { processor: '1pay', onePayPaymentId: onePayResult.id, onePayMode: effectiveMode }
    } catch (onePayErr: any) {
      console.error(`[Checkout] Failed to initiate 1pay.cx payment: ${onePayErr.message}`)
      return {
        ok: false,
        status: 502,
        body: {
          success: false,
          message: `Card-to-Crypto processor error: ${onePayErr.message}`,
        },
      }
    }
  } else if (assignedBridgeKey === 'rotator') {
    const { enabled: rotatorEnabled, targets } = await getOrderedRotatorTargetsForCheckout()
    if (!rotatorEnabled) {
      return {
        ok: false,
        status: 503,
        body: {
          success: false,
          message: 'PGX Stripe Rotator (Bridge #8) is currently disabled in Platform Settings.',
        },
      }
    }
    if (targets.length === 0) {
      return {
        ok: false,
        status: 503,
        body: {
          success: false,
          message: 'No active Stripe bridges are configured in the Bridge #8 rotation pool.',
        },
      }
    }

    const attemptedIds: string[] = []
    const failureDetails: string[] = []
    const failedTargets: Array<{
      id: string
      label: string
      domain: string
      errorMessage: string
      httpStatus?: number
    }> = []
    let routedTarget: (typeof targets)[number] | null = null

    for (const target of targets) {
      attemptedIds.push(target.id)
      const bridgeEndpoint = buildRotatorInitiateUrl(target)
      const candidateKey =
        effectiveMode === 'test'
          ? target.dbStripeKeys?.testSecretKey
          : target.dbStripeKeys?.liveSecretKey
      const dbStripeSecretKey =
        typeof candidateKey === 'string' && candidateKey.trim() ? candidateKey.trim() : undefined

      try {
        console.log(
          `[Checkout:Rotator#8] Attempt ${attemptedIds.length}/${targets.length} via ${target.shortLabel} [${target.domain}]: ${bridgeEndpoint} for merchant ${merchant.refId}`
        )

        const bridgeRes = await fetch(bridgeEndpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-gateway-bridge-secret': target.secret,
          },
          body: JSON.stringify({
            merchantRefId: merchant.refId,
            resellerId,
            orderId: `ORD-${cleanOrderNum}`,
            amount: numericAmount,
            currency,
            customerEmail: params.customerEmail,
            productName: cleanProductName,
            successUrl: params.successUrl,
            cancelUrl: params.cancelUrl,
            mode: effectiveMode,
            ...(dbStripeSecretKey ? { stripeSecretKey: dbStripeSecretKey } : {}),
          }),
          signal: AbortSignal.timeout(15000),
        })

        if (!bridgeRes.ok) {
          const errText = await bridgeRes.text()
          console.warn(
            `[Checkout:Rotator#8] Bridge ${target.id} failed (${bridgeRes.status}): ${errText}`
          )
          const detail = `HTTP ${bridgeRes.status}: ${errText || bridgeRes.statusText}`
          failureDetails.push(`${target.shortLabel}: ${detail}`)
          failedTargets.push({
            id: target.id,
            label: target.shortLabel,
            domain: target.domain,
            errorMessage: detail,
            httpStatus: bridgeRes.status,
          })
          continue
        }

        const bridgeData = (await bridgeRes.json()) as any
        const candidateUrl = bridgeData.checkoutUrl || bridgeData.data?.checkoutUrl
        const candidateSessionId = bridgeData.sessionId || bridgeData.data?.sessionId
        if (!candidateUrl || !candidateSessionId) {
          const detail = 'Missing checkoutUrl/sessionId in bridge response'
          failureDetails.push(`${target.shortLabel}: ${detail}`)
          failedTargets.push({
            id: target.id,
            label: target.shortLabel,
            domain: target.domain,
            errorMessage: detail,
          })
          continue
        }

        checkoutUrl = candidateUrl
        rawSessionId = candidateSessionId
        routedTarget = target
        void notifyStripeBridgeHealthy(target.id, target.shortLabel, target.domain)
        break
      } catch (bridgeErr: any) {
        console.warn(
          `[Checkout:Rotator#8] Failed to reach ${target.id} [${target.domain}]: ${bridgeErr.message}`
        )
        const detail = bridgeErr.message || 'Connection failed'
        failureDetails.push(`${target.shortLabel}: ${detail}`)
        failedTargets.push({
          id: target.id,
          label: target.shortLabel,
          domain: target.domain,
          errorMessage: detail,
        })
      }
    }

    if (failedTargets.length > 0) {
      const allFailed = !routedTarget || !checkoutUrl
      for (const ft of failedTargets) {
        void notifyStripeBridgeFailure({
          bridgeId: ft.id,
          bridgeLabel: ft.label,
          domain: ft.domain,
          errorMessage: ft.errorMessage,
          httpStatus: ft.httpStatus,
          source: 'rotator_checkout',
          merchantRefId: merchant.refId,
          failoverSucceededTo: routedTarget ? `${routedTarget.shortLabel} (${routedTarget.domain})` : undefined,
          allBridgesFailed: allFailed,
        })
      }
    }

    if (!routedTarget || !checkoutUrl) {
      return {
        ok: false,
        status: 502,
        body: {
          success: false,
          message: `All active Stripe bridges in Bridge #8 rotation pool failed (${failureDetails.join(' | ')})`,
        },
      }
    }

    extraTxnMeta = {
      processor: 'rotator',
      routedBridge: routedTarget.id,
      routedBridgeLabel: routedTarget.shortLabel,
      routedBridgeDomain: routedTarget.domain,
      settledProcessor: routedTarget.id,
      settledProcessorLabel: routedTarget.shortLabel,
      rotatorAttempts: attemptedIds,
      rotatorFailoverUsed: attemptedIds.length > 1,
    }
  } else {
    const ecomBridges = config.bridges as Partial<
      Record<BridgeProfile, { id: BridgeProfile; name: string; domain: string; url: string; secret: string; enabled: boolean }>
    >
    const activeBridge = ecomBridges?.[assignedBridgeKey] || {
      id: assignedBridgeKey,
      name:
        assignedBridgeKey === 'zenvora'
          ? 'Zenvora Digital'
          : assignedBridgeKey === 'leads'
            ? 'PGX Leads'
            : 'PGX MarketPlace',
      domain:
        assignedBridgeKey === 'zenvora'
          ? 'zenvoradigital.shop'
          : assignedBridgeKey === 'leads'
            ? 'pgxleads.shop'
            : 'pgxmarketplace.shop',
      url: config.ecomBridge.url,
      secret: config.ecomBridge.secret,
      enabled: config.ecomBridge.enabled,
    }

    if (!activeBridge.enabled || !activeBridge.url) {
      return {
        ok: false,
        status: 503,
        body: {
          success: false,
          message: 'E-Commerce payment gateway bridge is currently offline or disabled. Please contact administration.',
        },
      }
    }

    try {
      let dbStripeSecretKey: string | undefined
      if (assignedBridgeKey === 'marketplace' || assignedBridgeKey === 'leads' || assignedBridgeKey === 'zenvora') {
        const sysCfg = await SystemConfig.findOne().select('ecomBridges').lean()
        const bridgeStripe = sysCfg?.ecomBridges?.[assignedBridgeKey]
        const candidateKey =
          effectiveMode === 'test' ? bridgeStripe?.testSecretKey : bridgeStripe?.liveSecretKey
        if (typeof candidateKey === 'string' && candidateKey.trim()) {
          dbStripeSecretKey = candidateKey.trim()
        }
      }

      const bridgeEndpoint = `${activeBridge.url.replace(/\/+$/, '')}/api/gateway-bridge/initiate`
      console.log(
        `[Checkout] Routing payment through ${activeBridge.name} [${activeBridge.domain}]: ${bridgeEndpoint} for merchant ${merchant.refId}`
      )

      const bridgeRes = await fetch(bridgeEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-gateway-bridge-secret': activeBridge.secret,
        },
        body: JSON.stringify({
          merchantRefId: merchant.refId,
          resellerId,
          orderId: `ORD-${cleanOrderNum}`,
          amount: numericAmount,
          currency,
          customerEmail: params.customerEmail,
          productName: cleanProductName,
          successUrl: params.successUrl,
          cancelUrl: params.cancelUrl,
          mode: effectiveMode,
          ...(dbStripeSecretKey ? { stripeSecretKey: dbStripeSecretKey } : {}),
        }),
      })

      if (!bridgeRes.ok) {
        const errText = await bridgeRes.text()
        console.warn(`[Checkout] E-Commerce Bridge error: ${bridgeRes.status} ${errText}`)
        void notifyStripeBridgeFailure({
          bridgeId: String(activeBridge.id),
          bridgeLabel: activeBridge.name,
          domain: activeBridge.domain,
          errorMessage: `HTTP ${bridgeRes.status}: ${errText || bridgeRes.statusText}`,
          httpStatus: bridgeRes.status,
          source: 'checkout',
          merchantRefId: merchant.refId,
        })
        return {
          ok: false,
          status: bridgeRes.status,
          body: {
            success: false,
            message: `E-Commerce payment bridge error: ${errText || bridgeRes.statusText}`,
          },
        }
      }

      const bridgeData = (await bridgeRes.json()) as any
      checkoutUrl = bridgeData.checkoutUrl || bridgeData.data?.checkoutUrl
      rawSessionId = bridgeData.sessionId || bridgeData.data?.sessionId
      void notifyStripeBridgeHealthy(String(activeBridge.id), activeBridge.name, activeBridge.domain)
    } catch (bridgeErr: any) {
      console.error(`[Checkout] Failed to reach E-Commerce Bridge: ${bridgeErr.message}`)
      void notifyStripeBridgeFailure({
        bridgeId: String(activeBridge.id),
        bridgeLabel: activeBridge.name,
        domain: activeBridge.domain,
        errorMessage: bridgeErr.message || 'Connection failed',
        source: 'checkout',
        merchantRefId: merchant.refId,
      })
      return {
        ok: false,
        status: 502,
        body: {
          success: false,
          message: `Failed to connect to E-Commerce payment bridge: ${bridgeErr.message}`,
        },
      }
    }
  }

  try {
    const pendingTxnId = `TXN_PEND_${Date.now().toString().slice(-4)}_${crypto.randomBytes(3).toString('hex').toUpperCase()}`
    const normalizedEmail = params.customerEmail ? String(params.customerEmail).trim().toLowerCase() : ''
    const cleanName = params.customerName ? String(params.customerName).trim() : ''
    const cleanPhone = params.customerPhone ? String(params.customerPhone).trim() : ''
    const consented = params.marketingConsent === true

    await Transaction.create({
      transactionId: pendingTxnId,
      resellerId,
      merchantId: merchant._id,
      merchantRefId: merchant.refId,
      bridgeProfile: assignedBridgeKey,
      stripeSessionId: rawSessionId,
      paymentRef,
      orderId: `ORD-${cleanOrderNum}`,
      currency,
      grossAmount: numericAmount,
      grossCents: Math.round(numericAmount * 100),
      platformFeeRate: 9.0,
      platformFeeAmount: 0,
      platformFeeCents: 0,
      resellerFeeRate: 12.0,
      resellerFeeAmount: 0,
      resellerFeeCents: 0,
      resellerProfitAmount: 0,
      resellerProfitCents: 0,
      merchantNetAmount: 0,
      merchantNetCents: 0,
      status: 'pending',
      customerEmail: normalizedEmail || undefined,
      customerName: cleanName || undefined,
      customerPhone: cleanPhone || undefined,
      productName: params.productName,
      metadata: {
        rawOrderId,
        cleanOrderNum,
        paymentRef,
        checkoutUrl,
        marketingConsent: consented,
        consentTextVersion: params.consentTextVersion || 'v1_checkout_optin',
        ...extraTxnMeta,
        ...(params.extraMetadata || {}),
      },
    })

    if (normalizedEmail) {
      const updateOps: Record<string, unknown> = {
        $set: {
          merchantRefId: merchant.refId,
          resellerId: resellerId || 'admin_root',
          source: params.leadSource || 'checkout',
          consentTextVersion: params.consentTextVersion || 'v1_checkout_optin',
          lastTransactionAt: new Date(),
          ...(cleanName ? { name: cleanName } : {}),
          ...(cleanPhone ? { phone: cleanPhone } : {}),
          ...(consented ? { consentMarketing: true, consentedAt: new Date() } : {}),
        },
        $setOnInsert: {
          ...(!consented ? { consentMarketing: false } : {}),
          ...(!cleanName ? { name: '' } : {}),
          ...(!cleanPhone ? { phone: '' } : {}),
        },
        $addToSet: {
          transactionIds: pendingTxnId,
        },
      }
      await Lead.findOneAndUpdate(
        { merchantId: merchant._id, email: normalizedEmail },
        updateOps,
        { upsert: true, new: true }
      )
    }
  } catch (pendingErr: any) {
    console.warn(`[Checkout] Non-blocking pending transaction/lead save notice: ${pendingErr.message}`)
  }

  return {
    ok: true,
    data: {
      success: true,
      paymentRef,
      sessionId: paymentRef,
      checkoutUrl,
      mode: effectiveMode,
    },
  }
}

export async function getMerchantPublicProfile(req: Request, res: Response, next: NextFunction) {
  try {
    const cleanRef = String(req.params.refId || '').trim()

    if (!cleanRef) {
      return res.status(400).json({ success: false, message: 'Merchant Reference ID is required.' })
    }

    const isObjectId = mongoose.Types.ObjectId.isValid(cleanRef) && cleanRef.length === 24
    const merchant = await Merchant.findOne(
      isObjectId
        ? { $or: [{ refId: cleanRef.toUpperCase() }, { _id: cleanRef }] }
        : { refId: cleanRef.toUpperCase() }
    ).select(
      'refId legalName fullName industry website applicationStatus avatarUrl assignedBridge gatewayConfigs resellerId'
    )

    if (!merchant) {
      return res.status(404).json({ success: false, message: 'Merchant not found for this Reference ID.' })
    }

    let resellerDefaultBridge: BridgeProfile | undefined
    if (!merchant.assignedBridge && merchant.resellerId) {
      const resellerCfg = await ResellerConfig.findOne({ resellerId: merchant.resellerId }).select('defaultBridge')
      if (resellerCfg?.defaultBridge && VALID_BRIDGE_PROFILES.includes(resellerCfg.defaultBridge)) {
        resellerDefaultBridge = resellerCfg.defaultBridge
      }
    }
    const availableGateways = getEnabledBridgesForMerchant(merchant, resellerDefaultBridge)

    return res.status(200).json({
      success: true,
      merchant: {
        refId: merchant.refId,
        businessName: merchant.legalName || merchant.fullName,
        industry: merchant.industry,
        website: merchant.website,
        isVerified: merchant.applicationStatus === 'approved',
        avatarUrl: merchant.avatarUrl,
        availableGateways,
        defaultGateway: availableGateways[0]?.id || 'marketplace',
      },
    })
  } catch (error) {
    next(error)
  }
}

export async function initiateCheckout(req: Request, res: Response, next: NextFunction) {
  try {
    const {
      refId,
      amount,
      currency = 'USD',
      orderId,
      customerEmail,
      customerName,
      customerPhone,
      marketingConsent,
      consentTextVersion,
      productName,
      successUrl,
      cancelUrl,
      webhookUrl,
      mode: requestedMode,
      bridge: requestedBridge,
    } = req.body

    if (!refId || !amount) {
      return res.status(400).json({
        success: false,
        message: 'refId and amount are required to initiate checkout.',
      })
    }

    const numericAmount = parseFloat(amount)
    if (isNaN(numericAmount) || numericAmount < 0.5) {
      return res.status(400).json({
        success: false,
        message: 'Amount must be a valid number of at least $0.50.',
      })
    }

    // 1. Find Sub-Merchant (support both refId and _id in case merchant passes account ID)
    const cleanRef = String(refId || '').trim()
    const isObjectId = mongoose.Types.ObjectId.isValid(cleanRef) && cleanRef.length === 24
    const merchant = await Merchant.findOne(
      isObjectId
        ? { $or: [{ refId: cleanRef.toUpperCase() }, { _id: cleanRef }] }
        : { refId: cleanRef.toUpperCase() }
    )
    if (!merchant) {
      return res.status(404).json({
        success: false,
        message: `No active merchant found for reference ID ${refId}.`,
      })
    }

    // Save merchant webhook URL if passed from WooCommerce integration
    if (webhookUrl && typeof webhookUrl === 'string' && webhookUrl.startsWith('http')) {
      const trimmedUrl = webhookUrl.trim()
      const updatePayload: any = { webhookUrl: trimmedUrl }
      if (!merchant.webhookSecret) {
        updatePayload.webhookSecret = crypto.randomBytes(24).toString('hex')
      }
      await Merchant.findByIdAndUpdate(merchant._id, { $set: updatePayload })
      merchant.webhookUrl = trimmedUrl
      if (updatePayload.webhookSecret) {
        merchant.webhookSecret = updatePayload.webhookSecret
      }
    }

    const clientOrigin = req.headers.origin || 'http://localhost:5173'
    const resolvedSuccessUrl =
      successUrl || `${clientOrigin}/checkout?ref=${merchant.refId}&status=success&session_id={CHECKOUT_SESSION_ID}`
    const resolvedCancelUrl =
      cancelUrl || `${clientOrigin}/checkout?ref=${merchant.refId}&status=cancelled`

    const result = await executeBridgeCheckoutForMerchant(merchant, {
      amount: numericAmount,
      currency,
      orderId,
      customerEmail,
      customerName,
      customerPhone,
      marketingConsent: marketingConsent === true,
      consentTextVersion: typeof consentTextVersion === 'string' ? consentTextVersion : undefined,
      productName,
      successUrl: resolvedSuccessUrl,
      cancelUrl: resolvedCancelUrl,
      requestedMode,
      requestedBridge:
        typeof requestedBridge === 'string' && VALID_BRIDGE_PROFILES.includes(requestedBridge as BridgeProfile)
          ? (requestedBridge as BridgeProfile)
          : undefined,
    })

    if (!result.ok) {
      return res.status(result.status).json(result.body)
    }

    return res.status(200).json(result.data)
  } catch (error) {
    next(error)
  }
}

export async function getCheckoutSessionStatus(req: Request, res: Response, next: NextFunction) {
  try {
    const rawId = String(req.params.sessionId || '').trim()

    if (!rawId) {
      return res.status(400).json({ success: false, message: 'Session ID or Reference is required.' })
    }

    const digitsOnly = rawId.replace(/\D/g, '')
    const cleanNum = digitsOnly.length >= 4 ? digitsOnly.slice(-4) : digitsOnly

    const queryConditions: any[] = [
      { paymentRef: rawId },
      { stripeSessionId: rawId },
      { transactionId: rawId },
      { orderId: rawId },
      { 'metadata.paymentRef': rawId },
      { 'metadata.rawOrderId': rawId },
    ]

    if (cleanNum) {
      queryConditions.push(
        { paymentRef: `pgx_${cleanNum}` },
        { orderId: `ORD-${cleanNum}` },
        { orderId: cleanNum },
        { transactionId: new RegExp(`_${cleanNum}_`, 'i') }
      )
    }

    const txn = await Transaction.findOne({ $or: queryConditions })

    if (!txn) {
      return res.status(200).json({
        success: true,
        status: 'pending',
        message: 'Payment is processing or awaiting confirmation.',
      })
    }

    const isCompleted = txn.status === 'succeeded' || (txn.status as string) === 'completed'
    const statusString = isCompleted ? 'completed' : txn.status
    const resolvedRef = txn.paymentRef || (txn.orderId ? `pgx_${String(txn.orderId).replace(/\D/g, '').slice(-4)}` : `pgx_${cleanNum || '0000'}`)
    const failureInfo = classifyFailedTransaction(txn)

    return res.status(200).json({
      success: true,
      status: statusString,
      ...(failureInfo || {}),
      paymentRef: resolvedRef,
      sessionId: resolvedRef,
      transactionId: txn.transactionId,
      orderId: txn.orderId,
      grossAmount: txn.grossAmount,
      currency: txn.currency,
      merchantRefId: txn.merchantRefId,
      merchantId: String(txn.merchantId),
      transaction: {
        transactionId: txn.transactionId,
        paymentRef: resolvedRef,
        orderId: txn.orderId,
        grossAmount: txn.grossAmount,
        currency: txn.currency,
        status: statusString,
        ...(failureInfo || {}),
        merchantRefId: txn.merchantRefId,
        merchantId: String(txn.merchantId),
        createdAt: txn.createdAt,
      },
    })
  } catch (error) {
    next(error)
  }
}

const RAIL_FRIENDLY_LABELS: Record<string, { label: string; subtitle: string }> = {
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
  topper: { label: 'Topper Checkout', subtitle: 'Visa, Mastercard & Digital Wallets' },
  transfi: { label: 'TransFi Checkout', subtitle: 'Global Card & Local Methods' },
  unlimit: { label: 'Unlimit Card', subtitle: 'Direct Card Checkout' },
}

export async function getWalletBridgeSession(req: Request, res: Response, next: NextFunction) {
  try {
    const sessionId = String(req.params.sessionId || '').trim()
    if (!sessionId) {
      return res.status(400).json({ success: false, message: 'Session ID is required.' })
    }

    const txn = await Transaction.findOne({
      stripeSessionId: sessionId,
      bridgeProfile: { $in: ['paygate', 'card2crypto'] },
    }).sort({ createdAt: -1 })

    if (!txn) {
      return res.status(404).json({ success: false, message: 'Checkout session not found or expired.' })
    }

    const provider = txn.bridgeProfile as 'paygate' | 'card2crypto'
    const hasExistingAddress = Boolean(String(txn.metadata?.addressInEnc || '').trim())
    const [{ config }, merchant, health] = await Promise.all([
      getWalletBridgeDbConfig(provider),
      Merchant.findById(txn.merchantId).select('legalName fullName'),
      checkWalletBridgeLiveHealth(provider, {
        requireWalletAllocation: !hasExistingAddress,
      }).catch(() => null),
    ])

    const activeMap = new Map(
      (health?.activeProviders || []).map((p) => [p.id.toLowerCase(), p])
    )
    const configuredIds = config.allowedProviders.length > 0 ? config.allowedProviders : ['stripe']
    const orderCurrency = txn.currency || 'USD'

    const railsRaw =
      health?.healthy && activeMap.size > 0
        ? await Promise.all(
            configuredIds.map(async (id) => {
              const up = activeMap.get(id.toLowerCase())
              if (!up) return null
              const minOk = await isAmountEligibleForMinLimit(
                txn.grossAmount,
                orderCurrency,
                up.minimum_amount,
                up.minimum_currency
              )
              if (!minOk) return null
              const friendly = RAIL_FRIENDLY_LABELS[id]
              return {
                id,
                label: friendly?.label || up.provider_name || id.toUpperCase(),
                subtitle: friendly?.subtitle || 'Secure Card & Digital Wallet Processing',
                minAmount: up.minimum_amount,
                minCurrency: up.minimum_currency,
              }
            })
          )
        : []

    const rails = railsRaw.filter((r): r is NonNullable<typeof r> => r !== null)

    const isCompleted = txn.status === 'succeeded' || (txn.status as string) === 'completed'

    return res.status(200).json({
      success: true,
      session: {
        sessionId,
        status: isCompleted ? 'paid' : txn.status,
        amount: txn.grossAmount,
        currency: txn.currency || 'USD',
        productName: txn.productName || 'Digital Order',
        paymentRef: txn.paymentRef || sessionId,
        merchantName: merchant?.legalName || merchant?.fullName || 'PGX Merchant',
        rails,
      },
    })
  } catch (error) {
    next(error)
  }
}

export async function resolveWalletBridgeSessionRail(req: Request, res: Response, next: NextFunction) {
  try {
    const sessionId = String(req.params.sessionId || '').trim()
    const railId = String(req.query.provider || '').trim().toLowerCase()
    const emailQuery = String(req.query.email || '').trim()

    if (!sessionId || !railId) {
      return res.status(400).json({ success: false, message: 'Session ID and payment rail are required.' })
    }

    const txn = await Transaction.findOne({
      stripeSessionId: sessionId,
      bridgeProfile: { $in: ['paygate', 'card2crypto'] },
    }).sort({ createdAt: -1 })

    if (!txn) {
      return res.status(404).json({ success: false, message: 'Checkout session not found.' })
    }

    if (txn.status === 'succeeded' || (txn.status as string) === 'completed') {
      return res.status(409).json({ success: false, message: 'This payment has already been completed.' })
    }
    if (txn.status === 'failed') {
      return res.status(400).json({ success: false, message: 'This checkout session is no longer active.' })
    }

    const provider = txn.bridgeProfile as 'paygate' | 'card2crypto'
    const { config } = await getWalletBridgeDbConfig(provider)

    if (config.allowedProviders.length > 0 && !config.allowedProviders.includes(railId)) {
      return res.status(400).json({ success: false, message: 'Selected card rail is not enabled for this checkout.' })
    }

    const addressInEnc = String(txn.metadata?.addressInEnc || '').trim()
    if (!addressInEnc) {
      return res.status(400).json({ success: false, message: 'Checkout session is missing wallet routing metadata.' })
    }

    const resolved = await buildWalletBridgeRedirectUrl({
      provider,
      config,
      addressInEnc,
      amount: txn.grossAmount,
      currency: txn.currency || 'USD',
      customerEmail: emailQuery || txn.customerEmail,
      targetProviderId: railId,
    })

    return res.status(200).json({
      success: true,
      url: resolved.url,
      providerId: resolved.providerUsed,
    })
  } catch (error) {
    next(error)
  }
}

export async function getUltimateCheckoutSession(req: Request, res: Response, next: NextFunction) {
  try {
    const sessionId = String(req.params.sessionId || '').trim()
    if (!sessionId) {
      return res.status(400).json({ success: false, message: 'Session ID is required.' })
    }

    const snapshot = await getUltimateCheckoutSnapshot(sessionId)
    if (!snapshot) {
      return res.status(404).json({ success: false, message: 'Checkout session not found or expired.' })
    }

    return res.status(200).json({
      success: true,
      session: snapshot,
    })
  } catch (error) {
    next(error)
  }
}

export async function resolveUltimateCheckoutRail(req: Request, res: Response, next: NextFunction) {
  try {
    const sessionId = String(req.params.sessionId || '').trim()
    const targetBridgeRaw = String(req.query.bridge || '').trim().toLowerCase()
    const providerId = String(req.query.provider || '').trim().toLowerCase()
    const emailQuery = String(req.query.email || '').trim()

    if (!sessionId || (targetBridgeRaw !== 'paygate' && targetBridgeRaw !== 'card2crypto')) {
      return res.status(400).json({ success: false, message: 'Valid session ID and bridge are required.' })
    }

    try {
      const outcome = await resolveUltimateUpstreamRail({
        sessionId,
        targetBridge: targetBridgeRaw,
        providerId,
        buyerEmail: emailQuery || undefined,
      })

      return res.status(200).json({
        success: true,
        url: outcome.url,
        providerId: outcome.providerId,
      })
    } catch (err: any) {
      if (err?.message === 'ALREADY_PAID') {
        return res.status(409).json({ success: false, message: 'This payment has already been completed.' })
      }
      const rawMsg = String(err?.message || '')
      console.error('[Ultimate Resolve Error]:', rawMsg)
      const isUnsafeUpstreamLeak = /<!doctype|<html|paygate|withoutkyc|card2crypto|1pay/i.test(rawMsg)
      const safeMsg =
        rawMsg && !isUnsafeUpstreamLeak
          ? rawMsg
          : 'This payment option is temporarily unavailable. Please choose another option or pay with Crypto.'
      return res.status(400).json({ success: false, message: safeMsg })
    }
  } catch (error) {
    next(error)
  }
}
