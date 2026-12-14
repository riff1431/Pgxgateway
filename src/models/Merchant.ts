import mongoose, { Document, Schema } from 'mongoose'
import bcrypt from 'bcryptjs'
import crypto from 'crypto'

export interface IMerchantGatewayRule {
  enabled: boolean
  label?: string
  feeRate?: number
  fixedFeeCents?: number
  holdDays?: number
  reserveRate?: number
  reserveDays?: number
}

export interface IMerchantGatewayConfigs {
  marketplace?: IMerchantGatewayRule
  leads?: IMerchantGatewayRule
  leads_auto?: IMerchantGatewayRule
  onepay?: IMerchantGatewayRule
  paygate?: IMerchantGatewayRule
  card2crypto?: IMerchantGatewayRule
  ultimate?: IMerchantGatewayRule
  zenvora?: IMerchantGatewayRule
  rotator?: IMerchantGatewayRule
  rotator_auto?: IMerchantGatewayRule
  payeasy?: IMerchantGatewayRule
}

export interface IMerchant extends Document {
  // Account Information (Step 1)
  fullName: string
  businessEmail: string
  phone: string
  whatsapp?: string
  telegram?: string
  password?: string

  // Business & Processing Information (Step 2)
  legalName?: string
  industry?: string
  website?: string
  yearsInBusiness?: string
  currentProcessor?: string
  monthlyVolume?: string
  avgTransaction?: string
  chargebackRate?: string
  switchReason?: string

  // Verification & Documents (Step 3)
  businessRegDoc?: {
    name: string
    url?: string
    path?: string
    size?: string
    uploadedAt: Date
  }
  directorIdDoc?: {
    name: string
    url?: string
    path?: string
    size?: string
    uploadedAt: Date
  }
  processingStatementDoc?: {
    name: string
    url?: string
    path?: string
    size?: string
    uploadedAt: Date
  }
  agreedToTerms: boolean

  // Website & Git Integration Setup (PRD Section 05 & 06)
  websiteDomain?: string
  gitRepoUrl?: string
  setupStatus?:
    | 'payment_pending'
    | 'information_pending'
    | 'under_review'
    | 'in_development'
    | 'integration_testing'
    | 'completed'
    | 'delivered'
    | 'pending_payment'
    | 'crypto_pending'
    | 'paid_setup'
    | 'collab_submitted'
    | 'in_progress'
  setupFeeAmount?: number
  setupFeePaid?: boolean
  setupPaidAt?: Date
  setupStripeSessionId?: string
  gitCollabStatus?: 'pending' | 'invite_sent' | 'accepted'
  envConfig?: string
  affiliateCommissionEarned?: number

  // PRD Onboarding Metadata (PRD Section 05)
  hostingProvider?: string
  techStack?: string
  companyDescription?: string
  brandLogoUrl?: string
  primaryColor?: string
  secondaryColor?: string
  preferredDomain?: string
  altDomain?: string
  integrationNotes?: string

  // Status, Hierarchy & Workflow
  refId?: string
  resellerId?: string
  role?: 'sub_merchant' | 'reseller' | 'super_admin'
  assignedBridge?: 'marketplace' | 'leads' | 'leads_auto' | '1pay' | 'paygate' | 'card2crypto' | 'ultimate' | 'zenvora' | 'rotator' | 'rotator_auto' | 'payeasy'
  gatewayConfigs?: IMerchantGatewayConfigs
  apiKey?: string
  webhookUrl?: string
  webhookSecret?: string
  balance?: {
    grossVolume: number
    netBalance: number
    totalFeesPaid: number
    pendingPayout: number
  }
  avatarUrl?: string
  hideOfferAndLedger?: boolean
  currentStep: number
  applicationStatus: 'draft' | 'under_review' | 'approved' | 'rejected'

