import { Request, Response } from 'express'
import crypto from 'crypto'
import type Stripe from 'stripe'
import { config } from '../config/env.js'
import { ResellerConfig } from '../models/ResellerConfig.js'
import { SystemConfig, isStripeRotatorBridge, type BridgeProfile } from '../models/SystemConfig.js'
import { Merchant } from '../models/Merchant.js'
import { Invoice } from '../models/Invoice.js'
import { PaymentLink } from '../models/PaymentLink.js'
import { Transaction } from '../models/Transaction.js'
import { Notification } from '../models/Notification.js'
import { constructWebhookEvent } from '../services/stripe.service.js'
import { emitToAdmins, emitToMerchant, emitToReseller, WS_EVENTS } from '../services/socket.service.js'
import { getOnePayDbConfig, getOnePayPayment, verifyOnePayWebhookSignature } from '../services/onepay.service.js'
import {
  getPayEasyDbConfig,
  getPayEasyPaymentStatus,
  verifyPayEasyWebhookSignature,
} from '../services/payeasy.service.js'
import { getNowPaymentsDbConfig, verifyNowPaymentsIpnSignature } from '../services/nowpayments.service.js'
import {
  isWalletBridgeProviderId,
  verifyTimingSafeSecret,
  verifyWalletBridgePaymentStatus,
} from '../services/walletBridge.service.js'
import {
  authenticateGatewayBridgeWebhook,
  buildRotatorStatusUrl,
  findRotatorBridgeTargetById,
} from '../services/stripeRotator.service.js'
import { parseOfferRateString, resolveGatewaySettlementTerms } from '../utils/gatewayRules.js'
import { addBusinessDays, resolveTransactionFeeBreakdown } from '../utils/ledgerMath.js'
import { classifyFailedTransaction } from '../utils/transactionStatus.js'
import { resolveEffectiveStripeCountryBlockConfig } from '../utils/stripeCountryGuard.js'

export async function handleStripeWebhook(req: Request, res: Response): Promise<void> {
  const signature = req.headers['stripe-signature'] as string | undefined
  const resellerId = String(req.params.resellerId || 'admin_root').trim()

  if (!signature) {
    res.status(400).json({ error: 'Missing stripe-signature header' })
    return
  }

  // 1. Fetch Webhook Secret (Reseller or Super Admin SystemConfig)
  let webhookSecret = ''
  let resellerConfig: any = null
  const sysConfig = await SystemConfig.findOne()

  if (resellerId === 'super-admin' || resellerId === 'super_admin' || resellerId === 'platform') {
    webhookSecret = sysConfig?.stripe?.webhookSecret || ''
  } else {
    resellerConfig = await ResellerConfig.findOne({ resellerId })
    if (!resellerConfig || !resellerConfig.stripe?.webhookSecret) {
      resellerConfig = await ResellerConfig.findOne({ resellerId: 'admin_root' })
    }
    webhookSecret = resellerConfig?.stripe?.webhookSecret || sysConfig?.stripe?.webhookSecret || ''
  }

  if (!webhookSecret) {
    console.warn(`[Stripe Webhook] Webhook secret not configured for target: ${resellerId}`)
    res.status(400).json({ error: 'Stripe webhook secret is not configured.' })
    return
  }

  let event: Stripe.Event
  try {
    const rawBody = req.rawBody || req.body
    event = constructWebhookEvent(rawBody, signature, webhookSecret)
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown signature failure'
    console.error(`[Stripe Webhook] Signature verification failed: ${message}`)
    res.status(400).send(`Webhook Error: ${message}`)
    return
  }

  // 2. Webhook Replay / Idempotency Check
  const existingTxn = await Transaction.findOne({ stripeEventId: event.id })
  if (existingTxn) {
    console.log(`[Stripe Webhook] Duplicate event ${event.id} already processed. Skipping idempotently.`)
    res.status(200).json({ received: true, duplicate: true })
    return
  }

  // 3. Process Payment Completion Events
  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
    const session = event.data.object as Stripe.Checkout.Session
    if (session.payment_status && session.payment_status !== 'paid' && session.payment_status !== 'no_payment_required') {
      console.log(`[Stripe Webhook] Session ${session.id} has payment_status=${session.payment_status}; awaiting async settlement.`)
      res.status(200).json({ received: true, pendingAsync: true })
      return
    }
    if (session.metadata?.type === 'setup_fee') {
      await processSetupFeeCheckout(session, event.id)
    } else if (session.metadata?.type === 'weekly_invoice') {
      await processWeeklyInvoiceSettlement({
        invoiceId: session.metadata?.invoiceId,
        stripeSessionId: session.id,
        stripeEventId: event.id,
        grossAmount: (session.amount_total || 0) / 100,
        currency: (session.currency || 'USD').toUpperCase(),
        customerEmail: session.customer_details?.email || session.customer_email || undefined,
      })
    } else {
      await processSuccessfulCheckout(session, event.id, resellerConfig)
    }
  } else if (event.type === 'payment_intent.succeeded') {
    const paymentIntent = event.data.object as Stripe.PaymentIntent
    console.log(`[Stripe Webhook] PaymentIntent succeeded: ${paymentIntent.id}`)
  } else if (event.type === 'checkout.session.async_payment_failed' || event.type === 'checkout.session.expired') {
    const session = event.data.object as Stripe.Checkout.Session
    const failureReason =
      event.type === 'checkout.session.expired'
        ? 'Checkout session expired without payment'
        : 'Async payment failed in Stripe'
    await markTransactionFailed({
      stripeSessionId: session.id,
      stripeEventId: event.id,
      merchantRefId: session.metadata?.merchantRefId || session.metadata?.cid,
      resellerId: session.metadata?.resellerId || session.metadata?.rid || 'admin_root',
      orderId: session.metadata?.orderId || session.metadata?.oid,
      grossAmount: (session.amount_total || 0) / 100,
      currency: (session.currency || 'USD').toUpperCase(),
      customerEmail: session.customer_details?.email || session.customer_email || undefined,
      customerName: session.customer_details?.name || undefined,
      failureReason,
      declineCode: event.type,
    })
  } else if (event.type === 'payment_intent.payment_failed') {
    const paymentIntent = event.data.object as Stripe.PaymentIntent
    const lastErr = paymentIntent.last_payment_error
    const failureReason = lastErr?.message || 'Card payment declined or blocked by Stripe'
    const declineCode = lastErr?.decline_code || lastErr?.code || 'payment_failed'
    await markTransactionFailed({
      stripePaymentIntentId: paymentIntent.id,
      stripeEventId: event.id,
      merchantRefId: paymentIntent.metadata?.merchantRefId || paymentIntent.metadata?.cid,
      resellerId: paymentIntent.metadata?.resellerId || paymentIntent.metadata?.rid || 'admin_root',
      orderId: paymentIntent.metadata?.orderId || paymentIntent.metadata?.oid,
      grossAmount: (paymentIntent.amount || 0) / 100,
      currency: (paymentIntent.currency || 'USD').toUpperCase(),
      customerEmail: paymentIntent.receipt_email || undefined,
      failureReason,
      declineCode,
    })
  }

  res.status(200).json({ received: true })
}

async function processSetupFeeCheckout(session: Stripe.Checkout.Session, eventId: string) {
  const metadata = session.metadata || {}
  const merchantId = metadata.merchantId
  if (!merchantId) {
    console.warn(`[Stripe Webhook] Setup fee checkout completed without merchantId in metadata: ${session.id}`)
    return
  }

  const merchant = await Merchant.findById(merchantId)
  if (!merchant) {
    console.warn(`[Stripe Webhook] Merchant with ID ${merchantId} not found in database for setup fee.`)
    return
  }

  const amountTotal = (session.amount_total || 0) / 100
  merchant.setupStatus = 'paid_setup'
  merchant.accountMode = 'live'
  if (merchant.trial) {
    merchant.trial.isActive = false
    merchant.trial.status = 'converted'
  }
  merchant.setupFeePaid = true
  merchant.setupFeeAmount = amountTotal
  merchant.setupPaidAt = new Date()
  merchant.setupStripeSessionId = session.id

  // Initialize 30-Day Recurring Monthly Maintenance Subscription
  const customerId = (typeof session.customer === 'string' ? session.customer : session.customer?.id) || metadata.customerId || merchant.subscription?.stripeCustomerId
  let monthlyFee = 99.0
  if (merchant.offer?.monthlyFee) {
    const parsed = parseFloat(String(merchant.offer.monthlyFee).replace(/[^0-9.]/g, ''))
    if (!isNaN(parsed) && parsed > 0) monthlyFee = parsed
  }

  merchant.subscription = {
    status: 'active',
    monthlyFee,
    nextBillingDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), // 30-Day billing cycle
    lastBilledDate: new Date(),
    stripeCustomerId: customerId,
    autoRenew: true,
    failureCount: 0,
  }

  // Credit affiliate commission to referring reseller (if any)
  if (merchant.resellerId && merchant.resellerId !== 'admin_root') {
    const sysConfig = await SystemConfig.findOne()
    const rate = sysConfig?.affiliateCommissionRate ?? 20.0
    const commission = Math.round(((amountTotal * rate) / 100) * 100) / 100
    merchant.affiliateCommissionEarned = commission

    await ResellerConfig.findOneAndUpdate(
      { resellerId: merchant.resellerId },
      { $inc: { prepaidBalance: commission, totalResellerProfit: commission } }
    )
    console.log(`[Stripe Webhook] Credited $${commission} affiliate commission to reseller ${merchant.resellerId}`)
  }

  await merchant.save()

  // Save Transaction log for setup fee
  const txnIdSuffix = crypto.randomBytes(3).toString('hex').toUpperCase()
  await Transaction.create({
    transactionId: `TXN_SETUP_${Date.now().toString().slice(-4)}_${txnIdSuffix}`,
    resellerId: merchant.resellerId || 'admin_root',
    merchantId: merchant._id,
    merchantRefId: merchant.refId || String(merchant._id),
    stripePaymentIntentId: typeof session.payment_intent === 'string' ? session.payment_intent : undefined,
    stripeSessionId: session.id,
    stripeEventId: eventId,
    currency: (session.currency || 'USD').toUpperCase(),
    grossAmount: amountTotal,
    platformFeeAmount: amountTotal, // Platform received setup fee
    resellerSpreadAmount: merchant.affiliateCommissionEarned || 0,
    merchantNetAmount: 0,
    status: 'succeeded',
    customerEmail: session.customer_email || merchant.businessEmail,
    orderId: metadata.order_id || `SETUP-${merchant._id.toString().slice(-6).toUpperCase()}`,
  })

  // Notifications
  await Notification.create({
    merchantId: merchant._id,
    title: 'Setup Payment Verified!',
    content: `We received your setup payment of $${amountTotal}. The GitHub collaboration and configuration desk is now unlocked.`,
    type: 'system',
  })

  emitToMerchant(String(merchant._id), 'setup_paid', {
    setupStatus: 'paid_setup',
    setupFeeAmount: amountTotal,
  })

  emitToAdmins(WS_EVENTS.PAYMENT_RECEIVED, {
    merchantId: merchant._id,
    fullName: merchant.fullName,
    amount: amountTotal,
    type: 'setup_fee',
  })

  console.log(`[Stripe Webhook] Setup fee of $${amountTotal} successfully processed for merchant ${merchant.fullName} (${merchant._id}).`)
}

