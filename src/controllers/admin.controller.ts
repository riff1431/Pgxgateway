import crypto from 'crypto'
import bcrypt from 'bcryptjs'
import { AdminRequest } from '../middleware/admin.middleware.js'
import { Request, Response, NextFunction } from 'express'
import { config } from '../config/env.js'
import { signToken } from '../utils/jwt.js'
import { Merchant, generateMerchantRefId } from '../models/Merchant.js'
import { Notification } from '../models/Notification.js'
import { SystemConfig, VALID_BRIDGE_PROFILES } from '../models/SystemConfig.js'
import { ResellerConfig } from '../models/ResellerConfig.js'
import { Transaction } from '../models/Transaction.js'
import { Lead } from '../models/Lead.js'
import { Invoice } from '../models/Invoice.js'
import { SetupMessage } from '../models/SetupMessage.js'
import { emitToMerchant, emitToAdmins, isRoomConnected, WS_EVENTS } from '../services/socket.service.js'
import { sendEmail } from '../services/email.service.js'
import { DEFAULT_BRIDGE_ALERT_EMAIL } from '../services/bridgeAlert.service.js'
import { uploadBufferToCloudinary } from '../config/cloudinary.js'
import { syncMerchantMessageActivity } from '../utils/merchantActivity.js'
import { triggerManualSubscriptionCycle, runDailyReserveAndHoldEvaluation } from '../services/cron.service.js'
import {
  executeMerchantMonthlyCharge,
  evaluateMonthlyMaintenanceGraceAndSuspensions,
  resolveEffectiveMonthlyFee,
  resolveMerchantLiveAnchorDate,
  resolveMerchantNextMonthlyDueDate,
  THIRTY_DAYS_MS,
} from '../services/subscription.service.js'
import {
  createNowPaymentsPayout,
  getNowPaymentsCustodyBalance,
  runAutomatedNowPaymentsPayoutCycle,
  verifyNowPaymentsPayout,
} from '../services/nowpayments.service.js'
import {
  bridgeToConfigKey,
  getEnabledBridgesForMerchant,
  parseOfferRateString,
  sanitizeGatewayConfigs,
  syncOfferFromPrimaryGatewayRule,
  syncPrimaryGatewayRuleFromOffer,
} from '../utils/gatewayRules.js'
import { buildRedactedOffer } from '../utils/merchantVisibility.js'
import { hasSubmittedCryptoPayment, isSetupPaymentPendingStatus, parseSetupFeeUSD, resolveMerchantSetupFeeAccounting } from '../utils/setupFee.js'
import { buildPaymentDueSchedule, normalizeLedgerTransactionFees } from '../utils/ledgerMath.js'
import { reconcilePendingIfStale } from './webhook.controller.js'
import { initiateSetupBridgeCheckout } from './setup.controller.js'

function sanitizeCryptoPaymentForResponse(doc: Record<string, any>): void {
  if (!doc.cryptoPayment) return
  if (!hasSubmittedCryptoPayment(doc.cryptoPayment)) {
    delete doc.cryptoPayment
    return
  }
  const amt = doc.cryptoPayment.amount
  if (amt === 450 || amt === undefined || amt === null) {
    doc.cryptoPayment.amount = 999
  }
}

/**
 * Attaches the resolved setup-fee accounting view (independent of Live status) to an admin-facing merchant payload.
 */
function attachSetupFeeAccounting(doc: Record<string, any>): void {
  const acc = resolveMerchantSetupFeeAccounting(doc)
  doc.resolvedSetupFeePaid = acc.isPaid
  doc.resolvedSetupFeeAmount = acc.countedAmountUSD
}

// Admin / Reseller / Super Admin Login
export async function adminLogin(req: Request, res: Response, next: NextFunction) {
  try {
    const { email, password } = req.body

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        message: 'Please provide admin email and password.',
      })
    }

    const normalizedEmail = email.toLowerCase().trim()

    // 1. Super Admin authentication
    if (normalizedEmail === config.superAdmin.email.toLowerCase()) {
      if (password !== config.superAdmin.password) {
        return res.status(401).json({
          success: false,
          message: 'Invalid administrative credentials.',
        })
      }

      const token = signToken({
        id: 'super_admin_root',
        email: normalizedEmail,
        role: 'super_admin',
      })

      return res.status(200).json({
        success: true,
        message: 'Super Administrator authenticated successfully.',
        token,
        admin: {
          email: normalizedEmail,
          role: 'super_admin',
          name: 'Super Administrator',
        },
      })
    }

    // 2. Root Admin authentication (Fallback / Primary Client)
    if (normalizedEmail === config.admin.email.toLowerCase()) {
      if (password !== config.admin.password) {
        return res.status(401).json({
          success: false,
          message: 'Invalid administrative credentials.',
        })
      }

      const token = signToken({
        id: 'admin_root',
        email: normalizedEmail,
        role: 'admin',
        resellerId: 'admin_root',
      })

      return res.status(200).json({
        success: true,
        message: 'Administrator authenticated successfully.',
        token,
        admin: {
          email: normalizedEmail,
          role: 'admin',
          name: 'Primary Gateway Administrator',
          resellerId: 'admin_root',
        },
      })
    }

    // 3. Dynamic Provisioned Reseller Authentication from Database
    const reseller = await ResellerConfig.findOne({
      $or: [
        { email: normalizedEmail },
        ...(normalizedEmail === 'ceo@arxopay.com' ? [{ resellerId: 'ARXO' }] : []),
      ],
    }).select('+passwordHash')
    if (reseller) {
      if (reseller.status === 'suspended') {
        return res.status(403).json({
          success: false,
          message: 'Your reseller tenant account has been suspended. Please contact platform administration.',
        })
      }

      if (!reseller.passwordHash) {
        return res.status(401).json({
          success: false,
          message: 'Account password has not been initialized. Please contact platform administration.',
        })
      }

      const isMatch = await bcrypt.compare(password, reseller.passwordHash)
      if (!isMatch) {
        return res.status(401).json({
          success: false,
          message: 'Invalid administrative credentials.',
        })
      }

      const effectiveRole: 'admin' | 'super_admin' = reseller.role === 'super_admin' ? 'super_admin' : 'admin'
      const isSuperAdminAccount = effectiveRole === 'super_admin'

      const token = signToken({
        id: isSuperAdminAccount ? 'super_admin_root' : reseller.resellerId,
        email: reseller.email || normalizedEmail,
        role: effectiveRole,
        resellerId: isSuperAdminAccount ? 'super_admin_root' : reseller.resellerId,
      })

      return res.status(200).json({
        success: true,
        message: isSuperAdminAccount
          ? 'Super Administrator authenticated successfully.'
          : 'Reseller administrator authenticated successfully.',
        token,
        admin: {
          email: reseller.email || normalizedEmail,
          role: effectiveRole,
          name: reseller.name || (isSuperAdminAccount ? 'Super Administrator' : 'Reseller Partner'),
          ...(isSuperAdminAccount ? {} : { resellerId: reseller.resellerId }),
        },
      })
    }

    return res.status(401).json({
      success: false,
      message: 'Invalid administrative credentials.',
    })
  } catch (error) {
    next(error)
  }
}

const MERCHANT_STATUS_FILTERS: Record<string, Record<string, unknown>> = {
  without_live: { $nor: [{ accountMode: 'live', applicationStatus: { $ne: 'rejected' } }] },
  live: { accountMode: 'live', applicationStatus: { $ne: 'rejected' } },
  under_review: { applicationStatus: 'under_review', accountMode: { $ne: 'live' } },
  approved: { applicationStatus: 'approved', accountMode: { $ne: 'live' } },
  draft: { applicationStatus: 'draft', accountMode: { $ne: 'live' } },
  rejected: { applicationStatus: 'rejected' },
}

function combineConditions(
  baseConditions: Record<string, unknown>[],
  extra?: Record<string, unknown>
): Record<string, unknown> {
  const all = extra ? [...baseConditions, extra] : [...baseConditions]
  if (all.length === 0) return {}
  if (all.length === 1) return all[0]
  return { $and: all }
}

// Get Applications List with Filtering & Search
export async function getApplications(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const { status, search, unreadOnly, page = '1', limit = '20' } = req.query

    const andConditions: Record<string, unknown>[] = []

    // Multi-tenant scoping: Sub-resellers see only their merchants; Root Admin ('admin_root') & Super Admin can view all or filter by reseller
    if (req.admin?.role === 'admin' && req.admin.resellerId && req.admin.resellerId !== 'admin_root') {
      andConditions.push({ resellerId: req.admin.resellerId })
    } else if (req.query.resellerId && req.query.resellerId !== 'all') {
      const targetReseller = String(req.query.resellerId).trim()
      if (targetReseller.toLowerCase() === 'admin_root') {
        andConditions.push({
          $or: [
            { resellerId: 'admin_root' },
            { resellerId: { $exists: false } },
            { resellerId: null },
            { resellerId: '' },
          ],
        })
      } else {
        andConditions.push({
          resellerId: new RegExp(`^${targetReseller}$`, 'i'),
        })
      }
    }

    if (status && status !== 'all') {
      const cleanStatus = String(status).trim().toLowerCase()
      andConditions.push(MERCHANT_STATUS_FILTERS[cleanStatus] || { applicationStatus: status })
    }

    if (String(unreadOnly).toLowerCase() === 'true') {
      andConditions.push({ hasUnreadAdminMessage: true })
    }

    if (search && typeof search === 'string' && search.trim()) {
      const raw = search.trim()
      const escaped = raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const regex = new RegExp(escaped, 'i')
      const withoutAt = raw.replace(/^@+/, '').trim()
      const telegramRegex =
        withoutAt && withoutAt !== raw
          ? new RegExp(withoutAt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
          : regex
      const digitsOnly = raw.replace(/\D/g, '')
      const digitRegex =
        digitsOnly.length >= 4 ? new RegExp(digitsOnly.split('').join('[^\\d]*')) : null

      andConditions.push({
        $or: [
          { fullName: regex },
          { businessEmail: regex },
          { legalName: regex },
          { phone: regex },
          { whatsapp: regex },
          { telegram: regex },
          ...(telegramRegex !== regex ? [{ telegram: telegramRegex }] : []),
          { refId: regex },
          { website: regex },
          { websiteDomain: regex },
          ...(digitRegex ? [{ phone: digitRegex }, { whatsapp: digitRegex }] : []),
        ],
      })
    }

    const query = andConditions.length > 0 ? { $and: andConditions } : {}

    const isFetchAll = String(limit).toLowerCase() === 'all' || String(limit) === '0'
    const pageNum = isFetchAll ? 1 : Math.max(1, parseInt(page as string, 10) || 1)
    const limitNum = isFetchAll ? 0 : Math.max(1, parseInt(limit as string, 10) || 20)
    const skip = isFetchAll ? 0 : (pageNum - 1) * limitNum

    const findQuery = Merchant.find(query).sort({
      hasUnreadAdminMessage: -1,
      deskSortAt: -1,
      createdAt: -1,
    })
    if (!isFetchAll) {
      findQuery.skip(skip).limit(limitNum)
    }

    const [merchants, total] = await Promise.all([
      findQuery,
      Merchant.countDocuments(query),
    ])

    // Query unread message counts for each merchant sent by merchant that admin hasn't read
    const merchantIds = merchants.map((m) => m._id)
    const unreadAgg = await Notification.aggregate([
      {
        $match: {
          merchantId: { $in: merchantIds },
          senderRole: 'merchant',
          adminRead: { $ne: true },
        },
      },
      {
        $group: {
          _id: '$merchantId',
          count: { $sum: 1 },
        },
      },
    ])
    const unreadMap = new Map<string, number>()
    unreadAgg.forEach((u) => {
      unreadMap.set(String(u._id), u.count)
    })

    const sanitizedMerchants = merchants.map((m) => {
      const doc: any = m.toObject ? m.toObject() : { ...m }
      sanitizeCryptoPaymentForResponse(doc)
      attachSetupFeeAccounting(doc)
      doc.unreadMessagesCount = unreadMap.get(String(m._id)) || 0
      return doc
    })

    res.status(200).json({
      success: true,
      data: sanitizedMerchants,
      pagination: {
        total,
        page: pageNum,
        limit: isFetchAll ? total : limitNum,
        totalPages: isFetchAll ? 1 : Math.max(1, Math.ceil(total / limitNum)),
      },
    })
  } catch (error) {
    next(error)
  }
}

// Get Single Application by ID
export async function getApplicationById(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params

    const merchant = await Merchant.findById(id)
    if (!merchant) {
      return res.status(404).json({
        success: false,
        message: 'Merchant application not found.',
      })
    }

    // Multi-tenant check: sub-reseller can only view their own merchants
    const adminReq = req as AdminRequest
    if (adminReq.admin?.role === 'admin' && adminReq.admin.resellerId && adminReq.admin.resellerId !== 'admin_root') {
      if (merchant.resellerId !== adminReq.admin.resellerId) {
        return res.status(403).json({
          success: false,
          message: 'Access denied. You do not have permission to view merchants outside your reseller portfolio.',
        })
      }
    }

    const doc = merchant.toObject ? merchant.toObject() : { ...merchant }
    sanitizeCryptoPaymentForResponse(doc)
    attachSetupFeeAccounting(doc)

    res.status(200).json({
      success: true,
      data: doc,
    })
  } catch (error) {
    next(error)
  }
}