  // 24-Hour Trial & Live Account Mode
  accountMode?: 'trial' | 'live' | 'suspended'
  liveActivatedAt?: Date
  trial?: {
    isActive: boolean
    startedAt?: Date
    expiresAt?: Date
    trialDurationHours?: number
    status: 'none' | 'active' | 'expired' | 'converted'
    maxTestAmount?: number
  }

  // Live Activation Request (from Reseller to Super Admin)
  liveActivationRequest?: {
    isRequested: boolean
    requestedAt?: Date
    requestedByResellerId?: string
    notes?: string
    status: 'none' | 'pending' | 'approved' | 'rejected'
    reviewedAt?: Date
    reviewedBy?: string
    rejectionReason?: string
  }

  // Processing Offer
  offer?: {
    rate: string
    volume: string
    settlement: string
    reserve: string
    setupFee?: string
    monthlyFee?: string
    isAvailable: boolean
    accepted?: boolean
    acceptedAt?: Date
    tier?: 1 | 2
    externalApplicationId?: string
  }

  // Monthly Recurring Maintenance Subscription
  subscription?: {
    status: 'active' | 'past_due' | 'canceled' | 'suspended' | 'none'
    monthlyFee: number
    nextBillingDate?: Date
    lastBilledDate?: Date
    stripeCustomerId?: string
    paymentMethodId?: string
    autoRenew: boolean
    failureCount?: number
    gracePeriodStart?: Date
    gracePeriodEnd?: Date
    waived?: boolean
    waivedAt?: Date
    waivedReason?: string
    suspendedAt?: Date
    suspendedReason?: string
  }

  // Crypto Payment Transfer Submission
  cryptoPayment?: {
    currency: 'BTC' | 'USDC'
    network: string
    txHash: string
    senderAddress?: string
    amount: number
    submittedAt: Date
    status: 'pending' | 'verified' | 'rejected'
    verifiedAt?: Date
    verifiedBy?: string
    notes?: string
  }

  // Merchant Payout & Settlement Receiving Destination
  payoutSettings?: {
    preferredMethod?: 'crypto_usdc' | 'bank_swift'
    autoPayoutEnabled?: boolean
    cryptoUsdc?: {
      address: string
      network: string
    }
    bankSwift?: {
      beneficiaryName: string
      bankName: string
      swiftBic: string
      ibanOrAccountNumber: string
      bankCountry: string
      routingNumber?: string
      bankAddress?: string
    }
    updatedAt?: Date
  }

  // Automated Onboarding Email Follow-Ups
  onboardingEmails?: {
    missingDocsSentAt?: Date
    missingDocsAttempts?: number
    managementFollowUpSentAt?: Date
    managementFollowUpAttempts?: number
  }

  // Daily Disbursements / Deposit History (Sent by Admin or Auto-Payout)
  payoutHistory?: Array<{
    payoutId: string
    amount: number
    method: 'crypto_usdc' | 'bank_swift'
    destination: string
    reference: string
    status: 'completed' | 'pending' | 'processing' | 'failed'
    provider?: 'manual' | 'nowpayments'
    externalBatchId?: string
    externalWithdrawalId?: string
    currency?: string
    txHash?: string
    notes?: string
    adminName?: string
    depositedAt: Date
  }>

  // Arxopay Wholesale Go-Live & Monthly Maintenance Crypto Records
  arxopayWholesale?: {
    setupFee?: {
      amount: number
      currency: string
      network?: string
      txHash?: string
      paidAt?: Date
      status: 'none' | 'pending' | 'verified'
    }
    monthlyMaintenance?: {
      amount: number
      currency?: string
      network?: string
      txHash?: string
      screenshotUrl?: string
      screenshotName?: string
      lastPaidAt?: Date
      nextDueAt?: Date
      status: 'none' | 'current' | 'due' | 'pending_verification'
    }
  }

  resetPasswordToken?: string
  resetPasswordExpires?: Date

  lastMerchantMessageAt?: Date | null
  deskSortAt?: Date
  adminUnreadCount?: number
  hasUnreadAdminMessage?: boolean

