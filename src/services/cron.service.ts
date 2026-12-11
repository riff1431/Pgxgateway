import cron from 'node-cron'
import {
  evaluateMonthlyMaintenanceGraceAndSuspensions,
  runDailySubscriptionCycle,
} from './subscription.service.js'
import { Transaction } from '../models/Transaction.js'
import { Merchant } from '../models/Merchant.js'
import { emitToMerchant, WS_EVENTS } from './socket.service.js'
import { addBusinessDays } from '../utils/ledgerMath.js'
import { reconcilePendingTransactions } from '../controllers/webhook.controller.js'
import { runAutomatedNowPaymentsPayoutCycle } from './nowpayments.service.js'
import { runProactiveStripeBridgeHealthCheck } from './bridgeAlert.service.js'
import { runOnboardingFollowUpAutomation } from './onboardingEmail.service.js'

let isCronRunning = false
let isPendingReconcileRunning = false
let isBridgeHealthCheckRunning = false
let isOnboardingEmailRunning = false

export async function reconcileBusinessDaySettlementHolds(
  extraFilter: Record<string, unknown> = {},
  now = new Date()
): Promise<number> {
  const holdCandidates = await Transaction.find({
    ...extraFilter,
    status: 'succeeded',
    settlementStatus: { $in: ['on_hold', 'available'] },
  }).select('_id createdAt settlementHoldDays settlementEligibleAt settlementStatus')

  let maturedCount = 0
  for (const txn of holdCandidates) {
    const holdDays = Number(txn.settlementHoldDays ?? 0)
    const effectiveHoldAt =
      txn.createdAt && holdDays > 0
        ? addBusinessDays(new Date(txn.createdAt), holdDays)
        : txn.settlementEligibleAt
          ? new Date(txn.settlementEligibleAt)
          : null

    if (!effectiveHoldAt || isNaN(effectiveHoldAt.getTime())) continue

    if (effectiveHoldAt.getTime() <= now.getTime()) {
      if (txn.settlementStatus === 'on_hold') {
        await Transaction.updateOne(
          { _id: txn._id },
          { $set: { settlementStatus: 'available', settlementEligibleAt: effectiveHoldAt } }
        )
        maturedCount += 1
      } else if (
        txn.settlementEligibleAt &&
        Math.abs(new Date(txn.settlementEligibleAt).getTime() - effectiveHoldAt.getTime()) > 60_000
      ) {
        await Transaction.updateOne(
          { _id: txn._id },
          { $set: { settlementEligibleAt: effectiveHoldAt } }
        )
      }
    } else if (txn.settlementStatus === 'available' || (txn.settlementEligibleAt && Math.abs(new Date(txn.settlementEligibleAt).getTime() - effectiveHoldAt.getTime()) > 60_000)) {
      // Restore premature calendar-day availability back to on_hold with business-day date
      await Transaction.updateOne(
        { _id: txn._id },
        { $set: { settlementStatus: 'on_hold', settlementEligibleAt: effectiveHoldAt } }
      )
    }
  }

  return maturedCount
}

export async function runDailyReserveAndHoldEvaluation() {
  const now = new Date()
  console.log(`[Cron Service] [${now.toISOString()}] Running settlement hold & rolling reserve evaluation...`)

  // 1. Mature settlement holds using business-day maturity (Mon-Fri excluding US bank holidays)
  const maturedCount = await reconcileBusinessDaySettlementHolds({}, now)

  if (maturedCount > 0) {
    console.log(`[Cron Service] Matured ${maturedCount} transactions into available settlement.`)
  }

  // 2. Release rolling reserves (e.g. 60 days or 90 days passed)
  const maturedReserves = await Transaction.find({
    status: 'succeeded',
    rollingReserveStatus: 'locked',
    rollingReserveReleaseAt: { $lte: now },
  })

  for (const txn of maturedReserves) {
    txn.rollingReserveStatus = 'released'
    await txn.save()

    if (txn.rollingReserveAmount && txn.rollingReserveAmount > 0) {
      await Merchant.findByIdAndUpdate(txn.merchantId, {
        $inc: { 'balance.netBalance': txn.rollingReserveAmount },
      })

      emitToMerchant(String(txn.merchantId), WS_EVENTS.NEW_NOTIFICATION, {
        title: 'Rolling Reserve Released',
        message: `Your rolling reserve of $${txn.rollingReserveAmount.toFixed(2)} from transaction ${txn.transactionId} has matured and been credited to your available balance.`,
        type: 'system',
      })
    }
  }

  if (maturedReserves.length > 0) {
    console.log(`[Cron Service] Released ${maturedReserves.length} matured rolling reserve tranches.`)
  }
}

