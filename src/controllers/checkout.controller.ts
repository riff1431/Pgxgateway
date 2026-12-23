import { Request, Response, NextFunction } from 'express'
import crypto from 'crypto'
import mongoose from 'mongoose'
import { config } from '../config/env.js'
import { Merchant, type IMerchant } from '../models/Merchant.js'
import { ResellerConfig } from '../models/ResellerConfig.js'
import { Transaction } from '../models/Transaction.js'
import { Lead } from '../models/Lead.js'
import { SystemConfig, VALID_BRIDGE_PROFILES, isStripeRotatorBridge, type BridgeProfile } from '../models/SystemConfig.js'
import { createOnePayPayment } from '../services/onepay.service.js'
import {
  createPayEasyCashAppPayment,
  getPayEasyDbConfig,
  getPayEasyPaymentStatus,
  parsePayEasyUtcDate,
  PayEasyProcessorError,
  validatePayEasyEligibility,
} from '../services/payeasy.service.js'
import { markTransactionFailed, settleGatewayTransaction } from './webhook.controller.js'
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
import { checkStripeCountryEligibility, isStripeBridgeProfile } from '../utils/stripeCountryGuard.js'

export interface BridgeCheckoutParams {
  amount: number
  currency?: string
  orderId?: string
  customerEmail?: string
  customerName?: string
  customerPhone?: string
  country?: string
  address1?: string
  city?: string
  zip?: string
  ipAddress?: string
  customerIp?: string
  isBrowserCheckout?: boolean
  geoHeaders?: Record<string, string | string[] | undefined>
  frontendOrigin?: string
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

  // Real-time enforcement of monthly maintenance 48h grace expiry & suspension (skipped while paused)
  const subStatus = merchant.subscription?.status
  const isWaivedSub = Boolean(merchant.subscription?.waived)
  if (!config.pauseMonthlyMaintenance) {
    const graceEndMs = merchant.subscription?.gracePeriodEnd
      ? new Date(merchant.subscription.gracePeriodEnd).getTime()
      : null
    const graceExpired =
      !isWaivedSub &&
      subStatus === 'past_due' &&
      graceEndMs !== null &&
      !isNaN(graceEndMs) &&
      graceEndMs <= Date.now()

    if (graceExpired && merchant.accountMode === 'live') {
      merchant.accountMode = 'suspended'
      merchant.subscription = {
        ...(merchant.subscription || { autoRenew: true, monthlyFee: 499 }),
        status: 'suspended',
        suspendedAt: new Date(),
        suspendedReason: 'Monthly maintenance fee unpaid after 48-hour grace period',
        autoRenew: merchant.subscription?.autoRenew ?? true,
      }
      await merchant.save().catch(() => {})
    }
  }

  if (merchant.applicationStatus === 'rejected') {
    return {
      ok: false,
      status: 403,
      body: {
        success: false,
        code: 'ACCOUNT_DISABLED',
        message: 'This merchant account has been disabled or declined. Please contact underwriting support.',
      },
    }
  }

  if (
    merchant.accountMode === 'suspended' ||
    (!config.pauseMonthlyMaintenance && !isWaivedSub && subStatus === 'suspended')
  ) {
    const isMaintSuspension =
      subStatus === 'suspended' ||
      Boolean(merchant.subscription?.suspendedReason?.toLowerCase().includes('maintenance'))
    return {
      ok: false,
      status: 403,
      body: {
        success: false,
        code: 'ACCOUNT_SUSPENDED',
        message: isMaintSuspension
          ? 'This merchant account is suspended until the monthly maintenance fee is paid. Please complete payment in your dashboard or contact underwriting support.'
          : 'This merchant account is suspended. Please contact underwriting support.',
      },
    }
  }