async function processSuccessfulCheckout(
  session: Stripe.Checkout.Session,
  eventId: string,
  resellerConfig: InstanceType<typeof ResellerConfig>
) {
  const metadata = session.metadata || {}
  const merchantRefId = (metadata.merchant_ref_id || metadata.cid || '').toUpperCase().trim()
  const resellerId = metadata.reseller_id || (metadata.rid === 'PRT-ARX-01' ? 'ARXO' : null) || resellerConfig.resellerId || 'admin_root'
  const orderId = metadata.order_id || metadata.oid || ''

  if (!merchantRefId) {
    console.warn(`[Stripe Webhook] Checkout completed without merchantRefId (cid) in metadata: ${session.id}`)
    return
  }

  const merchant = await Merchant.findOne({ refId: merchantRefId })
  if (!merchant) {
    console.warn(`[Stripe Webhook] Merchant with refId ${merchantRefId} not found in database.`)
    return
  }

  const grossCents = session.amount_total || 0
  const grossAmount = grossCents / 100
  const currency = (session.currency || 'USD').toUpperCase()

  // --- Financial Calculation Engine (Integer-Cent Precision) ---
  // Tier-aware wholesale rate, hold, and rolling reserve (ARXO Blueprint)
  const isArxoReseller = resellerId === 'ARXO' || String(merchant.resellerId) === 'ARXO'
  const merchantTier = merchant.offer?.tier === 2 ? 2 : 1
  let platformFeeRate = resellerConfig.feeSettings?.basePlatformFee ?? 9.0
  let holdDays = 14
  let reserveRate = 10.0
  let reserveDays = 60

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

  // Parse merchant's assigned rate (e.g. from offer.rate "12.5% + $0.30")
  let merchantConfiguredRate = resellerConfig.feeSettings?.merchantFeeRate || 12.0
  const parsedOfferRate = parseOfferRateString(merchant.offer?.rate)
  if (parsedOfferRate.ratePct !== undefined && parsedOfferRate.ratePct >= platformFeeRate) {
    merchantConfiguredRate = parsedOfferRate.ratePct
  }

  const resellerFeeRate = Math.max(platformFeeRate, merchantConfiguredRate)
  const platformFeeCents = Math.round(grossCents * (platformFeeRate / 100))
  const platformFeeAmount = platformFeeCents / 100

  const resellerFeeCents = Math.round(grossCents * (resellerFeeRate / 100))
  const resellerFeeAmount = resellerFeeCents / 100

  const resellerProfitCents = Math.max(0, resellerFeeCents - platformFeeCents)
  const resellerProfitAmount = resellerProfitCents / 100

  const reserveCents = Math.round(grossCents * (reserveRate / 100))
  const reserveAmount = reserveCents / 100

  const merchantNetCents = Math.max(0, grossCents - resellerFeeCents)
  const merchantNetAmount = merchantNetCents / 100

  const nowSettlement = new Date()
  const settlementEligibleAt = addBusinessDays(nowSettlement, holdDays)
  const rollingReserveReleaseAt = addBusinessDays(nowSettlement, reserveDays)

  // Generate readable unique transaction ID
  const txnIdSuffix = crypto.randomBytes(3).toString('hex').toUpperCase()
  const transactionId = `TXN_PGX_${Date.now().toString().slice(-4)}_${txnIdSuffix}`

  // Save Transaction
  const transaction = await Transaction.create({
    transactionId,
    resellerId,
    merchantId: merchant._id,
    merchantRefId,
    stripePaymentIntentId: typeof session.payment_intent === 'string' ? session.payment_intent : undefined,
    stripeSessionId: session.id,
    stripeEventId: eventId,
    currency,
    grossAmount,
    grossCents,
    platformFeeRate,
    platformFeeAmount,
    platformFeeCents,
    resellerFeeRate,
    resellerFeeAmount,
    resellerFeeCents,
    resellerProfitAmount,
    resellerProfitCents,
    merchantNetAmount,
    merchantNetCents,
    tier: merchantTier,
    settlementHoldDays: holdDays,
    settlementEligibleAt,
    settlementStatus: 'on_hold',
    rollingReserveRate: reserveRate,
    rollingReserveAmount: reserveAmount,
    rollingReserveReleaseAt,
    rollingReserveStatus: 'locked',
    status: 'succeeded',
    customerEmail: session.customer_details?.email || undefined,
    customerName: session.customer_details?.name || undefined,
    orderId,
    metadata,
  })

  // Update Merchant Balances
  await Merchant.findByIdAndUpdate(merchant._id, {
    $inc: {
      'balance.grossVolume': grossAmount,
      'balance.netBalance': merchantNetAmount,
      'balance.totalFeesPaid': resellerFeeAmount,
    },
  })

  // Update Reseller Balances
  await ResellerConfig.findByIdAndUpdate(resellerConfig._id, {
    $inc: {
      totalVolumeProcessed: grossAmount,
      totalPlatformFeesEarned: platformFeeAmount,
      totalResellerProfit: resellerProfitAmount,
    },
  })

  console.log(
    `[Stripe Webhook] Transaction processed: ${transactionId} | Gross: $${grossAmount} | 9% Platform: $${platformFeeAmount} | Reseller Profit: $${resellerProfitAmount} | Merchant Net: $${merchantNetAmount}`
  )

  // Real-time WebSocket Dispatches
  const payload = {
    transactionId: transaction.transactionId,
    merchantRefId: transaction.merchantRefId,
    merchantName: merchant.legalName || merchant.fullName,
    grossAmount: transaction.grossAmount,
    platformFeeAmount: transaction.platformFeeAmount,
    resellerProfitAmount: transaction.resellerProfitAmount,
    merchantNetAmount: transaction.merchantNetAmount,
    currency: transaction.currency,
    status: transaction.status,
    customerEmail: transaction.customerEmail,
    productName: transaction.productName,
    cloakedProductName: transaction.cloakedProductName,
    createdAt: transaction.createdAt,
  }

  // 1. Send to Admin / Reseller
  emitToReseller(resellerId, WS_EVENTS.TRANSACTION_NEW, payload)

  // 2. Send to Super Admin
  emitToAdmins(WS_EVENTS.PLATFORM_TRANSACTION_NEW, payload)

  // 3. Send to Sub-Merchant
  emitToMerchant(merchant._id.toString(), WS_EVENTS.MERCHANT_CREDIT, {
    transactionId: transaction.transactionId,
    grossAmount: transaction.grossAmount,
    merchantNetAmount: transaction.merchantNetAmount,
    feeDeducted: transaction.resellerFeeAmount,
    status: transaction.status,
    createdAt: transaction.createdAt,
  })

  // 4. Dispatch Outbound Server-to-Server Webhook to Merchant WooCommerce / Website
  await dispatchMerchantWebhook(merchant, transaction, orderId)
}

async function dispatchMerchantWebhook(merchant: any, txn: any, rawOrderId: string) {
  const targetUrl = merchant.webhookUrl || txn.metadata?.webhookUrl
  if (!targetUrl || typeof targetUrl !== 'string' || !targetUrl.startsWith('http')) return

  const webhookSecret = merchant.webhookSecret || config.ecomBridge?.secret || 'pgx_secret'
  const timestamp = Math.floor(Date.now() / 1000)
  const cleanOrderNum = String(rawOrderId || txn.orderId || '').replace(/\D/g, '').slice(-4)
  const resolvedRef = txn.paymentRef || (cleanOrderNum ? `pgx_${cleanOrderNum}` : undefined)
  const isFailed = txn.status === 'failed'
  const failureInfo = isFailed ? classifyFailedTransaction(txn) : null

  const payload = {
    event: isFailed ? 'payment.failed' : 'payment.completed',
    status: isFailed ? 'failed' : 'completed',
    ...(failureInfo || {}),
    transactionId: txn.transactionId,
    paymentRef: resolvedRef,
    sessionId: resolvedRef,
    orderId: rawOrderId || txn.orderId,
    merchantId: String(merchant._id),
    merchantRefId: merchant.refId,
    grossAmount: txn.grossAmount,
    netAmount: isFailed ? 0 : txn.merchantNetAmount,
    feeAmount: isFailed
      ? 0
      : Number(((txn.platformFeeAmount || 0) + (txn.resellerSpreadAmount || txn.resellerProfitAmount || 0)).toFixed(2)),
    currency: txn.currency,
    paymentMethod: 'card',
    timestamp,
    metadata: {
      source: 'woocommerce',
      ...(txn.metadata || {}),
    },
  }

  const rawPayload = JSON.stringify(payload)
  const signature = crypto.createHmac('sha256', webhookSecret).update(`${timestamp}.${rawPayload}`).digest('hex')

  try {
    const res = await fetch(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-PGX-Signature': signature,
        'X-PGX-Timestamp': String(timestamp),
        'User-Agent': 'PGX-Gateway-Webhook/1.0',
      },
      body: rawPayload,
      signal: AbortSignal.timeout(10000),
    })
    console.log(`[Merchant Webhook] Dispatched to ${targetUrl} for order ${rawOrderId}: HTTP ${res.status}`)
  } catch (err: any) {
    console.warn(`[Merchant Webhook] Failed to deliver webhook to ${targetUrl}: ${err.message}`)
  }
}

/**
 * Authenticated config pull endpoint for e-commerce bridge microservices (Bridge #1, #2, #7 & custom Bridge #8 pool members).
 * Allows bridge-service containers to pull DB-managed Stripe keys without redeploying env vars.
 */
export async function getBridgeStripeConfig(req: Request, res: Response): Promise<void> {
  const bridgeProfile = String(req.params.bridgeProfile || '').trim().toLowerCase()
  const secretHeader =
    (req.headers['x-gateway-bridge-secret'] as string) ||
    (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')
      ? req.headers.authorization.slice(7)
      : '')
  const incomingSecret = (secretHeader || '').trim()

  const sysCfg = await SystemConfig.findOne().select('ecomBridges stripeRotator').lean()

  if (bridgeProfile === 'marketplace' || bridgeProfile === 'leads' || bridgeProfile === 'zenvora') {
    const expectedSecret = (
      config.bridges?.[bridgeProfile]?.secret ||
      (bridgeProfile === 'marketplace' ? config.ecomBridge?.secret : '') ||
      ''
    ).trim()

    if (!expectedSecret || !verifyTimingSafeSecret(incomingSecret, expectedSecret)) {
      res.status(401).json({ success: false, error: 'Unauthorized: Invalid or missing gateway bridge secret' })
      return
    }

    const entry = sysCfg?.ecomBridges?.[bridgeProfile]
    const stripeCountryBlocking = resolveEffectiveStripeCountryBlockConfig(sysCfg?.stripeRotator)

    res.status(200).json({
      success: true,
      bridgeProfile,
      stripeCountryBlocking,
      stripe: {
        testPublishableKey: entry?.testPublishableKey || '',
        testSecretKey: entry?.testSecretKey || '',
        testWebhookSecret: entry?.testWebhookSecret || '',
        livePublishableKey: entry?.livePublishableKey || '',
        liveSecretKey: entry?.liveSecretKey || '',
        liveWebhookSecret: entry?.liveWebhookSecret || '',
      },
    })
    return
  }

  const customBridge = (sysCfg?.stripeRotator?.customBridges || []).find(
    (c) => String(c.id || '').trim().toLowerCase() === bridgeProfile
  )
  if (!customBridge) {
    res.status(400).json({ success: false, error: 'Invalid bridge profile' })
    return
  }
  if (!customBridge.secret?.trim() || !verifyTimingSafeSecret(incomingSecret, customBridge.secret.trim())) {
    res.status(401).json({ success: false, error: 'Unauthorized: Invalid or missing gateway bridge secret' })
    return
  }

  const stripeCountryBlocking = resolveEffectiveStripeCountryBlockConfig(sysCfg?.stripeRotator)

  res.status(200).json({
    success: true,
    bridgeProfile: customBridge.id,
    stripeCountryBlocking,
    stripe: {
      testPublishableKey: customBridge.testPublishableKey || '',
      testSecretKey: customBridge.testSecretKey || '',
      testWebhookSecret: customBridge.testWebhookSecret || '',
      livePublishableKey: customBridge.livePublishableKey || '',
      liveSecretKey: customBridge.liveSecretKey || '',
      liveWebhookSecret: customBridge.liveWebhookSecret || '',
    },
  })
}

/**
 * Handles verified server-to-server settlement webhooks from PGX Digital E-Commerce bridges
 * (Built-in #1, #2, #7 and dynamic Bridge #8 custom Stripe bridges).
 * Credits the merchant's MongoDB ledger and executes multi-tenant fee distributions.
 */
export async function handleGatewaySettlementWebhook(req: Request, res: Response): Promise<void> {
  const secretHeader =
    (req.headers['x-gateway-bridge-secret'] as string) ||
    (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')
      ? req.headers.authorization.slice(7)
      : '')

  const incomingSecret = (secretHeader || '').trim()
  const sysCfgForAuth = await SystemConfig.findOne().select('stripeRotator').lean()
  const auth = authenticateGatewayBridgeWebhook(incomingSecret, req.body?.bridgeProfile, sysCfgForAuth)

  if (!auth.authorized) {
    res.status(401).json({ error: 'Unauthorized: Invalid or missing gateway bridge secret' })
    return
  }

  const detectedBridge: BridgeProfile = auth.detectedBridge
  const settledProcessorId = auth.settledProcessorId
  const settledProcessorLabel = auth.settledProcessorLabel

  const {
    status: incomingStatus = 'succeeded',
    stripeSessionId,
    stripePaymentIntentId,
    stripeEventId,
    merchantRefId,
    resellerId = 'admin_root',
    orderId = '',
    grossAmount,
    currency = 'USD',
    customerEmail,
    customerName,
    cloakedProductName,
    realProductName,
    failureReason,
    declineCode,
    metadata = {},
  } = req.body

  if (incomingStatus === 'failed') {
    const result = await markTransactionFailed({
      stripeSessionId,
      stripePaymentIntentId,
      stripeEventId,
      merchantRefId,
      resellerId,
      orderId,
      grossAmount: typeof grossAmount === 'number' ? grossAmount : 0,
      currency,
      customerEmail,
      customerName,
      cloakedProductName,
      realProductName,
      bridgeProfile: detectedBridge,
      settledProcessorId,
      settledProcessorLabel,
      failureReason,
      declineCode,
      metadata,
    })

    res.status(200).json({ received: true, ...result })
    return
  }

  if (!merchantRefId || typeof grossAmount !== 'number') {
    res.status(400).json({ error: 'Missing required settlement parameters (merchantRefId, grossAmount)' })
    return
  }

  const outcome = await settleGatewayTransaction({
    stripeSessionId,
    stripeEventId,
    merchantRefId,
    resellerId,
    orderId,
    grossAmount,
    currency,
    customerEmail,
    customerName,
    cloakedProductName,
    realProductName,
    detectedBridge,
    settledProcessorId,
    settledProcessorLabel,
    metadata,
  })

  res.status(outcome.status).json(outcome.body)
}

