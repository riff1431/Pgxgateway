import { Merchant, type IMerchant } from '../models/Merchant.js'
import { Notification } from '../models/Notification.js'
import { emitToMerchant, WS_EVENTS } from './socket.service.js'
import {
  sendManagementFollowUpEmail,
  sendMissingDocsReminderEmail,
} from './email.service.js'

/**
 * Only evaluate PGX direct merchants registered on or after this UTC launch timestamp
 * so deploying this automation never back-emails old legacy draft accounts.
 */
export const ONBOARDING_AUTOMATION_EPOCH = new Date('2026-12-10T10:00:00.000Z')

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000
const MAX_EMAIL_ATTEMPTS = 3

export interface DocCheckResult {
  hasIdDoc: boolean
  hasCompany: boolean
  hasCompanyDoc: boolean
  needsReminder: boolean
  missingItems: string[]
}

/**
 * Checks whether a merchant uploaded minimum required docs:
 *  - Government / Director Photo ID (always required)
 *  - Company Registration Document (required if merchant entered a company/legal name)
 */
export function evaluateMerchantMinimumDocs(
  m: Pick<IMerchant, 'directorIdDoc' | 'businessRegDoc' | 'legalName'>
): DocCheckResult {
  const hasIdDoc = Boolean(m.directorIdDoc?.url || m.directorIdDoc?.path)
  const hasCompany = Boolean(String(m.legalName || '').trim())
  const hasCompanyDoc = Boolean(m.businessRegDoc?.url || m.businessRegDoc?.path)

  const missingItems: string[] = []
  if (!hasIdDoc) {
    missingItems.push('Government-Issued Photo ID (Passport or Driver’s License)')
  }
  if (hasCompany && !hasCompanyDoc) {
    missingItems.push('Company / Business Registration Document')
  }

  return {
    hasIdDoc,
    hasCompany,
    hasCompanyDoc,
    needsReminder: missingItems.length > 0,
    missingItems,
  }
}

export interface OnboardingAutomationSummary {
  scanned15m: number
  missingDocsSent: number
  scanned24h: number
  managementSent: number
}

/**
 * Background sweep invoked every 5 minutes by cron.service.ts:
 *  1) 15+ minutes post-registration: checks PGX direct merchants for missing ID / company docs
 *     and sends a Welcome + Upload Documents reminder once.
 *  2) 24+ hours post-registration: sends a Management follow-up email if there is still
 *     no progression to Live / Approved status.
 */