  createdAt: Date
  updatedAt: Date

  comparePassword(candidatePassword: string): Promise<boolean>
}

const gatewayRuleSchemaDefinition = {
  enabled: { type: Boolean },
  label: { type: String, trim: true },
  feeRate: { type: Number, min: 0, max: 100 },
  fixedFeeCents: { type: Number, min: 0, max: 10000 },
  holdDays: { type: Number, min: 0, max: 365 },
  reserveRate: { type: Number, min: 0, max: 100 },
  reserveDays: { type: Number, min: 0, max: 365 },
}

const cryptoPaymentSchemaDefinition = new Schema(
  {
    currency: { type: String, enum: ['BTC', 'USDC'] },
    network: { type: String },
    txHash: { type: String, trim: true, index: true },
    senderAddress: { type: String, trim: true },
    amount: { type: Number },
    submittedAt: { type: Date },
    status: {
      type: String,
      enum: ['pending', 'verified', 'rejected'],
      index: true,
    },
    verifiedAt: { type: Date },
    verifiedBy: { type: String },
    notes: { type: String },
  },
  { _id: false }
)

const MerchantSchema = new Schema<IMerchant>(
  {
    // Step 1
    fullName: { type: String, required: true, trim: true },
    businessEmail: { type: String, required: true, unique: true, lowercase: true, trim: true },
    phone: { type: String, required: true, trim: true },
    whatsapp: { type: String, trim: true },
    telegram: { type: String, trim: true },
    password: { type: String, select: false },
    resetPasswordToken: { type: String, select: false },
    resetPasswordExpires: { type: Date, select: false },

    // Step 2
    legalName: { type: String, trim: true },
    industry: { type: String, trim: true },
    website: { type: String, trim: true },
    yearsInBusiness: { type: String, trim: true },
    currentProcessor: { type: String, trim: true },
    monthlyVolume: { type: String, trim: true },
    avgTransaction: { type: String, trim: true },
    chargebackRate: { type: String, trim: true },
    switchReason: { type: String, trim: true },

    // Step 3
    businessRegDoc: {
      name: String,
      url: String,
      path: String,
      size: String,
      uploadedAt: { type: Date, default: Date.now },
    },
    directorIdDoc: {
      name: String,
      url: String,
      path: String,
      size: String,
      uploadedAt: { type: Date, default: Date.now },
    },
    processingStatementDoc: {
      name: String,
      url: String,
      path: String,
      size: String,
      uploadedAt: { type: Date, default: Date.now },
    },
    agreedToTerms: { type: Boolean, default: false },

    // Website & Git Integration Setup
    websiteDomain: { type: String, trim: true },
    gitRepoUrl: { type: String, trim: true },
    setupStatus: {
      type: String,
      enum: [
        'payment_pending',
        'information_pending',
        'under_review',
        'in_development',
        'integration_testing',
        'completed',
        'delivered',
        'pending_payment',
        'paid_setup',
        'collab_submitted',
        'in_progress',
      ],
      default: 'payment_pending',
      index: true,
    },
    setupFeeAmount: { type: Number, default: 0 },
    // Explicit paid/unpaid flag, independent of accountMode (Live). Left undefined on legacy docs.
    setupFeePaid: { type: Boolean, index: true },
    setupPaidAt: { type: Date },
    setupStripeSessionId: { type: String, trim: true },
    gitCollabStatus: {
      type: String,
      enum: ['pending', 'invite_sent', 'accepted'],
      default: 'pending',
    },
    envConfig: { type: String, default: '' },
    affiliateCommissionEarned: { type: Number, default: 0 },

    // PRD Section 05 Onboarding Metadata
    hostingProvider: { type: String, trim: true, default: '' },
    techStack: { type: String, trim: true, default: '' },
    companyDescription: { type: String, trim: true, default: '' },
    brandLogoUrl: { type: String, trim: true, default: '' },
    primaryColor: { type: String, trim: true, default: '#D946EF' },
    secondaryColor: { type: String, trim: true, default: '#00F0FF' },
    preferredDomain: { type: String, trim: true, default: '' },
    altDomain: { type: String, trim: true, default: '' },
    integrationNotes: { type: String, trim: true, default: '' },

    // Multi-tenant & Routing
    refId: {
      type: String,
      unique: true,
      sparse: true,
      uppercase: true,
      trim: true,
      index: true,
    },
    resellerId: {
      type: String,
      default: 'admin_root',
      index: true,
    },
    role: {
      type: String,
      enum: ['sub_merchant', 'reseller', 'super_admin'],
      default: 'sub_merchant',
    },
    assignedBridge: {
      type: String,
      enum: ['marketplace', 'leads', 'leads_auto', '1pay', 'paygate', 'card2crypto', 'ultimate', 'zenvora', 'rotator', 'rotator_auto', 'payeasy'],
      default: 'marketplace',
      index: true,
    },
    gatewayConfigs: {
      marketplace: gatewayRuleSchemaDefinition,
      leads: gatewayRuleSchemaDefinition,
      leads_auto: gatewayRuleSchemaDefinition,
      onepay: gatewayRuleSchemaDefinition,
      paygate: gatewayRuleSchemaDefinition,
      card2crypto: gatewayRuleSchemaDefinition,
      ultimate: gatewayRuleSchemaDefinition,
      zenvora: gatewayRuleSchemaDefinition,
      rotator: gatewayRuleSchemaDefinition,
      rotator_auto: gatewayRuleSchemaDefinition,
      payeasy: gatewayRuleSchemaDefinition,
    },
    apiKey: {
      type: String,
      sparse: true,
      select: false,
    },
    webhookUrl: {
      type: String,
      trim: true,
    },
    webhookSecret: {
      type: String,
      trim: true,
    },
    balance: {
      grossVolume: { type: Number, default: 0 },
      netBalance: { type: Number, default: 0 },
      totalFeesPaid: { type: Number, default: 0 },
      pendingPayout: { type: Number, default: 0 },
    },

    // Workflow
    avatarUrl: { type: String, default: '' },
    currentStep: { type: Number, default: 1, min: 1, max: 3 },
    applicationStatus: {
      type: String,
      enum: ['draft', 'under_review', 'approved', 'rejected'],
      default: 'under_review',
    },

    // 24-Hour Trial & Live Account Mode
    accountMode: {
      type: String,
      enum: ['trial', 'live', 'suspended'],
      default: 'trial',
      index: true,
    },
    liveActivatedAt: { type: Date },
    trial: {
      isActive: { type: Boolean, default: false },
      startedAt: { type: Date },
      expiresAt: { type: Date, index: true },
      trialDurationHours: { type: Number, default: 24 },
      status: {
        type: String,
        enum: ['none', 'active', 'expired', 'converted'],
        default: 'none',
        index: true,
      },
      maxTestAmount: { type: Number, default: 100 },
    },

    // Live Activation Request (from Reseller to Super Admin)
    liveActivationRequest: {
      isRequested: { type: Boolean, default: false },
      requestedAt: { type: Date },
      requestedByResellerId: { type: String },
      notes: { type: String, default: '' },
      status: {
        type: String,
        enum: ['none', 'pending', 'approved', 'rejected'],
        default: 'none',
        index: true,
      },
      reviewedAt: { type: Date },
      reviewedBy: { type: String },
      rejectionReason: { type: String, default: '' },
    },

    // Processing Offer details
    hideOfferAndLedger: { type: Boolean, default: false },
    offer: {
      rate: { type: String, default: '' },
      volume: { type: String, default: '' },
      settlement: { type: String, default: '' },
      reserve: { type: String, default: '' },
      setupFee: { type: String, default: '' },
      monthlyFee: { type: String, default: '' },
      isAvailable: { type: Boolean, default: false },
      accepted: { type: Boolean, default: false },
      acceptedAt: { type: Date },
      tier: { type: Number, enum: [1, 2], default: 1 },
      externalApplicationId: { type: String, trim: true, index: true, sparse: true },
    },

    // Monthly Recurring Maintenance Subscription
    subscription: {
      status: {
        type: String,
        enum: ['active', 'past_due', 'canceled', 'suspended', 'none'],
        default: 'none',
        index: true,
      },
      monthlyFee: { type: Number, default: 99.0 },
      nextBillingDate: { type: Date },
      lastBilledDate: { type: Date },
      stripeCustomerId: { type: String, trim: true },
      paymentMethodId: { type: String, trim: true },
      autoRenew: { type: Boolean, default: true },
      failureCount: { type: Number, default: 0 },
      gracePeriodStart: { type: Date },
      gracePeriodEnd: { type: Date },
      waived: { type: Boolean, default: false },
      waivedAt: { type: Date },
      waivedReason: { type: String, trim: true },
      suspendedAt: { type: Date },
      suspendedReason: { type: String, trim: true },
    },

    // Crypto Payment Transfer Details
    cryptoPayment: cryptoPaymentSchemaDefinition,

    // Arxopay Wholesale Go-Live & Monthly Maintenance Crypto Records
    arxopayWholesale: {
      setupFee: {
        amount: { type: Number, default: 1499 },
        currency: { type: String, default: 'USDT' },
        network: { type: String, default: 'TRC-20' },
        txHash: { type: String, default: '' },
        paidAt: { type: Date },
        status: {
          type: String,
          enum: ['none', 'pending', 'verified'],
          default: 'none',
        },
      },
      monthlyMaintenance: {
        amount: { type: Number, default: 499 },
        currency: { type: String, default: 'USDT' },
        network: { type: String, default: 'TRC-20' },
        txHash: { type: String, default: '' },
        screenshotUrl: { type: String, default: '' },
        screenshotName: { type: String, default: '' },
        lastPaidAt: { type: Date },
        nextDueAt: { type: Date },
        status: {
          type: String,
          enum: ['none', 'current', 'due', 'pending_verification'],
          default: 'none',
        },
      },
    },

    // Merchant Payout & Settlement Receiving Destination
    payoutSettings: {
      preferredMethod: {
        type: String,
        enum: ['crypto_usdc', 'bank_swift'],
        default: 'crypto_usdc',
      },
      autoPayoutEnabled: { type: Boolean, default: true },
      cryptoUsdc: {
        address: { type: String, trim: true, default: '' },
        network: { type: String, trim: true, default: 'Polygon' },
      },
      bankSwift: {
        beneficiaryName: { type: String, trim: true, default: '' },
        bankName: { type: String, trim: true, default: '' },
        swiftBic: { type: String, trim: true, default: '' },
        ibanOrAccountNumber: { type: String, trim: true, default: '' },
        bankCountry: { type: String, trim: true, default: '' },
        routingNumber: { type: String, trim: true, default: '' },
        bankAddress: { type: String, trim: true, default: '' },
      },
      updatedAt: { type: Date },
    },

    // Daily Disbursements / Deposit History (Sent by Admin or NOWPayments)
    payoutHistory: [
      {
        payoutId: { type: String, required: true },
        amount: { type: Number, required: true },
        method: { type: String, enum: ['crypto_usdc', 'bank_swift'], default: 'crypto_usdc' },
        destination: { type: String, default: '' },
        reference: { type: String, default: '' },
        status: { type: String, enum: ['completed', 'pending', 'processing', 'failed'], default: 'completed' },
        provider: { type: String, enum: ['manual', 'nowpayments'], default: 'manual' },
        sourcePool: {
          type: String,
          enum: ['general', '1pay_dash', 'polygon_usdc', 'stripe_ecom'],
          default: 'general',
        },
        externalBatchId: { type: String, default: '' },
        externalWithdrawalId: { type: String, default: '' },
        currency: { type: String, default: '' },
        txHash: { type: String, default: '' },
        notes: { type: String, default: '' },
        adminName: { type: String, default: '' },
        depositedAt: { type: Date, default: Date.now },
      },
    ],

    lastMerchantMessageAt: { type: Date, default: null },
    deskSortAt: { type: Date, default: Date.now },
    adminUnreadCount: { type: Number, default: 0 },
    hasUnreadAdminMessage: { type: Boolean, default: false },
    onboardingEmails: {
      missingDocsSentAt: { type: Date, index: true },
      missingDocsAttempts: { type: Number, default: 0 },
      managementFollowUpSentAt: { type: Date, index: true },
      managementFollowUpAttempts: { type: Number, default: 0 },
    },
  },
  {
    timestamps: true,
  }
)