function resolveBridgePresentation(bridgeProfile: BridgeProfile): { cloakedSku: string; settlementChannel: string } {
  if (bridgeProfile === 'zenvora') {
    return { cloakedSku: 'B2B Intelligence Package', settlementChannel: 'zenvora_digital_ecom' }
  }
  if (bridgeProfile === 'leads') {
    return { cloakedSku: 'B2B Leads Package', settlementChannel: 'pgx_leads_ecom' }
  }
  if (bridgeProfile === 'leads_auto') {
    return { cloakedSku: 'B2B Leads Package', settlementChannel: 'pgx_leads_ecom_auto_3ds' }
  }
  if (bridgeProfile === 'rotator') {
    return { cloakedSku: 'B2B Intelligence Package', settlementChannel: 'pgx_stripe_rotator' }
  }
  if (bridgeProfile === 'rotator_auto') {
    return { cloakedSku: 'B2B Intelligence Package', settlementChannel: 'pgx_stripe_rotator_auto_3ds' }
  }
  if (bridgeProfile === '1pay') {
    return { cloakedSku: 'Card-to-Crypto Checkout', settlementChannel: 'onepay_card_to_crypto' }
  }
  if (bridgeProfile === 'paygate') {
    return { cloakedSku: 'Direct Card Checkout', settlementChannel: 'paygate_card_to_crypto' }
  }
  if (bridgeProfile === 'card2crypto') {
    return { cloakedSku: 'Global Card Checkout', settlementChannel: 'card2crypto_card_to_crypto' }
  }
  if (bridgeProfile === 'ultimate') {
    return { cloakedSku: 'Digital Goods & Card Checkout', settlementChannel: 'pgx_ultimate_combined' }
  }
  return { cloakedSku: 'pgxdigital Software License', settlementChannel: 'pgx_digital_ecom' }
}

interface SettleGatewayTransactionParams {
  stripeSessionId: string
  stripeEventId?: string
  merchantRefId: string
  resellerId?: string
  orderId?: string
  grossAmount: number
  currency?: string
  customerEmail?: string
  customerName?: string
  cloakedProductName?: string
  realProductName?: string
  detectedBridge?: BridgeProfile
  settledProcessorId?: string
  settledProcessorLabel?: string
  metadata?: Record<string, unknown>
}

export async function settleGatewayTransaction(
  params: SettleGatewayTransactionParams
): Promise<{ status: number; body: Record<string, unknown> }> {
  const {
    stripeSessionId,
    stripeEventId,
    merchantRefId,
    resellerId = 'admin_root',
    orderId = '',
    grossAmount,
    currency = 'USD',
    customerEmail,
    customerName,
    cloakedProductName,
    realProductName,
    detectedBridge,
    settledProcessorId,
    settledProcessorLabel,
    metadata = {},
  } = params

  // Idempotency check
  const existingTxn = await Transaction.findOne({
    $or: [{ stripeSessionId }, ...(stripeEventId ? [{ stripeEventId }] : [])],
  })

  if (existingTxn && existingTxn.status === 'succeeded') {
    console.log(`[Gateway Settlement] Duplicate event ${stripeSessionId} already processed.`)
    return { status: 200, body: { received: true, duplicate: true, transactionId: existingTxn.transactionId } }
  }

  const merchant = await Merchant.findOne({ refId: merchantRefId.toUpperCase().trim() })
  if (!merchant) {
    console.warn(`[Gateway Settlement] Merchant with refId ${merchantRefId} not found in database.`)
    return { status: 404, body: { error: `Merchant ${merchantRefId} not found` } }
  }

  const normCurrency = String(currency).toUpperCase()

  // Check if this settlement is a Setup Fee payment through the E-Commerce Bridge
  const effectiveOrderId = existingTxn?.orderId || orderId
  const effectiveType = existingTxn?.metadata?.type || metadata?.type
  const isSetupFee =
    (effectiveOrderId && String(effectiveOrderId).startsWith('SETUP-')) ||
    effectiveType === 'setup_fee' ||
    Boolean(merchant.setupStripeSessionId && merchant.setupStripeSessionId === stripeSessionId)

  if (isSetupFee) {
    console.log(`[Gateway Settlement] Processing Setup Fee via bridge for merchant ${merchant.fullName} (${merchant.refId})`)

    const rawBaseAmt = Number(existingTxn?.metadata?.setupBaseAmount)
    const recordedSetupFee = !isNaN(rawBaseAmt) && rawBaseAmt > 0 ? rawBaseAmt : grossAmount

    if (
      !merchant.setupStatus ||
      merchant.setupStatus === 'payment_pending' ||
      merchant.setupStatus === 'pending_payment' ||
      merchant.setupStatus === 'crypto_pending'
    ) {
      merchant.setupStatus = 'information_pending'
    }
    merchant.accountMode = 'live'
    if (merchant.trial) {
      merchant.trial.isActive = false
      merchant.trial.status = 'converted'
    }
    merchant.setupFeePaid = true
    merchant.setupFeeAmount = recordedSetupFee
    merchant.setupPaidAt = new Date()
    merchant.setupStripeSessionId = stripeSessionId

    // 30-Day Recurring Maintenance Subscription
    let monthlyFee = 99.0
    if (merchant.offer?.monthlyFee) {
      const parsed = parseFloat(String(merchant.offer.monthlyFee).replace(/[^0-9.]/g, ''))
      if (!isNaN(parsed) && parsed > 0) monthlyFee = parsed
    }
    merchant.subscription = {
      status: 'active',
      monthlyFee,
      nextBillingDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      lastBilledDate: new Date(),
      autoRenew: true,
      failureCount: 0,
    }

    // Accrue 20% affiliate commission to reseller
    if (merchant.resellerId && merchant.resellerId !== 'admin_root') {
      const sysConfig = await SystemConfig.findOne()
      const rate = sysConfig?.affiliateCommissionRate ?? 20.0
      const commission = Math.round(((grossAmount * rate) / 100) * 100) / 100
      merchant.affiliateCommissionEarned = commission

      await ResellerConfig.findOneAndUpdate(
        { resellerId: merchant.resellerId },
        { $inc: { prepaidBalance: commission, totalResellerProfit: commission } }
      )
    }

    await merchant.save()

    // Transaction log
    const txnIdSuffix = crypto.randomBytes(3).toString('hex').toUpperCase()
    const activeBridgeProfile: BridgeProfile = detectedBridge || merchant.assignedBridge || 'marketplace'
    const setupCleanNum = String(orderId || '').replace(/\D/g, '').slice(-4) || Date.now().toString().slice(-4)
    const setupPaymentRef = `pgx_${setupCleanNum}`

    if (existingTxn) {
      await Transaction.deleteOne({ _id: existingTxn._id })
    }

    const setupTxn = await Transaction.create({
      transactionId: `TXN_SETUP_${Date.now().toString().slice(-4)}_${txnIdSuffix}`,
      resellerId: merchant.resellerId || 'admin_root',
      merchantId: merchant._id,
      merchantRefId: merchant.refId || String(merchant._id),
      bridgeProfile: activeBridgeProfile,
      stripeSessionId,
      stripeEventId,
      paymentRef: setupPaymentRef,
      currency: normCurrency,
      grossAmount,
      platformFeeAmount: grossAmount,
      resellerSpreadAmount: merchant.affiliateCommissionEarned || 0,
      merchantNetAmount: 0,
      status: 'succeeded',
      customerEmail: customerEmail || merchant.businessEmail,
      orderId,
      description: 'E-Commerce Bridge Setup & Integration License',
    })

    // Notifications
    await Notification.create({
      merchantId: merchant._id,
      title: 'Setup Fee Paid via E-Commerce Bridge!',
      content: `Setup payment of $${grossAmount} confirmed via PGX Digital. Account is now live.`,
      type: 'system',
    })

    emitToMerchant(String(merchant._id), 'setup_status_updated', {
      setupStatus: merchant.setupStatus,
      accountMode: merchant.accountMode,
    })

    emitToAdmins(WS_EVENTS.PAYMENT_RECEIVED, {
      merchantId: merchant._id,
      fullName: merchant.fullName,
      amount: grossAmount,
      type: 'setup_fee',
    })

    return { status: 200, body: { received: true, setupFeeProcessed: true, transactionId: setupTxn.transactionId } }
  }

  // Check if this settlement is a Weekly Invoice payment through the E-Commerce Bridge
  const isWeeklyInvoice =
    effectiveType === 'weekly_invoice' ||
    (effectiveOrderId && String(effectiveOrderId).startsWith('INV-'))

  if (isWeeklyInvoice) {
    const invoiceIdVal = existingTxn?.metadata?.invoiceId ?? metadata?.invoiceId
    const invoiceResult = await processWeeklyInvoiceSettlement({
      invoiceId: typeof invoiceIdVal === 'string' ? invoiceIdVal : undefined,
      invoiceNumber: effectiveOrderId,
      stripeSessionId,
      stripeEventId,
      grossAmount,
      currency: normCurrency,
      customerEmail: customerEmail || merchant.businessEmail,
      bridgeProfile: detectedBridge || merchant.assignedBridge || 'marketplace',
      existingTxn,
    })

    if (invoiceResult) {
      return { status: 200, body: { received: true, invoiceProcessed: true, ...invoiceResult } }
    }
  }

  let resellerConfig = await ResellerConfig.findOne({ resellerId })
  if (!resellerConfig) {
    resellerConfig = await ResellerConfig.findOne({ resellerId: 'admin_root' })
  }

  const grossCents = Math.round(grossAmount * 100)
  const isUltimate = existingTxn?.bridgeProfile === 'ultimate'
  const isRotator = isStripeRotatorBridge(existingTxn?.bridgeProfile) || isStripeRotatorBridge(detectedBridge)
  const isLeadsAuto = existingTxn?.bridgeProfile === 'leads_auto' || detectedBridge === 'leads_auto'
  const resolvedRotatorProfile: BridgeProfile =
    existingTxn?.bridgeProfile === 'rotator_auto' || detectedBridge === 'rotator_auto'
      ? 'rotator_auto'
      : 'rotator'
  const activeBridgeProfile: BridgeProfile = isUltimate
    ? 'ultimate'
    : isRotator
      ? resolvedRotatorProfile
      : isLeadsAuto
        ? 'leads_auto'
        : detectedBridge || (existingTxn?.bridgeProfile as BridgeProfile | undefined) || merchant.assignedBridge || 'marketplace'
  const settledProcessor =
    settledProcessorId ||
    (isRotator ? String(existingTxn?.metadata?.routedBridge || '') : '') ||
    detectedBridge ||
    activeBridgeProfile
  const resolvedSettledProcessorLabel =
    settledProcessorLabel ||
    (typeof existingTxn?.metadata?.routedBridgeLabel === 'string'
      ? existingTxn.metadata.routedBridgeLabel
      : undefined)
  const presentation = resolveBridgePresentation(activeBridgeProfile)

  // Per-gateway settlement terms (supports independent % + flat cents, hold days, and reserve per bridge)
  const terms = resolveGatewaySettlementTerms(merchant, activeBridgeProfile, resellerConfig, resellerId)
  const {
    platformFeeRate: basePlatformFeeRate,
    resellerFeeRate: rawResellerFeeRate,
    fixedFeeCents,
    holdDays,
    reserveRate,
    reserveDays,
    merchantTier,
  } = terms

  const feeBreakdown = resolveTransactionFeeBreakdown({
    grossCents,
    resellerId,
    platformFeeRate: basePlatformFeeRate,
    resellerFeeRate: rawResellerFeeRate,
    fixedFeeCents,
  })
  const {
    platformFeeRate,
    platformFeeCents,
    platformFeeAmount,
    transactionFeeCents,
    transactionFeeAmount,
    resellerFeeRate,
    resellerFeeCents,
    resellerFeeAmount,
    resellerProfitCents,
    resellerProfitAmount,
    merchantNetCents,
    merchantNetAmount,
  } = feeBreakdown

  const reserveCents = reserveRate > 0 && reserveDays > 0 ? Math.round(grossCents * (reserveRate / 100)) : 0
  const reserveAmount = reserveCents / 100

  const nowSettlement = new Date()
  const settlementEligibleAt = addBusinessDays(nowSettlement, holdDays)
  const rollingReserveReleaseAt = addBusinessDays(nowSettlement, reserveDays)
  const initialSettlementStatus: 'on_hold' | 'available' = holdDays > 0 ? 'on_hold' : 'available'
  const initialReserveStatus: 'locked' | 'released' = reserveCents > 0 ? 'locked' : 'released'

  const txnIdSuffix = crypto.randomBytes(3).toString('hex').toUpperCase()
  const transactionId = `TXN_ECOM_${Date.now().toString().slice(-4)}_${txnIdSuffix}`
  const cleanOrderNum = String(orderId || '').replace(/\D/g, '').slice(-4) || Date.now().toString().slice(-4)
  const resolvedPaymentRef = `pgx_${cleanOrderNum}`

  let transaction: any
  if (existingTxn && (existingTxn.status === 'pending' || existingTxn.status === 'failed')) {
    const metaRealProduct = typeof metadata?.realProductName === 'string' ? metadata.realProductName : ''
    const metaCloakedSku = typeof metadata?.cloakedSku === 'string' ? metadata.cloakedSku : ''
    const mergedMetadata = {
      ...(existingTxn.metadata || {}),
      ...metadata,
      settledProcessor,
      ...(resolvedSettledProcessorLabel ? { settledProcessorLabel: resolvedSettledProcessorLabel } : {}),
      fixedFeeCents,
      settlement_channel: presentation.settlementChannel,
    }

    // Atomic transition from pending/failed -> succeeded guarantees only one webhook ever credits balances
    const claimedTxn = await Transaction.findOneAndUpdate(
      {
        _id: existingTxn._id,
        status: { $in: ['pending', 'failed'] },
      },
      {
        $set: {
          transactionId,
          status: 'succeeded',
          ...(stripeEventId ? { stripeEventId } : {}),
          grossCents,
          grossAmount,
          platformFeeRate,
          platformFeeAmount,
          platformFeeCents,
          resellerFeeRate,
          resellerFeeAmount,
          resellerFeeCents,
          fixedFeeCents,
          transactionFeeCents,
          transactionFeeAmount,
          resellerProfitAmount,
          resellerProfitCents,
          merchantNetAmount,
          merchantNetCents,
          tier: merchantTier,
          settlementHoldDays: holdDays,
          settlementEligibleAt,
          settlementStatus: initialSettlementStatus,
          rollingReserveRate: reserveRate,
          rollingReserveAmount: reserveAmount,
          rollingReserveReleaseAt,
          rollingReserveStatus: initialReserveStatus,
          customerEmail: customerEmail || existingTxn.customerEmail,
          customerName: customerName || existingTxn.customerName,
          orderId: orderId || existingTxn.orderId,
          bridgeProfile: activeBridgeProfile,
          paymentRef: existingTxn.paymentRef || resolvedPaymentRef,
          productName: realProductName || metaRealProduct || (orderId ? `Order #${orderId}` : 'Digital Goods'),
          cloakedProductName: cloakedProductName || metaCloakedSku || presentation.cloakedSku,
          metadata: mergedMetadata,
        },
      },
      { new: true }
    )

    if (!claimedTxn) {
      console.log(`[Gateway Settlement] Concurrent duplicate blocked for session ${stripeSessionId}.`)
      return { status: 200, body: { received: true, duplicate: true, transactionId: existingTxn.transactionId } }
    }
    transaction = claimedTxn
  } else {
    try {
      transaction = await Transaction.create({
        transactionId,
        resellerId,
        merchantId: merchant._id,
        merchantRefId: merchant.refId,
        bridgeProfile: activeBridgeProfile,
        stripeSessionId,
        stripeEventId,
        paymentRef: resolvedPaymentRef,
        currency: normCurrency,
        grossAmount,
        grossCents,
        platformFeeRate,
        platformFeeAmount,
        platformFeeCents,
        resellerFeeRate,
        resellerFeeAmount,
        resellerFeeCents,
        fixedFeeCents,
        transactionFeeCents,
        transactionFeeAmount,
        resellerProfitAmount,
        resellerProfitCents,
        merchantNetAmount,
        merchantNetCents,
        tier: merchantTier,
        settlementHoldDays: holdDays,
        settlementEligibleAt,
        settlementStatus: initialSettlementStatus,
        rollingReserveRate: reserveRate,
        rollingReserveAmount: reserveAmount,
        rollingReserveReleaseAt,
        rollingReserveStatus: initialReserveStatus,
        status: 'succeeded',
        customerEmail,
        customerName,
        orderId,
        productName: realProductName || metadata?.realProductName || (orderId ? `Order #${orderId}` : 'Digital Goods'),
        cloakedProductName: cloakedProductName || metadata?.cloakedSku || presentation.cloakedSku,
        metadata: {
          ...metadata,
          settledProcessor,
          ...(resolvedSettledProcessorLabel ? { settledProcessorLabel: resolvedSettledProcessorLabel } : {}),
          fixedFeeCents,
          settlement_channel: presentation.settlementChannel,
        },
      })
    } catch (createErr: any) {
      if (createErr?.code === 11000) {
        return { status: 200, body: { received: true, duplicate: true } }
      }
      throw createErr
    }
  }

  // Update Merchant Balances
  await Merchant.findByIdAndUpdate(merchant._id, {
    $inc: {
      'balance.grossVolume': grossAmount,
      'balance.netBalance': merchantNetAmount,
      'balance.totalFeesPaid': resellerFeeAmount,
    },
  })

  // Update Reseller Balances
  if (resellerConfig) {
    await ResellerConfig.findByIdAndUpdate(resellerConfig._id, {
      $inc: {
        totalVolumeProcessed: grossAmount,
        totalPlatformFeesEarned: platformFeeAmount,
        totalResellerProfit: resellerProfitAmount,
      },
    })
  }

  // Update Payment Link metrics (and close one-time links upon settlement)
  const paymentLinkId = transaction.metadata?.paymentLinkId || metadata?.paymentLinkId
  if (paymentLinkId) {
    const linkDoc = await PaymentLink.findById(paymentLinkId)
    if (linkDoc) {
      linkDoc.totalPayments = (linkDoc.totalPayments || 0) + 1
      linkDoc.totalVolume = Math.round(((linkDoc.totalVolume || 0) + grossAmount) * 100) / 100
      linkDoc.lastPaidAt = new Date()
      if (!linkDoc.reusable) {
        linkDoc.status = 'completed'
      }
      await linkDoc.save()
    }
  }

  console.log(
    `[Gateway Settlement] Succeeded (${activeBridgeProfile}): ${transactionId} for merchant ${merchant.refId} | Gross: $${grossAmount} | Net: $${merchantNetAmount}`
  )

  const payload = {
    transactionId: transaction.transactionId,
    merchantRefId: transaction.merchantRefId,
    merchantName: merchant.legalName || merchant.fullName,
    grossAmount: transaction.grossAmount,
    platformFeeAmount: transaction.platformFeeAmount,
    resellerProfitAmount: transaction.resellerProfitAmount,
    merchantNetAmount: transaction.merchantNetAmount,
    currency: transaction.currency,
    status: transaction.status,
    customerEmail: transaction.customerEmail,
    productName: transaction.productName,
    cloakedProductName: transaction.cloakedProductName,
    createdAt: transaction.createdAt,
  }

  // Real-time WebSocket Dispatches
  emitToReseller(resellerId, WS_EVENTS.TRANSACTION_NEW, payload)
  emitToAdmins(WS_EVENTS.PLATFORM_TRANSACTION_NEW, payload)
  emitToMerchant(merchant._id.toString(), WS_EVENTS.MERCHANT_CREDIT, {
    transactionId: transaction.transactionId,
    grossAmount: transaction.grossAmount,
    merchantNetAmount: transaction.merchantNetAmount,
    feeDeducted: transaction.resellerFeeAmount,
    status: transaction.status,
    createdAt: transaction.createdAt,
  })

  // Outbound Server-to-Server Webhook to Merchant WooCommerce / Website
  await dispatchMerchantWebhook(merchant, transaction, orderId)

  return {
    status: 200,
    body: {
      success: true,
      transactionId,
      grossAmount,
      merchantNetAmount,
    },
  }
}