// Underwriting Decision: Approve / Reject / Update Offer (preserves existing status & offer.accepted when preserveStatus=true)
export async function reviewApplication(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const { id } = req.params
    const { status: requestedStatus, preserveStatus, offer, notes, approveMode, trialHours, assignedBridge, gatewayConfigs } = req.body

    const merchant = await Merchant.findById(id)
    if (!merchant) {
      return res.status(404).json({
        success: false,
        message: 'Merchant application not found.',
      })
    }

    const previousStatus = merchant.applicationStatus
    const keepExistingStatus = Boolean(preserveStatus || (!requestedStatus && offer && typeof offer === 'object'))
    const status = keepExistingStatus ? previousStatus : requestedStatus

    if (!keepExistingStatus && !['approved', 'rejected', 'under_review'].includes(status)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid status. Must be "approved", "rejected", or "under_review".',
      })
    }

    // Multi-tenant isolation: Sub-resellers can only review their own merchants
    if (req.admin?.role === 'admin' && req.admin.resellerId && req.admin.resellerId !== 'admin_root') {
      const adminReseller = String(req.admin.resellerId).toLowerCase().trim()
      const merchantReseller = String(merchant.resellerId || 'admin_root').toLowerCase().trim()
      const isArxoMatch =
        (adminReseller === 'arxo' || adminReseller === 'arxopay') &&
        (merchantReseller === 'arxo' || merchantReseller === 'arxopay' || merchant.refId?.toUpperCase().startsWith('ARXO-'))

      if (adminReseller !== merchantReseller && !isArxoMatch) {
        return res.status(403).json({
          success: false,
          message: 'Access denied. You do not have permission to review merchants outside your reseller portfolio.',
        })
      }
    }

    const statusChanged = previousStatus !== status
    merchant.applicationStatus = status
    const priorSetupAcc = resolveMerchantSetupFeeAccounting(merchant)

    // Ensure unique standardized refId is generated if missing
    if (!merchant.refId) {
      merchant.refId = await generateMerchantRefId(merchant.resellerId)
    }

    // Role-based Live Activation Gate: Sub-resellers can ONLY approve into 24h Trial
    const isSuperAdmin = req.admin?.role === 'super_admin' || req.admin?.resellerId === 'admin_root'
    const requestedMode = approveMode === 'live' ? 'live' : 'trial'
    const mode = isSuperAdmin ? requestedMode : 'trial'

    if (status === 'approved' && (!keepExistingStatus || Boolean(approveMode))) {
      if (mode === 'trial') {
        const duration = Number(trialHours) > 0 ? Number(trialHours) : 24
        merchant.accountMode = 'trial'
        merchant.trial = {
          isActive: true,
          startedAt: new Date(),
          expiresAt: new Date(Date.now() + duration * 3600 * 1000),
          trialDurationHours: duration,
          status: 'active',
          maxTestAmount: 100,
        }
      } else {
        const nowLive = new Date()
        merchant.accountMode = 'live'
        merchant.liveActivatedAt = merchant.liveActivatedAt || nowLive
        const effectiveMonthly = resolveEffectiveMonthlyFee(merchant as any)
        merchant.subscription = {
          ...(merchant.subscription || { autoRenew: true }),
          status: merchant.subscription?.status && merchant.subscription.status !== 'none' ? merchant.subscription.status : 'active',
          monthlyFee: effectiveMonthly,
          nextBillingDate:
            merchant.subscription?.nextBillingDate ||
            new Date(merchant.liveActivatedAt.getTime() + THIRTY_DAYS_MS),
          autoRenew: merchant.subscription?.autoRenew ?? true,
        }
        merchant.trial = {
          isActive: false,
          startedAt: merchant.trial?.startedAt,
          expiresAt: merchant.trial?.expiresAt,
          trialDurationHours: merchant.trial?.trialDurationHours || 24,
          status: 'converted',
          maxTestAmount: 100,
        }
        const effectiveSetupFee = parseSetupFeeUSD(offer?.setupFee ?? merchant.offer?.setupFee)
        if (effectiveSetupFee === 0) {
          merchant.setupFeePaid = true
          merchant.setupFeeAmount = 0
          if (isSetupPaymentPendingStatus(merchant.setupStatus)) {
            merchant.setupStatus = 'paid_setup'
          }
          merchant.setupPaidAt = merchant.setupPaidAt || new Date()
        } else if (typeof merchant.setupFeePaid !== 'boolean' && !priorSetupAcc.isPaid) {
          // Going Live does NOT imply the setup fee was paid; track it independently.
          merchant.setupFeePaid = false
        }

        if (merchant.liveActivationRequest && merchant.liveActivationRequest.status === 'pending') {
          merchant.liveActivationRequest.status = 'approved'
          merchant.liveActivationRequest.reviewedAt = new Date()
          merchant.liveActivationRequest.reviewedBy = req.admin?.email || 'Platform Super Admin'
        }

        // Initialize Arxopay wholesale 30-day maintenance cycle upon going live
        const isArxo = merchant.resellerId === 'ARXO' || merchant.refId?.startsWith('ARXO-')
        if (isArxo) {
          const nextDue = new Date(Date.now() + 30 * 24 * 3600 * 1000)
          merchant.arxopayWholesale = {
            setupFee: {
              amount: 1499,
              currency: merchant.arxopayWholesale?.setupFee?.currency || 'USDT',
              network: merchant.arxopayWholesale?.setupFee?.network || 'TRC-20',
              txHash: merchant.arxopayWholesale?.setupFee?.txHash || '',
              paidAt: merchant.arxopayWholesale?.setupFee?.paidAt || new Date(),
              status: 'verified',
            },
            monthlyMaintenance: {
              amount: 499,
              currency: merchant.arxopayWholesale?.monthlyMaintenance?.currency || 'USDT',
              network: merchant.arxopayWholesale?.monthlyMaintenance?.network || 'TRC-20',
              txHash: merchant.arxopayWholesale?.monthlyMaintenance?.txHash || '',
              lastPaidAt: merchant.arxopayWholesale?.monthlyMaintenance?.lastPaidAt,
              nextDueAt: merchant.arxopayWholesale?.monthlyMaintenance?.nextDueAt || nextDue,
              status: 'current',
            },
          }
        }
      }
    } else if (status === 'rejected') {
      merchant.accountMode = 'suspended'
    }

    const isPlatformRoot =
      req.admin?.role === 'super_admin' ||
      req.admin?.resellerId === 'admin_root' ||
      req.admin?.resellerId === 'super_admin_root'

    let offerWasProvided = false
    if (offer && typeof offer === 'object') {
      if (!isPlatformRoot && req.admin?.resellerId) {
        const resellerDoc = await ResellerConfig.findOne({ resellerId: req.admin.resellerId }).lean()
        const floorPct = resellerDoc?.pricing?.wholesalePct ?? resellerDoc?.feeSettings?.basePlatformFee ?? 9.0
        const floorFixed = resellerDoc?.pricing?.wholesaleFixedCents ?? 0
        const floorSetup = resellerDoc?.pricing?.setupFee ?? 0
        const floorMonthly = resellerDoc?.pricing?.monthlyFee ?? 0

        const parsedRate = parseOfferRateString(offer.rate || merchant.offer?.rate)
        if (parsedRate.ratePct !== undefined && parsedRate.ratePct < floorPct) {
          return res.status(400).json({
            success: false,
            message: `Merchant rate (${parsedRate.ratePct}%) cannot be lower than your locked wholesale floor (${floorPct}%).`,
          })
        }
        if (floorFixed > 0 && (parsedRate.fixedCents ?? 0) < floorFixed) {
          return res.status(400).json({
            success: false,
            message: `Per-transaction fixed fee (${parsedRate.fixedCents ?? 0}c) cannot be lower than your locked wholesale floor (${floorFixed}c).`,
          })
        }
        const rawSetupVal = parseSetupFeeUSD(
          offer.setupFee !== undefined ? String(offer.setupFee) : merchant.offer?.setupFee
        )
        if (floorSetup > 0 && rawSetupVal !== undefined && rawSetupVal < floorSetup) {
          return res.status(400).json({
            success: false,
            message: `Setup fee ($${rawSetupVal}) cannot be lower than your locked wholesale floor ($${floorSetup}).`,
          })
        }
        const rawMonthlyStr = offer.monthlyFee !== undefined ? String(offer.monthlyFee) : merchant.offer?.monthlyFee
        const rawMonthlyVal = rawMonthlyStr ? parseFloat(rawMonthlyStr.replace(/[^0-9.]/g, '')) : NaN
        if (floorMonthly > 0 && !isNaN(rawMonthlyVal) && rawMonthlyVal < floorMonthly) {
          return res.status(400).json({
            success: false,
            message: `Monthly fee ($${rawMonthlyVal}) cannot be lower than your locked wholesale floor ($${floorMonthly}).`,
          })
        }
      }

      const isNowAvailable = offer.isAvailable !== undefined ? Boolean(offer.isAvailable) : true
      const isSgxMerchant =
        merchant.resellerId === 'reseller_sgx_payments' ||
        String(merchant.resellerId || '').toLowerCase().includes('sgx')

      if (isSgxMerchant && isNowAvailable) {
        const nextRate = String(offer.rate ?? merchant.offer?.rate ?? '').trim()
        const nextSettlement = String(offer.settlement ?? merchant.offer?.settlement ?? '').trim()
        const nextReserve = String(offer.reserve ?? merchant.offer?.reserve ?? '').trim()
        if (!nextRate || !nextSettlement || !nextReserve) {
          return res.status(400).json({
            success: false,
            message: 'Please enter Rate, Settlement, and Reserve before sending the offer.',
          })
        }
      }

      offerWasProvided = true
      merchant.offer = {
        rate: isSgxMerchant
          ? String(offer.rate ?? merchant.offer?.rate ?? '').trim()
          : offer.rate || merchant.offer?.rate || '2.9% + $0.30',
        volume: isSgxMerchant
          ? String(offer.volume !== undefined ? offer.volume : (merchant.offer?.volume || '')).trim()
          : offer.volume || merchant.offer?.volume || 'Up to $250,000',
        settlement: isSgxMerchant
          ? String(offer.settlement ?? merchant.offer?.settlement ?? '').trim()
          : offer.settlement || merchant.offer?.settlement || 'Daily (Next Day)',
        reserve: isSgxMerchant
          ? String(offer.reserve ?? merchant.offer?.reserve ?? '').trim()
          : offer.reserve || merchant.offer?.reserve || '5% (90 Days)',
        setupFee: offer.setupFee !== undefined ? String(offer.setupFee).trim() : (merchant.offer?.setupFee || (isSgxMerchant ? '$0' : '$999')),
        monthlyFee: offer.monthlyFee !== undefined ? String(offer.monthlyFee).trim() : (merchant.offer?.monthlyFee || (isSgxMerchant ? '$0 / month' : '$99 / month')),
        isAvailable: isNowAvailable,
        accepted: offer.accepted !== undefined ? Boolean(offer.accepted) : (merchant.offer?.accepted || false),
        acceptedAt: merchant.offer?.acceptedAt || ((offer.accepted || merchant.offer?.accepted) ? new Date() : undefined),
      }

      // Automatically sync pending crypto payment amount & waived ($0) setup status
      const parsedSetupFee = parseSetupFeeUSD(merchant.offer.setupFee)
      if (parsedSetupFee !== undefined) {
        if (hasSubmittedCryptoPayment(merchant.cryptoPayment) && merchant.cryptoPayment?.status === 'pending') {
          merchant.cryptoPayment.amount = parsedSetupFee
        }
        if (parsedSetupFee === 0) {
          merchant.setupFeeAmount = 0
          if (
            isNowAvailable &&
            (merchant.offer.accepted || merchant.accountMode === 'live' || merchant.applicationStatus === 'approved')
          ) {
            merchant.setupFeePaid = true
            if (isSetupPaymentPendingStatus(merchant.setupStatus)) {
              merchant.setupStatus = 'paid_setup'
            }
            merchant.setupPaidAt = merchant.setupPaidAt || new Date()
          }
        }
      }

      // Automatically sync monthly subscription fee when updated in the offer
      if (merchant.subscription) {
        const parsedMonthly = parseFloat(String(merchant.offer.monthlyFee).replace(/[^0-9.]/g, ''))
        if (!isNaN(parsedMonthly) && parsedMonthly > 0) {
          merchant.subscription.monthlyFee = parsedMonthly
        }
      }

      // Sync single active gateway rule (fee %, flat fee, hold days, reserve) when applicable
      if (isNowAvailable && offer.syncGatewayRules !== false && gatewayConfigs === undefined) {
        syncPrimaryGatewayRuleFromOffer(merchant, merchant.offer)
        merchant.markModified('gatewayConfigs')
      }
    }

    if (isPlatformRoot && gatewayConfigs !== undefined) {
      const sanitized = sanitizeGatewayConfigs(gatewayConfigs)
      if (!sanitized) {
        return res.status(400).json({
          success: false,
          message: 'Invalid gatewayConfigs payload.',
        })
      }
      const enabledCount = VALID_BRIDGE_PROFILES.filter(
        (bridge) => Boolean(sanitized[bridgeToConfigKey(bridge)]?.enabled)
      ).length
      if (enabledCount === 0) {
        return res.status(400).json({
          success: false,
          message: 'At least one payment gateway must remain enabled for the merchant.',
        })
      }
      merchant.gatewayConfigs = sanitized
      merchant.markModified('gatewayConfigs')

      const preferredPrimary =
        assignedBridge && VALID_BRIDGE_PROFILES.includes(assignedBridge)
          ? assignedBridge
          : merchant.assignedBridge || 'marketplace'
      if (sanitized[bridgeToConfigKey(preferredPrimary)]?.enabled) {
        merchant.assignedBridge = preferredPrimary
      } else {
        merchant.assignedBridge = getEnabledBridgesForMerchant(merchant)[0]?.id || 'marketplace'
      }
      if (!offerWasProvided) {
        syncOfferFromPrimaryGatewayRule(merchant)
        merchant.markModified('offer')
      }
    } else if (isPlatformRoot && assignedBridge && VALID_BRIDGE_PROFILES.includes(assignedBridge)) {
      merchant.assignedBridge = assignedBridge
      if (!offerWasProvided) {
        syncOfferFromPrimaryGatewayRule(merchant)
        merchant.markModified('offer')
      }
    }

    await merchant.save()

    // Create In-App Notification for the Merchant
    let notifTitle = 'Application Status Updated'
    let notifContent = notes || `Your merchant application status is now ${status.toUpperCase()}.`
    const labels = [status === 'approved' ? (mode === 'trial' ? '24h Trial Active' : 'Live Approved') : status === 'rejected' ? 'Declined' : 'Underwriting']

    if (status === 'approved' && (!keepExistingStatus || statusChanged || Boolean(approveMode))) {
      if (mode === 'trial') {
        notifTitle = 'Application Approved & 24h Integration Trial Active! ⏳'
        notifContent =
          notes ||
          `Congratulations! Your merchant account for ${merchant.legalName || merchant.fullName} has been approved with a 24-Hour Integration Sandbox. Your Merchant Ref ID is ${merchant.refId}. Test your checkout now from the 'API & Integration' tab!`
        labels.push('Sandbox Live')
      } else {
        notifTitle = 'Application Fully Approved (Live Active)! 🎉'
        notifContent =
          notes ||
          `Congratulations! Your merchant account for ${merchant.legalName || merchant.fullName} is fully active for live payment processing. Your Merchant Ref ID is ${merchant.refId}.`
        labels.push('Offer Active')
      }
    } else if (offerWasProvided && merchant.offer?.isAvailable) {
      const offerSummary = [merchant.offer.rate, merchant.offer.volume].filter(Boolean).join(', ')
      if (merchant.offer.accepted) {
        notifTitle = 'Commercial Terms Updated 📋'
        notifContent =
          notes ||
          `Your processing schedule has been updated (${offerSummary}). Changes take effect immediately with no re-acceptance required.`
        labels.push('Terms Updated')
      } else {
        notifTitle = 'Processing Offer Submitted! 📋'
        notifContent =
          notes ||
          `Underwriting has generated your processing offer (${offerSummary}). Please view your offer and accept to proceed.`
        labels.push('Offer Available')
      }
    } else if (status === 'rejected') {
      merchant.accountMode = 'suspended'
      if (merchant.trial?.isActive || merchant.trial?.status === 'active') {
        merchant.trial = {
          ...merchant.trial,
          isActive: false,
          status: 'expired',
        }
      }
      notifTitle = 'Application Update'
      notifContent =
        notes ||
        'Your merchant application could not be approved at this time. Please contact our underwriting desk for assistance.'
      labels.push('Action Required')
    }

    const notification = await Notification.create({
      merchantId: merchant._id,
      senderRole: 'system',
      senderName: 'PGX Underwriting Team',
      title: notifTitle,
      content: notifContent,
      type: (status === 'approved' || (offerWasProvided && merchant.offer?.isAvailable)) ? 'offer' : 'compliance',
      priority: (status === 'approved' || (offerWasProvided && merchant.offer?.isAvailable)) ? 'high' : 'normal',
      labels,
      isRead: false,
    })

    const unreadCount = await Notification.countDocuments({
      merchantId: merchant._id,
      isRead: false,
    })

    // Instant Real-time WebSocket Emission to the Merchant's Room
    const merchantOfferForSocket = merchant.hideOfferAndLedger
      ? buildRedactedOffer(merchant.offer?.accepted)
      : merchant.offer

    if (statusChanged || !offerWasProvided) {
      emitToMerchant(String(merchant._id), WS_EVENTS.APPLICATION_UPDATED, {
        applicationStatus: merchant.applicationStatus,
        currentStep: merchant.currentStep,
        offer: merchantOfferForSocket,
        hideOfferAndLedger: Boolean(merchant.hideOfferAndLedger),
        accountMode: merchant.accountMode,
        trial: merchant.trial,
        refId: merchant.refId,
        timestamp: new Date().toISOString(),
      })
    }

    if (offerWasProvided) {
      emitToMerchant(String(merchant._id), WS_EVENTS.OFFER_UPDATED, {
        offer: merchantOfferForSocket,
        timestamp: new Date().toISOString(),
      })
    }

    emitToMerchant(String(merchant._id), WS_EVENTS.NEW_NOTIFICATION, {
      notification,
      unreadCount,
    })

    res.status(200).json({
      success: true,
      message:
        !statusChanged && offerWasProvided
          ? 'Processing offer updated seamlessly.'
          : `Merchant application ${status} successfully.`,
      data: merchant,
    })
  } catch (error) {
    next(error)
  }
}

// Extend Merchant 24-Hour Trial (+24h or specified hours)
export async function extendMerchantTrial(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const { id } = req.params
    const { hours = 24 } = req.body

    const merchant = await Merchant.findById(id)
    if (!merchant) {
      return res.status(404).json({ success: false, message: 'Merchant not found.' })
    }

    const extensionHours = Number(hours) > 0 ? Number(hours) : 24
    const now = Date.now()
    const currentExpiry = merchant.trial?.expiresAt ? new Date(merchant.trial.expiresAt).getTime() : now
    const baseTime = currentExpiry > now ? currentExpiry : now
    const newExpiresAt = new Date(baseTime + extensionHours * 3600 * 1000)

    merchant.accountMode = 'trial'
    merchant.trial = {
      isActive: true,
      startedAt: merchant.trial?.startedAt || new Date(),
      expiresAt: newExpiresAt,
      trialDurationHours: (merchant.trial?.trialDurationHours || 0) + extensionHours,
      status: 'active',
      maxTestAmount: merchant.trial?.maxTestAmount || 100,
    }

    await merchant.save()

    const notification = await Notification.create({
      merchantId: merchant._id,
      senderRole: 'system',
      senderName: 'PGX Underwriting Team',
      title: 'Integration Trial Extended! ⏳',
      content: `Your integration testing sandbox has been extended by ${extensionHours} hours. You now have until ${newExpiresAt.toUTCString()} to test your hosted checkout.`,
      type: 'compliance',
      priority: 'high',
      labels: ['Trial Extended'],
      isRead: false,
    })

    const unreadCount = await Notification.countDocuments({ merchantId: merchant._id, isRead: false })

    emitToMerchant(String(merchant._id), WS_EVENTS.APPLICATION_UPDATED, {
      applicationStatus: merchant.applicationStatus,
      accountMode: merchant.accountMode,
      trial: merchant.trial,
      refId: merchant.refId,
      timestamp: new Date().toISOString(),
    })

    emitToMerchant(String(merchant._id), WS_EVENTS.NEW_NOTIFICATION, {
      notification,
      unreadCount,
    })

    return res.status(200).json({
      success: true,
      message: `Trial extended by ${extensionHours} hours successfully.`,
      data: merchant,
    })
  } catch (error) {
    next(error)
  }
}

