import { Request, Response, NextFunction } from 'express'
import { config } from '../config/env.js'
import { Merchant } from '../models/Merchant.js'
import { ResellerConfig } from '../models/ResellerConfig.js'
import { Transaction } from '../models/Transaction.js'
import { getNextFormattedId } from '../models/Counter.js'
import { classifyFailedTransaction } from '../utils/transactionStatus.js'

/**
 * Middleware: Verify Reseller API Key for scoped backend integrations
 */
export function authenticateResellerKey(req: Request, res: Response, next: NextFunction) {
  const apiKey =
    (req.headers['x-reseller-key'] as string) ||
    (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '')

  const expectedKey = config.resellerArxo.apiKey.trim()

  if (!expectedKey || !apiKey || apiKey.trim() !== expectedKey) {
    return res.status(401).json({
      success: false,
      error: 'Unauthorized: Invalid or missing reseller API key.',
    })
  }

  next()
}

/**
 * Tier specifications according to ARXO Pay Developer Blueprint (11 Nov 2026, Section 5)
 */
export const ARXO_TIER_TERMS = {
  1: {
    tier: 1,
    name: 'Verified KYB',
    wholesaleFee: 9.0,
    settlementHoldDays: 14,
    rollingReservePercent: 10.0,
    rollingReserveDays: 60,
    setupFee: '$1,499',
    setupFeeNum: 1499,
    monthlyMaintenanceFee: '$499 / mo',
    monthlyMaintenanceFeeNum: 499,
  },
  2: {
    tier: 2,
    name: 'Documentation Exception',
    wholesaleFee: 15.0,
    settlementHoldDays: 45,
    rollingReservePercent: 20.0,
    rollingReserveDays: 90,
    setupFee: '$2,500',
    setupFeeNum: 2500,
    monthlyMaintenanceFee: '$499 / mo',
    monthlyMaintenanceFeeNum: 499,
  },
} as const

function normalizeArxoDocInput(raw: unknown, defaultName: string) {
  if (!raw) return undefined
  if (typeof raw === 'string') {
    const url = raw.trim()
    if (!url) return undefined
    return {
      name: defaultName,
      url,
      size: 'External URL',
      uploadedAt: new Date(),
    }
  }
  if (typeof raw === 'object') {
    const obj = raw as { url?: unknown; name?: unknown; size?: unknown }
    const url = typeof obj.url === 'string' ? obj.url.trim() : ''
    if (!url) return undefined
    return {
      name: typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : defaultName,
      url,
      size: typeof obj.size === 'string' && obj.size.trim() ? obj.size.trim() : 'External URL',
      uploadedAt: new Date(),
    }
  }
  return undefined
}

/**
 * Onboards an ARXO sub-merchant and assigns an immutable sequential ID (ARXO-0001, ARXO-0002...)
 * Endpoint: POST /api/v1/reseller/arxo/onboard
 */