/**
 * Webhook endpoint for 1pay.cx Card-to-Crypto processor (Bridge #3).
 * Verifies X-1pay-Signature-V2 / X-1pay-Signature against secrets stored in MongoDB SystemConfig.
 */
export async function handleOnePayWebhook(req: Request, res: Response): Promise<void> {
  try {
    const { onePay } = await getOnePayDbConfig()
    const secrets = [
      onePay?.liveWebhookSecret || '',
      onePay?.testWebhookSecret || '',
      onePay?.liveEndpointSecret || '',
      onePay?.testEndpointSecret || '',
    ].filter(Boolean)

    const rawBodyStr = req.rawBody
      ? req.rawBody.toString('utf8')
      : Buffer.isBuffer(req.body)
        ? req.body.toString('utf8')
        : typeof req.body === 'string'
          ? req.body
          : JSON.stringify(req.body || {})

    const verification = verifyOnePayWebhookSignature(
      rawBodyStr,
      {
        v2: req.headers['x-1pay-signature-v2'] as string | undefined,
        v1: req.headers['x-1pay-signature'] as string | undefined,
      },
      secrets
    )

    if (!verification.valid) {
      console.warn(`[1pay Webhook] Signature rejected: ${verification.reason}`)
      res.status(400).json({ error: verification.reason || 'Invalid 1pay.cx webhook signature' })
      return
    }

    const payload =
      Buffer.isBuffer(req.body) || typeof req.body === 'string'
        ? JSON.parse(rawBodyStr)
        : (req.body as Record<string, any>)

    const eventId = String(payload?.id || '').trim()
    const eventName = String(payload?.event || payload?.type || '').trim()
    const data = (payload?.data || {}) as Record<string, any>

    const onePayPaymentId = String(data.paymentId || data.id || '').trim()
    const reference = String(data.reference || '').trim()

    // Acknowledge dashboard test-ping deliveries cleanly
    if (!onePayPaymentId || eventName === 'webhook.test' || eventName === 'test') {
      res.status(200).json({ received: true, test: true, event: eventName || 'ping' })
      return
    }

    const existingTxn = await Transaction.findOne({
      $or: [
        { stripeSessionId: onePayPaymentId },
        { 'metadata.onePayPaymentId': onePayPaymentId },
        ...(reference ? [{ paymentRef: reference }] : []),
      ],
    }).sort({ createdAt: -1 })

    if (!existingTxn) {
      console.warn(`[1pay Webhook] No matching PGX transaction found for payment=${onePayPaymentId} ref=${reference}`)
      res.status(200).json({ received: true, ignored: true, reason: 'Transaction not found' })
      return
    }

    const resolvedStatus = String(data.status || '').toLowerCase()
    const onePayMeta = {
      processor: '1pay',
      onePayEvent: eventName,
      onePayPaymentId,
      onePayAsset: data.asset,
      onePayTxidOut: data.txidOut,
      onePayLivemode: data.livemode,
    }

    if (eventName === 'payment.paid' || resolvedStatus === 'paid') {
      const grossAmount =
        typeof data.amount === 'number' && data.amount > 0 ? data.amount : existingTxn.grossAmount
      const outcome = await settleGatewayTransaction({
        stripeSessionId: existingTxn.stripeSessionId || onePayPaymentId,
        stripeEventId: eventId || undefined,
        merchantRefId: existingTxn.merchantRefId,
        resellerId: String(existingTxn.resellerId || 'admin_root'),
        orderId: existingTxn.orderId || '',
        grossAmount,
        currency: String(data.currency || existingTxn.currency || 'USD').toUpperCase(),
        customerEmail: data.email || existingTxn.customerEmail,
        detectedBridge: '1pay',
        metadata: onePayMeta,
      })
      res.status(outcome.status).json(outcome.body)
      return
    }

    if (
      eventName === 'payment.failed' ||
      eventName === 'payment.expired' ||
      resolvedStatus === 'failed' ||
      resolvedStatus === 'expired'
    ) {
      if (existingTxn.bridgeProfile === 'ultimate') {
        existingTxn.metadata = {
          ...(existingTxn.metadata || {}),
          subAttempts: {
            ...((existingTxn.metadata?.subAttempts as Record<string, unknown>) || {}),
            onepay: resolvedStatus || eventName || 'failed',
          },
        }
        await existingTxn.save()
        res.status(200).json({ received: true, subAttemptUpdated: 'onepay', ultimatePreservedPending: true })
        return
      }

      const result = await markTransactionFailed({
        stripeSessionId: existingTxn.stripeSessionId || onePayPaymentId,
        stripeEventId: eventId || undefined,
        merchantRefId: existingTxn.merchantRefId,
        resellerId: String(existingTxn.resellerId || 'admin_root'),
        orderId: existingTxn.orderId,
        grossAmount: existingTxn.grossAmount,
        currency: existingTxn.currency,
        customerEmail: data.email || existingTxn.customerEmail,
        bridgeProfile: '1pay',
        failureReason:
          eventName === 'payment.expired' || resolvedStatus === 'expired'
            ? '1pay.cx checkout expired without payment'
            : '1pay.cx payment failed or declined',
        declineCode: eventName || resolvedStatus || 'payment_failed',
        metadata: onePayMeta,
      })
      res.status(200).json({ received: true, ...result })
      return
    }

    if (eventName === 'payment.underpaid' || resolvedStatus === 'underpaid') {
      existingTxn.metadata = {
        ...(existingTxn.metadata || {}),
        ...onePayMeta,
        underpaidAt: new Date().toISOString(),
      }
      await existingTxn.save()
    }

    res.status(200).json({ received: true, status: resolvedStatus || eventName || 'acknowledged' })
  } catch (err: any) {
    console.error('[1pay Webhook] Unhandled processing error:', err)
    res.status(500).json({ error: 'Internal webhook handler error' })
  }
}