  // Check 24-Hour Trial & Account Status Guardrails
  if (merchant.accountMode !== 'live') {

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

  if (isStripeBridgeProfile(assignedBridgeKey)) {
    const countryCfgDoc = await SystemConfig.findOne().select('stripeRotator').lean()
    const countryCheck = checkStripeCountryEligibility({
      explicitCountry: params.country,
      explicitCustomerIp: params.customerIp,
      headers: params.geoHeaders,
      requestIp: params.ipAddress,
      checkRequestGeo: Boolean(params.isBrowserCheckout),
      rotatorCfg: countryCfgDoc?.stripeRotator,
    })
    if (!countryCheck.allowed) {
      console.warn(
        `[Checkout] Blocked Stripe checkout for merchant ${merchant.refId} due to restricted country: ${countryCheck.country}`
      )
      return {
        ok: false,
        status: 403,
        body: {
          success: false,
          code: 'STRIPE_COUNTRY_BLOCKED',
          message: countryCheck.message,
        },
      }
    }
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
  } else if (assignedBridgeKey === 'payeasy') {
    const eligibility = validatePayEasyEligibility({
      amount: numericAmount,
      currency,
      country: params.country,
      email: params.customerEmail,
      requireEmail: false,
    })
    if (!eligibility.ok) {
      return {
        ok: false,
        status: 400,
        body: {
          success: false,
          code: eligibility.code,
          message: eligibility.message,
        },
      }
    }

    const { payeasy } = await getPayEasyDbConfig()
    if (!payeasy || !payeasy.enabled) {
      return {
        ok: false,
        status: 503,
        body: {
          success: false,
          code: 'PAYEASY_DISABLED',
          message: 'PayEasy Cash App (Bridge #9) is currently disabled in Platform Settings.',
        },
      }
    }
    if (!payeasy.siteId?.trim() || !payeasy.apiToken?.trim()) {
      return {
        ok: false,
        status: 503,
        body: {
          success: false,
          code: 'PAYEASY_NOT_CONFIGURED',
          message: 'PayEasy Cash App credentials are not configured in Platform Settings.',
        },
      }
    }

    const sysFrontendCfg = await SystemConfig.findOne().select('onePay.customCheckoutFrontendBase').lean()
    const resellerDoc =
      resellerId && resellerId !== 'admin_root' && resellerId !== 'super_admin_root'
        ? await ResellerConfig.findOne({ resellerId }).select('domains').lean()
        : null
    const whiteLabelDomain = Array.isArray(resellerDoc?.domains) && resellerDoc.domains[0]
      ? `https://${resellerDoc.domains[0].replace(/^https?:\/\//i, '').replace(/\/+$/, '')}`
      : ''
    const fallbackFrontend =
      whiteLabelDomain ||
      (sysFrontendCfg?.onePay?.customCheckoutFrontendBase || 'https://pgxgateway.com').replace(/\/+$/, '')

    let resolvedFrontendOrigin = fallbackFrontend
    if (params.frontendOrigin) {
      try {
        const parsedOrigin = new URL(params.frontendOrigin)
        const host = parsedOrigin.hostname.toLowerCase()
        const isLocal = host === 'localhost' || host === '127.0.0.1'
        const isPgx = host === 'pgxgateway.com' || host.endsWith('.pgxgateway.com')
        const isResellerHost =
          Array.isArray(resellerDoc?.domains) &&
          resellerDoc.domains.some((d) => d.toLowerCase().replace(/^www\./, '') === host.replace(/^www\./, ''))
        if (isLocal || isPgx || isResellerHost) {
          resolvedFrontendOrigin = parsedOrigin.origin
        }
      } catch {
        // Use fallback frontend origin
      }
    }

    const payeasyOrderId = `${paymentRef}_${crypto.randomBytes(3).toString('hex').toUpperCase()}`
    const cleanEmail = String(params.customerEmail || '').trim().toLowerCase()

    if (cleanEmail && cleanEmail.includes('@')) {
      try {
        console.log(
          `[Checkout] Routing Cash App payment through PayEasy (Bridge #9) for merchant ${merchant.refId}`
        )
        const peRes = await createPayEasyCashAppPayment({
          amount: numericAmount,
          currency,
          country: params.country,
          orderId: payeasyOrderId,
          email: cleanEmail,
          customerName: params.customerName,
          phone: params.customerPhone,
          address1: params.address1,
          city: params.city,
          zip: params.zip,
          ipaddress: params.ipAddress,
        })
        rawSessionId = peRes.id
        extraTxnMeta = {
          processor: 'payeasy',
          needsEmail: false,
          payeasyPaymentId: peRes.id,
          payeasyOrderId,
          cashappUrl: peRes.cashappUrl,
          qrUrl: peRes.qrUrl,
          expiresAt: peRes.expiresAt,
          payeasyExpiresAtIso: parsePayEasyUtcDate(peRes.expiresAt),
          payeasyCreatedAt: peRes.createdAtIso,
          successUrl: params.successUrl,
          cancelUrl: params.cancelUrl,
          clientIp: params.ipAddress,
          country: 'US',
          address1: params.address1,
          city: params.city,
          zip: params.zip,
        }
      } catch (peErr: any) {
        const status = peErr instanceof PayEasyProcessorError ? peErr.statusCode : 502
        const code = peErr instanceof PayEasyProcessorError ? peErr.code : 'PAYEASY_ERROR'
        console.warn(`[Checkout] PayEasy initiation failed: ${peErr?.message}`)
        return {
          ok: false,
          status,
          body: {
            success: false,
            code,
            message: peErr?.message || 'Cash App payment method is temporarily unavailable.',
          },
        }
      }
    } else {
      // Deferred email capture on hosted /checkout/cashapp/:sessionId page
      rawSessionId = payeasyOrderId
      extraTxnMeta = {
        processor: 'payeasy',
        needsEmail: true,
        payeasyOrderId,
        successUrl: params.successUrl,
        cancelUrl: params.cancelUrl,
        clientIp: params.ipAddress,
        country: 'US',
        address1: params.address1,
        city: params.city,
        zip: params.zip,
      }
    }

    checkoutUrl = `${resolvedFrontendOrigin.replace(/\/+$/, '')}/checkout/cashapp/${encodeURIComponent(paymentRef)}`
  } else if (isStripeRotatorBridge(assignedBridgeKey)) {
    const isAuto3DSRotator = assignedBridgeKey === 'rotator_auto'
    const threeDSMode: 'any' | 'automatic' = isAuto3DSRotator ? 'automatic' : 'any'
    const rotatorTag = isAuto3DSRotator ? 'Rotator#10-Auto3DS' : 'Rotator#8'
    const rotatorLabel = isAuto3DSRotator
      ? 'PGX Stripe Rotator Auto 3DS (Bridge #10)'
      : 'PGX Stripe Rotator (Bridge #8)'
    const { enabled: rotatorEnabled, targets } = await getOrderedRotatorTargetsForCheckout()
    if (!rotatorEnabled) {
      return {
        ok: false,
        status: 503,
        body: {
          success: false,
          message: `${rotatorLabel} is currently disabled in Platform Settings.`,
        },
      }
    }
    if (targets.length === 0) {
      return {
        ok: false,
        status: 503,
        body: {
          success: false,
          message: `No active Stripe bridges are configured in the ${rotatorLabel} pool.`,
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
          `[Checkout:${rotatorTag}] Attempt ${attemptedIds.length}/${targets.length} via ${target.shortLabel} [${target.domain}] (3DS=${threeDSMode}): ${bridgeEndpoint} for merchant ${merchant.refId}`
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
            ...(isAuto3DSRotator ? { threeDSMode: 'automatic' } : {}),
            ...(dbStripeSecretKey ? { stripeSecretKey: dbStripeSecretKey } : {}),
          }),
          signal: AbortSignal.timeout(15000),
        })

        if (!bridgeRes.ok) {
          const errText = await bridgeRes.text()
          console.warn(
            `[Checkout:${rotatorTag}] Bridge ${target.id} failed (${bridgeRes.status}): ${errText}`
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
          `[Checkout:${rotatorTag}] Failed to reach ${target.id} [${target.domain}]: ${bridgeErr.message}`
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
          message: `All active Stripe bridges in ${rotatorLabel} pool failed (${failureDetails.join(' | ')})`,
        },
      }
    }

