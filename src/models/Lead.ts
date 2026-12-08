import mongoose, { Document, Schema, Types } from 'mongoose'

export interface ILead extends Document {
  merchantId: Types.ObjectId | string
  merchantRefId: string
  resellerId: string
  name: string
  email: string
  phone?: string
  consentMarketing: boolean
  consentTextVersion: string
  consentedAt?: Date
  source: string
  transactionIds: string[]
  lastTransactionAt: Date
  createdAt: Date
  updatedAt: Date
}

const LeadSchema = new Schema<ILead>(
  {
    merchantId: {
      type: Schema.Types.ObjectId,
      ref: 'Merchant',
      required: true,
      index: true,
    },
    merchantRefId: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    resellerId: {
      type: String,
      default: 'admin_root',
      trim: true,
      index: true,
    },
    name: {
      type: String,
      trim: true,
      default: '',
    },
    email: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      index: true,
    },
    phone: {
      type: String,
      trim: true,
      default: '',
    },
    consentMarketing: {
      type: Boolean,
      default: false,
      index: true,
    },
    consentTextVersion: {
      type: String,
      default: 'v1_checkout_optin',
    },
    consentedAt: {
      type: Date,
    },
    source: {
      type: String,
      default: 'checkout',
    },
    transactionIds: {
      type: [String],
      default: [],
    },
    lastTransactionAt: {
      type: Date,
      default: Date.now,
    },
  },
  {
    timestamps: true,
  }
)

LeadSchema.index({ merchantId: 1, email: 1 }, { unique: true })

export const Lead = mongoose.model<ILead>('Lead', LeadSchema)