// Convert Merchant Directly to Live (Super Admin Authority Only)
export async function convertMerchantToLive(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const { id } = req.params

    const isSuperAdmin = req.admin?.role === 'super_admin' || req.admin?.resellerId === 'admin_root'
    if (!isSuperAdmin) {
      return res.status(403).json({
        success: false,
        message: 'Only Platform Super Administrator can authorize permanent Live account conversion. Please submit a Live Activation Request.',
      })
    }

    const merchant = await Merchant.findById(id)
    if (!merchant) {
      return res.status(404).json({ success: false, message: 'Merchant not found.' })
    }

    const priorSetupAccLive = resolveMerchantSetupFeeAccounting(merchant)
    const nowLiveAt = new Date()
    merchant.accountMode = 'live'
    merchant.liveActivatedAt = merchant.liveActivatedAt || nowLiveAt
    const effectiveMonthlyLive = resolveEffectiveMonthlyFee(merchant as any)
    merchant.subscription = {
      ...(merchant.subscription || { autoRenew: true }),
      status: merchant.subscription?.status && merchant.subscription.status !== 'none' ? merchant.subscription.status : 'active',
      monthlyFee: effectiveMonthlyLive,
      nextBillingDate:
        merchant.subscription?.nextBillingDate ||
        new Date(merchant.liveActivatedAt.getTime() + THIRTY_DAYS_MS),
      autoRenew: merchant.subscription?.autoRenew ?? true,
    }
    merchant.trial = {
      isActive: false,
      startedAt: merchant.trial?.startedAt,
      expiresAt: merchant.trial?.expiresAt,
      trialDurationHours: merchant.trial?.trialDurationHours || 24,
      status: 'converted',
      maxTestAmount: 100,
    }
    // Going Live does NOT imply the setup fee was paid; track it independently.
    if (typeof merchant.setupFeePaid !== 'boolean' && !priorSetupAccLive.isPaid) {
      merchant.setupFeePaid = false
    }

    if (merchant.liveActivationRequest && merchant.liveActivationRequest.status === 'pending') {
      merchant.liveActivationRequest.status = 'approved'
      merchant.liveActivationRequest.reviewedAt = new Date()
      merchant.liveActivationRequest.reviewedBy = req.admin?.email || 'Platform Super Admin'
    }

    // Initialize Arxopay wholesale 30-day maintenance cycle upon going live
    const isArxo = merchant.resellerId === 'ARXO' || merchant.refId?.startsWith('ARXO-')
    if (isArxo) {
      const nextDue = new Date(Date.now() + 30 * 24 * 3600 * 1000)
      merchant.arxopayWholesale = {
        setupFee: {
          amount: 1499,
          currency: merchant.arxopayWholesale?.setupFee?.currency || 'USDT',
          network: merchant.arxopayWholesale?.setupFee?.network || 'TRC-20',
          txHash: merchant.arxopayWholesale?.setupFee?.txHash || '',
          paidAt: merchant.arxopayWholesale?.setupFee?.paidAt || new Date(),
          status: 'verified',
        },
        monthlyMaintenance: {
          amount: 499,
          currency: merchant.arxopayWholesale?.monthlyMaintenance?.currency || 'USDT',
          network: merchant.arxopayWholesale?.monthlyMaintenance?.network || 'TRC-20',
          txHash: merchant.arxopayWholesale?.monthlyMaintenance?.txHash || '',
          lastPaidAt: merchant.arxopayWholesale?.monthlyMaintenance?.lastPaidAt,
          nextDueAt: merchant.arxopayWholesale?.monthlyMaintenance?.nextDueAt || nextDue,
          status: 'current',
        },
      }
    }

    await merchant.save()

    const notification = await Notification.create({
      merchantId: merchant._id,
      senderRole: 'system',
      senderName: 'PGX Underwriting Team',
      title: 'Account Converted to Full Live! 🚀',
      content: `Your merchant account for ${merchant.legalName || merchant.fullName} has been granted Full Live processing status with no volume limits.`,
      type: 'compliance',
      priority: 'high',
      labels: ['Live Processing'],
      isRead: false,
    })

    const unreadCount = await Notification.countDocuments({ merchantId: merchant._id, isRead: false })

    emitToMerchant(String(merchant._id), WS_EVENTS.APPLICATION_UPDATED, {
      applicationStatus: merchant.applicationStatus,
      accountMode: merchant.accountMode,
      trial: merchant.trial,
      setupStatus: merchant.setupStatus,
      liveActivationRequest: merchant.liveActivationRequest,
      refId: merchant.refId,
      timestamp: new Date().toISOString(),
    })

    emitToMerchant(String(merchant._id), WS_EVENTS.NEW_NOTIFICATION, {
      notification,
      unreadCount,
    })

    return res.status(200).json({
      success: true,
      message: 'Merchant converted to Live processing successfully.',
      data: merchant,
    })
  } catch (error) {
    next(error)
  }
}

// Request Live Activation (Sub-Reseller requests Super Admin sign-off)
export async function requestMerchantLiveActivation(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const { id } = req.params
    const { notes, txHash, currency = 'USDT', network = 'TRC-20' } = req.body

    const merchant = await Merchant.findById(id)
    if (!merchant) {
      return res.status(404).json({ success: false, message: 'Merchant application not found.' })
    }

    // Portfolio scoping: Resellers can only request for their own sub-merchants
    if (req.admin?.role === 'admin' && req.admin.resellerId && req.admin.resellerId !== 'admin_root') {
      const adminReseller = String(req.admin.resellerId).toLowerCase().trim()
      const merchantReseller = String(merchant.resellerId || 'admin_root').toLowerCase().trim()
      const isArxoMatch =
        (adminReseller === 'arxo' || adminReseller === 'arxopay') &&
        (merchantReseller === 'arxo' || merchantReseller === 'arxopay' || merchant.refId?.toUpperCase().startsWith('ARXO-'))

      if (adminReseller !== merchantReseller && !isArxoMatch) {
        return res.status(403).json({ success: false, message: 'Unauthorized. Merchant belongs to another partner portfolio.' })
      }
    }

    if (merchant.accountMode === 'live') {
      return res.status(400).json({ success: false, message: 'Merchant is already active in permanent Live mode.' })
    }

    merchant.liveActivationRequest = {
      isRequested: true,
      requestedAt: new Date(),
      requestedByResellerId: req.admin?.resellerId || merchant.resellerId || 'reseller',
      notes: notes || (txHash ? `Arxopay paid $1499 Go-Live Setup Fee via ${currency} (${network}). TxID: ${txHash}` : 'Partner requested full live processing after trial verification.'),
      status: 'pending',
    }

    // If txHash or Arxopay merchant, record setup crypto payment
    const isArxo = merchant.resellerId === 'ARXO' || merchant.refId?.startsWith('ARXO-')
    if (txHash || isArxo) {
      merchant.arxopayWholesale = {
        ...merchant.arxopayWholesale,
        setupFee: {
          amount: 1499,
          currency: currency || 'USDT',
          network: network || 'TRC-20',
          txHash: String(txHash || '').trim(),
          paidAt: new Date(),
          status: txHash ? 'pending' : 'none',
        },
      }
    }

    await merchant.save()

    const notification = await Notification.create({
      merchantId: merchant._id,
      senderRole: 'system',
      senderName: 'PGX Underwriting Team',
      title: 'Live Activation Request Submitted! ⚡',
      content: `A permanent live processing request for ${merchant.legalName || merchant.fullName} has been submitted for Super Admin review. Expected turnaround SLA: <24 hours.`,
      type: 'compliance',
      priority: 'high',
      labels: ['Live Requested'],
      isRead: false,
    })

    const unreadCount = await Notification.countDocuments({ merchantId: merchant._id, isRead: false })

    emitToMerchant(String(merchant._id), WS_EVENTS.APPLICATION_UPDATED, {
      applicationStatus: merchant.applicationStatus,
      accountMode: merchant.accountMode,
      trial: merchant.trial,
      liveActivationRequest: merchant.liveActivationRequest,
      refId: merchant.refId,
      timestamp: new Date().toISOString(),
    })

    emitToMerchant(String(merchant._id), WS_EVENTS.NEW_NOTIFICATION, {
      notification,
      unreadCount,
    })

    emitToAdmins(WS_EVENTS.APPLICATION_UPDATED, {
      merchantId: String(merchant._id),
      refId: merchant.refId,
      resellerId: merchant.resellerId,
      liveActivationRequest: merchant.liveActivationRequest,
      timestamp: new Date().toISOString(),
    })

    const partnerLabel = req.admin?.resellerId || merchant.resellerId || 'Reseller'
    const merchantLabel = merchant.legalName || merchant.fullName || 'Merchant'
    const notesText = merchant.liveActivationRequest?.notes || 'None'
    const escapeHtml = (val: string) =>
      String(val || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')

    void (async () => {
      try {
        const sysCfg = await SystemConfig.findOne().select('stripeRotator.alertEmail').lean().catch(() => null)
        const alertInbox = String(sysCfg?.stripeRotator?.alertEmail || '').trim() || DEFAULT_BRIDGE_ALERT_EMAIL
        const superAdminInbox = String(config.superAdmin?.email || '').trim()

        const seen = new Set<string>()
        const recipients: string[] = []
        for (const candidate of [alertInbox, superAdminInbox]) {
          if (!candidate) continue
          const key = candidate.toLowerCase()
          if (seen.has(key)) continue
          seen.add(key)
          recipients.push(candidate)
        }

        const subject = `[PGX Admin] Live Activation Requested: ${merchantLabel} (${merchant.refId})`
        const html = `
          <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background:#040714;color:#e2e8f0;padding:24px 12px;">
            <div style="max-width:600px;margin:0 auto;background:#070d24;border:1px solid rgba(0,240,255,0.28);border-radius:14px;padding:24px;">
              <h2 style="margin:0 0 12px 0;color:#ffffff;">Live Activation Request</h2>
              <p style="margin:0 0 14px 0;color:#cbd5e1;font-size:14px;line-height:1.6;">
                Partner <strong>${escapeHtml(partnerLabel)}</strong> requested <strong>Go Live (Live Activation)</strong> for merchant <strong>${escapeHtml(merchantLabel)}</strong>.
              </p>
              <table style="width:100%;border-collapse:collapse;background:#040819;border:1px solid rgba(255,255,255,0.08);border-radius:8px;overflow:hidden;font-size:13px;">
                <tr><td style="padding:8px 12px;color:#94a3b8;">Partner</td><td style="padding:8px 12px;color:#f8fafc;">${escapeHtml(partnerLabel)}</td></tr>
                <tr><td style="padding:8px 12px;color:#94a3b8;">Merchant</td><td style="padding:8px 12px;color:#f8fafc;">${escapeHtml(merchantLabel)}</td></tr>
                <tr><td style="padding:8px 12px;color:#94a3b8;">Ref ID</td><td style="padding:8px 12px;color:#f8fafc;">${escapeHtml(merchant.refId || '')}</td></tr>
                <tr><td style="padding:8px 12px;color:#94a3b8;">Merchant Email</td><td style="padding:8px 12px;color:#f8fafc;">${escapeHtml(merchant.businessEmail || '')}</td></tr>
                <tr><td style="padding:8px 12px;color:#94a3b8;">Notes</td><td style="padding:8px 12px;color:#f8fafc;">${escapeHtml(notesText)}</td></tr>
              </table>
              <p style="margin:16px 0 0 0;font-size:12px;color:#94a3b8;">
                Review and approve this request in <strong>SuperAdmin &rarr; Underwriting Desk</strong>.
              </p>
            </div>
          </div>
        `
        const text = [
          'PGX GATEWAY — LIVE ACTIVATION REQUEST',
          `Partner: ${partnerLabel}`,
          `Merchant: ${merchantLabel}`,
          `Ref ID: ${merchant.refId}`,
          `Email: ${merchant.businessEmail}`,
          `Notes: ${notesText}`,
        ].join('\n')

        const results = await Promise.all(
          recipients.map(async (to) => {
            const res = await sendEmail({ to, subject, html, text })
            if (!res.success) {
              console.warn(`[Live Activation Email] Failed to send to ${to}: ${res.error}`)
            }
            return res
          })
        )
        const sentCount = results.filter((r) => r.success).length
        console.log(`[Live Activation Email] Dispatched ${sentCount}/${recipients.length} email(s) for ${merchant.refId} (${partnerLabel})`)
      } catch (err: any) {
        console.warn(`[Live Activation Email] Error dispatching notification for ${merchant.refId}: ${err?.message || err}`)
      }
    })()

    return res.status(200).json({
      success: true,
      message: 'Live activation request submitted successfully. Super Admin review turnaround is within 24 hours.',
      data: merchant,
    })
  } catch (error) {
    next(error)
  }
}

// Submit Arxopay Monthly Maintenance Crypto Payment ($499 via Crypto)
export async function submitMonthlyCryptoPayment(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const { id } = req.params
    const { txHash, currency = 'USDT', network = 'TRC-20' } = req.body

    if (!txHash) {
      return res.status(400).json({ success: false, message: 'Transaction Hash (TxID) is required.' })
    }

    const merchant = await Merchant.findById(id)
    if (!merchant) {
      return res.status(404).json({ success: false, message: 'Merchant not found.' })
    }

    // Portfolio scoping: Resellers can only submit for their own sub-merchants
    if (req.admin?.role === 'admin' && req.admin.resellerId && req.admin.resellerId !== 'admin_root') {
      const adminReseller = String(req.admin.resellerId).toLowerCase().trim()
      const merchantReseller = String(merchant.resellerId || 'admin_root').toLowerCase().trim()
      const isArxoMatch =
        (adminReseller === 'arxo' || adminReseller === 'arxopay') &&
        (merchantReseller === 'arxo' || merchantReseller === 'arxopay' || merchant.refId?.toUpperCase().startsWith('ARXO-'))

      if (adminReseller !== merchantReseller && !isArxoMatch) {
        return res.status(403).json({ success: false, message: 'Unauthorized. Merchant belongs to another partner portfolio.' })
      }
    }

    const currentNextDue = merchant.arxopayWholesale?.monthlyMaintenance?.nextDueAt
    const baseDate = currentNextDue && new Date(currentNextDue) > new Date() ? new Date(currentNextDue) : new Date()
    const nextDueAt = new Date(baseDate.getTime() + 30 * 24 * 3600 * 1000)

    merchant.arxopayWholesale = {
      ...merchant.arxopayWholesale,
      monthlyMaintenance: {
        amount: 499,
        currency,
        network,
        txHash: String(txHash).trim(),
        lastPaidAt: new Date(),
        nextDueAt,
        status: 'pending_verification',
      },
    }

    await merchant.save()

    return res.status(200).json({
      success: true,
      message: 'Monthly maintenance payment of $499 submitted for verification. Next cycle set.',
      monthlyMaintenance: merchant.arxopayWholesale.monthlyMaintenance,
    })
  } catch (error) {
    next(error)
  }
}

// Super Admin rejects Live Activation Request with reason
export async function rejectMerchantLiveActivation(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const { id } = req.params
    const { reason } = req.body

    const isSuperAdmin = req.admin?.role === 'super_admin' || req.admin?.resellerId === 'admin_root'
    if (!isSuperAdmin) {
      return res.status(403).json({ success: false, message: 'Only Super Admin can decline live activation requests.' })
    }

    const merchant = await Merchant.findById(id)
    if (!merchant) {
      return res.status(404).json({ success: false, message: 'Merchant not found.' })
    }

    if (merchant.liveActivationRequest) {
      merchant.liveActivationRequest.status = 'rejected'
      merchant.liveActivationRequest.reviewedAt = new Date()
      merchant.liveActivationRequest.reviewedBy = req.admin?.email || 'Platform Super Admin'
      merchant.liveActivationRequest.rejectionReason = reason || 'Declined due to underwriting policy.'
    }

    await merchant.save()

    return res.status(200).json({
      success: true,
      message: 'Live activation request declined.',
      data: merchant,
    })
  } catch (error) {
    next(error)
  }
}

// Disable / Suspend or Re-enable a Merchant Account (Super Admin Only)
export async function toggleMerchantSuspension(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const { id } = req.params
    const { suspend, reason } = req.body as { suspend?: boolean; reason?: string }

    if (typeof suspend !== 'boolean') {
      return res.status(400).json({
        success: false,
        message: 'Provide boolean "suspend" (true to disable, false to re-enable).',
      })
    }

    const merchant = await Merchant.findById(id)
    if (!merchant) {
      return res.status(404).json({
        success: false,
        message: 'Merchant application not found.',
      })
    }

    const cleanReason =
      typeof reason === 'string' && reason.trim()
        ? reason.trim()
        : 'Disabled by platform administrator.'

    if (suspend) {
      merchant.accountMode = 'suspended'
      if (merchant.trial?.isActive || merchant.trial?.status === 'active') {
        merchant.trial = {
          ...merchant.trial,
          isActive: false,
          status: 'expired',
        }
      }
    } else {
      merchant.accountMode = merchant.liveActivatedAt ? 'live' : 'trial'
      if (merchant.applicationStatus === 'rejected') {
        merchant.applicationStatus = 'approved'
      }
    }

    await merchant.save()

    const notification = await Notification.create({
      merchantId: merchant._id,
      senderRole: 'system',
      senderName: 'PGX Underwriting Team',
      title: suspend ? 'Account Suspended / Disabled' : 'Account Re-enabled',
      content: suspend
        ? cleanReason
        : 'Your merchant processing access has been re-enabled by platform administration.',
      type: 'compliance',
      priority: 'high',
      labels: [suspend ? 'Suspended' : 'Active'],
      isRead: false,
    })

    const unreadCount = await Notification.countDocuments({
      merchantId: merchant._id,
      isRead: false,
    })

    emitToMerchant(String(merchant._id), WS_EVENTS.APPLICATION_UPDATED, {
      applicationStatus: merchant.applicationStatus,
      accountMode: merchant.accountMode,
      trial: merchant.trial,
      refId: merchant.refId,
      timestamp: new Date().toISOString(),
    })
    emitToMerchant(String(merchant._id), WS_EVENTS.NEW_NOTIFICATION, {
      notification,
      unreadCount,
    })
    emitToAdmins(WS_EVENTS.APPLICATION_UPDATED, {
      merchantId: String(merchant._id),
      refId: merchant.refId,
      applicationStatus: merchant.applicationStatus,
      accountMode: merchant.accountMode,
      timestamp: new Date().toISOString(),
    })

    return res.status(200).json({
      success: true,
      message: suspend
        ? `Merchant ${merchant.legalName || merchant.fullName} disabled successfully.`
        : `Merchant ${merchant.legalName || merchant.fullName} re-enabled successfully.`,
      data: merchant,
    })
  } catch (error) {
    next(error)
  }
}