/**
 * Webhook endpoint for PayEasy Cash App (Bridge #9).
 * Verifies X-Payeasy-Signature (hex HMAC-SHA256 over raw body) when configured
 * and cross-checks status server-to-server via PayEasy GET /status/{id} before settling.
 */
export async function handlePayEasyWebhook(req: Request, res: Response): Promise<void> {
  try {
    const { payeasy } = await getPayEasyDbConfig()
    const rawBodyBuf = req.rawBody
      ? req.rawBody
      : Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}), 'utf8')

    const signatureHeader = req.headers['x-payeasy-signature'] as string | undefined
    const hasConfiguredSecret = Boolean(payeasy?.webhookSecret?.trim())

    if (hasConfiguredSecret) {
      const check = verifyPayEasyWebhookSignature(rawBodyBuf, signatureHeader, payeasy?.webhookSecret)
      if (!check.valid) {
        console.warn(`[PayEasy Webhook] Signature rejected: ${check.reason}`)
        res.status(401).json({ error: check.reason || 'Invalid X-Payeasy-Signature' })
        return
      }
    }

    const payload = JSON.parse(rawBodyBuf.toString('utf8') || '{}') as Record<string, any>
    const payeasyId = String(payload?.id ?? '').trim()
    const payeasyOrderId = String(payload?.orderId || '').trim()
    const status = String(payload?.status || '').trim().toUpperCase()
    const reason = String(payload?.reason || '').trim().toLowerCase()
    const message = String(payload?.message || '').trim()
    const paidAmount = typeof payload?.amount === 'number' ? payload.amount : Number(payload?.amount)

    if (!payeasyId && !payeasyOrderId) {
      res.status(200).json({ received: true, ignored: true, reason: 'Missing payment identifier' })
      return
    }

    const orQueries: Record<string, unknown>[] = []
    if (payeasyId) {
      orQueries.push({ stripeSessionId: payeasyId }, { 'metadata.payeasyPaymentId': payeasyId })
    }
    if (payeasyOrderId) {
      orQueries.push({ 'metadata.payeasyOrderId': payeasyOrderId }, { paymentRef: payeasyOrderId })
    }

    const existingTxn = await Transaction.findOne({ $or: orQueries }).sort({ createdAt: -1 })
    if (!existingTxn) {
      console.warn(`[PayEasy Webhook] No matching PGX transaction found for id=${payeasyId} orderId=${payeasyOrderId}`)
      res.status(200).json({ received: true, ignored: true, reason: 'Transaction not found' })
      return
    }

    const payeasyMeta = {
      processor: 'payeasy',
      payeasyPaymentId: payeasyId || String(existingTxn.metadata?.payeasyPaymentId || ''),
      payeasyOrderId: payeasyOrderId || String(existingTxn.metadata?.payeasyOrderId || ''),
      payeasyWebhookStatus: status,
      payeasyMessage: message,
    }

    if (status === 'CAPTURED') {
      // Defense-in-depth: confirm authoritative payment state directly with PayEasy status endpoint
      const liveCheck = await getPayEasyPaymentStatus(payeasyId || existingTxn.stripeSessionId || '')
      if (!liveCheck.found || liveCheck.status !== 'paid') {
        console.warn(
          `[PayEasy Webhook] CAPTURED received for ${payeasyId}, but status endpoint returned ${liveCheck.status} (found=${liveCheck.found}).`
        )
        res.status(409).json({
          received: false,
          error: `Authoritative status verification did not confirm paid (${liveCheck.status})`,
        })
        return
      }

      const settledGross = Number.isFinite(paidAmount) && paidAmount > 0 ? paidAmount : existingTxn.grossAmount
      const outcome = await settleGatewayTransaction({
        stripeSessionId: existingTxn.stripeSessionId || payeasyId,
        stripeEventId: payeasyId ? `payeasy_captured_${payeasyId}` : undefined,
        merchantRefId: existingTxn.merchantRefId,
        resellerId: String(existingTxn.resellerId || 'admin_root'),
        orderId: existingTxn.orderId || '',
        grossAmount: settledGross,
        currency: String(payload?.currency || existingTxn.currency || 'USD').toUpperCase(),
        customerEmail: existingTxn.customerEmail,
        detectedBridge: 'payeasy',
        metadata: {
          ...payeasyMeta,
          settledProcessor: 'payeasy',
          settledProcessorLabel: 'PayEasy Cash App #9',
        },
      })
      res.status(outcome.status).json(outcome.body)
      return
    }

    if (status === 'PARTIALLY_PAID') {
      existingTxn.metadata = {
        ...(existingTxn.metadata || {}),
        ...payeasyMeta,
        partiallyPaid: true,
        partiallyPaidAmount: Number.isFinite(paidAmount) ? paidAmount : 0,
        partiallyPaidAt: new Date().toISOString(),
        failureCategory: 'incomplete',
        failureReason: `Buyer sent partial Cash App amount ($${Number.isFinite(paidAmount) ? paidAmount.toFixed(2) : '0.00'} vs $${existingTxn.grossAmount.toFixed(2)})`,
      }
      await existingTxn.save()

      emitToAdmins('transaction_alert', {
        type: 'payeasy_partial_payment',
        transactionId: existingTxn.transactionId,
        merchantRefId: existingTxn.merchantRefId,
        expectedAmount: existingTxn.grossAmount,
        paidAmount: Number.isFinite(paidAmount) ? paidAmount : 0,
      })

      res.status(200).json({ received: true, status: 'partially_paid', manualReviewRequired: true })
      return
    }

    if (status === 'REJECTED') {
      const isExpired = reason === 'expired'
      const result = await markTransactionFailed({
        stripeSessionId: existingTxn.stripeSessionId || payeasyId,
        stripeEventId: payeasyId ? `payeasy_rejected_${payeasyId}` : undefined,
        merchantRefId: existingTxn.merchantRefId,
        resellerId: String(existingTxn.resellerId || 'admin_root'),
        orderId: existingTxn.orderId,
        grossAmount: existingTxn.grossAmount,
        currency: existingTxn.currency,
        customerEmail: existingTxn.customerEmail,
        bridgeProfile: 'payeasy',
        settledProcessorId: 'payeasy',
        settledProcessorLabel: 'PayEasy Cash App #9',
        failureReason: isExpired
          ? 'PayEasy Cash App payment link expired'
          : message || 'PayEasy Cash App payment failed or cancelled',
        declineCode: isExpired ? 'payment.expired' : 'payment.failed',
        metadata: payeasyMeta,
      })
      res.status(200).json({ received: true, ...result })
      return
    }

    res.status(200).json({ received: true, status: status || 'acknowledged' })
  } catch (err: any) {
    console.error('[PayEasy Webhook] Unhandled processing error:', err)
    res.status(500).json({ error: 'Internal PayEasy webhook handler error' })
  }
}

/**
 * Verified GET callback endpoint for PayGate.to/WithoutKYC (Bridge #4) and Card2Crypto (Bridge #5).
 * Validates per-transaction timing-safe token, polygon receiving address match, and authoritative
 * server-to-server payment-status verification before settling merchant balance.
 */
export async function handleWalletBridgeCallback(req: Request, res: Response): Promise<void> {
  try {
    const providerRaw = String(req.params.provider || '').trim().toLowerCase()
    if (!isWalletBridgeProviderId(providerRaw)) {
      res.status(400).json({ error: 'Unsupported wallet bridge provider.' })
      return
    }

    const nonce = String(req.query.nonce || '').trim()
    const token = String(req.query.token || '').trim()
    const addressInQuery = String(req.query.address_in || '').trim()
    const txidIn = String(req.query.txid_in || '').trim()
    const txidOut = String(req.query.txid_out || '').trim()
    const coin = String(req.query.coin || '').trim()
    const valueCoinNum = Number(req.query.value_coin)
    const valueForwardedNum = Number(req.query.value_forwarded_coin)

    if (!nonce || !token) {
      res.status(401).json({ error: 'Missing required callback session nonce or verification token.' })
      return
    }

    const existingTxn = await Transaction.findOne({
      $or: [
        { stripeSessionId: nonce, bridgeProfile: providerRaw },
        { [`metadata.${providerRaw}Nonce`]: nonce, bridgeProfile: 'ultimate' },
      ],
    }).sort({ createdAt: -1 })

    if (!existingTxn) {
      res.status(404).json({ error: 'Matching checkout session not found.' })
      return
    }

    const expectedSecret = String(
      existingTxn.metadata?.[`${providerRaw}CallbackSecret`] ?? existingTxn.metadata?.callbackSecret ?? ''
    )
    if (!verifyTimingSafeSecret(expectedSecret, token)) {
      console.warn(`[WalletBridge Callback:${providerRaw}] Rejected invalid token for session=${nonce}`)
      res.status(401).json({ error: 'Invalid callback verification token.' })
      return
    }

    const expectedPolygonAddress = String(
      existingTxn.metadata?.[`${providerRaw}PolygonAddressIn`] ?? existingTxn.metadata?.polygonAddressIn ?? ''
    ).trim()
    if (
      addressInQuery &&
      expectedPolygonAddress &&
      addressInQuery.toLowerCase() !== expectedPolygonAddress.toLowerCase()
    ) {
      console.warn(
        `[WalletBridge Callback:${providerRaw}] Address mismatch for session=${nonce}: expected=${expectedPolygonAddress}, got=${addressInQuery}`
      )
      res.status(400).json({ error: 'Receiving address mismatch.' })
      return
    }

    // Authoritative check against upstream payment-status endpoint using stored ipn_token
    const ipnToken = String(
      existingTxn.metadata?.[`${providerRaw}IpnToken`] ?? existingTxn.metadata?.ipnToken ?? ''
    ).trim()
    const statusCheck: Awaited<ReturnType<typeof verifyWalletBridgePaymentStatus>> = ipnToken
      ? await verifyWalletBridgePaymentStatus(providerRaw, ipnToken)
      : { reachable: false }

    if (statusCheck.reachable && statusCheck.status && statusCheck.status !== 'paid') {
      res.status(202).json({
        received: true,
        settled: false,
        status: statusCheck.status,
        message: 'Payment has not reached paid state on upstream ledger yet.',
      })
      return
    }

    // Require either authoritative paid verification OR strict address + positive on-chain payout proof if rate-limited
    const hasVerifiedProof =
      (statusCheck.reachable && statusCheck.status === 'paid') ||
      (Boolean(expectedPolygonAddress) &&
        addressInQuery.toLowerCase() === expectedPolygonAddress.toLowerCase() &&
        !isNaN(valueCoinNum) &&
        valueCoinNum > 0 &&
        Boolean(txidOut || txidIn))

    if (!hasVerifiedProof) {
      res.status(400).json({ error: 'Unable to verify settlement proof for this callback.' })
      return
    }

    const outcome = await settleGatewayTransaction({
      stripeSessionId: existingTxn.stripeSessionId || nonce,
      stripeEventId: txidOut || statusCheck.txidOut || txidIn || `wb_${nonce}`,
      merchantRefId: existingTxn.merchantRefId,
      resellerId: String(existingTxn.resellerId || 'admin_root'),
      orderId: existingTxn.orderId || '',
      grossAmount: existingTxn.grossAmount,
      currency: existingTxn.currency || 'USD',
      customerEmail: existingTxn.customerEmail,
      detectedBridge: providerRaw,
      metadata: {
        processor: providerRaw,
        walletBridgeProvider: providerRaw,
        wbValueCoin: !isNaN(valueCoinNum) ? valueCoinNum : statusCheck.valueCoin,
        wbValueForwardedCoin: !isNaN(valueForwardedNum) ? valueForwardedNum : undefined,
        wbCoin: coin || statusCheck.coin,
        wbTxidIn: txidIn || undefined,
        wbTxidOut: txidOut || statusCheck.txidOut || undefined,
        wbAddressIn: addressInQuery || expectedPolygonAddress || undefined,
        wbVerifiedViaStatusApi: Boolean(statusCheck.reachable && statusCheck.status === 'paid'),
      },
    })

    res.status(outcome.status).json(outcome.body)
  } catch (err: any) {
    console.error('[WalletBridge Callback] Unhandled error:', err)
    res.status(500).json({ error: 'Internal callback handler error' })
  }
}