export async function runOnboardingFollowUpAutomation(
  now = new Date(),
  epochCutoff = ONBOARDING_AUTOMATION_EPOCH
): Promise<OnboardingAutomationSummary> {
  const summary: OnboardingAutomationSummary = {
    scanned15m: 0,
    missingDocsSent: 0,
    scanned24h: 0,
    managementSent: 0,
  }

  const fifteenMinsAgo = new Date(now.getTime() - FIFTEEN_MINUTES_MS)
  const twentyFourHoursAgo = new Date(now.getTime() - TWENTY_FOUR_HOURS_MS)

  // 1. 15-Minute Missing Documents Reminder (PGX direct merchants only; excludes white-label resellers)
  const missingDocCandidates = await Merchant.find({
    resellerId: 'admin_root',
    createdAt: { $gte: epochCutoff, $lte: fifteenMinsAgo },
    applicationStatus: { $nin: ['approved', 'rejected'] },
    accountMode: { $ne: 'live' },
    'onboardingEmails.missingDocsSentAt': { $exists: false },
    $or: [
      { 'onboardingEmails.missingDocsAttempts': { $exists: false } },
      { 'onboardingEmails.missingDocsAttempts': { $lt: MAX_EMAIL_ATTEMPTS } },
    ],
  })
    .select('_id fullName businessEmail refId legalName directorIdDoc businessRegDoc')
    .limit(50)

  summary.scanned15m = missingDocCandidates.length

  for (const m of missingDocCandidates) {
    const check = evaluateMerchantMinimumDocs(m)
    if (!check.needsReminder) continue

    const claimed = await Merchant.findOneAndUpdate(
      {
        _id: m._id,
        'onboardingEmails.missingDocsSentAt': { $exists: false },
      },
      {
        $set: { 'onboardingEmails.missingDocsSentAt': now },
        $inc: { 'onboardingEmails.missingDocsAttempts': 1 },
      },
      { new: true }
    )
    if (!claimed) continue

    const sent = await sendMissingDocsReminderEmail({
      email: claimed.businessEmail,
      name: claimed.fullName,
      refId: claimed.refId,
      missingItems: check.missingItems,
    })

    if (!sent) {
      await Merchant.updateOne(
        { _id: m._id },
        { $unset: { 'onboardingEmails.missingDocsSentAt': '' } }
      )
      continue
    }

    summary.missingDocsSent++

    await Notification.create({
      merchantId: claimed._id,
      senderRole: 'system',
      senderName: 'PGX Onboarding Team',
      title: 'Please Upload Your Verification Documents',
      content: `We sent a reminder to ${claimed.businessEmail}. Please upload: ${check.missingItems.join(', ')}.`,
      type: 'document',
    }).catch(() => {})

    emitToMerchant(String(claimed._id), WS_EVENTS.NEW_NOTIFICATION, {
      title: 'Please Upload Your Verification Documents',
      message: `Please upload ${check.missingItems.join(' & ')} to complete verification.`,
      type: 'document',
    })
  }

  // 2. 24-Hour Management Follow-Up (PGX direct merchants still not Approved / Live)
  const managementCandidates = await Merchant.find({
    resellerId: 'admin_root',
    createdAt: { $gte: epochCutoff, $lte: twentyFourHoursAgo },
    applicationStatus: { $nin: ['approved', 'rejected'] },
    accountMode: { $ne: 'live' },
    'onboardingEmails.managementFollowUpSentAt': { $exists: false },
    $or: [
      { 'onboardingEmails.managementFollowUpAttempts': { $exists: false } },
      { 'onboardingEmails.managementFollowUpAttempts': { $lt: MAX_EMAIL_ATTEMPTS } },
    ],
  })
    .select('_id fullName businessEmail refId legalName directorIdDoc businessRegDoc')
    .limit(50)

  summary.scanned24h = managementCandidates.length

  for (const m of managementCandidates) {
    const check = evaluateMerchantMinimumDocs(m)
    const claimed = await Merchant.findOneAndUpdate(
      {
        _id: m._id,
        'onboardingEmails.managementFollowUpSentAt': { $exists: false },
      },
      {
        $set: { 'onboardingEmails.managementFollowUpSentAt': now },
        $inc: { 'onboardingEmails.managementFollowUpAttempts': 1 },
      },
      { new: true }
    )
    if (!claimed) continue

    const sent = await sendManagementFollowUpEmail({
      email: claimed.businessEmail,
      name: claimed.fullName,
      refId: claimed.refId,
      legalName: claimed.legalName,
      hasDocs: !check.needsReminder,
    })

    if (!sent) {
      await Merchant.updateOne(
        { _id: m._id },
        { $unset: { 'onboardingEmails.managementFollowUpSentAt': '' } }
      )
      continue
    }

    summary.managementSent++

    await Notification.create({
      merchantId: claimed._id,
      senderRole: 'admin',
      senderName: 'PGX Gateway Management',
      title: 'Management Follow-Up: Ready to Assist You Going Live',
      content: 'We noticed no update on your profile going live. Let us know what is stopping you from proceeding so management can assist.',
      type: 'system',
    }).catch(() => {})

    emitToMerchant(String(claimed._id), WS_EVENTS.NEW_NOTIFICATION, {
      title: 'Management Follow-Up: Ready to Assist You Going Live',
      message: 'Let us know what is stopping you from going live — management is ready to assist.',
      type: 'system',
    })
  }

  return summary
}
