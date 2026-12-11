import crypto from 'crypto'
import { Merchant, IMerchant } from '../models/Merchant.js'
import { Invoice } from '../models/Invoice.js'
import { Transaction } from '../models/Transaction.js'
import { Notification } from '../models/Notification.js'
import { SystemConfig } from '../models/SystemConfig.js'
import { chargeStripeOffSession } from './stripe.service.js'
import { config } from '../config/env.js'
import { emitToMerchant, emitToAdmins, WS_EVENTS } from './socket.service.js'

function generateMaintenanceInvoiceNumber(): string {
  const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  const randomHex = crypto.randomBytes(3).toString('hex').toUpperCase()
  return `INV-MAINT-${dateStr}-${randomHex}`
}

export function parseMonthlyFee(raw?: string): number {
  if (!raw) return 99.0
  const parsed = parseFloat(String(raw).replace(/[^0-9.]/g, ''))
  return isNaN(parsed) || parsed <= 0 ? 99.0 : parsed
}

export const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000
export const FORTY_EIGHT_HOURS_MS = 48 * 60 * 60 * 1000

export function resolveMerchantLiveAnchorDate(merchant: {
  liveActivatedAt?: Date | string
  setupPaidAt?: Date | string
  updatedAt?: Date | string
  createdAt?: Date | string
}): Date {
  // Never fall back to mutable updatedAt — balance/transaction saves would push the 30-day cycle forward.
  const raw = merchant.liveActivatedAt || merchant.setupPaidAt || merchant.createdAt
  const d = raw ? new Date(raw) : new Date()
  return isNaN(d.getTime()) ? new Date() : d
}

export function resolveMerchantNextMonthlyDueDate(merchant: {
  liveActivatedAt?: Date | string
  setupPaidAt?: Date | string
  updatedAt?: Date | string
  createdAt?: Date | string
  subscription?: { nextBillingDate?: Date | string }
}): Date {
  if (merchant.subscription?.nextBillingDate) {
    const d = new Date(merchant.subscription.nextBillingDate)
    if (!isNaN(d.getTime())) return d
  }
  const anchor = resolveMerchantLiveAnchorDate(merchant)
  return new Date(anchor.getTime() + THIRTY_DAYS_MS)
}

export function resolveEffectiveMonthlyFee(merchant: {
  subscription?: { monthlyFee?: number }
  offer?: { monthlyFee?: string }
}): number {
  if (merchant.offer?.monthlyFee !== undefined && String(merchant.offer.monthlyFee).trim() !== '') {
    const raw = String(merchant.offer.monthlyFee).trim()
    const parsed = parseFloat(raw.replace(/[^0-9.]/g, ''))
    if (!isNaN(parsed) && parsed >= 0) return parsed
  }
  const subFee = Number(merchant.subscription?.monthlyFee ?? 0)
  return !isNaN(subFee) && subFee >= 0 ? subFee : 0
}

/**
 * Evaluates 30-day live anniversary monthly fees:
 * - When nextBillingDate <= now (and unpaid & not waived): enters 48-hour grace ('past_due') and notifies merchant + admin.
 * - When gracePeriodEnd <= now (and still unpaid & not waived): auto-suspends gateway (accountMode = 'suspended').
 */