/**
 * Webhook endpoint for NOWPayments Mass Payout IPN status callbacks.
 * Verifies x-nowpayments-sig (HMAC-SHA512 over recursively sorted JSON) using MongoDB SystemConfig.
 */
export async function handleNowPaymentsWebhook(req: Request, res: Response): Promise<void> {
  try {
    const { nowPayments } = await getNowPaymentsDbConfig()
    const ipnSecret = nowPayments?.ipnSecret || ''
    const signature = (req.headers['x-nowpayments-sig'] as string | undefined) || ''
    const payload = (req.body || {}) as Record<string, unknown>

    if (!verifyNowPaymentsIpnSignature(payload, signature, ipnSecret)) {
      console.warn('[NOWPayments Webhook] Rejected invalid or missing x-nowpayments-sig signature.')
      res.status(400).json({ error: 'Invalid NOWPayments IPN signature' })
      return
    }

    const withdrawalId = String(payload.id || '').trim()
    const batchId = String(payload.batch_withdrawal_id || '').trim()
    const uniqueExternalId = String(payload.unique_external_id || payload.extra_id || '').trim()
    const statusRaw = String(payload.status || '').toUpperCase()
    const txHash = String(payload.hash || '').trim()

    if (!withdrawalId && !batchId && !uniqueExternalId) {
      res.status(200).json({ received: true, acknowledged: true })
      return
    }

    const orClauses: Record<string, unknown>[] = []
    if (withdrawalId) orClauses.push({ 'payoutHistory.externalWithdrawalId': withdrawalId })
    if (batchId) orClauses.push({ 'payoutHistory.externalBatchId': batchId })
    if (uniqueExternalId) orClauses.push({ 'payoutHistory.payoutId': uniqueExternalId })

    const merchant = await Merchant.findOne({ $or: orClauses })
    if (!merchant || !merchant.payoutHistory) {
      res.status(200).json({ received: true, ignored: true, reason: 'Payout record not found' })
      return
    }

    const record = merchant.payoutHistory.find(
      (p) =>
        (withdrawalId && p.externalWithdrawalId === withdrawalId) ||
        (uniqueExternalId && p.payoutId === uniqueExternalId) ||
        (batchId && p.externalBatchId === batchId)
    )

    if (!record) {
      res.status(200).json({ received: true, ignored: true, reason: 'Matching payout item not found' })
      return
    }

    const prevStatus = record.status
    if (statusRaw === 'FINISHED') {
      record.status = 'completed'
      if (txHash) {
        record.txHash = txHash
        record.reference = txHash
      }
      await merchant.save()

      if (prevStatus !== 'completed') {
        emitToMerchant(String(merchant._id), WS_EVENTS.NEW_NOTIFICATION, {
          title: 'Crypto Payout Confirmed On-Chain',
          message: `Your crypto payout of $${record.amount.toFixed(2)} has been confirmed.${txHash ? ` TxID: ${txHash}` : ''}`,
          type: 'payment',
          priority: 'high',
        })
      }
    } else if (statusRaw === 'FAILED' || statusRaw === 'REJECTED') {
      record.status = 'failed'
      record.notes = `${record.notes ? `${record.notes} | ` : ''}NOWPayments status: ${statusRaw}`
      // Restore merchant netBalance once if transitioning from non-failed state
      if (prevStatus !== 'failed') {
        if (!merchant.balance) {
          merchant.balance = { grossVolume: 0, netBalance: 0, totalFeesPaid: 0, pendingPayout: 0 }
        }
        merchant.balance.netBalance = Math.round(((merchant.balance.netBalance || 0) + record.amount) * 100) / 100
      }
      await merchant.save()
    } else if (statusRaw === 'SENDING' || statusRaw === 'PROCESSING' || statusRaw === 'WAITING' || statusRaw === 'CREATING') {
      if (record.status !== 'completed') {
        record.status = 'processing'
        await merchant.save()
      }
    }

    res.status(200).json({ received: true, payoutId: record.payoutId, status: record.status })
  } catch (err: any) {
    console.error('[NOWPayments Webhook] Unhandled error:', err)
    res.status(500).json({ error: 'Internal webhook handler error' })
  }
}

async function processWeeklyInvoiceSettlement(params: {
  invoiceId?: string
  invoiceNumber?: string
  stripeSessionId: string
  stripeEventId?: string
  grossAmount: number
  currency: string
  customerEmail?: string
  bridgeProfile?: BridgeProfile
  existingTxn?: any
}) {
  const invoice = await Invoice.findOne(
    params.invoiceId
      ? { _id: params.invoiceId }
      : {
          $or: [
            { stripeSessionId: params.stripeSessionId },
            ...(params.invoiceNumber ? [{ invoiceNumber: params.invoiceNumber }] : []),
          ],
        }
  )

  if (!invoice) {
    console.warn(`[Invoice Settlement] Invoice not found for session ${params.stripeSessionId}`)
    return null
  }

  if (invoice.status !== 'paid') {
    invoice.status = 'paid'
    invoice.paidAt = new Date()
    invoice.paymentMethod = 'stripe'
    invoice.stripeSessionId = params.stripeSessionId
    await invoice.save()

    if (invoice.invoiceType === 'monthly_maintenance') {
      const nowPaid = new Date()
      const nextDue = new Date(nowPaid.getTime() + 30 * 24 * 60 * 60 * 1000)
      const merchantDoc = await Merchant.findById(invoice.merchantId)
      if (merchantDoc) {
        merchantDoc.subscription = {
          ...(merchantDoc.subscription || { autoRenew: true, monthlyFee: invoice.payableAmount || 99 }),
          status: 'active',
          monthlyFee: merchantDoc.subscription?.monthlyFee || invoice.payableAmount || 99,
          lastBilledDate: nowPaid,
          nextBillingDate: nextDue,
          gracePeriodStart: undefined,
          gracePeriodEnd: undefined,
          suspendedAt: undefined,
          suspendedReason: undefined,
          waived: false,
          autoRenew: merchantDoc.subscription?.autoRenew ?? true,
        }
        if (merchantDoc.accountMode === 'suspended') {
          merchantDoc.accountMode = 'live'
        }
        await merchantDoc.save()
      }
    }

    if (invoice.resellerId && invoice.resellerId !== 'admin_root' && invoice.resellerShareAmount > 0) {
      await ResellerConfig.findOneAndUpdate(
        { resellerId: invoice.resellerId },
        {
          $inc: {
            prepaidBalance: invoice.resellerShareAmount,
            totalResellerProfit: invoice.resellerShareAmount,
          },
        }
      )
    }

    await Notification.create({
      merchantId: invoice.merchantId,
      title: `Invoice ${invoice.invoiceNumber} Paid`,
      content: `Your invoice payment of $${params.grossAmount.toFixed(2)} ${params.currency} has been confirmed.`,
      type: 'system',
    })

    emitToMerchant(String(invoice.merchantId), 'invoice_status_updated', {
      invoiceId: invoice._id,
      invoiceNumber: invoice.invoiceNumber,
      status: invoice.status,
    })

    emitToAdmins(WS_EVENTS.PAYMENT_RECEIVED, {
      merchantId: invoice.merchantId,
      amount: params.grossAmount,
      type: 'weekly_invoice',
      invoiceNumber: invoice.invoiceNumber,
    })
  }

  if (params.existingTxn) {
    await Transaction.deleteOne({ _id: params.existingTxn._id })
  }

  const txnIdSuffix = crypto.randomBytes(3).toString('hex').toUpperCase()
  const cleanInvNum = invoice.invoiceNumber.replace(/\D/g, '').slice(-4) || Date.now().toString().slice(-4)
  const merchant = await Merchant.findById(invoice.merchantId).select('refId')

  const invoiceTxn = await Transaction.create({
    transactionId: `TXN_INV_${Date.now().toString().slice(-4)}_${txnIdSuffix}`,
    resellerId: invoice.resellerId || 'admin_root',
    merchantId: invoice.merchantId,
    merchantRefId: merchant?.refId || String(invoice.merchantId),
    bridgeProfile: params.bridgeProfile || 'marketplace',
    stripeSessionId: params.stripeSessionId,
    stripeEventId: params.stripeEventId,
    paymentRef: `pgx_${cleanInvNum}`,
    currency: params.currency,
    grossAmount: params.grossAmount,
    platformFeeAmount: invoice.platformRetainedAmount || params.grossAmount,
    resellerSpreadAmount: invoice.resellerShareAmount || 0,
    merchantNetAmount: 0,
    status: 'succeeded',
    customerEmail: params.customerEmail || invoice.merchantEmail,
    orderId: invoice.invoiceNumber,
    description: `Weekly Service Invoice (${invoice.invoiceNumber})`,
  })

  return {
    transactionId: invoiceTxn.transactionId,
    invoiceNumber: invoice.invoiceNumber,
  }
}

