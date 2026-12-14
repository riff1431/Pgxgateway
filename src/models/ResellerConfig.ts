import mongoose, { Document, Schema } from 'mongoose'
import type { BridgeProfile } from './SystemConfig.js'

export interface IResellerConfig extends Document {
  resellerId: string
  role?: 'admin' | 'super_admin'
  name?: string
  email?: string
  passwordHash?: string
  resetPasswordToken?: string
  resetPasswordExpires?: Date
  status: 'active' | 'suspended'
  stripe: {
    publishableKey: string
    secretKey: string
    webhookSecret: string
    isConfigured: boolean
    mode: 'test' | 'live'
  }
  feeSettings: {
    basePlatformFee: number // Fixed 9.0%
    merchantFeeRate: number // Configured by reseller, must be >= 9.0%
  }
  prepaidBalance: number
  totalVolumeProcessed: number
  totalPlatformFeesEarned: number
  totalResellerProfit: number
  payoutTerms?: string
  defaultBridge?: BridgeProfile
  domains?: string[]
  branding?: {
    siteName?: string
    logoUrl?: string
    faviconUrl?: string
    primaryColor?: string
    supportEmail?: string
    supportPhone?: string
    supportWhatsapp?: string
    supportTelegram?: string
  }
  pricing?: {
    wholesalePct?: number
    wholesaleFixedCents?: number
    setupFee?: number
    monthlyFee?: number
    holdDays?: number
    reserveRate?: number
    reserveDays?: number
  }
  createdBy?: string
  createdAt: Date
  updatedAt: Date
}

const ResellerConfigSchema = new Schema<IResellerConfig>(
  {
    resellerId: {
      type: String,
      required: true,
      unique: true,
      default: 'admin_root',
      index: true,
    },
    role: {
      type: String,
      enum: ['admin', 'super_admin'],
      default: 'admin',
      index: true,
    },
    name: {
      type: String,
      trim: true,
      default: 'Primary Root Gateway',
    },
    email: {
      type: String,
      trim: true,
      lowercase: true,
      index: true,
      sparse: true,
    },
    passwordHash: {
      type: String,
      select: false, // Hidden from queries by default for security
    },
    resetPasswordToken: {
      type: String,
      select: false,
    },
    resetPasswordExpires: {
      type: Date,
      select: false,
    },
    status: {
      type: String,
      enum: ['active', 'suspended'],
      default: 'active',
      index: true,
    },
    stripe: {
      publishableKey: { type: String, default: '', trim: true },
      secretKey: { type: String, default: '', trim: true },
      webhookSecret: { type: String, default: '', trim: true },
      isConfigured: { type: Boolean, default: false },
      mode: { type: String, enum: ['test', 'live'], default: 'test' },
    },
    feeSettings: {
      basePlatformFee: { type: Number, default: 9.0, min: 0 },
      merchantFeeRate: { type: Number, default: 12.0, min: 0 },
    },
    prepaidBalance: { type: Number, default: 0 },
    totalVolumeProcessed: { type: Number, default: 0 },
    totalPlatformFeesEarned: { type: Number, default: 0 },
    totalResellerProfit: { type: Number, default: 0 },
    payoutTerms: { type: String, default: 'Weekly Wire / Crypto Transfer' },
    defaultBridge: {
      type: String,
      enum: ['marketplace', 'leads', 'leads_auto', '1pay', 'paygate', 'card2crypto', 'ultimate', 'zenvora', 'rotator', 'rotator_auto', 'payeasy'],
      default: 'marketplace',
    },
    domains: {
      type: [String],
      default: [],
      index: true,
    },
    branding: {
      siteName: { type: String, trim: true },
      logoUrl: { type: String, trim: true },
      faviconUrl: { type: String, trim: true },
      primaryColor: { type: String, trim: true },
      supportEmail: { type: String, trim: true },
      supportPhone: { type: String, trim: true },
      supportWhatsapp: { type: String, trim: true },
      supportTelegram: { type: String, trim: true },
    },
    pricing: {
      wholesalePct: { type: Number, min: 0 },
      wholesaleFixedCents: { type: Number, min: 0 },
      setupFee: { type: Number, min: 0 },
      monthlyFee: { type: Number, min: 0 },
      holdDays: { type: Number, min: 0 },
      reserveRate: { type: Number, min: 0 },
      reserveDays: { type: Number, min: 0 },
    },
    createdBy: { type: String, default: 'super_admin' },
  },
  {
    timestamps: true,
  }
)

export const ResellerConfig = mongoose.model<IResellerConfig>('ResellerConfig', ResellerConfigSchema)