MerchantSchema.index({ hasUnreadAdminMessage: -1, deskSortAt: -1, createdAt: -1 })
MerchantSchema.index({ resellerId: 1, hasUnreadAdminMessage: -1, deskSortAt: -1, createdAt: -1 })

/**
 * Generates standardized merchant reference IDs:
 * Format: PGX-[ADMIN]-[SERIAL] (e.g. PGX-AR-001 for ARXO, PGX-PX-001 for Direct PGX)
 */
export async function generateMerchantRefId(resellerId?: string): Promise<string> {
  const rawReseller = String(resellerId || 'admin_root').toUpperCase().trim()
  const adminCode = rawReseller.includes('ARXO')
    ? 'AR'
    : rawReseller === 'ADMIN_ROOT' || rawReseller === 'ROOT'
      ? 'PX'
      : rawReseller.replace(/[^A-Z0-9]/g, '').slice(0, 2) || 'PX'

  const prefix = `PGX-${adminCode}-`
  const regex = new RegExp(`^${prefix}(\\d+)`, 'i')

  try {
    const existing = await mongoose.model<IMerchant>('Merchant').find({ refId: regex }, { refId: 1 }).lean()
    let maxNum = 0
    for (const m of existing) {
      if (m.refId) {
        const match = m.refId.match(regex)
        if (match && match[1]) {
          const num = parseInt(match[1], 10)
          if (!isNaN(num) && num > maxNum) {
            maxNum = num
          }
        }
      }
    }

    const nextNum = maxNum + 1
    const serial = String(nextNum).padStart(3, '0')
    return `${prefix}${serial}`
  } catch {
    const randomHex = crypto.randomBytes(3).toString('hex').toUpperCase()
    return `PGX-${adminCode}-${randomHex}`
  }
}