// Delete Merchant Application & Cascade Associated Records (Test Account Cleanup)
export async function deleteMerchantApplication(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const { id } = req.params

    const merchant = await Merchant.findById(id)
    if (!merchant) {
      return res.status(404).json({
        success: false,
        message: 'Merchant application not found.',
      })
    }

    // Multi-tenant scoping: Resellers can only delete merchants belonging to their own tenant; Root Admin & Super Admin can delete all
    if (req.admin?.role === 'admin' && req.admin.resellerId && req.admin.resellerId !== 'admin_root') {
      const adminReseller = String(req.admin.resellerId).toLowerCase().trim()
      const merchantReseller = String(merchant.resellerId || 'admin_root').toLowerCase().trim()
      const isArxoMatch =
        (adminReseller === 'arxo' || adminReseller === 'arxopay') &&
        (merchantReseller === 'arxo' || merchantReseller === 'arxopay' || merchant.refId?.toUpperCase().startsWith('ARXO-'))

      if (adminReseller !== merchantReseller && !isArxoMatch) {
        return res.status(403).json({
          success: false,
          message: 'Access denied: You can only delete merchant applications within your assigned reseller tenant.',
        })
      }
    }

    const merchantRef = merchant.refId || merchant.legalName || merchant.fullName || id

    // Cascade delete related records across all collections in parallel
    await Promise.allSettled([
      Invoice.deleteMany({ merchantId: id }),
      Transaction.deleteMany({ $or: [{ merchantId: id }, { merchantId: String(id) }, { merchantRefId: merchant.refId }] }),
      Notification.deleteMany({ merchantId: id }),
      SetupMessage.deleteMany({ merchantId: id }),
    ])

    await Merchant.findByIdAndDelete(id)

    // Notify connected admin sessions via WebSocket to refresh tables
    emitToAdmins(WS_EVENTS.APPLICATION_UPDATED, {
      action: 'deleted',
      merchantId: id,
      timestamp: new Date().toISOString(),
    })

    return res.status(200).json({
      success: true,
      message: `Merchant application (${merchantRef}) and all associated records have been permanently deleted.`,
    })
  } catch (error) {
    next(error)
  }
}

// Admin Metrics & Stats — multi-tenant scoped for resellers
export async function getAdminStats(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const andConditions: Record<string, unknown>[] = []

    // Multi-tenant scoping: Sub-resellers see only their transactions/merchants; Root Admin & Super Admin see all or filtered
    if (req.admin?.role === 'admin' && req.admin.resellerId && req.admin.resellerId !== 'admin_root') {
      andConditions.push({ resellerId: req.admin.resellerId })
    } else if (req.query.resellerId && req.query.resellerId !== 'all') {
      const targetReseller = String(req.query.resellerId).trim()
      if (targetReseller.toLowerCase() === 'admin_root') {
        andConditions.push({
          $or: [
            { resellerId: 'admin_root' },
            { resellerId: { $exists: false } },
            { resellerId: null },
            { resellerId: '' },
          ],
        })
      } else {
        andConditions.push({
          resellerId: new RegExp(`^${targetReseller}$`, 'i'),
        })
      }
    }

    const scope = andConditions.length > 0 ? { $and: andConditions } : {}

    const [
      total,
      withoutLive,
      pending,
      approved,
      live,
      draft,
      rejected,
      unreadMerchants,
    ] = await Promise.all([
      Merchant.countDocuments(scope),
      Merchant.countDocuments(combineConditions(andConditions, MERCHANT_STATUS_FILTERS.without_live)),
      Merchant.countDocuments(combineConditions(andConditions, MERCHANT_STATUS_FILTERS.under_review)),
      Merchant.countDocuments(combineConditions(andConditions, MERCHANT_STATUS_FILTERS.approved)),
      Merchant.countDocuments(combineConditions(andConditions, MERCHANT_STATUS_FILTERS.live)),
      Merchant.countDocuments(combineConditions(andConditions, MERCHANT_STATUS_FILTERS.draft)),
      Merchant.countDocuments(combineConditions(andConditions, MERCHANT_STATUS_FILTERS.rejected)),
      Merchant.countDocuments(combineConditions(andConditions, { hasUnreadAdminMessage: true })),
    ])

    res.status(200).json({
      success: true,
      data: {
        totalMerchants: total,
        withoutLive,
        pendingReview: pending,
        approved,
        live,
        draft,
        rejected,
        unreadMerchants,
      },
    })
  } catch (error) {
    next(error)
  }
}

function normalizeHostname(raw: unknown): string {
  const s = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .split('/')[0]
    .split(':')[0]
    .replace(/^www\./, '')
  return s
}

function normalizeResellerDomains(raw: unknown): string[] {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : []
  const out = new Set<string>()
  for (const item of list) {
    const clean = normalizeHostname(item)
    if (clean && clean.includes('.')) out.add(clean)
  }
  return Array.from(out)
}

// Get Public Branding (host-aware for white-label reseller domains)
export async function getPublicBranding(req: Request, res: Response, next: NextFunction) {
  try {
    let configDoc = await SystemConfig.findOne()
    if (!configDoc) {
      configDoc = await SystemConfig.create({
        siteName: 'PGX Gateway',
        logoUrl: '',
        faviconUrl: '/favicon.svg',
        supportEmail: 'support@pgxgateway.com',
        supportPhone: '+1 (800) 749-4283',
        supportTelegram: '@pgxsupport',
        supportWhatsapp: '+1 (437) 577-8785',
      })
    }

    const rawHost =
      (typeof req.query.host === 'string' && req.query.host) ||
      (typeof req.headers['x-forwarded-host'] === 'string' && req.headers['x-forwarded-host']) ||
      req.headers.host ||
      ''
    const cleanHost = normalizeHostname(rawHost)

    let matchedReseller: any = null
    if (cleanHost && cleanHost !== 'pgxgateway.com' && cleanHost !== 'localhost' && cleanHost !== '127.0.0.1') {
      matchedReseller = await ResellerConfig.findOne({
        status: 'active',
        domains: cleanHost,
      })
        .select('resellerId name branding')
        .lean()
    }

    const isWhiteLabelDomain = Boolean(matchedReseller)
    const rb = matchedReseller?.branding || {}

    res.status(200).json({
      success: true,
      data: {
        isWhiteLabelDomain,
        resellerId: matchedReseller?.resellerId || undefined,
        siteName: rb.siteName || matchedReseller?.name || configDoc.siteName,
        logoUrl: rb.logoUrl !== undefined && rb.logoUrl !== '' ? rb.logoUrl : configDoc.logoUrl,
        faviconUrl: rb.faviconUrl || configDoc.faviconUrl,
        primaryColor: rb.primaryColor || undefined,
        supportEmail: rb.supportEmail || configDoc.supportEmail,
        supportPhone: rb.supportPhone || configDoc.supportPhone,
        supportTelegram: rb.supportTelegram || configDoc.supportTelegram,
        supportWhatsapp: rb.supportWhatsapp || configDoc.supportWhatsapp,
        updatedAt: configDoc.updatedAt,
        onePayCheckout: {
          customCheckoutEnabled: Boolean(configDoc.onePay?.customCheckoutEnabled),
          checkoutApiBase: configDoc.onePay?.customCheckoutApiBase || 'https://pay.pgxgateway.com/api',
        },
      },
    })
  } catch (error) {
    next(error)
  }
}

// Get System Branding & Settings
export async function getSystemConfig(req: Request, res: Response, next: NextFunction) {
  return getPublicBranding(req, res, next)
}

// Update System Branding & Settings (Admin Only)
export async function updateSystemConfig(req: Request, res: Response, next: NextFunction) {
  try {
    const { siteName, logoUrl, faviconUrl, supportEmail, supportPhone, supportTelegram, supportWhatsapp } = req.body

    let configDoc = await SystemConfig.findOne()
    if (!configDoc) {
      configDoc = new SystemConfig()
    }

    if (siteName !== undefined) configDoc.siteName = siteName.trim()
    if (logoUrl !== undefined) configDoc.logoUrl = logoUrl.trim()
    if (faviconUrl !== undefined) configDoc.faviconUrl = faviconUrl.trim()
    if (supportEmail !== undefined) configDoc.supportEmail = supportEmail.trim()
    if (supportPhone !== undefined) configDoc.supportPhone = supportPhone.trim()
    if (supportTelegram !== undefined) configDoc.supportTelegram = supportTelegram.trim()
    if (supportWhatsapp !== undefined) configDoc.supportWhatsapp = supportWhatsapp.trim()

    await configDoc.save()

    res.status(200).json({
      success: true,
      message: 'Branding and system settings updated successfully.',
      data: configDoc,
    })
  } catch (error) {
    next(error)
  }
}

// Send Direct Message from Admin to a Merchant (Powers two-way messaging & instant WebSocket sync)
export async function sendMessageToMerchant(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params
    const {
      title,
      content,
      type = 'general',
      priority = 'normal',
      labels = ['Underwriting'],
      replyTo = null,
    } = req.body

    if (!title || !content) {
      return res.status(400).json({
        success: false,
        message: 'Title and message content are required.',
      })
    }

    const merchant = await Merchant.findById(id)
    if (!merchant) {
      return res.status(404).json({
        success: false,
        message: 'Merchant not found.',
      })
    }

    // Multi-tenant check: sub-resellers can only message their own merchants
    const adminReq = req as AdminRequest
    if (adminReq.admin?.role === 'admin' && adminReq.admin.resellerId && adminReq.admin.resellerId !== 'admin_root') {
      if (merchant.resellerId !== adminReq.admin.resellerId) {
        return res.status(403).json({
          success: false,
          message: 'Access denied. You cannot message merchants outside your reseller portfolio.',
        })
      }
    }

    const sanitizedLabels = Array.isArray(labels) && labels.length > 0 ? labels : ['Underwriting']

    const sentNow = new Date()
    const isMerchantOnline = isRoomConnected(`merchant:${String(merchant._id)}`)

    const notification = await Notification.create({
      merchantId: merchant._id,
      senderRole: 'admin',
      senderName: 'PGX Underwriting Desk',
      title: title.trim(),
      content: content.trim(),
      type: ['system', 'offer', 'document', 'general', 'compliance', 'support'].includes(type)
        ? type
        : 'general',
      priority: ['low', 'normal', 'high', 'urgent'].includes(priority) ? priority : 'normal',
      labels: sanitizedLabels,
      replyTo: replyTo || null,
      isRead: false,
      deliveredAt: isMerchantOnline ? sentNow : null,
      adminRead: true, // Created by admin
      adminReadAt: sentNow,
    })

    const unreadCount = await Notification.countDocuments({
      merchantId: merchant._id,
      isRead: false,
    })

    // Instant Real-time WebSocket Emission to the Merchant's Room
    emitToMerchant(String(merchant._id), WS_EVENTS.NEW_NOTIFICATION, {
      notification,
      unreadCount,
    })

    emitToMerchant(String(merchant._id), WS_EVENTS.NEW_MESSAGE, {
      notification,
      unreadCount,
    })

    // Also inform other admins in the desk
    emitToAdmins(WS_EVENTS.NEW_MESSAGE, {
      message: notification,
      merchantId: merchant._id,
    })

    res.status(201).json({
      success: true,
      message: 'Message delivered to merchant in real-time.',
      data: notification,
    })
  } catch (error) {
    next(error)
  }
}

// Get All Messages/Inquiries for a Specific Merchant
export async function getMerchantMessages(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params

    const adminReq = req as AdminRequest
    if (adminReq.admin?.role === 'admin' && adminReq.admin.resellerId && adminReq.admin.resellerId !== 'admin_root') {
      const merchant = await Merchant.findById(id).select('resellerId')
      if (!merchant || merchant.resellerId !== adminReq.admin.resellerId) {
        return res.status(403).json({
          success: false,
          message: 'Access denied. You cannot view messages for merchants outside your reseller portfolio.',
        })
      }
    }

    // Mark unread/undelivered merchant messages as delivered & read by admin upon opening the desk thread
    const seenNow = new Date()
    const [seenRes] = await Promise.all([
      Notification.updateMany(
        { merchantId: id, senderRole: 'merchant', adminRead: { $ne: true } },
        { $set: { adminRead: true, adminReadAt: seenNow } }
      ),
      Notification.updateMany(
        { merchantId: id, senderRole: 'merchant', deliveredAt: null },
        { $set: { deliveredAt: seenNow } }
      ),
    ])

    await syncMerchantMessageActivity(String(id))

    if ((seenRes.modifiedCount ?? 0) > 0) {
      emitToMerchant(String(id), WS_EVENTS.MESSAGE_READ, {
        merchantId: String(id),
        merchantMessagesRead: true,
        adminReadAt: seenNow.toISOString(),
        deliveredAt: seenNow.toISOString(),
      })
    }

    const messages = await Notification.find({ merchantId: id }).sort({ createdAt: -1 })

    res.status(200).json({
      success: true,
      data: messages,
    })
  } catch (error) {
    next(error)
  }
}

// Get All Messages Across All Merchants for Admin Center
export async function getAllMessages(req: Request, res: Response, next: NextFunction) {
  try {
    const { type, unreadOnly } = req.query
    const query: Record<string, unknown> = {}

    const adminReq = req as AdminRequest
    if (adminReq.admin?.role === 'admin' && adminReq.admin.resellerId && adminReq.admin.resellerId !== 'admin_root') {
      const resellerMerchants = await Merchant.find({ resellerId: adminReq.admin.resellerId }).select('_id')
      const merchantIds = resellerMerchants.map((m) => m._id)
      query.merchantId = { $in: merchantIds }
    }

    if (type && type !== 'all') {
      query.type = type
    }

    if (unreadOnly === 'true') {
      query.isRead = false
    }

    const messages = await Notification.find(query)
      .populate('merchantId', 'fullName businessEmail legalName phone')
      .sort({ createdAt: -1 })
      .limit(100)

    res.status(200).json({
      success: true,
      data: messages,
    })
  } catch (error) {
    next(error)
  }
}

// Upload Branding Asset (Logo or Favicon) directly to Cloudinary
export async function uploadBrandingAsset(req: Request, res: Response, next: NextFunction) {
  try {
    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: 'No file provided for upload.',
      })
    }

    const file = req.file
    const folder = (req.body?.folder as string) || 'pgxgateway/branding'
    const cloudRes = await uploadBufferToCloudinary(file.buffer, file.originalname, folder)

    res.status(200).json({
      success: true,
      message: 'Asset uploaded to Cloudinary successfully.',
      data: {
        url: cloudRes.url,
        publicId: cloudRes.publicId,
        format: cloudRes.format,
        bytes: cloudRes.bytes,
        name: file.originalname,
      },
    })
  } catch (error) {
    next(error)
  }
}


// ----------------------------------------------------------------------
// Multi-Tenant Reseller & Single-Stripe Routing Controller Methods
// ----------------------------------------------------------------------

// Get Reseller's Stripe Configuration & Merchant Fee Settings
export async function getResellerStripeConfig(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const resellerId = req.admin?.role === 'super_admin' ? ((req.query.resellerId as string) || 'admin_root') : (req.admin?.resellerId || 'admin_root')

    let configDoc = await ResellerConfig.findOne({ resellerId })
    if (!configDoc) {
      configDoc = await ResellerConfig.create({
        resellerId,
        stripe: {
          publishableKey: '',
          secretKey: '',
          webhookSecret: '',
          isConfigured: false,
          mode: 'test',
        },
        feeSettings: {
          basePlatformFee: 9.0, // Default 9%
          merchantFeeRate: 12.0,
        },
      })
    }

    // Mask secret keys for security in UI responses
    const maskedSecret = configDoc.stripe?.secretKey
      ? `••••••••••••${configDoc.stripe.secretKey.slice(-4)}`
      : ''
    const maskedWebhook = configDoc.stripe?.webhookSecret
      ? `••••••••••••${configDoc.stripe.webhookSecret.slice(-4)}`
      : ''

    res.status(200).json({
      success: true,
      data: {
        resellerId: configDoc.resellerId,
        stripe: {
          publishableKey: configDoc.stripe?.publishableKey || '',
          secretKeyMasked: maskedSecret,
          hasSecretKey: Boolean(configDoc.stripe?.secretKey),
          webhookSecretMasked: maskedWebhook,
          hasWebhookSecret: Boolean(configDoc.stripe?.webhookSecret),
          isConfigured: configDoc.stripe?.isConfigured || false,
          mode: configDoc.stripe?.mode || 'test',
        },
        feeSettings: {
          basePlatformFee: 9.0, // Hardwired
          merchantFeeRate: configDoc.feeSettings?.merchantFeeRate || 12.0,
        },
        totalVolumeProcessed: configDoc.totalVolumeProcessed || 0,
        totalPlatformFeesEarned: configDoc.totalPlatformFeesEarned || 0,
        totalResellerProfit: configDoc.totalResellerProfit || 0,
      },
    })
  } catch (error) {
    next(error)
  }
}