export function initCronJobs() {
  console.log('[Cron Service] Initializing background schedulers...')

  // Schedule daily maintenance & settlement evaluation at 00:00 UTC ('0 0 * * *')
  // Runs automatically once every 24 hours.
  cron.schedule('0 0 * * *', async () => {
    if (isCronRunning) {
      console.warn('[Cron Service] Previous cron cycle still running. Skipping iteration.')
      return
    }

    try {
      isCronRunning = true
      console.log(`[Cron Service] [${new Date().toISOString()}] Triggering scheduled daily cycle...`)
      await runDailySubscriptionCycle()
      await runDailyReserveAndHoldEvaluation()
      const payoutResult = await runAutomatedNowPaymentsPayoutCycle()
      if (payoutResult.dispatched > 0 || payoutResult.errors.length > 0) {
        console.log('[Cron Service] NOWPayments auto-payout summary:', payoutResult)
      }
    } catch (error) {
      console.error('[Cron Service] Error running daily cycle:', error)
    } finally {
      isCronRunning = false
    }
  })

  console.log('[Cron Service] Registered Daily Subscription & Settlement Evaluation Job (00:00 UTC).')

  // Reconcile stuck pending transactions (declined/blocked/incomplete in Stripe) every 2 minutes
  cron.schedule('*/2 * * * *', async () => {
    if (isPendingReconcileRunning) return
    isPendingReconcileRunning = true
    try {
      const { checked, markedFailed, settled } = await reconcilePendingTransactions(1)
      if (markedFailed > 0 || settled > 0) {
        console.log(
          `[Cron Service] Reconciled ${checked} pending transactions; marked ${markedFailed} failed, settled ${settled}.`
        )
      }
    } catch (error) {
      console.error('[Cron Service] Error reconciling pending transactions:', error)
    } finally {
      isPendingReconcileRunning = false
    }
  })

  // Proactive Stripe Bridge Health & Ban Monitor every 5 minutes
  cron.schedule('*/5 * * * *', async () => {
    if (isBridgeHealthCheckRunning) return
    isBridgeHealthCheckRunning = true
    try {
      const summary = await runProactiveStripeBridgeHealthCheck()
      if (summary.unhealthy > 0 || summary.alertsSent > 0) {
        console.warn(
          `[Cron Service] Stripe Bridge Health Monitor: checked=${summary.checked}, unhealthy=${summary.unhealthy}, alertsSent=${summary.alertsSent}`
        )
      }
    } catch (error) {
      console.error('[Cron Service] Error in Stripe Bridge Health Monitor:', error)
    } finally {
      isBridgeHealthCheckRunning = false
    }
  })

  console.log('[Cron Service] Registered 5-Minute Proactive Stripe Bridge Health & Alert Monitor.')

  // Evaluate 30-day monthly fee grace & 48h auto-suspension every 30 minutes
  cron.schedule('*/30 * * * *', async () => {
    try {
      const res = await evaluateMonthlyMaintenanceGraceAndSuspensions()
      if (res.enteredGrace > 0 || res.suspended > 0) {
        console.log(
          `[Cron Service] Monthly fee grace/suspension check: enteredGrace=${res.enteredGrace}, suspended=${res.suspended}`
        )
      }
    } catch (error) {
      console.error('[Cron Service] Error evaluating monthly fee grace/suspensions:', error)
    }
  })

  // Automated PGX onboarding email reminders (15-min missing docs + 24-hour management follow-up) every 5 minutes
  cron.schedule('*/5 * * * *', async () => {
    if (isOnboardingEmailRunning) return
    isOnboardingEmailRunning = true
    try {
      const summary = await runOnboardingFollowUpAutomation()
      if (summary.missingDocsSent > 0 || summary.managementSent > 0) {
        console.log(
          `[Cron Service] Onboarding emails dispatched: 15m_missing_docs=${summary.missingDocsSent}, 24h_management=${summary.managementSent}`
        )
      }
    } catch (error) {
      console.error('[Cron Service] Error in onboarding email automation:', error)
    } finally {
      isOnboardingEmailRunning = false
    }
  })

  console.log('[Cron Service] Registered 5-Minute Onboarding Missing Docs (15m) & Management Follow-Up (24h) Email Job.')
}

export async function triggerManualSubscriptionCycle() {
  if (isCronRunning) {
    throw new Error('A subscription billing cycle is already in progress.')
  }

  try {
    isCronRunning = true
    return await runDailySubscriptionCycle()
  } finally {
    isCronRunning = false
  }
}

export async function triggerManualSettlementCycle() {
  return await runDailyReserveAndHoldEvaluation()
}