export async function evaluateMonthlyMaintenanceGraceAndSuspensions(now = new Date()): Promise<{
  enteredGrace: number
  suspended: number
}> {
  if (config.pauseMonthlyMaintenance) {
    return { enteredGrace: 0, suspended: 0 }
  }

  const merchants = await Merchant.find({
    accountMode: { $in: ['live', 'suspended'] },
    'subscription.waived': { $ne: true },
  })

  let enteredGrace = 0
  let suspended = 0

  for (const m of merchants) {
    const monthlyFee = resolveEffectiveMonthlyFee(m as any)
    if (monthlyFee <= 0) continue

    const dueAt = resolveMerchantNextMonthlyDueDate(m as any)
    const lastBilled = m.subscription?.lastBilledDate ? new Date(m.subscription.lastBilledDate) : null
    const alreadyPaidCurrentCycle = Boolean(lastBilled && lastBilled.getTime() >= dueAt.getTime())
    if (alreadyPaidCurrentCycle) continue

    // 1. Live merchant reached 30-day due date -> enter 48-hour grace
    if (m.accountMode === 'live' && dueAt.getTime() <= now.getTime() && m.subscription?.status !== 'past_due') {
      const graceEnd = new Date(now.getTime() + FORTY_EIGHT_HOURS_MS)
      m.subscription = {
        ...(m.subscription || { autoRenew: true, monthlyFee }),
        status: 'past_due',
        monthlyFee,
        nextBillingDate: dueAt,
        gracePeriodStart: now,
        gracePeriodEnd: graceEnd,
        autoRenew: m.subscription?.autoRenew ?? true,
      }
      await m.save()
      enteredGrace += 1

      const existingOpenInvoice = await Invoice.findOne({
        merchantId: m._id,
        invoiceType: 'monthly_maintenance',
        status: { $in: ['issued', 'overdue'] },
      })
      if (!existingOpenInvoice) {
        await Invoice.create({
          invoiceNumber: generateMaintenanceInvoiceNumber(),
          merchantId: m._id,
          merchantName: m.legalName || m.fullName,
          merchantEmail: m.businessEmail,
          resellerId: m.resellerId || 'admin_root',
          billingCycleStart: m.subscription?.lastBilledDate || resolveMerchantLiveAnchorDate(m as any),
          billingCycleEnd: dueAt,
          eligibleVolume: 0,
          feeRate: 0,
          payableAmount: monthlyFee,
          surchargeAmount: 0,
          invoiceType: 'monthly_maintenance',
          status: 'issued',
          dueDate: graceEnd,
          paymentMethod: 'stripe',
          adminNotes: `30-day monthly maintenance fee ($${monthlyFee.toFixed(2)}). Due within 48 hours before gateway auto-pause.`,
        })
      }

      await Notification.create({
        merchantId: m._id,
        title: 'Monthly Maintenance Fee Due — 48 Hours Remaining',
        content: `Your monthly maintenance fee of $${monthlyFee.toFixed(2)} is due. Please complete payment within 48 hours to avoid automatic gateway suspension.`,
        type: 'system',
      })

      emitToMerchant(String(m._id), WS_EVENTS.NEW_NOTIFICATION, {
        title: 'Monthly Maintenance Fee Due (48h Grace)',
        message: `Your $${monthlyFee.toFixed(2)} monthly maintenance fee is due. Pay within 48 hours to keep your live gateway active.`,
        type: 'payment',
        priority: 'high',
      })

      emitToAdmins(WS_EVENTS.PAYMENT_RECEIVED, {
        type: 'client_monthly_due',
        merchantId: String(m._id),
        merchantName: m.legalName || m.fullName,
        amount: monthlyFee,
        gracePeriodEnd: graceEnd.toISOString(),
      })
      continue
    }

    // 2. 48-hour grace expired -> suspend gateway
    const graceEnd = m.subscription?.gracePeriodEnd ? new Date(m.subscription.gracePeriodEnd) : null
    if (
      m.accountMode === 'live' &&
      m.subscription?.status === 'past_due' &&
      graceEnd &&
      graceEnd.getTime() <= now.getTime()
    ) {
      m.accountMode = 'suspended'
      m.subscription = {
        ...(m.subscription || { autoRenew: true, monthlyFee }),
        status: 'suspended',
        monthlyFee,
        suspendedAt: now,
        suspendedReason: 'Monthly maintenance fee unpaid after 48-hour grace period',
        autoRenew: m.subscription?.autoRenew ?? true,
      }
      await m.save()
      suspended += 1

      await Notification.create({
        merchantId: m._id,
        title: 'Gateway Paused — Monthly Maintenance Fee Overdue',
        content: `Your live gateway has been automatically paused because the $${monthlyFee.toFixed(2)} monthly maintenance fee remained unpaid past the 48-hour grace window. Pay now to reactivate immediately.`,
        type: 'system',
      })

      emitToMerchant(String(m._id), WS_EVENTS.NEW_NOTIFICATION, {
        title: 'Gateway Paused (Monthly Fee Overdue)',
        message: `Your live gateway is paused until your $${monthlyFee.toFixed(2)} monthly maintenance fee is paid.`,
        type: 'system',
        priority: 'high',
      })

      emitToAdmins(WS_EVENTS.PAYMENT_RECEIVED, {
        type: 'client_monthly_suspended',
        merchantId: String(m._id),
        merchantName: m.legalName || m.fullName,
        amount: monthlyFee,
      })
    }
  }

  return { enteredGrace, suspended }
}