// Update Reseller's Stripe Configuration & Fee Settings
export async function updateResellerStripeConfig(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const resellerId = req.admin?.role === 'super_admin' ? ((req.body.resellerId as string) || 'admin_root') : (req.admin?.resellerId || 'admin_root')
    const { publishableKey, secretKey, webhookSecret, mode, merchantFeeRate } = req.body

    let configDoc = await ResellerConfig.findOne({ resellerId })
    if (!configDoc) {
      configDoc = new ResellerConfig({ resellerId })
    }

    if (publishableKey !== undefined) {
      configDoc.stripe.publishableKey = publishableKey.trim()
    }

    // Only overwrite secret key if user actually typed a new one (not masked)
    if (secretKey && !secretKey.includes('••••')) {
      configDoc.stripe.secretKey = secretKey.trim()
    }

    if (webhookSecret && !webhookSecret.includes('••••')) {
      configDoc.stripe.webhookSecret = webhookSecret.trim()
    }

    if (mode && ['test', 'live'].includes(mode)) {
      configDoc.stripe.mode = mode
    }

    // Enforce Dynamic Platform Fee Constraint
    if (merchantFeeRate !== undefined) {
      const rateNum = parseFloat(merchantFeeRate)
      const baseFee = configDoc.feeSettings?.basePlatformFee ?? 9.0
      if (isNaN(rateNum) || rateNum < baseFee) {
        return res.status(400).json({
          success: false,
          message: `Merchant fee rate cannot be set lower than your base platform fee (${baseFee.toFixed(1)}%).`,
        })
      }
      configDoc.feeSettings.merchantFeeRate = rateNum
    }

    configDoc.stripe.isConfigured = Boolean(
      configDoc.stripe.publishableKey && configDoc.stripe.secretKey
    )

    await configDoc.save()

    res.status(200).json({
      success: true,
      message: 'Gateway configuration and fee parameters updated successfully.',
      data: {
        isConfigured: configDoc.stripe.isConfigured,
        mode: configDoc.stripe.mode,
        merchantFeeRate: configDoc.feeSettings.merchantFeeRate,
        basePlatformFee: 9.0,
      },
    })
  } catch (error) {
    next(error)
  }
}

// Get All Transactions for Admin & Super Admin Ledger
export async function getAdminTransactions(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const { status, search, refId, page = '1', limit = '25' } = req.query

    if (status !== 'succeeded') {
      await reconcilePendingIfStale(
        typeof refId === 'string' && refId.trim() ? refId.toUpperCase().trim() : undefined
      )
    }

    const andConditions: Record<string, unknown>[] = []

    if (req.admin?.role === 'admin' && req.admin.resellerId && req.admin.resellerId !== 'admin_root') {
      andConditions.push({ resellerId: req.admin.resellerId })
    } else if (req.query.resellerId && req.query.resellerId !== 'all') {
      const targetReseller = String(req.query.resellerId).trim()
      if (targetReseller.toLowerCase() === 'admin_root') {
        andConditions.push({
          $or: [
            { resellerId: 'admin_root' },
            { resellerId: { $exists: false } },
            { resellerId: null },
            { resellerId: '' },
          ],
        })
      } else {
        andConditions.push({
          resellerId: new RegExp(`^${targetReseller}$`, 'i'),
        })
      }
    }

    if (status && status !== 'all') {
      andConditions.push({ status })
    }

    if (req.query.hideIncomplete === 'true') {
      const incompleteRegex =
        /(expired|incomplete|abandon|authentication_incomplete|requires_action|not completed|canceled|cancelled)/i
      andConditions.push({
        $nor: [
          {
            status: 'failed',
            $or: [
              { 'metadata.failureReason': incompleteRegex },
              { 'metadata.declineCode': incompleteRegex },
            ],
          },
        ],
      })
    }

    if (refId && typeof refId === 'string') {
      andConditions.push({ merchantRefId: refId.toUpperCase().trim() })
    }

    if (search && typeof search === 'string') {
      const regex = new RegExp(search.trim(), 'i')
      const matchingMerchants = await Merchant.find({
        $or: [{ fullName: regex }, { legalName: regex }],
      })
        .select('_id refId')
        .lean()

      const matchedMIds = matchingMerchants.map((m) => m._id)
      const matchedRefIds = matchingMerchants.map((m) => m.refId).filter(Boolean)

      andConditions.push({
        $or: [
          { transactionId: regex },
          { merchantRefId: regex },
          { customerEmail: regex },
          { customerName: regex },
          { orderId: regex },
          ...(matchedMIds.length > 0 ? [{ merchantId: { $in: matchedMIds } }] : []),
          ...(matchedRefIds.length > 0 ? [{ merchantRefId: { $in: matchedRefIds } }] : []),
        ],
      })
    }

    const query = andConditions.length > 0 ? { $and: andConditions } : {}

    const isFetchAll = String(limit).toLowerCase() === 'all' || String(limit) === '0'
    const pageNum = isFetchAll ? 1 : Math.max(1, parseInt(page as string, 10) || 1)
    const limitNum = isFetchAll ? 0 : Math.max(1, parseInt(limit as string, 10) || 25)
    const skip = isFetchAll ? 0 : (pageNum - 1) * limitNum

    const findTxQuery = Transaction.find(query).sort({ createdAt: -1 })
    if (!isFetchAll) {
      findTxQuery.skip(skip).limit(limitNum)
    }

    const [transactions, total] = await Promise.all([
      findTxQuery,
      Transaction.countDocuments(query),
    ])

    // Resolve merchant names for all transactions
    const merchantIds = transactions.map((t) => t.merchantId).filter(Boolean)
    const merchantRefIds = transactions.map((t) => t.merchantRefId).filter(Boolean)

    const merchants = await Merchant.find({
      $or: [
        { _id: { $in: merchantIds } },
        { refId: { $in: merchantRefIds } },
      ],
    })
      .select('_id refId fullName legalName')
      .lean()

    const merchantMapById = new Map<string, string>()
    const merchantMapByRef = new Map<string, string>()

    merchants.forEach((m) => {
      const name = (m.legalName || m.fullName || '').trim()
      if (name) {
        merchantMapById.set(String(m._id), name)
        if (m.refId) {
          merchantMapByRef.set(m.refId.toUpperCase().trim(), name)
        }
      }
    })

    const enrichedTransactions = transactions.map((t) => {
      const doc = t.toObject ? t.toObject() : { ...t }
      const resolvedName =
        merchantMapById.get(String(t.merchantId)) ||
        (t.merchantRefId ? merchantMapByRef.get(t.merchantRefId.toUpperCase().trim()) : '') ||
        'Direct Merchant'
      const normalizedFees = normalizeLedgerTransactionFees(doc)
      return {
        ...doc,
        merchantName: resolvedName,
        ...normalizedFees,
      }
    })

    res.status(200).json({
      success: true,
      data: enrichedTransactions,
      pagination: {
        total,
        page: pageNum,
        limit: isFetchAll ? total : limitNum,
        totalPages: isFetchAll ? 1 : Math.max(1, Math.ceil(total / limitNum)),
      },
    })
  } catch (error) {
    next(error)
  }
}

// Super Admin Global Revenue & Platform Analytics
export async function getSuperAdminAnalytics(req: Request, res: Response, next: NextFunction) {
  try {
    const period = ((req.query.period as string) || 'all').toLowerCase()
    let startDate: Date | null = null
    let endDate: Date | null = null

    const now = new Date()

    if (period === 'today') {
      startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0)
      endDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999)
    } else if (period === 'yesterday') {
      const yesterday = new Date(now)
      yesterday.setDate(yesterday.getDate() - 1)
      startDate = new Date(yesterday.getFullYear(), yesterday.getMonth(), yesterday.getDate(), 0, 0, 0)
      endDate = new Date(yesterday.getFullYear(), yesterday.getMonth(), yesterday.getDate(), 23, 59, 59, 999)
    } else if (period === 'week' || period === 'this_week') {
      const day = now.getDay()
      const diffToMonday = (day === 0 ? -6 : 1) - day
      startDate = new Date(now)
      startDate.setDate(now.getDate() + diffToMonday)
      startDate.setHours(0, 0, 0, 0)
      endDate = new Date()
    } else if (period === 'month' || period === 'this_month') {
      startDate = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0)
      endDate = new Date()
    } else if (period === 'ytd') {
      startDate = new Date(now.getFullYear(), 0, 1, 0, 0, 0)
      endDate = new Date()
    }

    const txnMatch: Record<string, unknown> = { status: 'succeeded', transactionId: { $not: /^TXN_SETUP_/ } }
    if (startDate) {
      txnMatch.createdAt = {
        $gte: startDate,
        ...(endDate ? { $lte: endDate } : {}),
      }
    }

    const merchantFilter: Record<string, unknown> = { applicationStatus: 'approved' }
    if (startDate) {
      merchantFilter.createdAt = {
        $gte: startDate,
        ...(endDate ? { $lte: endDate } : {}),
      }
    }

    const [totalMerchants, approvedMerchants, resellers, txnAgg, approvedList] = await Promise.all([
      Merchant.countDocuments(),
      Merchant.countDocuments({ applicationStatus: 'approved' }),
      ResellerConfig.find({ role: { $ne: 'super_admin' } }).select('resellerId stripe.mode stripe.isConfigured feeSettings totalVolumeProcessed totalPlatformFeesEarned totalResellerProfit updatedAt'),
      Transaction.aggregate([
        { $match: txnMatch },
        {
          $group: {
            _id: null,
            totalGrossVolume: { $sum: '$grossAmount' },
            totalPlatformFees: { $sum: '$platformFeeAmount' }, // 9% Platform revenue
            totalResellerProfit: { $sum: '$resellerProfitAmount' },
            totalMerchantNet: { $sum: '$merchantNetAmount' },
            totalTransactions: { $sum: 1 },
          },
        },
      ]),
      Merchant.find({ applicationStatus: 'approved' }).select(
        'setupFeePaid setupFeeAmount setupPaidAt setupStatus setupStripeSessionId accountMode applicationStatus offer subscription tier createdAt cryptoPayment.status'
      ),
    ])

    const agg = txnAgg[0] || {
      totalGrossVolume: 0,
      totalPlatformFees: 0,
      totalResellerProfit: 0,
      totalMerchantNet: 0,
      totalTransactions: 0,
    }

    let totalSetupFees = 0
    let totalMonthlyRecurring = 0
    let paidSetupMerchantsCount = 0
    let activeSubscriptionsCount = 0

    const inRange = (d?: Date | string | null): boolean => {
      if (!startDate) return true
      if (!d) return false
      const t = new Date(d).getTime()
      return t >= startDate.getTime() && (!endDate || t <= endDate.getTime())
    }

    for (const m of approvedList) {
      // Setup fees: count ONLY merchants whose setup fee is actually paid (Live status alone does not count)
      const acc = resolveMerchantSetupFeeAccounting(m as any)
      if (acc.isPaid && acc.countedAmountUSD > 0 && inRange((m as any).setupPaidAt || (m as any).createdAt)) {
        totalSetupFees += acc.countedAmountUSD
        paidSetupMerchantsCount += 1
      }

      // Monthly recurring: count ONLY actually collected monthly payments (never before 30-day collection or if waived)
      const mFee = Number(m.subscription?.monthlyFee || 0)
      if (
        m.subscription?.status === 'active' &&
        m.subscription?.waived !== true &&
        Boolean(m.subscription?.lastBilledDate) &&
        mFee > 0
      ) {
        if (!startDate || inRange(m.subscription?.lastBilledDate)) {
          totalMonthlyRecurring += mFee
          activeSubscriptionsCount += 1
        }
      }
    }

    const totalPlatformRevenue = Number((agg.totalPlatformFees + totalSetupFees + totalMonthlyRecurring).toFixed(2))

    res.status(200).json({
      success: true,
      data: {
        totalGrossVolume: Number(agg.totalGrossVolume.toFixed(2)),
        totalPlatformFees: Number(agg.totalPlatformFees.toFixed(2)), // 9% Platform earnings
        totalResellerProfit: Number(agg.totalResellerProfit.toFixed(2)),
        totalMerchantNet: Number(agg.totalMerchantNet.toFixed(2)),
        totalTransactions: agg.totalTransactions,
        totalMerchants,
        approvedMerchants,
        platformFeeRate: 9.0,
        totalSetupFees: Number(totalSetupFees.toFixed(2)),
        paidSetupMerchantsCount,
        activeSubscriptionsCount,
        totalMonthlyRecurring: Number(totalMonthlyRecurring.toFixed(2)),
        totalPlatformRevenue,
        period,
        resellers,
      },
    })
  } catch (error) {
    next(error)
  }
}

// Disburse / Record Manual or NOWPayments Live Crypto Payout to a Sub-Merchant
export async function markMerchantPayout(req: Request, res: Response, next: NextFunction) {
  try {
    const merchantId = String(req.params.merchantId)
    const {
      amount,
      method,
      destination,
      reference,
      notes,
      adminName,
      useNowPayments,
      currency,
      verificationCode,
      sourcePool,
    } = req.body

    const resolvedSourcePool: 'general' | '1pay_dash' | 'polygon_usdc' | 'stripe_ecom' =
      sourcePool === '1pay_dash' || sourcePool === 'polygon_usdc' || sourcePool === 'stripe_ecom'
        ? sourcePool
        : useNowPayments
          ? 'polygon_usdc'
          : 'general'

    const merchant = await Merchant.findById(merchantId)
    if (!merchant) {
      return res.status(404).json({ success: false, message: 'Merchant not found.' })
    }

    const payoutAmount = parseFloat(amount)
    if (isNaN(payoutAmount) || payoutAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Please provide a valid payout amount.' })
    }

    const payoutMethod: 'crypto_usdc' | 'bank_swift' =
      method === 'bank_swift' ? 'bank_swift' : 'crypto_usdc'
    const payoutId = `PAYOUT_${Date.now().toString().slice(-6)}_${crypto.randomBytes(2).toString('hex').toUpperCase()}`
    const resolvedDestination =
      String(destination || '').trim() ||
      (payoutMethod === 'crypto_usdc'
        ? merchant.payoutSettings?.cryptoUsdc?.address
        : merchant.payoutSettings?.bankSwift?.ibanOrAccountNumber) ||
      ''

    let provider: 'manual' | 'nowpayments' = 'manual'
    let status: 'completed' | 'pending' | 'processing' | 'failed' = 'completed'
    let externalBatchId = ''
    let externalWithdrawalId = ''
    let resolvedCurrency = ''
    let resolvedReference = String(reference || '').trim() || 'Daily Settlement Wire/USDC'
    let requires2FAVerification = false

    if (useNowPayments && payoutMethod === 'crypto_usdc') {
      if (!resolvedDestination) {
        return res.status(400).json({
          success: false,
          message: 'Recipient crypto wallet address is required for NOWPayments payout.',
        })
      }

      const npRes = await createNowPaymentsPayout({
        address: resolvedDestination,
        amount: payoutAmount,
        currency: typeof currency === 'string' ? currency : undefined,
        network: merchant.payoutSettings?.cryptoUsdc?.network,
        uniqueExternalId: payoutId,
      })

      provider = 'nowpayments'
      externalBatchId = npRes.batchId
      externalWithdrawalId = npRes.withdrawalId
      resolvedCurrency = npRes.currency
      resolvedReference = npRes.batchId || payoutId
      status = npRes.status.toUpperCase() === 'FINISHED' ? 'completed' : 'processing'

      if (verificationCode && String(verificationCode).trim() && externalBatchId) {
        await verifyNowPaymentsPayout(externalBatchId, String(verificationCode).trim())
      } else if (npRes.status.toUpperCase() === 'CREATING') {
        requires2FAVerification = true
      }
    }

    // Deduct from balance
    if (!merchant.balance) {
      merchant.balance = { grossVolume: 0, netBalance: 0, totalFeesPaid: 0, pendingPayout: 0 }
    }
    merchant.balance.netBalance = Math.max(
      0,
      Math.round(((merchant.balance.netBalance || 0) - payoutAmount) * 100) / 100
    )
    merchant.balance.pendingPayout = 0

    // Append to payoutHistory
    if (!merchant.payoutHistory) {
      merchant.payoutHistory = []
    }

    const payoutRecord = {
      payoutId,
      amount: payoutAmount,
      method: payoutMethod,
      destination: resolvedDestination,
      reference: resolvedReference,
      status,
      provider,
      sourcePool: resolvedSourcePool,
      externalBatchId,
      externalWithdrawalId,
      currency: resolvedCurrency,
      notes: notes || '',
      adminName: adminName || 'Settlement Desk',
      depositedAt: new Date(),
    }

    merchant.payoutHistory.push(payoutRecord)
    await merchant.save()

    emitToMerchant(merchantId, WS_EVENTS.NEW_NOTIFICATION, {
      title: provider === 'nowpayments' ? 'Crypto Payout Dispatched' : 'Daily Deposit Sent & Confirmed',
      message:
        provider === 'nowpayments'
          ? `A crypto payout of $${payoutAmount.toFixed(2)} (${resolvedCurrency.toUpperCase()}) has been initiated to ${resolvedDestination}. Ref: ${resolvedReference}.`
          : `A settlement deposit of $${payoutAmount.toFixed(2)} has been sent via ${payoutMethod === 'crypto_usdc' ? 'Crypto USDC' : 'Bank SWIFT Wire'}. Ref: ${resolvedReference}.`,
      type: 'payment',
      priority: 'high',
    })

    res.status(200).json({
      success: true,
      message:
        provider === 'nowpayments'
          ? `NOWPayments payout of $${payoutAmount.toFixed(2)} (${resolvedCurrency.toUpperCase()}) initiated${requires2FAVerification ? ' — enter 2FA code if verification is required.' : '.'}`
          : `Deposit of $${payoutAmount.toFixed(2)} recorded successfully for ${merchant.legalName || merchant.fullName}.`,
      data: payoutRecord,
      requires2FAVerification,
      batchId: externalBatchId || undefined,
    })
  } catch (error) {
    next(error)
  }
}