// Pre-save hook: Hash password and auto-generate unique refId and apiKey
MerchantSchema.pre('save', async function (next) {
  // Generate Ref ID if absent
  if (!this.refId) {
    try {
      this.refId = await generateMerchantRefId(this.resellerId)
    } catch {
      const randomHex = crypto.randomBytes(3).toString('hex').toUpperCase()
      this.refId = `PGX-PX-${randomHex}`
    }
  }

  // Ensure deskSortAt defaults cleanly on new merchants
  if (!this.deskSortAt) {
    this.deskSortAt = this.createdAt || new Date()
  }

  // Generate API key if absent
  if (!this.apiKey) {
    this.apiKey = `pgx_live_${crypto.randomBytes(16).toString('hex')}`
  }

  // Hash password if modified
  if (!this.isModified('password') || !this.password) {
    return next()
  }

  try {
    const salt = await bcrypt.genSalt(10)
    this.password = await bcrypt.hash(this.password, salt)
    next()
  } catch (err) {
    next(err as Error)
  }
})

// Compare password method
MerchantSchema.methods.comparePassword = async function (candidatePassword: string): Promise<boolean> {
  if (!this.password) return false
  return bcrypt.compare(candidatePassword, this.password)
}

export const Merchant = mongoose.model<IMerchant>('Merchant', MerchantSchema)