export interface ChargeResult {
  merchantId: string
  merchantName: string
  channel: 'stripe_card' | 'crypto_manual'
  status: 'succeeded' | 'failed' | 'invoiced'
  amount: number
  surcharge: number
  invoiceNumber: string
  error?: string
}

/**
 * Execute monthly recurring charge for a single merchant.
 */
export async function executeMerchantMonthlyCharge(merchantId: string): Promise<ChargeResult> {
  const merchant = await Merchant.findById(merchantId)
  if (!merchant) {
    throw new Error(`Merchant ${merchantId} not found`)
  }

  const baseMonthlyFee = merchant.subscription?.monthlyFee || parseMonthlyFee(merchant.offer?.monthlyFee)
  const stripeCustomerId = merchant.subscription?.stripeCustomerId
  const invoiceNumber = generateMaintenanceInvoiceNumber()
  const billingCycleStart = merchant.subscription?.lastBilledDate || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
  const billingCycleEnd = new Date()

  // 1. Stripe Off-Session Card Auto-Debit Path
  if (stripeCustomerId) {
    const config = await SystemConfig.findOne()
    const stripeSecretKey = config?.stripe?.secretKey

    // 3% card fee surcharge
    const surcharge = Math.round(baseMonthlyFee * 0.03 * 100) / 100
    const totalAmount = Math.round((baseMonthlyFee + surcharge) * 100) / 100

    if (!stripeSecretKey || !config?.stripe?.isConfigured) {
      console.warn(`[Subscription Service] Cannot charge merchant ${merchant.fullName}: Stripe key not configured.`)
      return {
        merchantId: String(merchant._id),
        merchantName: merchant.fullName,
        channel: 'stripe_card',
        status: 'failed',
        amount: totalAmount,
        surcharge,
        invoiceNumber,
        error: 'Stripe gateway key not configured',
      }
    }

    try {
      // Execute off-session Stripe payment
      const paymentIntent = await chargeStripeOffSession({
        secretKey: stripeSecretKey,
        customerId: stripeCustomerId,
        amount: totalAmount,
        currency: 'usd',
        description: `PGX Monthly Maintenance Fee (${merchant.refId || merchant.fullName})`,
        merchantRefId: merchant.refId || String(merchant._id),
        resellerId: merchant.resellerId || 'admin_root',
        metadata: {
          invoice_number: invoiceNumber,
          type: 'monthly_maintenance',
          base_fee: String(baseMonthlyFee),
          surcharge: String(surcharge),
        },
      })

      // Charge Succeeded: Generate Paid Invoice
      await Invoice.create({
        invoiceNumber,
        merchantId: merchant._id,
        merchantName: merchant.fullName,
        merchantEmail: merchant.businessEmail,
        resellerId: merchant.resellerId || 'admin_root',
        billingCycleStart,
        billingCycleEnd,
        eligibleVolume: 0,
        feeRate: 0,
        payableAmount: totalAmount,
        surchargeAmount: surcharge,
        invoiceType: 'monthly_maintenance',
        status: 'paid',
        dueDate: new Date(),
        paidAt: new Date(),
        paymentMethod: 'stripe',
        stripeSessionId: paymentIntent.id,
        adminNotes: `Automated off-session Stripe debit succeeded ($${baseMonthlyFee} base + $${surcharge} 3% card fee). PaymentIntent: ${paymentIntent.id}`,
      })

      // Record in ledger Transactions
      const txnSuffix = crypto.randomBytes(3).toString('hex').toUpperCase()
      await Transaction.create({
        transactionId: `TXN_MAINT_${Date.now().toString().slice(-4)}_${txnSuffix}`,
        resellerId: merchant.resellerId || 'admin_root',
        merchantId: merchant._id,
        merchantRefId: merchant.refId || String(merchant._id),
        stripePaymentIntentId: paymentIntent.id,
        stripeEventId: `evt_maint_${Date.now()}`,
        currency: 'USD',
        grossAmount: totalAmount,
        platformFeeAmount: totalAmount,
        resellerSpreadAmount: 0,
        merchantNetAmount: 0,
        status: 'succeeded',
        customerEmail: merchant.businessEmail,
        orderId: `MAINT-${invoiceNumber.slice(-8)}`,
      })

      // Advance Next Billing Date by 30 days
      merchant.subscription = {
        ...(merchant.subscription || { autoRenew: true }),
        status: 'active',
        monthlyFee: baseMonthlyFee,
        nextBillingDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        lastBilledDate: new Date(),
        stripeCustomerId,
        failureCount: 0,
        gracePeriodEnd: undefined,
        autoRenew: merchant.subscription?.autoRenew ?? true,
      }
      await merchant.save()

      // Notify Merchant
      await Notification.create({
        merchantId: merchant._id,
        title: 'Monthly Subscription Auto-Renewed',
        content: `Your monthly platform maintenance fee of $${totalAmount} ($${baseMonthlyFee} + $${surcharge} card fee) was successfully processed. Invoice #${invoiceNumber}.`,
        type: 'system',
      })

      emitToMerchant(String(merchant._id), 'subscription_renewed', {
        invoiceNumber,
        amount: totalAmount,
        nextBillingDate: merchant.subscription.nextBillingDate,
      })

      return {
        merchantId: String(merchant._id),
        merchantName: merchant.fullName,
        channel: 'stripe_card',
        status: 'succeeded',
        amount: totalAmount,
        surcharge,
        invoiceNumber,
      }
    } catch (chargeErr: any) {
      console.error(`[Subscription Service] Off-session charge failed for ${merchant.fullName}:`, chargeErr.message)

      // Grace period: 5 days
      const gracePeriodEnd = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000)
      const currentFailures = (merchant.subscription?.failureCount || 0) + 1

      // Create Pending/Overdue Invoice for manual remediation
      await Invoice.create({
        invoiceNumber,
        merchantId: merchant._id,
        merchantName: merchant.fullName,
        merchantEmail: merchant.businessEmail,
        resellerId: merchant.resellerId || 'admin_root',
        billingCycleStart,
        billingCycleEnd,
        eligibleVolume: 0,
        feeRate: 0,
        payableAmount: totalAmount,
        surchargeAmount: surcharge,
        invoiceType: 'monthly_maintenance',
        status: 'overdue',
        dueDate: gracePeriodEnd,
        adminNotes: `Automated off-session Stripe debit failed: ${chargeErr.message}. 5-day grace window active until ${gracePeriodEnd.toISOString().slice(0, 10)}.`,
      })

      merchant.subscription = {
        ...(merchant.subscription || { autoRenew: true }),
        status: 'past_due',
        monthlyFee: baseMonthlyFee,
        failureCount: currentFailures,
        gracePeriodEnd,
        stripeCustomerId,
        autoRenew: merchant.subscription?.autoRenew ?? true,
      }
      await merchant.save()

      // High-priority alert to merchant
      await Notification.create({
        merchantId: merchant._id,
        title: 'Monthly Maintenance Charge Declined',
        content: `We could not auto-debit your monthly maintenance fee ($${totalAmount}). Please review Invoice #${invoiceNumber} or contact support. Grace period ends on ${gracePeriodEnd.toLocaleDateString()}.`,
        type: 'system',
      })

      emitToMerchant(String(merchant._id), 'subscription_past_due', {
        invoiceNumber,
        amount: totalAmount,
        gracePeriodEnd,
      })

      return {
        merchantId: String(merchant._id),
        merchantName: merchant.fullName,
        channel: 'stripe_card',
        status: 'failed',
        amount: totalAmount,
        surcharge,
        invoiceNumber,
        error: chargeErr.message,
      }
    }
  }

  // 2. Crypto Manual Invoice Path (0% Surcharge, $99.00 in BTC)
  const dueDate = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000)
  await Invoice.create({
    invoiceNumber,
    merchantId: merchant._id,
    merchantName: merchant.fullName,
    merchantEmail: merchant.businessEmail,
    resellerId: merchant.resellerId || 'admin_root',
    billingCycleStart,
    billingCycleEnd,
    eligibleVolume: 0,
    feeRate: 0,
    payableAmount: baseMonthlyFee,
    surchargeAmount: 0,
    invoiceType: 'monthly_maintenance',
    status: 'issued',
    dueDate,
    adminNotes: `Monthly platform maintenance fee ($${baseMonthlyFee} in BTC). Settle via WhatsApp finance desk (+1 437 577-8785) with 0% processing fee.`,
  })

  // Keep subscription in past_due (do NOT mark active or advance nextBillingDate +30d until actually paid)
  const existingGraceEnd = merchant.subscription?.gracePeriodEnd
    ? new Date(merchant.subscription.gracePeriodEnd)
    : new Date(Date.now() + FORTY_EIGHT_HOURS_MS)
  merchant.subscription = {
    ...(merchant.subscription || { autoRenew: true }),
    status: 'past_due',
    monthlyFee: baseMonthlyFee,
    nextBillingDate: merchant.subscription?.nextBillingDate || new Date(),
    gracePeriodStart: merchant.subscription?.gracePeriodStart || new Date(),
    gracePeriodEnd: existingGraceEnd,
    autoRenew: merchant.subscription?.autoRenew ?? true,
  }
  await merchant.save()

  await Notification.create({
    merchantId: merchant._id,
    title: 'Monthly Platform Maintenance Invoice Issued',
    content: `Invoice #${invoiceNumber} for $${baseMonthlyFee} in BTC (0% fee) has been generated. Due date: ${dueDate.toLocaleDateString()}.`,
    type: 'system',
  })

  emitToMerchant(String(merchant._id), 'invoice_issued', {
    invoiceNumber,
    amount: baseMonthlyFee,
    dueDate,
  })

  return {
    merchantId: String(merchant._id),
    merchantName: merchant.fullName,
    channel: 'crypto_manual',
    status: 'invoiced',
    amount: baseMonthlyFee,
    surcharge: 0,
    invoiceNumber,
  }
}