export async function verifyAdminNowPaymentsPayout(req: Request, res: Response, next: NextFunction) {
  try {
    const batchId = String(req.params.batchId || '').trim()
    const { verificationCode } = req.body
    if (!batchId || !verificationCode) {
      return res.status(400).json({
        success: false,
        message: 'batchId and verificationCode are required.',
      })
    }

    const result = await verifyNowPaymentsPayout(batchId, String(verificationCode).trim())
    return res.status(200).json({
      success: true,
      message: 'NOWPayments payout batch verified successfully.',
      data: result,
    })
  } catch (error) {
    next(error)
  }
}

export async function getAdminNowPaymentsBalance(_req: Request, res: Response, next: NextFunction) {
  try {
    const balances = await getNowPaymentsCustodyBalance()
    return res.status(200).json({
      success: true,
      data: balances,
    })
  } catch (error: any) {
    return res.status(400).json({
      success: false,
      message: error?.message || 'Unable to load NOWPayments Custody balance.',
    })
  }
}

export async function triggerAdminAutoPayoutCycle(_req: Request, res: Response, next: NextFunction) {
  try {
    const summary = await runAutomatedNowPaymentsPayoutCycle()
    return res.status(200).json({
      success: true,
      message: `Evaluated ${summary.evaluatedMerchants} merchants: ${summary.dispatched} dispatched, ${summary.skipped} skipped.`,
      data: summary,
    })
  } catch (error) {
    next(error)
  }
}

type TreasuryPoolKey = '1pay_dash' | 'polygon_usdc' | 'stripe_ecom'

function resolveTxnTreasuryPool(txn: { bridgeProfile?: string; metadata?: Record<string, unknown> }): TreasuryPoolKey {
  const proc = String(txn.metadata?.settledProcessor || txn.bridgeProfile || 'marketplace').toLowerCase()
  if (proc === '1pay' || proc === 'onepay') return '1pay_dash'
  if (proc === 'paygate' || proc === 'card2crypto') return 'polygon_usdc'
  return 'stripe_ecom'
}

function summarizeMerchantTreasuryPools(
  txns: Array<{
    bridgeProfile?: string
    grossAmount?: number
    merchantNetAmount?: number
    settlementStatus?: string
    metadata?: Record<string, unknown>
  }>,
  payoutHistory: Array<{ amount?: number; status?: string; sourcePool?: string }> = []
) {
  const buckets: Record<TreasuryPoolKey, { gross: number; netTotal: number; availableNet: number; paid: number; remaining: number; count: number }> = {
    '1pay_dash': { gross: 0, netTotal: 0, availableNet: 0, paid: 0, remaining: 0, count: 0 },
    polygon_usdc: { gross: 0, netTotal: 0, availableNet: 0, paid: 0, remaining: 0, count: 0 },
    stripe_ecom: { gross: 0, netTotal: 0, availableNet: 0, paid: 0, remaining: 0, count: 0 },
  }

  for (const t of txns) {
    const pool = resolveTxnTreasuryPool(t)
    const net = Number(t.merchantNetAmount || 0)
    buckets[pool].count += 1
    buckets[pool].gross += Number(t.grossAmount || 0)
    buckets[pool].netTotal += net
    if (t.settlementStatus === 'available') {
      buckets[pool].availableNet += net
    }
  }

  let generalPaid = 0
  for (const p of payoutHistory) {
    if (p.status === 'failed') continue
    const amt = Number(p.amount || 0)
    if (p.sourcePool === '1pay_dash' || p.sourcePool === 'polygon_usdc' || p.sourcePool === 'stripe_ecom') {
      buckets[p.sourcePool].paid += amt
    } else {
      generalPaid += amt
    }
  }

  for (const key of ['1pay_dash', 'polygon_usdc', 'stripe_ecom'] as const) {
    buckets[key].gross = Math.round(buckets[key].gross * 100) / 100
    buckets[key].netTotal = Math.round(buckets[key].netTotal * 100) / 100
    buckets[key].availableNet = Math.round(buckets[key].availableNet * 100) / 100
    buckets[key].paid = Math.round(buckets[key].paid * 100) / 100
    buckets[key].remaining = Math.max(0, Math.round((buckets[key].netTotal - buckets[key].paid) * 100) / 100)
  }

  return { pools: buckets, generalUnattributedPaid: Math.round(generalPaid * 100) / 100 }
}

/**
 * Returns per-treasury-source balance breakdown for a merchant so admins immediately know
 * how much to disburse from 1pay.cx Dashboard (#3) vs Polygon USDC Wallet (#4/#5) vs Stripe (#1/#2).
 */
export async function getMerchantPayoutSources(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const merchantId = String(req.params.merchantId || '').trim()
    const merchant = await Merchant.findById(merchantId).select('refId legalName fullName balance payoutHistory payoutSettings')
    if (!merchant) {
      return res.status(404).json({ success: false, message: 'Merchant not found.' })
    }

    const txns = await Transaction.find({
      merchantId: merchant._id,
      status: 'succeeded',
    })
      .select('bridgeProfile grossAmount merchantNetAmount settlementStatus metadata.settledProcessor')
      .lean()

    const summary = summarizeMerchantTreasuryPools(txns as any[], (merchant.payoutHistory || []) as any[])

    return res.status(200).json({
      success: true,
      data: {
        merchantId: String(merchant._id),
        refId: merchant.refId,
        businessName: merchant.legalName || merchant.fullName,
        totalNetBalance: Math.round((merchant.balance?.netBalance || 0) * 100) / 100,
        payoutWallet: merchant.payoutSettings?.cryptoUsdc?.address || '',
        ...summary,
      },
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Lists all merchants who have funds owed from Gateway #3 (1pay.cx) so admin can settle them manually in 1pay dash.
 */
export async function getOnePayManualPayoutQueue(_req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const onePayTxns = await Transaction.find({
      status: 'succeeded',
      $or: [
        { 'metadata.settledProcessor': '1pay' },
        { bridgeProfile: '1pay', 'metadata.settledProcessor': { $exists: false } },
      ],
    })
      .select('merchantId bridgeProfile grossAmount merchantNetAmount settlementStatus metadata.settledProcessor createdAt')
      .lean()

    const byMerchantId = new Map<string, typeof onePayTxns>()
    for (const t of onePayTxns) {
      const mId = String(t.merchantId || '')
      if (!mId) continue
      const list = byMerchantId.get(mId) || []
      list.push(t)
      byMerchantId.set(mId, list)
    }

    const merchantIds = Array.from(byMerchantId.keys())
    const merchants = await Merchant.find({ _id: { $in: merchantIds } })
      .select('refId legalName fullName businessEmail balance payoutHistory payoutSettings')
      .lean()

    const rows = merchants.map((m) => {
      const mTxns = byMerchantId.get(String(m._id)) || []
      const { pools } = summarizeMerchantTreasuryPools(mTxns as any[], (m.payoutHistory || []) as any[])
      const p1 = pools['1pay_dash']
      return {
        merchantId: String(m._id),
        refId: m.refId,
        businessName: m.legalName || m.fullName,
        email: m.businessEmail,
        onePayTxnCount: p1.count,
        onePayGrossUSD: p1.gross,
        onePayEarnedNetUSD: p1.netTotal,
        onePayAvailableNowUSD: p1.availableNet,
        onePayPaidOutUSD: p1.paid,
        onePayRemainingToPayUSD: Math.min(p1.remaining, Math.max(0, Number(m.balance?.netBalance || 0))),
        overallNetBalanceUSD: Math.round(Number(m.balance?.netBalance || 0) * 100) / 100,
        payoutWallet: m.payoutSettings?.cryptoUsdc?.address || '',
        payoutNetwork: m.payoutSettings?.cryptoUsdc?.network || 'Polygon',
      }
    })

    rows.sort((a, b) => b.onePayRemainingToPayUSD - a.onePayRemainingToPayUSD)

    return res.status(200).json({
      success: true,
      data: rows,
    })
  } catch (error) {
    next(error)
  }
}


// ----------------------------------------------------------------------
// SUPER ADMIN RESELLER MANAGEMENT ENDPOINTS
// ----------------------------------------------------------------------

// Create / Provision New Reseller Tenant (Super Admin Only)
export async function createResellerTenant(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const {
      name,
      email,
      password,
      merchantFeeRate,
      payoutTerms,
      defaultBridge,
      domains,
      branding,
      pricing,
    } = req.body

    if (!name || !email || !password) {
      return res.status(400).json({
        success: false,
        message: 'Reseller company name, login email, and initial password are required.',
      })
    }

    const normalizedEmail = email.toLowerCase().trim()

    // Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
    if (!emailRegex.test(normalizedEmail)) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid business email address.',
      })
    }

    // Guard against reserved system emails
    if (
      normalizedEmail === config.superAdmin.email.toLowerCase() ||
      normalizedEmail === config.admin.email.toLowerCase()
    ) {
      return res.status(400).json({
        success: false,
        message: 'This email is reserved for system administration.',
      })
    }

    const existingReseller = await ResellerConfig.findOne({ email: normalizedEmail })
    if (existingReseller) {
      return res.status(400).json({
        success: false,
        message: 'A reseller with this email address already exists in the system.',
      })
    }

    const normalizedDomains = normalizeResellerDomains(domains)
    if (normalizedDomains.length > 0) {
      const domainConflict = await ResellerConfig.findOne({ domains: { $in: normalizedDomains } }).lean()
      if (domainConflict) {
        return res.status(400).json({
          success: false,
          message: `One or more domains are already assigned to ${domainConflict.name || domainConflict.resellerId}.`,
        })
      }
    }

    const wholesalePctNum =
      pricing?.wholesalePct !== undefined && !isNaN(Number(pricing.wholesalePct))
        ? Math.max(0, Number(pricing.wholesalePct))
        : 9.0
    const feeRateNum = parseFloat(merchantFeeRate)
    const finalFeeRate = isNaN(feeRateNum) ? Math.max(wholesalePctNum, 12.0) : feeRateNum
    if (finalFeeRate < wholesalePctNum) {
      return res.status(400).json({
        success: false,
        message: `Merchant fee rate cannot be set lower than the locked wholesale floor (${wholesalePctNum}%).`,
      })
    }

    // Generate unique reseller slug & identifier
    const cleanSlug = name
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '_')
      .replace(/_+/g, '_')
      .slice(0, 16)
      .replace(/^_+|_+$/g, '')
    const randomSuffix = Math.floor(1000 + Math.random() * 9000)
    const resellerId = `reseller_${cleanSlug || 'tenant'}_${randomSuffix}`

    // Hash the password securely with bcrypt
    const passwordHash = await bcrypt.hash(password, 10)

    const sanitizedPricing = {
      wholesalePct: wholesalePctNum,
      wholesaleFixedCents: Math.max(0, Math.round(Number(pricing?.wholesaleFixedCents ?? 0) || 0)),
      setupFee: Math.max(0, Number(pricing?.setupFee ?? 1499) || 0),
      monthlyFee: Math.max(0, Number(pricing?.monthlyFee ?? 499) || 0),
      holdDays: Math.max(0, Math.round(Number(pricing?.holdDays ?? 14) || 0)),
      reserveRate: Math.max(0, Number(pricing?.reserveRate ?? 10) || 0),
      reserveDays: Math.max(0, Math.round(Number(pricing?.reserveDays ?? 60) || 0)),
    }

    const sanitizedBranding = {
      siteName: typeof branding?.siteName === 'string' && branding.siteName.trim() ? branding.siteName.trim() : name.trim(),
      logoUrl: typeof branding?.logoUrl === 'string' ? branding.logoUrl.trim() : '',
      faviconUrl: typeof branding?.faviconUrl === 'string' ? branding.faviconUrl.trim() : '',
      primaryColor: typeof branding?.primaryColor === 'string' ? branding.primaryColor.trim() : '',
      supportEmail: typeof branding?.supportEmail === 'string' ? branding.supportEmail.trim() : normalizedEmail,
      supportWhatsapp: typeof branding?.supportWhatsapp === 'string' ? branding.supportWhatsapp.trim() : '',
      supportTelegram: typeof branding?.supportTelegram === 'string' ? branding.supportTelegram.trim() : '',
    }

    const resolvedDefaultBridge =
      defaultBridge && VALID_BRIDGE_PROFILES.includes(defaultBridge) ? defaultBridge : 'marketplace'

    const newReseller = await ResellerConfig.create({
      resellerId,
      name: name.trim(),
      email: normalizedEmail,
      passwordHash,
      status: 'active',
      defaultBridge: resolvedDefaultBridge,
      feeSettings: {
        basePlatformFee: wholesalePctNum,
        merchantFeeRate: finalFeeRate,
      },
      domains: normalizedDomains,
      branding: sanitizedBranding,
      pricing: sanitizedPricing,
      payoutTerms: payoutTerms ? payoutTerms.trim() : 'Weekly Wire / Crypto Transfer',
      createdBy: req.admin?.email || 'super_admin',
    })

    return res.status(201).json({
      success: true,
      message: 'Reseller tenant provisioned successfully.',
      data: {
        resellerId: newReseller.resellerId,
        name: newReseller.name,
        email: newReseller.email,
        defaultBridge: newReseller.defaultBridge,
        feeSettings: newReseller.feeSettings,
        domains: newReseller.domains,
        branding: newReseller.branding,
        pricing: newReseller.pricing,
        status: newReseller.status,
        payoutTerms: newReseller.payoutTerms,
        createdAt: newReseller.createdAt,
      },
    })
  } catch (error) {
    next(error)
  }
}

// Get All Resellers List (Super Admin Only)
export async function getSuperAdminResellersList(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const resellers = await ResellerConfig.find({ role: { $ne: 'super_admin' } })
      .select('resellerId name email status stripe.mode stripe.isConfigured feeSettings domains branding pricing totalVolumeProcessed totalPlatformFeesEarned totalResellerProfit payoutTerms createdAt')
      .sort({ createdAt: -1 })

    const hasRoot = resellers.some((r) => r.resellerId === 'admin_root')
    const result = [...resellers]

    if (!hasRoot) {
      result.unshift({
        resellerId: 'admin_root',
        name: 'Primary Gateway Administrator',
        email: config.admin.email,
        status: 'active',
        stripe: { mode: 'test', isConfigured: false },
        feeSettings: { basePlatformFee: 9.0, merchantFeeRate: 12.0 },
        totalVolumeProcessed: 0,
        totalPlatformFeesEarned: 0,
        totalResellerProfit: 0,
        payoutTerms: 'Default Settlement',
        createdAt: new Date(),
      } as any)
    }

    return res.status(200).json({
      success: true,
      data: result,
    })
  } catch (error) {
    next(error)
  }
}

// Update Reseller Status (Active / Suspended) (Super Admin Only)
export async function updateResellerStatus(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const { resellerId } = req.params
    const { status } = req.body

    if (!['active', 'suspended'].includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Status must be either 'active' or 'suspended'.",
      })
    }

    if (resellerId === 'admin_root') {
      return res.status(400).json({
        success: false,
        message: 'The root platform reseller account cannot be suspended.',
      })
    }

    const updated = await ResellerConfig.findOneAndUpdate(
      { resellerId },
      { $set: { status } },
      { new: true }
    )

    if (!updated) {
      return res.status(404).json({
        success: false,
        message: 'Reseller not found.',
      })
    }

    return res.status(200).json({
      success: true,
      message: `Reseller ${updated.name || resellerId} status updated to ${status}.`,
      data: {
        resellerId: updated.resellerId,
        status: updated.status,
      },
    })
  } catch (error) {
    next(error)
  }
}

// Reset Reseller Password (Super Admin Only)
export async function resetResellerPassword(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const { resellerId } = req.params
    const { newPassword } = req.body

    if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 6) {
      return res.status(400).json({
        success: false,
        message: 'New password must be at least 6 characters in length.',
      })
    }

    const passwordHash = await bcrypt.hash(newPassword, 10)

    const updated = await ResellerConfig.findOneAndUpdate(
      { resellerId },
      { $set: { passwordHash } },
      { new: true }
    )

    if (!updated) {
      return res.status(404).json({
        success: false,
        message: 'Reseller not found.',
      })
    }

    return res.status(200).json({
      success: true,
      message: `Password reset successfully for reseller ${updated.name || resellerId}.`,
    })
  } catch (error) {
    next(error)
  }
}