export async function onboardArxoMerchant(req: Request, res: Response, next: NextFunction) {
  try {
    const {
      company,
      contactName,
      firstName,
      lastName,
      email,
      phone,
      website,
      tier = 1,
      assignedRate = 15.0,
      applicationId,
      businessRegDoc,
      directorIdDoc,
      processingStatementDoc,
    } = req.body

    const parsedBusinessRegDoc = normalizeArxoDocInput(businessRegDoc, 'KYB Business Registration')
    const parsedDirectorIdDoc = normalizeArxoDocInput(directorIdDoc, 'KYC Director ID')
    const parsedStatementDoc = normalizeArxoDocInput(processingStatementDoc, 'Processing Statement')

    if (!company || !email) {
      return res.status(400).json({
        success: false,
        error: 'Company name and business email are required.',
      })
    }

    const normalizedEmail = String(email).toLowerCase().trim()
    const selectedTierNum = Number(tier) === 2 ? 2 : 1
    const tierConfig = ARXO_TIER_TERMS[selectedTierNum]
    const numericRate = Math.max(tierConfig.wholesaleFee, Number(assignedRate) || 15.0)
    const arxoMarkup = Math.max(0, Number((numericRate - tierConfig.wholesaleFee).toFixed(2)))
    const resolvedContact = (contactName || `${firstName || ''} ${lastName || ''}`).trim() || company

    // Ensure ARXO ResellerConfig exists in Master Ledger
    await ResellerConfig.findOneAndUpdate(
      { resellerId: 'ARXO' },
      {
        $setOnInsert: {
          resellerId: 'ARXO',
          name: 'ARXO Pay Reseller Desk',
          email: 'admin@arxopay.com',
          status: 'active',
          'feeSettings.basePlatformFee': 9.0,
          'feeSettings.merchantFeeRate': 15.0,
        },
      },
      { upsert: true, new: true }
    )

    // Check if sub-merchant is already synced
    let merchant = await Merchant.findOne({
      $or: [
        { businessEmail: normalizedEmail },
        ...(applicationId ? [{ 'offer.externalApplicationId': applicationId }] : []),
      ],
    })

    if (merchant) {
      // Update terms if existing
      merchant.offer = {
        ...(merchant.offer || {}),
        rate: `${numericRate}%`,
        volume: 'Standard ARXO Volume',
        settlement: `${tierConfig.settlementHoldDays} Days`,
        reserve: `${tierConfig.rollingReservePercent}% for ${tierConfig.rollingReserveDays} Days`,
        setupFee: tierConfig.setupFee,
        monthlyFee: tierConfig.monthlyMaintenanceFee,
        tier: selectedTierNum,
        externalApplicationId: applicationId || merchant.offer?.externalApplicationId,
        isAvailable: true,
        accepted: true,
        acceptedAt: new Date(),
      }
      if (!merchant.accountMode) {
        merchant.accountMode = 'trial'
      }
      if (!merchant.setupStatus) {
        merchant.setupStatus = 'pending_payment'
      }
      if (!merchant.applicationStatus || merchant.applicationStatus === 'draft') {
        merchant.applicationStatus = 'under_review'
      }
      if (parsedBusinessRegDoc) merchant.businessRegDoc = parsedBusinessRegDoc
      if (parsedDirectorIdDoc) merchant.directorIdDoc = parsedDirectorIdDoc
      if (parsedStatementDoc) merchant.processingStatementDoc = parsedStatementDoc
      await merchant.save()

      return res.status(200).json({
        success: true,
        message: 'Merchant record updated with ARXO terms.',
        refId: merchant.refId,
        merchantId: merchant._id,
        resellerId: 'ARXO',
        tier: selectedTierNum,
        pricing: {
          assignedRate: numericRate,
          pgxWholesaleFee: tierConfig.wholesaleFee,
          arxoMarkup,
          settlementHoldDays: tierConfig.settlementHoldDays,
          rollingReservePercent: tierConfig.rollingReservePercent,
          rollingReserveDays: tierConfig.rollingReserveDays,
          setupFee: tierConfig.setupFee,
          monthlyMaintenanceFee: tierConfig.monthlyMaintenanceFee,
        },
      })
    }

    // Atomically generate immutable ID (e.g. ARXO-0001)
    const generatedRefId = await getNextFormattedId('ARXO', 4)

    merchant = await Merchant.create({
      refId: generatedRefId,
      resellerId: 'ARXO',
      legalName: String(company).trim(),
      fullName: resolvedContact,
      businessEmail: normalizedEmail,
      phone: phone ? String(phone).trim() : '+1-000-000-0000',
      website: website ? String(website).trim() : '',
      role: 'sub_merchant',
      accountMode: 'trial',
      setupStatus: 'pending_payment',
      applicationStatus: 'under_review',
      currentStep: 3,
      agreedToTerms: true,
      ...(parsedBusinessRegDoc ? { businessRegDoc: parsedBusinessRegDoc } : {}),
      ...(parsedDirectorIdDoc ? { directorIdDoc: parsedDirectorIdDoc } : {}),
      ...(parsedStatementDoc ? { processingStatementDoc: parsedStatementDoc } : {}),
      offer: {
        rate: `${numericRate}%`,
        volume: 'Standard ARXO Processing',
        settlement: `${tierConfig.settlementHoldDays} Days`,
        reserve: `${tierConfig.rollingReservePercent}% for ${tierConfig.rollingReserveDays} Days`,
        setupFee: tierConfig.setupFee,
        monthlyFee: tierConfig.monthlyMaintenanceFee,
        tier: selectedTierNum,
        externalApplicationId: applicationId || '',
        isAvailable: true,
        accepted: true,
        acceptedAt: new Date(),
      },
    })

    return res.status(201).json({
      success: true,
      message: 'Sub-merchant successfully onboarded to PGX Master Ledger.',
      refId: merchant.refId,
      merchantId: merchant._id,
      resellerId: 'ARXO',
      tier: selectedTierNum,
      pricing: {
        assignedRate: numericRate,
        pgxWholesaleFee: tierConfig.wholesaleFee,
        arxoMarkup,
        settlementHoldDays: tierConfig.settlementHoldDays,
        rollingReservePercent: tierConfig.rollingReservePercent,
        rollingReserveDays: tierConfig.rollingReserveDays,
        setupFee: tierConfig.setupFee,
        monthlyMaintenanceFee: tierConfig.monthlyMaintenanceFee,
      },
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Scoped Ledger Overview for ARXO Pay Admin Site
 * Endpoint: GET /api/v1/reseller/arxo/overview
 */
export async function getArxoOverview(req: Request, res: Response, next: NextFunction) {
  try {
    const resellerDoc = await ResellerConfig.findOne({ resellerId: 'ARXO' })
    const merchants = await Merchant.find({ resellerId: 'ARXO' })
      .select('refId legalName fullName businessEmail offer balance createdAt applicationStatus')
      .sort({ createdAt: -1 })

    const totalGrossVolume = merchants.reduce((acc, m) => acc + (m.balance?.grossVolume || 0), 0)
    const totalMerchantNet = merchants.reduce((acc, m) => acc + (m.balance?.netBalance || 0), 0)

    // Recent ARXO transactions
    const transactions = await Transaction.find({ resellerId: 'ARXO' })
      .sort({ createdAt: -1 })
      .limit(50)
      .select('transactionId paymentRef orderId merchantRefId grossAmount platformFeeAmount resellerProfitAmount merchantNetAmount currency status metadata createdAt')
      .lean()

    const enrichedRecentTransactions = transactions.map((t) => {
      const failureInfo = classifyFailedTransaction(t as any)
      return {
        transactionId: t.transactionId,
        paymentRef: t.paymentRef,
        orderId: t.orderId,
        merchantRefId: t.merchantRefId,
        grossAmount: t.grossAmount,
        platformFeeAmount: t.platformFeeAmount,
        resellerProfitAmount: t.resellerProfitAmount,
        merchantNetAmount: t.merchantNetAmount,
        currency: t.currency,
        status: t.status,
        ...(failureInfo || {}),
        createdAt: t.createdAt,
      }
    })

    return res.status(200).json({
      success: true,
      resellerId: 'ARXO',
      totals: {
        totalMerchants: merchants.length,
        totalVolumeProcessed: resellerDoc?.totalVolumeProcessed || totalGrossVolume,
        totalPlatformFeesEarned: resellerDoc?.totalPlatformFeesEarned || 0,
        totalResellerProfit: resellerDoc?.totalResellerProfit || 0,
        totalMerchantNet,
      },
      merchants: merchants.map((m) => ({
        id: m._id,
        refId: m.refId,
        legalName: m.legalName,
        email: m.businessEmail,
        tier: m.offer?.tier || 1,
        rate: m.offer?.rate || '15%',
        settlement: m.offer?.settlement || '14 Days',
        reserve: m.offer?.reserve || '10%',
        grossVolume: m.balance?.grossVolume || 0,
        netBalance: m.balance?.netBalance || 0,
        status: m.applicationStatus,
        createdAt: m.createdAt,
      })),
      recentTransactions: enrichedRecentTransactions,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Query an ARXO onboarding request by external applicationId to prevent duplicates
 * Endpoint: GET /api/v1/reseller/arxo/application/:applicationId
 */
export async function getArxoApplicationByExternalId(req: Request, res: Response, next: NextFunction) {
  try {
    const applicationId = String(req.params.applicationId || '').trim()
    if (!applicationId) {
      return res.status(400).json({
        success: false,
        error: 'applicationId parameter is required.',
      })
    }

    const merchant = await Merchant.findOne({
      resellerId: 'ARXO',
      'offer.externalApplicationId': applicationId,
    }).select(
      '_id refId legalName fullName businessEmail phone website tier applicationStatus accountMode setupStatus offer liveActivationRequest createdAt updatedAt'
    )

    if (!merchant) {
      return res.status(404).json({
        success: false,
        error: 'No ARXO onboarding request found for that applicationId.',
      })
    }

    return res.status(200).json({
      success: true,
      data: {
        merchantId: merchant._id,
        refId: merchant.refId,
        applicationId,
        company: merchant.legalName || merchant.fullName,
        email: merchant.businessEmail,
        phone: merchant.phone,
        website: merchant.website,
        tier: merchant.offer?.tier || 1,
        applicationStatus: merchant.applicationStatus,
        accountMode: merchant.accountMode,
        setupStatus: merchant.setupStatus,
        liveActivationRequest: merchant.liveActivationRequest,
        offer: merchant.offer,
        createdAt: merchant.createdAt,
        updatedAt: merchant.updatedAt,
      },
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Attach KYC/KYB documents to an already registered ARXO merchant without re-onboarding
 * Endpoint: POST /api/v1/reseller/arxo/documents
 */
export async function attachArxoMerchantDocuments(req: Request, res: Response, next: NextFunction) {
  try {
    const {
      merchantId,
      refId,
      applicationId,
      email,
      businessRegDoc,
      directorIdDoc,
      processingStatementDoc,
    } = req.body

    const orConditions: Record<string, unknown>[] = []
    if (merchantId && String(merchantId).trim()) {
      orConditions.push({ _id: String(merchantId).trim() })
    }
    if (refId && String(refId).trim()) {
      orConditions.push({ refId: String(refId).trim() })
    }
    if (applicationId && String(applicationId).trim()) {
      orConditions.push({ 'offer.externalApplicationId': String(applicationId).trim() })
    }
    if (email && String(email).trim()) {
      orConditions.push({ businessEmail: String(email).toLowerCase().trim() })
    }

    if (orConditions.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Provide at least one merchant identifier: refId, merchantId, applicationId, or email.',
      })
    }

    const parsedBusinessRegDoc = normalizeArxoDocInput(businessRegDoc, 'KYB Business Registration')
    const parsedDirectorIdDoc = normalizeArxoDocInput(directorIdDoc, 'KYC Director ID')
    const parsedStatementDoc = normalizeArxoDocInput(processingStatementDoc, 'Processing Statement')

    if (!parsedBusinessRegDoc && !parsedDirectorIdDoc && !parsedStatementDoc) {
      return res.status(400).json({
        success: false,
        error: 'Provide at least one document (businessRegDoc, directorIdDoc, or processingStatementDoc) with a valid url.',
      })
    }

    const merchant = await Merchant.findOne({
      resellerId: 'ARXO',
      $or: orConditions,
    })

    if (!merchant) {
      return res.status(404).json({
        success: false,
        error: 'ARXO merchant not found for the provided identifier.',
      })
    }

    if (parsedBusinessRegDoc) merchant.businessRegDoc = parsedBusinessRegDoc
    if (parsedDirectorIdDoc) merchant.directorIdDoc = parsedDirectorIdDoc
    if (parsedStatementDoc) merchant.processingStatementDoc = parsedStatementDoc

    await merchant.save()

    return res.status(200).json({
      success: true,
      message: 'Documents attached to ARXO merchant successfully.',
      refId: merchant.refId,
      merchantId: merchant._id,
      documents: {
        businessRegDoc: merchant.businessRegDoc || null,
        directorIdDoc: merchant.directorIdDoc || null,
        processingStatementDoc: merchant.processingStatementDoc || null,
      },
    })
  } catch (error) {
    next(error)
  }
}