    extraTxnMeta = {
      processor: assignedBridgeKey,
      threeDSMode,
      routedBridge: routedTarget.id,
      routedBridgeLabel: routedTarget.shortLabel,
      routedBridgeDomain: routedTarget.domain,
      settledProcessor: routedTarget.id,
      settledProcessorLabel: routedTarget.shortLabel,
      rotatorAttempts: attemptedIds,
      rotatorFailoverUsed: attemptedIds.length > 1,
    }
  } else {
    const isLeadsAuto = assignedBridgeKey === 'leads_auto'
    const upstreamBridgeKey: BridgeProfile = isLeadsAuto ? 'leads' : assignedBridgeKey
    const ecomBridges = config.bridges as Partial<
      Record<BridgeProfile, { id: BridgeProfile; name: string; domain: string; url: string; secret: string; enabled: boolean }>
    >
    const activeBridge = ecomBridges?.[upstreamBridgeKey] || {
      id: upstreamBridgeKey,
      name:
        upstreamBridgeKey === 'zenvora'
          ? 'Zenvora Digital'
          : upstreamBridgeKey === 'leads'
            ? 'PGX Leads'
            : 'PGX MarketPlace',
      domain:
        upstreamBridgeKey === 'zenvora'
          ? 'zenvoradigital.shop'
          : upstreamBridgeKey === 'leads'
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
      if (upstreamBridgeKey === 'marketplace' || upstreamBridgeKey === 'leads' || upstreamBridgeKey === 'zenvora') {
        const sysCfg = await SystemConfig.findOne().select('ecomBridges').lean()
        const bridgeStripe = sysCfg?.ecomBridges?.[upstreamBridgeKey]
        const candidateKey =
          effectiveMode === 'test' ? bridgeStripe?.testSecretKey : bridgeStripe?.liveSecretKey
        if (typeof candidateKey === 'string' && candidateKey.trim()) {
          dbStripeSecretKey = candidateKey.trim()
        }
      }

      const bridgeEndpoint = `${activeBridge.url.replace(/\/+$/, '')}/api/gateway-bridge/initiate`
      console.log(
        `[Checkout] Routing payment through ${activeBridge.name} [${activeBridge.domain}]${isLeadsAuto ? ' (Bridge#11 Auto 3DS)' : ''}: ${bridgeEndpoint} for merchant ${merchant.refId}`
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
          ...(isLeadsAuto ? { threeDSMode: 'automatic' } : {}),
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
      if (isLeadsAuto) {
        extraTxnMeta = {
          processor: 'leads_auto',
          threeDSMode: 'automatic',
          routedBridge: 'leads',
          routedBridgeLabel: 'PGX Leads #2',
          settledProcessor: 'leads',
          settledProcessorLabel: 'PGX Leads #2',
        }
      }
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
      country,
      address1,
      city,
      zip,
      marketingConsent,
      consentTextVersion,
      productName,
      successUrl,
      cancelUrl,
      webhookUrl,
      mode: requestedMode,
      bridge: requestedBridge,
    } = req.body

    const forwardedFor = String(req.headers['x-forwarded-for'] || '').split(',')[0]?.trim()
    const clientIp = forwardedFor || req.ip || req.socket?.remoteAddress || ''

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
    const resolvedOrderId =
      typeof orderId === 'string' && orderId.trim() ? orderId.trim() : `ORD-${Date.now().toString().slice(-5)}`

    // Enforce Name + Email + Phone capture for SGX white-label casino merchants:
    // if an API caller omits any of them, route the payer through the hosted SGX checkout form first.
    if (merchant.resellerId === 'reseller_sgx_payments') {
      const cleanName = typeof customerName === 'string' ? customerName.trim() : ''
      const cleanEmail = typeof customerEmail === 'string' ? customerEmail.trim() : ''
      const phoneDigits = typeof customerPhone === 'string' ? customerPhone.replace(/\D/g, '') : ''

      if (!cleanName || !cleanEmail || !cleanEmail.includes('@') || phoneDigits.length < 7) {
        const resellerDoc = await ResellerConfig.findOne({ resellerId: merchant.resellerId })
          .select('domains')
          .lean()
        const tenantBase = resellerDoc?.domains?.[0]
          ? `https://${resellerDoc.domains[0]}`
          : 'https://sgx-gateway.com'
        const hostedParams = new URLSearchParams({
          ref: String(merchant.refId || ''),
          amount: String(numericAmount),
          currency: String(currency || 'USD'),
          orderId: resolvedOrderId,
        })
        if (cleanName) hostedParams.set('name', cleanName)
        if (cleanEmail) hostedParams.set('email', cleanEmail)
        if (typeof customerPhone === 'string' && customerPhone.trim()) {
          hostedParams.set('phone', customerPhone.trim())
        }
        if (typeof productName === 'string' && productName.trim()) {
          hostedParams.set('productName', productName.trim())
        }
        if (typeof successUrl === 'string' && /^https?:\/\//i.test(successUrl.trim())) {
          hostedParams.set('successUrl', successUrl.trim())
        }
        if (typeof cancelUrl === 'string' && /^https?:\/\//i.test(cancelUrl.trim())) {
          hostedParams.set('cancelUrl', cancelUrl.trim())
        }
        if (typeof requestedBridge === 'string' && requestedBridge.trim()) {
          hostedParams.set('bridge', requestedBridge.trim())
        }

        return res.status(200).json({
          success: true,
          checkoutUrl: `${tenantBase}/checkout?${hostedParams.toString()}`,
          sessionId: resolvedOrderId,
          paymentRef: resolvedOrderId,
          orderId: resolvedOrderId,
          requiresCustomerDetails: true,
          message: 'Customer full name, email, and phone number are required before payment.',
        })
      }
    }

    const sharedQuery = `ref=${encodeURIComponent(String(merchant.refId || ''))}&amount=${encodeURIComponent(String(numericAmount))}&currency=${encodeURIComponent(String(currency || 'USD'))}&orderId=${encodeURIComponent(resolvedOrderId)}`
    const resolvedSuccessUrl =
      successUrl || `${clientOrigin}/checkout?${sharedQuery}&status=success&session_id={CHECKOUT_SESSION_ID}`
    const resolvedCancelUrl =
      cancelUrl || `${clientOrigin}/checkout?${sharedQuery}&status=cancelled`

    const result = await executeBridgeCheckoutForMerchant(merchant, {
      amount: numericAmount,
      currency,
      orderId,
      customerEmail,
      customerName,
      customerPhone,
      country: typeof country === 'string' ? country : undefined,
      address1: typeof address1 === 'string' ? address1 : undefined,
      city: typeof city === 'string' ? city : undefined,
      zip: typeof zip === 'string' ? zip : undefined,
      ipAddress: clientIp || undefined,
      customerIp:
        typeof req.body?.customerIp === 'string' && req.body.customerIp.trim()
          ? req.body.customerIp.trim()
          : undefined,
      isBrowserCheckout: Boolean(
        req.headers.origin || req.headers['sec-fetch-site'] || req.headers['sec-ch-ua']
      ),
      geoHeaders: req.headers as Record<string, string | string[] | undefined>,
      frontendOrigin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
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

    // 1. Prioritize exact match on paymentRef, stripeSessionId, transactionId, or orderId (newest first)
    let txn = await Transaction.findOne({
      $or: [
        { paymentRef: rawId },
        { stripeSessionId: rawId },
        { transactionId: rawId },
        { orderId: rawId },
        { 'metadata.paymentRef': rawId },
        { 'metadata.rawOrderId': rawId },
      ],
    }).sort({ createdAt: -1 })

    // 2. Normalized numeric fallback only if exact match did not hit (never match arbitrary _XXXX_ inside unrelated transactionIds)
    if (!txn && cleanNum) {
      txn = await Transaction.findOne({
        $or: [
          { paymentRef: `pgx_${cleanNum}` },
          { orderId: `ORD-${cleanNum}` },
          { orderId: cleanNum },
        ],
      }).sort({ createdAt: -1 })
    }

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

async function findCashAppTransaction(sessionId: string) {
  const cleanId = String(sessionId || '').trim()
  if (!cleanId) return null
  return Transaction.findOne({
    bridgeProfile: 'payeasy',
    $or: [
      { paymentRef: cleanId },
      { stripeSessionId: cleanId },
      { transactionId: cleanId },
      { 'metadata.payeasyOrderId': cleanId },
      { 'metadata.payeasyPaymentId': cleanId },
    ],
  }).sort({ createdAt: -1 })
}

function buildCashAppSessionPayload(txn: InstanceType<typeof Transaction>, merchantName: string) {
  const meta = (txn.metadata || {}) as Record<string, any>
  const isCompleted = txn.status === 'succeeded' || (txn.status as string) === 'completed'
  const failureInfo = classifyFailedTransaction(txn)
  const createdIso = String(meta.payeasyCreatedAt || txn.createdAt?.toISOString() || new Date().toISOString())
  const expiresAtIso = String(meta.payeasyExpiresAtIso || parsePayEasyUtcDate(meta.expiresAt) || '')

  // 15-minute UI timer anchored to PayEasy payment creation time (capped by expiresAt)
  const createdMs = new Date(createdIso).getTime()
  const fifteenMinMs = Number.isNaN(createdMs) ? Date.now() + 15 * 60 * 1000 : createdMs + 15 * 60 * 1000
  const hardExpiryMs = expiresAtIso ? new Date(expiresAtIso).getTime() : Number.POSITIVE_INFINITY
  const countdownEndsAtMs = Number.isFinite(hardExpiryMs) ? Math.min(fifteenMinMs, hardExpiryMs) : fifteenMinMs

  return {
    paymentRef: txn.paymentRef || txn.transactionId,
    transactionId: txn.transactionId,
    orderId: txn.orderId || meta.payeasyOrderId || txn.paymentRef,
    amount: txn.grossAmount,
    currency: txn.currency || 'USD',
    status: isCompleted ? 'completed' : meta.partiallyPaid ? 'partially_paid' : txn.status,
    needsEmail: Boolean(meta.needsEmail),
    partiallyPaid: Boolean(meta.partiallyPaid),
    partiallyPaidAmount: typeof meta.partiallyPaidAmount === 'number' ? meta.partiallyPaidAmount : undefined,
    ...(failureInfo || {}),
    qrUrl: String(meta.qrUrl || ''),
    cashappUrl: String(meta.cashappUrl || ''),
    createdAt: createdIso,
    expiresAt: expiresAtIso || String(meta.expiresAt || ''),
    countdownEndsAt: new Date(countdownEndsAtMs).toISOString(),
    merchantRefId: txn.merchantRefId,
    merchantName,
    customerEmail: txn.customerEmail || '',
    successUrl: String(meta.successUrl || ''),
    cancelUrl: String(meta.cancelUrl || ''),
  }
}

export async function getCashAppCheckoutSession(req: Request, res: Response, next: NextFunction) {
  try {
    const sessionId = String(req.params.sessionId || '').trim()
    if (!sessionId) {
      return res.status(400).json({ success: false, message: 'Session ID is required.' })
    }

    const txn = await findCashAppTransaction(sessionId)
    if (!txn) {
      return res.status(404).json({ success: false, message: 'Cash App checkout session not found.' })
    }

    const merchant = await Merchant.findById(txn.merchantId).select('legalName fullName').lean()
    const merchantName = merchant?.legalName || merchant?.fullName || txn.merchantRefId

    return res.status(200).json({
      success: true,
      session: buildCashAppSessionPayload(txn, merchantName),
    })
  } catch (error) {
    next(error)
  }
}

export async function initiateCashAppWithEmail(req: Request, res: Response, next: NextFunction) {
  try {
    const sessionId = String(req.params.sessionId || '').trim()
    const rawEmail = String(req.body?.email || '').trim().toLowerCase()
    const rawName = String(req.body?.name || '').trim()
    const rawPhone = String(req.body?.phone || '').trim()

    if (!rawEmail || !rawEmail.includes('@')) {
      return res.status(400).json({ success: false, message: 'Please provide a valid email address.' })
    }

    const txn = await findCashAppTransaction(sessionId)
    if (!txn) {
      return res.status(404).json({ success: false, message: 'Cash App checkout session not found.' })
    }

    if (txn.status === 'succeeded') {
      return res.status(409).json({ success: false, message: 'This Cash App payment has already been completed.' })
    }

    const meta = (txn.metadata || {}) as Record<string, any>
    const merchant = await Merchant.findById(txn.merchantId).select('legalName fullName resellerId refId').lean()
    const merchantName = merchant?.legalName || merchant?.fullName || txn.merchantRefId

    if (!meta.needsEmail && meta.qrUrl && txn.status === 'pending') {
      return res.status(200).json({
        success: true,
        session: buildCashAppSessionPayload(txn, merchantName),
      })
    }

    const forwardedFor = String(req.headers['x-forwarded-for'] || '').split(',')[0]?.trim()
    const clientIp = forwardedFor || String(meta.clientIp || '') || req.ip || ''
    const attemptOrderId = String(
      meta.payeasyOrderId || `${txn.paymentRef || txn.transactionId}_${crypto.randomBytes(3).toString('hex').toUpperCase()}`
    )

    const peRes = await createPayEasyCashAppPayment({
      amount: txn.grossAmount,
      currency: txn.currency || 'USD',
      country: 'US',
      orderId: attemptOrderId,
      email: rawEmail,
      customerName: rawName || txn.customerName,
      phone: rawPhone || txn.customerPhone,
      address1: meta.address1,
      city: meta.city,
      zip: meta.zip,
      ipaddress: clientIp || undefined,
    })

    txn.customerEmail = rawEmail
    if (rawName) txn.customerName = rawName
    if (rawPhone) txn.customerPhone = rawPhone
    txn.stripeSessionId = peRes.id
    txn.metadata = {
      ...meta,
      needsEmail: false,
      payeasyPaymentId: peRes.id,
      payeasyOrderId: attemptOrderId,
      cashappUrl: peRes.cashappUrl,
      qrUrl: peRes.qrUrl,
      expiresAt: peRes.expiresAt,
      payeasyExpiresAtIso: parsePayEasyUtcDate(peRes.expiresAt),
      payeasyCreatedAt: peRes.createdAtIso,
    }
    txn.markModified('metadata')
    await txn.save()

    await Lead.findOneAndUpdate(
      { merchantId: txn.merchantId, email: rawEmail },
      {
        $set: {
          merchantRefId: txn.merchantRefId,
          resellerId: String(txn.resellerId || 'admin_root'),
          source: 'checkout',
          lastTransactionAt: new Date(),
          ...(rawName ? { name: rawName } : {}),
          ...(rawPhone ? { phone: rawPhone } : {}),
        },
        $addToSet: { transactionIds: txn.transactionId },
      },
      { upsert: true, new: true }
    ).catch(() => {})

    return res.status(200).json({
      success: true,
      session: buildCashAppSessionPayload(txn, merchantName),
    })
  } catch (err: any) {
    if (err instanceof PayEasyProcessorError) {
      return res.status(err.statusCode).json({ success: false, code: err.code, message: err.message })
    }
    next(err)
  }
}

export async function pollCashAppSessionStatus(req: Request, res: Response, next: NextFunction) {
  try {
    const sessionId = String(req.params.sessionId || '').trim()
    let txn = await findCashAppTransaction(sessionId)
    if (!txn) {
      return res.status(404).json({ success: false, message: 'Cash App checkout session not found.' })
    }

    const meta = (txn.metadata || {}) as Record<string, any>
    const payeasyId = String(meta.payeasyPaymentId || '').trim()

    if (txn.status === 'pending' && !meta.needsEmail && payeasyId) {
      try {
        const poll = await getPayEasyPaymentStatus(payeasyId)
        if (poll.found) {
          if (poll.status === 'paid') {
            await settleGatewayTransaction({
              stripeSessionId: txn.stripeSessionId || payeasyId,
              stripeEventId: `payeasy_poll_${payeasyId}`,
              merchantRefId: txn.merchantRefId,
              resellerId: String(txn.resellerId || 'admin_root'),
              orderId: txn.orderId || '',
              grossAmount: txn.grossAmount,
              currency: txn.currency || 'USD',
              customerEmail: txn.customerEmail,
              detectedBridge: 'payeasy',
              metadata: {
                processor: 'payeasy',
                payeasyPaymentId: payeasyId,
                settledProcessor: 'payeasy',
                settledProcessorLabel: 'PayEasy Cash App #9',
              },
            })
            txn = (await findCashAppTransaction(sessionId)) || txn
          } else if (poll.status === 'partially_paid') {
            txn.metadata = {
              ...meta,
              partiallyPaid: true,
              partiallyPaidAt: new Date().toISOString(),
            }
            txn.markModified('metadata')
            await txn.save()
          } else if (poll.status === 'failed' || poll.status === 'expired') {
            const isExpired = poll.status === 'expired'
            await markTransactionFailed({
              stripeSessionId: txn.stripeSessionId || payeasyId,
              stripeEventId: `payeasy_poll_fail_${payeasyId}`,
              merchantRefId: txn.merchantRefId,
              resellerId: String(txn.resellerId || 'admin_root'),
              orderId: txn.orderId,
              grossAmount: txn.grossAmount,
              currency: txn.currency,
              customerEmail: txn.customerEmail,
              bridgeProfile: 'payeasy',
              settledProcessorId: 'payeasy',
              settledProcessorLabel: 'PayEasy Cash App #9',
              failureReason: isExpired
                ? 'PayEasy Cash App payment link expired'
                : 'PayEasy Cash App payment failed or cancelled',
              declineCode: isExpired ? 'payment.expired' : 'payment.failed',
              metadata: { processor: 'payeasy', payeasyPaymentId: payeasyId },
            })
            txn = (await findCashAppTransaction(sessionId)) || txn
          }
        }
      } catch (pollErr: any) {
        console.warn(`[PayEasy Poll] Non-fatal upstream poll notice for ${payeasyId}: ${pollErr?.message}`)
      }
    }

    const merchant = await Merchant.findById(txn.merchantId).select('legalName fullName').lean()
    const merchantName = merchant?.legalName || merchant?.fullName || txn.merchantRefId

    return res.status(200).json({
      success: true,
      session: buildCashAppSessionPayload(txn, merchantName),
    })
  } catch (error) {
    next(error)
  }
}

export async function retryCashAppAttempt(req: Request, res: Response, next: NextFunction) {
  try {
    const sessionId = String(req.params.sessionId || '').trim()
    const txn = await findCashAppTransaction(sessionId)
    if (!txn) {
      return res.status(404).json({ success: false, message: 'Cash App checkout session not found.' })
    }

    if (txn.status === 'succeeded') {
      return res.status(409).json({ success: false, message: 'This payment has already succeeded.' })
    }

    const email = String(req.body?.email || txn.customerEmail || '').trim().toLowerCase()
    if (!email || !email.includes('@')) {
      return res.status(400).json({ success: false, message: 'A valid payer email is required to retry.' })
    }

    const meta = (txn.metadata || {}) as Record<string, any>
    const merchant = await Merchant.findById(txn.merchantId).select('legalName fullName').lean()
    const merchantName = merchant?.legalName || merchant?.fullName || txn.merchantRefId

    const newPayEasyOrderId = `${txn.paymentRef || txn.transactionId}_${crypto.randomBytes(3).toString('hex').toUpperCase()}`
    const forwardedFor = String(req.headers['x-forwarded-for'] || '').split(',')[0]?.trim()
    const clientIp = forwardedFor || String(meta.clientIp || '') || req.ip || ''

    const peRes = await createPayEasyCashAppPayment({
      amount: txn.grossAmount,
      currency: txn.currency || 'USD',
      country: 'US',
      orderId: newPayEasyOrderId,
      email,
      customerName: txn.customerName,
      phone: txn.customerPhone,
      address1: meta.address1,
      city: meta.city,
      zip: meta.zip,
      ipaddress: clientIp || undefined,
    })

    txn.status = 'pending'
    txn.customerEmail = email
    txn.stripeSessionId = peRes.id
    txn.stripeEventId = undefined
    txn.metadata = {
      ...meta,
      needsEmail: false,
      partiallyPaid: false,
      partiallyPaidAmount: undefined,
      failureCategory: undefined,
      failureReason: undefined,
      declineCode: undefined,
      payeasyPaymentId: peRes.id,
      payeasyOrderId: newPayEasyOrderId,
      cashappUrl: peRes.cashappUrl,
      qrUrl: peRes.qrUrl,
      expiresAt: peRes.expiresAt,
      payeasyExpiresAtIso: parsePayEasyUtcDate(peRes.expiresAt),
      payeasyCreatedAt: peRes.createdAtIso,
    }
    txn.markModified('metadata')
    await txn.save()

    return res.status(200).json({
      success: true,
      session: buildCashAppSessionPayload(txn, merchantName),
    })
  } catch (err: any) {
    if (err instanceof PayEasyProcessorError) {
      return res.status(err.statusCode).json({ success: false, code: err.code, message: err.message })
    }
    next(err)
  }
}