// Update Reseller Fee Structure & Spread (Super Admin Only)
export async function updateResellerFeeStructure(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const { resellerId } = req.params
    const { basePlatformFee, merchantFeeRate, payoutTerms } = req.body

    const baseFee = parseFloat(basePlatformFee)
    const merchantRate = parseFloat(merchantFeeRate)

    if (isNaN(baseFee) || baseFee < 0 || baseFee > 50) {
      return res.status(400).json({
        success: false,
        message: 'Super Admin platform fee must be a valid number between 0% and 50%.',
      })
    }

    if (isNaN(merchantRate) || merchantRate < baseFee || merchantRate > 50) {
      return res.status(400).json({
        success: false,
        message: `Merchant fee rate cannot be set lower than the Super Admin platform fee (${baseFee.toFixed(1)}%).`,
      })
    }

    if (resellerId === 'admin_root') {
      let rootConfig = await ResellerConfig.findOne({ resellerId: 'admin_root' })
      if (!rootConfig) {
        rootConfig = await ResellerConfig.create({
          resellerId: 'admin_root',
          name: 'Primary Gateway Administrator',
          email: config.admin.email,
          status: 'active',
          feeSettings: {
            basePlatformFee: baseFee,
            merchantFeeRate: merchantRate,
          },
          payoutTerms: payoutTerms ? payoutTerms.trim() : 'Primary Root Settlement',
        })
      } else {
        rootConfig.feeSettings.basePlatformFee = baseFee
        rootConfig.feeSettings.merchantFeeRate = merchantRate
        if (payoutTerms) rootConfig.payoutTerms = payoutTerms.trim()
        await rootConfig.save()
      }

      return res.status(200).json({
        success: true,
        message: `Fee structure for Primary Root Gateway updated (Platform: ${baseFee.toFixed(1)}%, Merchant: ${merchantRate.toFixed(1)}%).`,
        data: rootConfig,
      })
    }

    const updated = await ResellerConfig.findOneAndUpdate(
      { resellerId },
      {
        $set: {
          'feeSettings.basePlatformFee': baseFee,
          'feeSettings.merchantFeeRate': merchantRate,
          ...(payoutTerms ? { payoutTerms: payoutTerms.trim() } : {}),
        },
      },
      { new: true }
    )

    if (!updated) {
      return res.status(404).json({
        success: false,
        message: 'Reseller tenant not found.',
      })
    }

    const spread = (merchantRate - baseFee).toFixed(1)
    return res.status(200).json({
      success: true,
      message: `Commercial terms updated: Super Admin ${baseFee.toFixed(1)}%, Merchant ${merchantRate.toFixed(1)}% (+${spread}% reseller margin spread).`,
      data: updated,
    })
  } catch (error) {
    next(error)
  }
}

// Update Reseller Domains, Branding, and Locked Wholesale Cost Pricing (Super Admin Only)
export async function updateResellerTenantConfig(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const { resellerId } = req.params
    const { domains, branding, pricing } = req.body as {
      domains?: string[] | string
      branding?: Record<string, unknown>
      pricing?: Record<string, unknown>
    }

    const reseller = await ResellerConfig.findOne({ resellerId })
    if (!reseller) {
      return res.status(404).json({ success: false, message: 'Reseller tenant not found.' })
    }

    if (domains !== undefined) {
      const normalizedDomains = normalizeResellerDomains(domains)
      if (normalizedDomains.length > 0) {
        const conflict = await ResellerConfig.findOne({
          resellerId: { $ne: resellerId },
          domains: { $in: normalizedDomains },
        }).lean()
        if (conflict) {
          return res.status(400).json({
            success: false,
            message: `Domain conflict with ${conflict.name || conflict.resellerId}.`,
          })
        }
      }
      reseller.domains = normalizedDomains
    }

    if (branding && typeof branding === 'object') {
      reseller.branding = {
        ...(reseller.branding || {}),
        ...(typeof branding.siteName === 'string' ? { siteName: branding.siteName.trim() } : {}),
        ...(typeof branding.logoUrl === 'string' ? { logoUrl: branding.logoUrl.trim() } : {}),
        ...(typeof branding.faviconUrl === 'string' ? { faviconUrl: branding.faviconUrl.trim() } : {}),
        ...(typeof branding.primaryColor === 'string' ? { primaryColor: branding.primaryColor.trim() } : {}),
        ...(typeof branding.supportEmail === 'string' ? { supportEmail: branding.supportEmail.trim() } : {}),
        ...(typeof branding.supportWhatsapp === 'string' ? { supportWhatsapp: branding.supportWhatsapp.trim() } : {}),
        ...(typeof branding.supportTelegram === 'string' ? { supportTelegram: branding.supportTelegram.trim() } : {}),
      }
    }

    if (pricing && typeof pricing === 'object') {
      const nextWholesalePct =
        pricing.wholesalePct !== undefined && !isNaN(Number(pricing.wholesalePct))
          ? Math.max(0, Number(pricing.wholesalePct))
          : (reseller.pricing?.wholesalePct ?? reseller.feeSettings.basePlatformFee)
      reseller.pricing = {
        ...(reseller.pricing || {}),
        wholesalePct: nextWholesalePct,
        wholesaleFixedCents:
          pricing.wholesaleFixedCents !== undefined && !isNaN(Number(pricing.wholesaleFixedCents))
            ? Math.max(0, Math.round(Number(pricing.wholesaleFixedCents)))
            : (reseller.pricing?.wholesaleFixedCents ?? 0),
        setupFee:
          pricing.setupFee !== undefined && !isNaN(Number(pricing.setupFee))
            ? Math.max(0, Number(pricing.setupFee))
            : (reseller.pricing?.setupFee ?? 1499),
        monthlyFee:
          pricing.monthlyFee !== undefined && !isNaN(Number(pricing.monthlyFee))
            ? Math.max(0, Number(pricing.monthlyFee))
            : (reseller.pricing?.monthlyFee ?? 499),
        holdDays:
          pricing.holdDays !== undefined && !isNaN(Number(pricing.holdDays))
            ? Math.max(0, Math.round(Number(pricing.holdDays)))
            : (reseller.pricing?.holdDays ?? 14),
        reserveRate:
          pricing.reserveRate !== undefined && !isNaN(Number(pricing.reserveRate))
            ? Math.max(0, Number(pricing.reserveRate))
            : (reseller.pricing?.reserveRate ?? 10),
        reserveDays:
          pricing.reserveDays !== undefined && !isNaN(Number(pricing.reserveDays))
            ? Math.max(0, Math.round(Number(pricing.reserveDays)))
            : (reseller.pricing?.reserveDays ?? 60),
      }
      reseller.feeSettings.basePlatformFee = nextWholesalePct
      if (reseller.feeSettings.merchantFeeRate < nextWholesalePct) {
        reseller.feeSettings.merchantFeeRate = nextWholesalePct
      }
    }

    await reseller.save()

    return res.status(200).json({
      success: true,
      message: `White-label domain, branding, and locked wholesale pricing updated for ${reseller.name || reseller.resellerId}.`,
      data: {
        resellerId: reseller.resellerId,
        name: reseller.name,
        domains: reseller.domains,
        branding: reseller.branding,
        pricing: reseller.pricing,
        feeSettings: reseller.feeSettings,
      },
    })
  } catch (error) {
    next(error)
  }
}

// Reassign Sub-Merchant to another Reseller Tenant (Super Admin Only)
export async function reassignMerchantReseller(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const { merchantId } = req.params
    const { targetResellerId } = req.body

    if (!targetResellerId || typeof targetResellerId !== 'string') {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid targetResellerId.',
      })
    }

    const cleanResellerId = targetResellerId.trim()

    // Verify reseller exists unless it is 'admin_root'
    if (cleanResellerId !== 'admin_root') {
      const resellerExists = await ResellerConfig.findOne({ resellerId: cleanResellerId })
      if (!resellerExists) {
        return res.status(404).json({
          success: false,
          message: 'Target reseller tenant not found in the system.',
        })
      }
    }

    const updatedMerchant = await Merchant.findByIdAndUpdate(
      merchantId,
      { $set: { resellerId: cleanResellerId } },
      { new: true }
    )

    if (!updatedMerchant) {
      return res.status(404).json({
        success: false,
        message: 'Merchant not found.',
      })
    }

    return res.status(200).json({
      success: true,
      message: `Merchant ${updatedMerchant.fullName} successfully reassigned to tenant ${cleanResellerId}.`,
      data: {
        merchantId: updatedMerchant._id,
        fullName: updatedMerchant.fullName,
        businessEmail: updatedMerchant.businessEmail,
        resellerId: updatedMerchant.resellerId,
      },
    })
  } catch (error) {
    next(error)
  }
}

// ----------------------------------------------------
// 12. Super Admin: On-Demand Subscription Management
// ----------------------------------------------------
export async function triggerAdminSubscriptionCycle(req: AdminRequest, res: Response, _next: NextFunction) {
  try {
    const report = await triggerManualSubscriptionCycle()
    return res.status(200).json({
      success: true,
      message: `Subscription billing cycle executed. ${report.succeeded} card debits succeeded, ${report.invoiced} crypto invoices generated, ${report.failed} failures.`,
      report,
    })
  } catch (error: any) {
    return res.status(400).json({
      success: false,
      message: error?.message || 'Failed to trigger subscription billing cycle.',
    })
  }
}

export async function chargeMerchantSubscriptionDirect(req: AdminRequest, res: Response, _next: NextFunction) {
  try {
    const merchantId = String(req.params.merchantId)
    const result = await executeMerchantMonthlyCharge(merchantId)
    return res.status(200).json({
      success: result.status !== 'failed',
      message:
        result.status === 'succeeded'
          ? `Successfully auto-debited $${result.amount} via Stripe card on file.`
          : result.status === 'invoiced'
          ? `Successfully issued monthly maintenance invoice for $${result.amount} in BTC.`
          : `Charge failed: ${result.error}`,
      result,
    })
  } catch (error: any) {
    return res.status(400).json({
      success: false,
      message: error?.message || 'Failed to charge merchant subscription.',
    })
  }
}

// ----------------------------------------------------
// 13. Bridge Sharding & Routing Management
// ----------------------------------------------------
export async function updateMerchantBridge(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const { id } = req.params
    const { assignedBridge, gatewayConfigs } = req.body

    if (assignedBridge !== undefined && !VALID_BRIDGE_PROFILES.includes(assignedBridge)) {
      return res.status(400).json({
        success: false,
        message: `Invalid bridge profile. Must be one of: ${VALID_BRIDGE_PROFILES.join(', ')}.`,
      })
    }

    const merchant = await Merchant.findById(id)
    if (!merchant) {
      return res.status(404).json({
        success: false,
        message: 'Merchant application not found.',
      })
    }

    // Platform Root Security: Resellers (e.g. ARXO) are strictly blocked from changing or viewing bridge profiles
    const isPlatformRoot =
      req.admin?.role === 'super_admin' ||
      req.admin?.resellerId === 'admin_root' ||
      req.admin?.resellerId === 'super_admin_root'

    if (!isPlatformRoot) {
      return res.status(403).json({
        success: false,
        message: 'Access Denied. Bridge routing and Stripe account management is strictly restricted to platform administrators.',
      })
    }

    if (gatewayConfigs !== undefined) {
      const sanitized = sanitizeGatewayConfigs(gatewayConfigs)
      if (!sanitized) {
        return res.status(400).json({
          success: false,
          message: 'Invalid gatewayConfigs payload.',
        })
      }

      const enabledCount = VALID_BRIDGE_PROFILES.filter(
        (bridge) => Boolean(sanitized[bridgeToConfigKey(bridge)]?.enabled)
      ).length

      if (enabledCount === 0) {
        return res.status(400).json({
          success: false,
          message: 'At least one payment gateway must remain enabled for the merchant.',
        })
      }

      merchant.gatewayConfigs = sanitized
      merchant.markModified('gatewayConfigs')

      // Keep primary assignedBridge synced with an enabled bridge
      const preferredPrimary =
        assignedBridge && VALID_BRIDGE_PROFILES.includes(assignedBridge)
          ? assignedBridge
          : merchant.assignedBridge || 'marketplace'
      const preferredKey = bridgeToConfigKey(preferredPrimary)
      if (sanitized[preferredKey]?.enabled) {
        merchant.assignedBridge = preferredPrimary
      } else {
        const firstEnabled = getEnabledBridgesForMerchant(merchant)[0]?.id || 'marketplace'
        merchant.assignedBridge = firstEnabled
      }
    } else if (assignedBridge) {
      merchant.assignedBridge = assignedBridge
    } else {
      return res.status(400).json({
        success: false,
        message: 'Provide assignedBridge or gatewayConfigs to update merchant routing.',
      })
    }

    syncOfferFromPrimaryGatewayRule(merchant)
    merchant.markModified('offer')

    await merchant.save()

    res.status(200).json({
      success: true,
      message: `Merchant gateway routing updated successfully (primary: ${merchant.assignedBridge}).`,
      data: {
        merchantId: merchant._id,
        assignedBridge: merchant.assignedBridge,
        gatewayConfigs: merchant.gatewayConfigs,
        offer: merchant.offer,
      },
    })
  } catch (error) {
    next(error)
  }
}