export async function markTransactionFailed(params: {
  stripeSessionId?: string
  stripePaymentIntentId?: string
  stripeEventId?: string
  merchantRefId?: string
  resellerId?: string
  orderId?: string
  grossAmount?: number
  currency?: string
  customerEmail?: string
  customerName?: string
  cloakedProductName?: string
  realProductName?: string
  bridgeProfile?: BridgeProfile
  settledProcessorId?: string
  settledProcessorLabel?: string
  failureReason?: string
  declineCode?: string
  metadata?: Record<string, unknown>
}): Promise<{ updated: boolean; created?: boolean; alreadySettled?: boolean; transactionId?: string }> {
  const normRef = params.merchantRefId ? params.merchantRefId.toUpperCase().trim() : ''
  const rawOrderId = String(params.orderId || '').trim()
  const cleanDigits = rawOrderId.replace(/\D/g, '')
  const normalizedOrderId = cleanDigits.length >= 4 ? `ORD-${cleanDigits.slice(-4)}` : rawOrderId

  const orConditions: any[] = []
  if (params.stripeSessionId) {
    orConditions.push({ stripeSessionId: params.stripeSessionId })
  }
  if (params.stripePaymentIntentId) {
    orConditions.push({ stripePaymentIntentId: params.stripePaymentIntentId })
  }
  if (params.stripeEventId) {
    orConditions.push({ stripeEventId: params.stripeEventId })
  }

  let existingTxn =
    orConditions.length > 0
      ? await Transaction.findOne({ $or: orConditions }).sort({ createdAt: -1 })
      : null

  if (!existingTxn && normRef && normalizedOrderId) {
    existingTxn = await Transaction.findOne({
      merchantRefId: normRef,
      $or: [{ orderId: normalizedOrderId }, { orderId: rawOrderId }],
      status: { $in: ['pending', 'failed'] },
    }).sort({ createdAt: -1 })
  }

  if (existingTxn && (existingTxn.status === 'succeeded' || existingTxn.status === 'refunded')) {
    console.log(
      `[Gateway Failure] Ignoring failure event for already ${existingTxn.status} transaction ${existingTxn.transactionId}`,
    )
    return { updated: false, alreadySettled: true, transactionId: existingTxn.transactionId }
  }

  const merchant = normRef
    ? await Merchant.findOne({ refId: normRef })
    : existingTxn
      ? await Merchant.findById(existingTxn.merchantId)
      : null

  const resolvedReason = params.failureReason || 'Payment declined or blocked by Stripe'
  const resolvedCode = params.declineCode || 'payment_failed'
  const preserveRotator = isStripeRotatorBridge(existingTxn?.bridgeProfile) || isStripeRotatorBridge(params.bridgeProfile)
  const preserveLeadsAuto = existingTxn?.bridgeProfile === 'leads_auto' || params.bridgeProfile === 'leads_auto'
  const resolvedRotatorProfile: BridgeProfile =
    existingTxn?.bridgeProfile === 'rotator_auto' || params.bridgeProfile === 'rotator_auto'
      ? 'rotator_auto'
      : 'rotator'
  const activeBridgeProfile: BridgeProfile = preserveRotator
    ? resolvedRotatorProfile
    : preserveLeadsAuto
      ? 'leads_auto'
      : params.bridgeProfile || existingTxn?.bridgeProfile || merchant?.assignedBridge || 'marketplace'
  const resolvedSettledProc =
    params.settledProcessorId ||
    (typeof existingTxn?.metadata?.routedBridge === 'string' ? existingTxn.metadata.routedBridge : undefined) ||
    (params.bridgeProfile && !isStripeRotatorBridge(params.bridgeProfile) ? params.bridgeProfile : undefined)
  const resolvedSettledProcLabel =
    params.settledProcessorLabel ||
    (typeof existingTxn?.metadata?.routedBridgeLabel === 'string'
      ? existingTxn.metadata.routedBridgeLabel
      : undefined)

  let transaction: any = existingTxn

  if (existingTxn) {
    existingTxn.status = 'failed'
    if (params.stripeSessionId && !existingTxn.stripeSessionId) {
      existingTxn.stripeSessionId = params.stripeSessionId
    }
    if (params.stripePaymentIntentId) {
      existingTxn.stripePaymentIntentId = params.stripePaymentIntentId
    }
    if (params.stripeEventId && !existingTxn.stripeEventId) {
      existingTxn.stripeEventId = params.stripeEventId
    }
    existingTxn.platformFeeAmount = 0
    existingTxn.platformFeeCents = 0
    existingTxn.resellerFeeAmount = 0
    existingTxn.resellerFeeCents = 0
    existingTxn.resellerProfitAmount = 0
    existingTxn.resellerProfitCents = 0
    existingTxn.merchantNetAmount = 0
    existingTxn.merchantNetCents = 0
    existingTxn.rollingReserveAmount = 0
    existingTxn.settlementStatus = undefined
    existingTxn.settlementEligibleAt = undefined
    existingTxn.rollingReserveStatus = undefined
    existingTxn.rollingReserveReleaseAt = undefined
    existingTxn.customerEmail = params.customerEmail || existingTxn.customerEmail
    existingTxn.customerName = params.customerName || existingTxn.customerName
    existingTxn.bridgeProfile = activeBridgeProfile
    existingTxn.metadata = {
      ...(existingTxn.metadata || {}),
      ...(params.metadata || {}),
      ...(resolvedSettledProc ? { settledProcessor: resolvedSettledProc } : {}),
      ...(resolvedSettledProcLabel ? { settledProcessorLabel: resolvedSettledProcLabel } : {}),
      failureReason: resolvedReason,
      declineCode: resolvedCode,
      failedAt: new Date().toISOString(),
    }
    await existingTxn.save()
    transaction = existingTxn
  } else if (merchant && (params.grossAmount || 0) > 0) {
    const grossAmount = Number(params.grossAmount || 0)
    const grossCents = Math.round(grossAmount * 100)
    const txnIdSuffix = crypto.randomBytes(3).toString('hex').toUpperCase()
    const cleanNum = cleanDigits.slice(-4) || Date.now().toString().slice(-4)
    const resolvedPaymentRef = `pgx_${cleanNum}`
    const resellerId =
      params.resellerId && params.resellerId !== 'admin_root'
        ? params.resellerId
        : merchant.resellerId || 'admin_root'

    transaction = await Transaction.create({
      transactionId: `TXN_FAIL_${Date.now().toString().slice(-4)}_${txnIdSuffix}`,
      resellerId,
      merchantId: merchant._id,
      merchantRefId: merchant.refId,
      bridgeProfile: activeBridgeProfile,
      stripeSessionId: params.stripeSessionId,
      stripePaymentIntentId: params.stripePaymentIntentId,
      stripeEventId: params.stripeEventId,
      paymentRef: resolvedPaymentRef,
      currency: (params.currency || 'USD').toUpperCase(),
      grossAmount,
      grossCents,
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
      status: 'failed',
      customerEmail: params.customerEmail,
      customerName: params.customerName,
      orderId: normalizedOrderId || undefined,
      productName: params.realProductName || (normalizedOrderId ? `Order #${cleanNum}` : 'Digital Goods'),
      cloakedProductName: params.cloakedProductName,
      metadata: {
        ...(params.metadata || {}),
        ...(resolvedSettledProc ? { settledProcessor: resolvedSettledProc } : {}),
        ...(resolvedSettledProcLabel ? { settledProcessorLabel: resolvedSettledProcLabel } : {}),
        failureReason: resolvedReason,
        declineCode: resolvedCode,
        failedAt: new Date().toISOString(),
      },
    })
  } else {
    console.warn(
      `[Gateway Failure] No matching pending transaction or merchant found for session=${params.stripeSessionId || 'N/A'} pi=${params.stripePaymentIntentId || 'N/A'} ref=${normRef || 'N/A'}`,
    )
    return { updated: false }
  }

  const effectiveResellerId = String(transaction.resellerId || merchant?.resellerId || 'admin_root')
  const payload = {
    transactionId: transaction.transactionId,
    merchantRefId: transaction.merchantRefId,
    merchantName: merchant?.legalName || merchant?.fullName,
    grossAmount: transaction.grossAmount,
    platformFeeAmount: 0,
    resellerProfitAmount: 0,
    merchantNetAmount: 0,
    currency: transaction.currency,
    status: 'failed',
    failureReason: resolvedReason,
    declineCode: resolvedCode,
    customerEmail: transaction.customerEmail,
    productName: transaction.productName,
    createdAt: transaction.createdAt,
  }

  emitToReseller(effectiveResellerId, WS_EVENTS.TRANSACTION_NEW, payload)
  emitToAdmins(WS_EVENTS.PLATFORM_TRANSACTION_NEW, payload)

  if (merchant) {
    await dispatchMerchantWebhook(merchant, transaction, normalizedOrderId || transaction.orderId || '')
  }

  console.log(
    `[Gateway Failure] Marked FAILED: ${transaction.transactionId} (${transaction.merchantRefId}) | Reason: ${resolvedCode} — ${resolvedReason}`,
  )

  return {
    updated: true,
    created: !existingTxn,
    transactionId: transaction.transactionId,
  }
}

const pendingReconcileThrottle = new Map<string, number>()