/**
 * Scan all merchants whose billing cycle is due today and execute subscription cycle.
 */
export async function runDailySubscriptionCycle(): Promise<{
  timestamp: string
  totalEvaluated: number
  succeeded: number
  failed: number
  invoiced: number
  results: ChargeResult[]
}> {
  console.log('[Subscription Engine] Starting daily maintenance billing evaluation...')
  const now = new Date()
  if (config.pauseMonthlyMaintenance) {
    console.log('[Subscription Engine] Monthly maintenance billing is temporarily paused (PAUSE_MONTHLY_MAINTENANCE).')
    return {
      timestamp: now.toISOString(),
      totalEvaluated: 0,
      succeeded: 0,
      failed: 0,
      invoiced: 0,
      results: [],
    }
  }
  await evaluateMonthlyMaintenanceGraceAndSuspensions(now)

  // Find merchants with a saved Stripe card that are due for off-session auto-charge
  // (Manual/unpaid merchants are handled by evaluateMonthlyMaintenanceGraceAndSuspensions above)
  const dueMerchants = await Merchant.find({
    setupStatus: { $in: ['paid_setup', 'collab_submitted', 'in_development', 'in_progress', 'integration_testing', 'delivered', 'completed'] },
    'subscription.status': { $in: ['active', 'past_due'] },
    'subscription.autoRenew': true,
    'subscription.waived': { $ne: true },
    'subscription.stripeCustomerId': { $exists: true, $nin: [null, ''] },
    'subscription.nextBillingDate': { $lte: now },
  })

  console.log(`[Subscription Engine] Found ${dueMerchants.length} merchants due for monthly renewal.`)

  const results: ChargeResult[] = []
  let succeeded = 0
  let failed = 0
  let invoiced = 0

  for (const merchant of dueMerchants) {
    try {
      const res = await executeMerchantMonthlyCharge(String(merchant._id))
      results.push(res)
      if (res.status === 'succeeded') succeeded++
      else if (res.status === 'failed') failed++
      else if (res.status === 'invoiced') invoiced++
    } catch (err: any) {
      console.error(`[Subscription Engine] Unexpected error executing charge for merchant ${merchant._id}:`, err)
      failed++
      results.push({
        merchantId: String(merchant._id),
        merchantName: merchant.fullName,
        channel: merchant.subscription?.stripeCustomerId ? 'stripe_card' : 'crypto_manual',
        status: 'failed',
        amount: merchant.subscription?.monthlyFee || 99,
        surcharge: 0,
        invoiceNumber: 'ERROR',
        error: err.message,
      })
    }
  }

  console.log(`[Subscription Engine] Evaluation completed: ${succeeded} succeeded, ${invoiced} crypto invoiced, ${failed} failed.`)

  emitToAdmins(WS_EVENTS.PAYMENT_RECEIVED, {
    type: 'subscription_cycle_summary',
    totalEvaluated: dueMerchants.length,
    succeeded,
    invoiced,
    failed,
  })

  return {
    timestamp: now.toISOString(),
    totalEvaluated: dueMerchants.length,
    succeeded,
    failed,
    invoiced,
    results,
  }
}