export async function updateResellerDefaultBridge(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const { resellerId } = req.params
    const { defaultBridge, applyToExistingMerchants } = req.body

    if (!VALID_BRIDGE_PROFILES.includes(defaultBridge)) {
      return res.status(400).json({
        success: false,
        message: `Invalid bridge profile. Must be one of: ${VALID_BRIDGE_PROFILES.join(', ')}.`,
      })
    }

    const cleanResellerId = String(resellerId).trim().toUpperCase()
    const resellerConfig = await ResellerConfig.findOne({ resellerId: cleanResellerId })
    if (!resellerConfig) {
      return res.status(404).json({
        success: false,
        message: `Reseller tenant ${cleanResellerId} not found.`,
      })
    }

    resellerConfig.defaultBridge = defaultBridge
    await resellerConfig.save()

    let updatedCount = 0
    if (applyToExistingMerchants) {
      const result = await Merchant.updateMany(
        { resellerId: cleanResellerId },
        { $set: { assignedBridge: defaultBridge } }
      )
      updatedCount = result.modifiedCount
    }

    res.status(200).json({
      success: true,
      message: `Tenant ${cleanResellerId} default bridge updated to ${defaultBridge}.${applyToExistingMerchants ? ` Updated ${updatedCount} existing merchants.` : ''}`,
      data: {
        resellerId: cleanResellerId,
        defaultBridge,
        updatedMerchantsCount: updatedCount,
      },
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Toggle per-merchant restricted dashboard visibility (hides offer, fee numbers, and ledger from merchant UI/APIs
 * while keeping full data visible to Admins & Super Admins).
 */
export async function updateMerchantVisibility(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const id = String(req.params.id)
    const { hideOfferAndLedger } = req.body as { hideOfferAndLedger?: unknown }

    if (typeof hideOfferAndLedger !== 'boolean') {
      return res.status(400).json({
        success: false,
        message: 'hideOfferAndLedger must be a boolean.',
      })
    }

    const merchant = await Merchant.findByIdAndUpdate(
      id,
      { $set: { hideOfferAndLedger } },
      { new: true }
    )

    if (!merchant) {
      return res.status(404).json({
        success: false,
        message: 'Merchant application not found.',
      })
    }

    emitToMerchant(String(merchant._id), WS_EVENTS.APPLICATION_UPDATED, {
      applicationStatus: merchant.applicationStatus,
      currentStep: merchant.currentStep,
      offer: hideOfferAndLedger ? buildRedactedOffer(merchant.offer?.accepted) : merchant.offer,
      hideOfferAndLedger,
      accountMode: merchant.accountMode,
      trial: merchant.trial,
      refId: merchant.refId,
      timestamp: new Date().toISOString(),
    })

    return res.status(200).json({
      success: true,
      message: hideOfferAndLedger
        ? 'Offer & ledger hidden from merchant user view.'
        : 'Full offer & ledger visibility restored for merchant.',
      data: {
        _id: merchant._id,
        refId: merchant.refId,
        hideOfferAndLedger: Boolean(merchant.hideOfferAndLedger),
      },
    })
  } catch (error) {
    next(error)
  }
}

/**
 * SuperAdmin toggle for Setup Fee Paid / Unpaid status + custom paid amount,
 * completely independent from Live processing status.
 */
export async function updateMerchantSetupFeeStatus(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const id = String(req.params.id)
    const { paid, amount } = req.body as { paid?: unknown; amount?: unknown }

    if (typeof paid !== 'boolean') {
      return res.status(400).json({
        success: false,
        message: 'paid must be a boolean.',
      })
    }

    const merchant = await Merchant.findById(id)
    if (!merchant) {
      return res.status(404).json({
        success: false,
        message: 'Merchant application not found.',
      })
    }

    if (paid) {
      let resolvedAmount = 0
      if (amount !== undefined && amount !== null && amount !== '') {
        const parsed = Number(amount)
        if (isNaN(parsed) || parsed < 0) {
          return res.status(400).json({
            success: false,
            message: 'Setup fee amount must be a valid non-negative number.',
          })
        }
        resolvedAmount = Math.round(parsed * 100) / 100
      } else if (typeof merchant.setupFeeAmount === 'number' && merchant.setupFeeAmount > 0) {
        resolvedAmount = merchant.setupFeeAmount
      } else {
        const parsedOfferFee = parseSetupFeeUSD(merchant.offer?.setupFee)
        if (parsedOfferFee !== undefined) {
          resolvedAmount = parsedOfferFee
        }
      }

      merchant.setupFeePaid = true
      merchant.setupFeeAmount = resolvedAmount
      merchant.setupPaidAt = merchant.setupPaidAt || new Date()
      if (isSetupPaymentPendingStatus(merchant.setupStatus)) {
        merchant.setupStatus = 'paid_setup'
      }
    } else {
      merchant.setupFeePaid = false
      merchant.setupFeeAmount = 0
      merchant.setupPaidAt = undefined
      if (merchant.setupStatus === 'paid_setup') {
        merchant.setupStatus = 'payment_pending'
      }
    }

    await merchant.save()

    const doc: any = merchant.toObject ? merchant.toObject() : { ...merchant }
    attachSetupFeeAccounting(doc)

    return res.status(200).json({
      success: true,
      message: paid
        ? `Setup fee marked as PAID ($${Number(merchant.setupFeeAmount || 0).toFixed(2)}).`
        : 'Setup fee marked as UNPAID ($0.00 counted in revenue).',
      data: {
        _id: merchant._id,
        refId: merchant.refId,
        setupFeePaid: Boolean(merchant.setupFeePaid),
        setupFeeAmount: merchant.setupFeeAmount || 0,
        setupPaidAt: merchant.setupPaidAt || null,
        setupStatus: merchant.setupStatus,
        resolvedSetupFeePaid: doc.resolvedSetupFeePaid,
        resolvedSetupFeeAmount: doc.resolvedSetupFeeAmount,
      },
    })
  } catch (error) {
    next(error)
  }
}

/**
 * SuperAdmin generator for a custom Setup Fee Stripe Checkout Link (e.g. $499)
 * usable for any merchant even after they have already been put Live.
 */
export async function generateAdminSetupFeeLink(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const id = String(req.params.id)
    const { amount, includeStripeFee = false } = req.body as {
      amount?: unknown
      includeStripeFee?: boolean
    }

    const parsedAmount = Number(amount)
    if (isNaN(parsedAmount) || parsedAmount < 1) {
      return res.status(400).json({
        success: false,
        message: 'Please enter a valid setup fee amount of at least $1.00.',
      })
    }

    const merchant = await Merchant.findById(id)
    if (!merchant) {
      return res.status(404).json({
        success: false,
        message: 'Merchant application not found.',
      })
    }

    let sysCfg = await SystemConfig.findOne()
    if (!sysCfg) {
      sysCfg = await SystemConfig.create({ siteName: 'PGX Gateway' })
    }

    const clientOrigin =
      (typeof req.headers.origin === 'string' && req.headers.origin.startsWith('http')
        ? req.headers.origin
        : 'https://pgxgateway.com').replace(/\/+$/, '')

    const successUrl = `${clientOrigin}/dashboard?tab=integration&setup_payment=success&session_id={CHECKOUT_SESSION_ID}`
    const cancelUrl = `${clientOrigin}/dashboard?tab=integration&setup_payment=cancelled`

    const result = await initiateSetupBridgeCheckout(merchant, sysCfg, {
      baseAmountUSD: parsedAmount,
      includeStripeFee: Boolean(includeStripeFee),
      successUrl,
      cancelUrl,
      generatedByAdmin: true,
      adminEmail: req.admin?.email || 'super_admin',
    })

    if (!result.ok) {
      return res.status(result.status).json({
        success: false,
        message: result.message,
      })
    }

    merchant.setupStripeSessionId = result.sessionId
    await merchant.save()

    return res.status(200).json({
      success: true,
      checkoutUrl: result.checkoutUrl,
      sessionId: result.sessionId,
      baseAmount: result.baseAmount,
      amount: result.amount,
      surcharge: result.surcharge,
      bridgeUsed: result.bridgeUsed,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Super Admin "Payment Due" Ledger:
 * Returns daily maturing settlements & rolling reserves for Today + 7-day forecast + Overdue unpaid items.
 */
export async function getPaymentDueLedger(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    await runDailyReserveAndHoldEvaluation()

    const { resellerId, days = '7', date } = req.query
    const daysAhead = Math.max(1, Math.min(30, parseInt(String(days), 10) || 7))

    let anchorDate = new Date()
    if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date.trim())) {
      const parsed = new Date(`${date.trim()}T00:00:00.000Z`)
      if (!isNaN(parsed.getTime())) anchorDate = parsed
    }

    const txnFilter: Record<string, unknown> = {
      status: 'succeeded',
      settlementStatus: { $ne: 'paid_out' },
    }

    if (resellerId && resellerId !== 'all') {
      const target = String(resellerId).trim()
      if (target.toLowerCase() === 'admin_root') {
        txnFilter.$or = [
          { resellerId: 'admin_root' },
          { resellerId: { $exists: false } },
          { resellerId: null },
          { resellerId: '' },
        ]
      } else {
        txnFilter.resellerId = new RegExp(`^${target}$`, 'i')
      }
    }

    const transactions = await Transaction.find(txnFilter)
      .select(
        'transactionId merchantId merchantRefId resellerId orderId customerEmail bridgeProfile metadata grossAmount platformFeeAmount resellerFeeAmount merchantNetAmount rollingReserveRate rollingReserveAmount settlementHoldDays settlementEligibleAt settlementStatus rollingReserveReleaseAt rollingReserveStatus status createdAt'
      )
      .sort({ createdAt: 1 })
      .lean()

    const merchantIds = transactions.map((t) => t.merchantId).filter(Boolean)
    const merchantRefs = transactions.map((t) => t.merchantRefId).filter(Boolean)

    const merchants = await Merchant.find({
      $or: [
        ...(merchantIds.length > 0 ? [{ _id: { $in: merchantIds } }] : []),
        ...(merchantRefs.length > 0 ? [{ refId: { $in: merchantRefs } }] : []),
      ],
    })
      .select('_id refId fullName legalName email payoutSettings payoutHistory')
      .lean()

    const schedule = buildPaymentDueSchedule({
      transactions,
      merchants,
      anchorDate,
      daysAhead,
    })

    return res.status(200).json({
      success: true,
      data: schedule,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Super Admin "Clients Due" Ledger:
 * Lists merchants with monthly maintenance fees due now (48h grace), suspended, upcoming (30d from live), or waived.
 */
export async function getClientsDueLedger(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const now = new Date()
    await evaluateMonthlyMaintenanceGraceAndSuspensions(now)

    const { resellerId } = req.query
    const filter: Record<string, unknown> = {
      accountMode: { $in: ['live', 'suspended'] },
    }

    if (resellerId && resellerId !== 'all') {
      const target = String(resellerId).trim()
      if (target.toLowerCase() === 'admin_root') {
        filter.$or = [
          { resellerId: 'admin_root' },
          { resellerId: { $exists: false } },
          { resellerId: null },
          { resellerId: '' },
        ]
      } else {
        filter.resellerId = new RegExp(`^${target}$`, 'i')
      }
    }

    const merchants = await Merchant.find(filter)
      .select(
        '_id refId fullName legalName businessEmail resellerId accountMode liveActivatedAt setupPaidAt offer subscription createdAt updatedAt'
      )
      .sort({ createdAt: -1 })
      .lean()

    const items = merchants
      .map((m) => {
        const monthlyFee = resolveEffectiveMonthlyFee(m as any)
        const liveSince = resolveMerchantLiveAnchorDate(m as any)
        const nextDueDate = resolveMerchantNextMonthlyDueDate(m as any)
        const isWaived = Boolean(m.subscription?.waived)
        const isSuspended =
          m.accountMode === 'suspended' || m.subscription?.status === 'suspended'
        const isPastDue = !isWaived && !isSuspended && m.subscription?.status === 'past_due'
        const graceEnd = m.subscription?.gracePeriodEnd
          ? new Date(m.subscription.gracePeriodEnd)
          : null

        const bucket: 'due_now' | 'suspended' | 'upcoming' | 'waived' = isWaived
          ? 'waived'
          : isSuspended
            ? 'suspended'
            : isPastDue || nextDueDate.getTime() <= now.getTime()
              ? 'due_now'
              : 'upcoming'

        const daysUntilDue = Math.ceil((nextDueDate.getTime() - now.getTime()) / (24 * 60 * 60 * 1000))
        const hoursRemainingGrace =
          graceEnd && graceEnd.getTime() > now.getTime()
            ? Math.max(0, Math.ceil((graceEnd.getTime() - now.getTime()) / (60 * 60 * 1000)))
            : 0

        return {
          merchantId: String(m._id),
          merchantRefId: m.refId || 'PGX',
          merchantName: (m.legalName || m.fullName || '').trim() || 'Direct Merchant',
          merchantEmail: m.businessEmail,
          resellerId: m.resellerId || 'admin_root',
          accountMode: m.accountMode || 'live',
          monthlyFee,
          liveSince: liveSince.toISOString(),
          nextDueDate: nextDueDate.toISOString(),
          lastBilledDate: m.subscription?.lastBilledDate
            ? new Date(m.subscription.lastBilledDate).toISOString()
            : null,
          gracePeriodEnd: graceEnd ? graceEnd.toISOString() : null,
          hoursRemainingGrace,
          daysUntilDue,
          waived: isWaived,
          waivedAt: m.subscription?.waivedAt
            ? new Date(m.subscription.waivedAt).toISOString()
            : null,
          waivedReason: m.subscription?.waivedReason || '',
          bucket,
        }
      })
      .filter((item) => item.monthlyFee > 0 || item.waived)

    const sumFee = (arr: typeof items) =>
      Math.round(arr.reduce((s, i) => s + i.monthlyFee, 0) * 100) / 100

    const dueNow = items.filter((i) => i.bucket === 'due_now')
    const suspended = items.filter((i) => i.bucket === 'suspended')
    const upcoming = items
      .filter((i) => i.bucket === 'upcoming')
      .sort((a, b) => new Date(a.nextDueDate).getTime() - new Date(b.nextDueDate).getTime())
    const waived = items.filter((i) => i.bucket === 'waived')

    return res.status(200).json({
      success: true,
      data: {
        summary: {
          dueNowTotal: sumFee(dueNow),
          dueNowCount: dueNow.length,
          suspendedTotal: sumFee(suspended),
          suspendedCount: suspended.length,
          upcomingTotal: sumFee(upcoming),
          upcomingCount: upcoming.length,
          waivedCount: waived.length,
        },
        items: [...dueNow, ...suspended, ...upcoming, ...waived],
      },
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Super Admin: Waive or un-waive a merchant's monthly maintenance fee.
 * Waiving clears any 48h grace warning and restores accountMode = 'live' if suspended.
 */
export async function waiveMerchantMonthlyFee(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const { id } = req.params
    const { waived = true, reason } = req.body as { waived?: boolean; reason?: string }

    const merchant = await Merchant.findById(id)
    if (!merchant) {
      return res.status(404).json({ success: false, message: 'Merchant not found.' })
    }

    const monthlyFee = resolveEffectiveMonthlyFee(merchant as any)
    const now = new Date()

    if (waived) {
      merchant.subscription = {
        ...(merchant.subscription || { autoRenew: true, monthlyFee }),
        status: 'active',
        monthlyFee,
        waived: true,
        waivedAt: now,
        waivedReason:
          (typeof reason === 'string' && reason.trim()) ||
          `Waived by ${req.admin?.email || 'Super Admin'}`,
        gracePeriodStart: undefined,
        gracePeriodEnd: undefined,
        suspendedAt: undefined,
        suspendedReason: undefined,
        autoRenew: merchant.subscription?.autoRenew ?? true,
      }
      if (merchant.accountMode === 'suspended') {
        merchant.accountMode = 'live'
      }
    } else {
      const nextDue =
        merchant.subscription?.nextBillingDate &&
        new Date(merchant.subscription.nextBillingDate).getTime() > now.getTime()
          ? merchant.subscription.nextBillingDate
          : new Date(now.getTime() + THIRTY_DAYS_MS)
      merchant.subscription = {
        ...(merchant.subscription || { autoRenew: true, monthlyFee }),
        status: 'active',
        monthlyFee,
        waived: false,
        waivedAt: undefined,
        waivedReason: undefined,
        nextBillingDate: nextDue,
        autoRenew: merchant.subscription?.autoRenew ?? true,
      }
    }

    await merchant.save()

    return res.status(200).json({
      success: true,
      message: waived
        ? `Monthly maintenance fee waived for ${merchant.legalName || merchant.fullName}.`
        : `Monthly maintenance billing resumed for ${merchant.legalName || merchant.fullName}.`,
      data: {
        merchantId: String(merchant._id),
        accountMode: merchant.accountMode,
        subscription: merchant.subscription,
      },
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Super Admin: Manually mark a merchant's monthly maintenance fee as paid,
 * advancing nextBillingDate by 30 days and restoring suspended gateways.
 */
export async function markMerchantMonthlyPaid(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const { id } = req.params
    const merchant = await Merchant.findById(id)
    if (!merchant) {
      return res.status(404).json({ success: false, message: 'Merchant not found.' })
    }

    const monthlyFee = resolveEffectiveMonthlyFee(merchant as any)
    const now = new Date()
    const nextBillingDate = new Date(now.getTime() + THIRTY_DAYS_MS)

    merchant.subscription = {
      ...(merchant.subscription || { autoRenew: true, monthlyFee }),
      status: 'active',
      monthlyFee,
      lastBilledDate: now,
      nextBillingDate,
      gracePeriodStart: undefined,
      gracePeriodEnd: undefined,
      suspendedAt: undefined,
      suspendedReason: undefined,
      waived: false,
      autoRenew: merchant.subscription?.autoRenew ?? true,
    }
    if (merchant.accountMode === 'suspended') {
      merchant.accountMode = 'live'
    }
    await merchant.save()

    const invoiceNumber = `INV-MAINT-MANUAL-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`
    await Invoice.create({
      invoiceNumber,
      merchantId: merchant._id,
      merchantName: merchant.legalName || merchant.fullName,
      merchantEmail: merchant.businessEmail,
      resellerId: merchant.resellerId || 'admin_root',
      billingCycleStart: now,
      billingCycleEnd: nextBillingDate,
      eligibleVolume: 0,
      feeRate: 0,
      payableAmount: monthlyFee,
      surchargeAmount: 0,
      invoiceType: 'monthly_maintenance',
      status: 'paid',
      dueDate: now,
      paidAt: now,
      paymentMethod: 'bank_transfer',
      adminNotes: `Marked paid by ${req.admin?.email || 'Super Admin'} via Clients Due ledger.`,
    })

    return res.status(200).json({
      success: true,
      message: `Monthly fee ($${monthlyFee.toFixed(2)}) marked paid. Next due: ${nextBillingDate.toLocaleDateString()}.`,
      data: {
        merchantId: String(merchant._id),
        accountMode: merchant.accountMode,
        subscription: merchant.subscription,
      },
    })
  } catch (error) {
    next(error)
  }
}

function escapeCsvCell(val: unknown): string {
  const s = String(val ?? '')
  return `"${s.replace(/"/g, '""')}"`
}

/**
 * Super Admin: List consented & transaction leads with filter and optional CSV export.
 */
export async function getAdminLeads(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const { resellerId, consentedOnly, search, format } = req.query
    const filter: Record<string, unknown> = {}

    if (resellerId && resellerId !== 'all') {
      const target = String(resellerId).trim()
      if (target.toLowerCase() === 'admin_root') {
        filter.$or = [{ resellerId: 'admin_root' }, { resellerId: '' }, { resellerId: null }]
      } else {
        filter.resellerId = new RegExp(`^${target}$`, 'i')
      }
    }

    if (consentedOnly === 'true') {
      filter.consentMarketing = true
    }

    if (search && typeof search === 'string' && search.trim()) {
      const rx = new RegExp(search.trim(), 'i')
      filter.$and = [
        ...(Array.isArray(filter.$and) ? filter.$and : []),
        {
          $or: [{ name: rx }, { email: rx }, { phone: rx }, { merchantRefId: rx }],
        },
      ]
    }

    const leads = await Lead.find(filter).sort({ lastTransactionAt: -1 }).limit(1000).lean()

    if (format === 'csv') {
      const header = ['Name', 'Email', 'Phone', 'ConsentMarketing', 'ConsentVersion', 'ResellerId', 'MerchantRefId', 'TransactionsCount', 'LastActivity'].join(',')
      const rows = leads.map((l) =>
        [
          escapeCsvCell(l.name),
          escapeCsvCell(l.email),
          escapeCsvCell(l.phone),
          l.consentMarketing ? 'YES' : 'NO',
          escapeCsvCell(l.consentTextVersion),
          escapeCsvCell(l.resellerId),
          escapeCsvCell(l.merchantRefId),
          Array.isArray(l.transactionIds) ? l.transactionIds.length : 0,
          escapeCsvCell(l.lastTransactionAt ? new Date(l.lastTransactionAt).toISOString() : ''),
        ].join(',')
      )
      res.setHeader('Content-Type', 'text/csv; charset=utf-8')
      res.setHeader('Content-Disposition', 'attachment; filename="pgx-leads.csv"')
      return res.status(200).send([header, ...rows].join('\n'))
    }

    const consentedCount = leads.filter((l) => l.consentMarketing).length
    return res.status(200).json({
      success: true,
      data: {
        total: leads.length,
        consentedCount,
        leads,
      },
    })
  } catch (error) {
    next(error)
  }
}