export async function reconcilePendingTransactions(
  olderThanMinutes = 1,
  options?: { merchantRefId?: string; limit?: number }
): Promise<{
  checked: number
  markedFailed: number
  settled: number
}> {
  const cutoff = new Date(Date.now() - Math.max(0, olderThanMinutes) * 60 * 1000)
  const query: Record<string, any> = {
    status: 'pending',
    createdAt: { $lte: cutoff },
    stripeSessionId: { $exists: true, $ne: '' },
  }
  if (options?.merchantRefId) {
    query.merchantRefId = options.merchantRefId.toUpperCase().trim()
  }

  const pendingTxns = await Transaction.find(query)
    .sort({ createdAt: -1 })
    .limit(options?.limit || 50)

  const sysCfgForReconcile = pendingTxns.length > 0
    ? await SystemConfig.findOne().select('ecomBridges stripeRotator').lean()
    : null

  let checked = 0
  let markedFailed = 0
  let settledCount = 0
  const maxSessionAgeMs = 24 * 60 * 60 * 1000
  const ecomAbandonedAgeMs = 45 * 60 * 1000
  const requiresActionAbandonedAgeMs = 10 * 60 * 1000

  for (const txn of pendingTxns) {
    checked++
    if (!txn.stripeSessionId) continue

    if (txn.bridgeProfile === 'ultimate') {
      try {
        let settled = false
        const ageMs = Date.now() - new Date(txn.createdAt).getTime()

        const onePayId = String(txn.metadata?.onePayPaymentId || '').trim()
        if (onePayId) {
          const payment = await getOnePayPayment(onePayId, txn.metadata?.onePayMode as 'test' | 'live' | undefined)
          if (payment && String(payment.status || '').toLowerCase() === 'paid') {
            await settleGatewayTransaction({
              stripeSessionId: txn.stripeSessionId,
              merchantRefId: txn.merchantRefId,
              resellerId: String(txn.resellerId || 'admin_root'),
              orderId: txn.orderId || '',
              grossAmount: typeof payment.amount === 'number' && payment.amount > 0 ? payment.amount : txn.grossAmount,
              currency: String(payment.currency || txn.currency || 'USD').toUpperCase(),
              customerEmail: payment.email || txn.customerEmail,
              detectedBridge: '1pay',
              metadata: { processor: '1pay', reconciled: true, onePayAsset: payment.asset, onePayTxidOut: payment.txidOut },
            })
            settled = true
          }
        }

        if (!settled) {
          for (const subBridge of ['paygate', 'card2crypto'] as const) {
            const subIpn = String(txn.metadata?.[`${subBridge}IpnToken`] || '').trim()
            if (!subIpn) continue
            const check = await verifyWalletBridgePaymentStatus(subBridge, subIpn)
            if (check.reachable && check.status === 'paid') {
              await settleGatewayTransaction({
                stripeSessionId: txn.stripeSessionId,
                stripeEventId: check.txidOut || `wb_rec_${txn.stripeSessionId}`,
                merchantRefId: txn.merchantRefId,
                resellerId: String(txn.resellerId || 'admin_root'),
                orderId: txn.orderId || '',
                grossAmount: txn.grossAmount,
                currency: txn.currency || 'USD',
                customerEmail: txn.customerEmail,
                detectedBridge: subBridge,
                metadata: { processor: subBridge, reconciled: true, wbValueCoin: check.valueCoin, wbTxidOut: check.txidOut, wbCoin: check.coin },
              })
              settled = true
              break
            }
          }
        }

        if (!settled && ageMs > maxSessionAgeMs) {
          const result = await markTransactionFailed({
            stripeSessionId: txn.stripeSessionId,
            merchantRefId: txn.merchantRefId,
            resellerId: String(txn.resellerId || 'admin_root'),
            orderId: txn.orderId,
            grossAmount: txn.grossAmount,
            currency: txn.currency,
            bridgeProfile: 'ultimate',
            failureReason: 'PGX Ultimate checkout expired without payment',
            declineCode: 'payment.expired',
          })
          if (result.updated) markedFailed++
        }
      } catch (err: any) {
        console.warn(`[Reconcile Pending] Failed to check ultimate session ${txn.stripeSessionId}: ${err.message}`)
      }
      continue
    }

    if (isWalletBridgeProviderId(txn.bridgeProfile || '')) {
      const wbProvider = txn.bridgeProfile as 'paygate' | 'card2crypto'
      try {
        const ipnToken = String(txn.metadata?.ipnToken || '').trim()
        const ageMs = Date.now() - new Date(txn.createdAt).getTime()
        if (ipnToken) {
          const check = await verifyWalletBridgePaymentStatus(wbProvider, ipnToken)
          if (check.reachable && check.status === 'paid') {
            await settleGatewayTransaction({
              stripeSessionId: txn.stripeSessionId,
              stripeEventId: check.txidOut || `wb_rec_${txn.stripeSessionId}`,
              merchantRefId: txn.merchantRefId,
              resellerId: String(txn.resellerId || 'admin_root'),
              orderId: txn.orderId || '',
              grossAmount: txn.grossAmount,
              currency: txn.currency || 'USD',
              customerEmail: txn.customerEmail,
              detectedBridge: wbProvider,
              metadata: {
                processor: wbProvider,
                reconciled: true,
                wbValueCoin: check.valueCoin,
                wbTxidOut: check.txidOut,
                wbCoin: check.coin,
              },
            })
            continue
          }
        }
        if (ageMs > maxSessionAgeMs) {
          const result = await markTransactionFailed({
            stripeSessionId: txn.stripeSessionId,
            merchantRefId: txn.merchantRefId,
            resellerId: String(txn.resellerId || 'admin_root'),
            orderId: txn.orderId,
            grossAmount: txn.grossAmount,
            currency: txn.currency,
            bridgeProfile: wbProvider,
            failureReason: `${wbProvider} checkout expired without settlement`,
            declineCode: 'payment.expired',
          })
          if (result.updated) markedFailed++
        }
      } catch (err: any) {
        console.warn(`[Reconcile Pending] Failed to check ${wbProvider} session ${txn.stripeSessionId}: ${err.message}`)
      }
      continue
    }

    if (txn.bridgeProfile === '1pay') {
      try {
        const payment = await getOnePayPayment(
          txn.stripeSessionId,
          txn.metadata?.onePayMode as 'test' | 'live' | undefined
        )
        if (!payment) continue

        const ageMs = Date.now() - new Date(txn.createdAt).getTime()
        const status = String(payment.status || '').toLowerCase()

        if (status === 'paid') {
          await settleGatewayTransaction({
            stripeSessionId: txn.stripeSessionId,
            merchantRefId: txn.merchantRefId,
            resellerId: String(txn.resellerId || 'admin_root'),
            orderId: txn.orderId || '',
            grossAmount: typeof payment.amount === 'number' && payment.amount > 0 ? payment.amount : txn.grossAmount,
            currency: String(payment.currency || txn.currency || 'USD').toUpperCase(),
            customerEmail: payment.email || txn.customerEmail,
            detectedBridge: '1pay',
            metadata: {
              processor: '1pay',
              reconciled: true,
              onePayAsset: payment.asset,
              onePayTxidOut: payment.txidOut,
            },
          })
          continue
        }

        const isExpired = status === 'expired' || (status === 'pending' && ageMs > maxSessionAgeMs)
        const isFailed = status === 'failed'
        if (isExpired || isFailed) {
          const result = await markTransactionFailed({
            stripeSessionId: txn.stripeSessionId,
            merchantRefId: txn.merchantRefId,
            resellerId: String(txn.resellerId || 'admin_root'),
            orderId: txn.orderId,
            grossAmount: txn.grossAmount,
            currency: txn.currency,
            bridgeProfile: '1pay',
            failureReason: isExpired ? '1pay.cx checkout expired without payment' : '1pay.cx payment failed',
            declineCode: isExpired ? 'payment.expired' : 'payment.failed',
          })
          if (result.updated) markedFailed++
        }
      } catch (err: any) {
        console.warn(`[Reconcile Pending] Failed to check 1pay payment ${txn.stripeSessionId}: ${err.message}`)
      }
      continue
    }

    if (txn.bridgeProfile === 'payeasy') {
      try {
        const payeasyId = String(txn.metadata?.payeasyPaymentId || txn.stripeSessionId || '').trim()
        const ageMs = Date.now() - new Date(txn.createdAt).getTime()

        if (txn.metadata?.needsEmail || !payeasyId || payeasyId.startsWith('pgx_')) {
          if (ageMs > maxSessionAgeMs) {
            const result = await markTransactionFailed({
              stripeSessionId: txn.stripeSessionId,
              merchantRefId: txn.merchantRefId,
              resellerId: String(txn.resellerId || 'admin_root'),
              orderId: txn.orderId,
              grossAmount: txn.grossAmount,
              currency: txn.currency,
              bridgeProfile: 'payeasy',
              settledProcessorId: 'payeasy',
              settledProcessorLabel: 'PayEasy Cash App #9',
              failureReason: 'Cash App checkout session abandoned before QR creation',
              declineCode: 'payment.expired',
            })
            if (result.updated) markedFailed++
          }
          continue
        }

        const check = await getPayEasyPaymentStatus(payeasyId)
        if (check.found && check.status === 'paid') {
          await settleGatewayTransaction({
            stripeSessionId: txn.stripeSessionId || payeasyId,
            stripeEventId: `payeasy_rec_${payeasyId}`,
            merchantRefId: txn.merchantRefId,
            resellerId: String(txn.resellerId || 'admin_root'),
            orderId: txn.orderId || '',
            grossAmount: txn.grossAmount,
            currency: txn.currency || 'USD',
            customerEmail: txn.customerEmail,
            detectedBridge: 'payeasy',
            metadata: {
              processor: 'payeasy',
              reconciled: true,
              payeasyPaymentId: payeasyId,
              settledProcessor: 'payeasy',
              settledProcessorLabel: 'PayEasy Cash App #9',
            },
          })
          continue
        }

        if (check.status === 'partially_paid') {
          txn.metadata = {
            ...(txn.metadata || {}),
            processor: 'payeasy',
            partiallyPaid: true,
            reconciled: true,
          }
          await txn.save()
          continue
        }

        const isExpired = check.status === 'expired' || (check.status === 'pending' && ageMs > maxSessionAgeMs)
        const isFailed = check.status === 'failed'
        if (isExpired || isFailed) {
          const result = await markTransactionFailed({
            stripeSessionId: txn.stripeSessionId || payeasyId,
            merchantRefId: txn.merchantRefId,
            resellerId: String(txn.resellerId || 'admin_root'),
            orderId: txn.orderId,
            grossAmount: txn.grossAmount,
            currency: txn.currency,
            bridgeProfile: 'payeasy',
            settledProcessorId: 'payeasy',
            settledProcessorLabel: 'PayEasy Cash App #9',
            failureReason: isExpired ? 'PayEasy Cash App checkout expired without payment' : 'PayEasy Cash App payment failed',
            declineCode: isExpired ? 'payment.expired' : 'payment.failed',
          })
          if (result.updated) markedFailed++
        }
      } catch (err: any) {
        console.warn(`[Reconcile Pending] Failed to check PayEasy payment ${txn.stripeSessionId}: ${err.message}`)
      }
      continue
    }

    const isRotatorTxn = isStripeRotatorBridge(txn.bridgeProfile)
    const rotatorProfileForTxn: BridgeProfile = txn.bridgeProfile === 'rotator_auto' ? 'rotator_auto' : 'rotator'
    const rotatorSubId = isRotatorTxn
      ? String(txn.metadata?.routedBridge || txn.metadata?.settledProcessor || '').trim().toLowerCase()
      : ''
    const rotatorTarget = isRotatorTxn
      ? findRotatorBridgeTargetById(rotatorSubId, sysCfgForReconcile)
      : null

    const isLeadsAutoTxn = txn.bridgeProfile === 'leads_auto'
    const bridgeKey =
      txn.bridgeProfile === 'zenvora'
        ? 'zenvora'
        : txn.bridgeProfile === 'leads' || isLeadsAutoTxn
          ? 'leads'
          : 'marketplace'
    const bridgeCfg = config.bridges?.[bridgeKey] || config.ecomBridge
    const bridgeUrl = isRotatorTxn ? rotatorTarget?.url?.replace(/\/+$/, '') : bridgeCfg?.url?.replace(/\/+$/, '')
    const bridgeSecret = isRotatorTxn ? rotatorTarget?.secret?.trim() : bridgeCfg?.secret?.trim()

    if (!bridgeUrl || !bridgeSecret) continue

    try {
      const cleanBase = bridgeUrl
        .replace(/\/api\/gateway-bridge\/initiate$/i, '')
        .replace(/\/initiate$/i, '')
        .replace(/\/+$/, '')
      const statusUrl = isRotatorTxn && rotatorTarget
        ? buildRotatorStatusUrl(rotatorTarget, txn.stripeSessionId)
        : bridgeKey === 'leads' || bridgeKey === 'zenvora'
          ? `${cleanBase.replace(/\/api\/gateway-bridge$/i, '')}/api/gateway-bridge/session-status/${encodeURIComponent(txn.stripeSessionId)}`
          : `${cleanBase}/session-status/${encodeURIComponent(txn.stripeSessionId)}`
      const isTestSession = String(txn.stripeSessionId || '').startsWith('cs_test_')
      const dbStripeEntry = isRotatorTxn
        ? rotatorTarget?.dbStripeKeys
        : sysCfgForReconcile?.ecomBridges?.[bridgeKey]
      const dbStripeKey = (isTestSession ? dbStripeEntry?.testSecretKey : dbStripeEntry?.liveSecretKey)?.trim()

      const resp = await fetch(statusUrl, {
        method: 'GET',
        headers: {
          'x-gateway-bridge-secret': bridgeSecret,
          ...(dbStripeKey ? { 'x-stripe-secret-key': dbStripeKey } : {}),
        },
        signal: AbortSignal.timeout(10000),
      })

      if (!resp.ok) continue

      const data = (await resp.json()) as {
        sessionStatus?: string
        paymentStatus?: string
        paymentIntentId?: string
        paymentIntentStatus?: string
        hasPaymentError?: boolean
        failureReason?: string
        declineCode?: string
        grossAmount?: number
        currency?: string
        customerEmail?: string
        customerName?: string
      }

      if (data.paymentStatus === 'paid' || data.sessionStatus === 'complete') {
        await settleGatewayTransaction({
          stripeSessionId: txn.stripeSessionId,
          merchantRefId: txn.merchantRefId,
          resellerId: String(txn.resellerId || 'admin_root'),
          orderId: txn.orderId || '',
          grossAmount: typeof data.grossAmount === 'number' && data.grossAmount > 0 ? data.grossAmount : txn.grossAmount,
          currency: data.currency || txn.currency || 'USD',
          customerEmail: data.customerEmail || txn.customerEmail,
          customerName: data.customerName || txn.customerName,
          detectedBridge: isRotatorTxn ? rotatorProfileForTxn : isLeadsAutoTxn ? 'leads_auto' : bridgeKey,
          settledProcessorId: isRotatorTxn ? (rotatorTarget?.id || rotatorSubId || rotatorProfileForTxn) : bridgeKey,
          settledProcessorLabel: isRotatorTxn ? rotatorTarget?.shortLabel : undefined,
          metadata: { reconciled: true },
        })
        settledCount++
        continue
      }

      const ageMs = Date.now() - new Date(txn.createdAt).getTime()
      const isRequiresActionStuck =
        data.paymentIntentStatus === 'requires_action' && ageMs >= requiresActionAbandonedAgeMs
      const isExpired =
        data.sessionStatus === 'expired' ||
        (data.sessionStatus === 'open' && ageMs >= ecomAbandonedAgeMs)
      const isFailed =
        Boolean(data.hasPaymentError) ||
        data.paymentIntentStatus === 'canceled' ||
        isRequiresActionStuck

      if (isExpired || isFailed) {
        const fallbackReason = isRequiresActionStuck
          ? '3DS / verification challenge not completed (abandoned or blocked)'
          : isExpired
            ? 'Checkout incomplete / customer left before paying'
            : 'Payment declined or blocked in Stripe'
        const fallbackCode = isRequiresActionStuck
          ? 'authentication_incomplete'
          : isExpired
            ? 'checkout.incomplete'
            : 'payment_failed'

        const result = await markTransactionFailed({
          stripeSessionId: txn.stripeSessionId,
          stripePaymentIntentId: data.paymentIntentId,
          merchantRefId: txn.merchantRefId,
          resellerId: String(txn.resellerId || 'admin_root'),
          orderId: txn.orderId,
          grossAmount: txn.grossAmount,
          currency: txn.currency,
          customerEmail: data.customerEmail || txn.customerEmail,
          customerName: data.customerName || txn.customerName,
          bridgeProfile: isRotatorTxn ? rotatorProfileForTxn : isLeadsAutoTxn ? 'leads_auto' : bridgeKey,
          settledProcessorId: isRotatorTxn ? (rotatorTarget?.id || rotatorSubId || rotatorProfileForTxn) : bridgeKey,
          settledProcessorLabel: isRotatorTxn ? rotatorTarget?.shortLabel : undefined,
          failureReason: data.failureReason || fallbackReason,
          declineCode: data.declineCode || fallbackCode,
        })
        if (result.updated) markedFailed++
      }
    } catch (err: any) {
      console.warn(`[Reconcile Pending] Failed to check session ${txn.stripeSessionId}: ${err.message}`)
    }
  }

  return { checked, markedFailed, settled: settledCount }
}

export async function reconcilePendingIfStale(merchantRefId?: string): Promise<void> {
  const key = merchantRefId ? merchantRefId.toUpperCase().trim() : '__all__'
  const now = Date.now()
  const lastRun = pendingReconcileThrottle.get(key) || 0
  if (now - lastRun < 20_000) return
  pendingReconcileThrottle.set(key, now)

  try {
    await Promise.race([
      reconcilePendingTransactions(1, { merchantRefId, limit: 15 }),
      new Promise<void>((resolve) => setTimeout(resolve, 3500)),
    ])
  } catch (err: any) {
    console.warn(`[Reconcile Stale] Error during quick sync for ${key}: ${err.message}`)
  }
}

export async function handleReconcilePendingTransactions(req: Request, res: Response): Promise<void> {
  const olderThanMinutes = Number(req.body?.olderThanMinutes ?? req.query?.olderThanMinutes ?? 5)
  const result = await reconcilePendingTransactions(isNaN(olderThanMinutes) ? 5 : olderThanMinutes)
  res.status(200).json({ success: true, ...result })
}
