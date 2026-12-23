import mongoose, { Document, Schema } from 'mongoose'

export type BridgeProfile = 'marketplace' | 'leads' | 'leads_auto' | '1pay' | 'paygate' | 'card2crypto' | 'ultimate' | 'zenvora' | 'rotator' | 'rotator_auto' | 'payeasy'

export type WalletBridgeProviderId = 'paygate' | 'card2crypto'

export const VALID_BRIDGE_PROFILES: readonly BridgeProfile[] = [
  'marketplace',
  'leads',
  'leads_auto',
  '1pay',
  'paygate',
  'card2crypto',
  'ultimate',
  'zenvora',
  'rotator',
  'rotator_auto',
  'payeasy',
] as const

export function isStripeRotatorBridge(bridge?: string | null): bridge is 'rotator' | 'rotator_auto' {
  return bridge === 'rotator' || bridge === 'rotator_auto'
}

export interface IPayEasyConfig {
  enabled: boolean
  isConfigured: boolean
  siteId: string
  apiToken: string
  webhookSecret: string
  webhookUrl: string
}

export interface IEcomBridgeStripeCredentials {
  testPublishableKey: string
  testSecretKey: string
  testWebhookSecret: string
  livePublishableKey: string
  liveSecretKey: string
  liveWebhookSecret: string
}

export interface IEcomBridgesStripeConfig {
  marketplace: IEcomBridgeStripeCredentials
  leads: IEcomBridgeStripeCredentials
  zenvora: IEcomBridgeStripeCredentials
}

export interface IUltimateGatewayConfig {
  enabled: boolean
  dedupeWithOnePay: boolean
  maxPaygateFeePercent: number
  includeCard2CryptoFallback: boolean
  enabledSubBridges: string[]
}

export interface IStripeRotatorCustomBridge {
  id: string
  name: string
  domain: string
  url: string
  secret: string
  enabled: boolean
  weight: number
  testPublishableKey?: string
  testSecretKey?: string
  testWebhookSecret?: string
  livePublishableKey?: string
  liveSecretKey?: string
  liveWebhookSecret?: string
}

export interface IStripeRotatorConfig {
  enabled: boolean
  failoverEnabled: boolean
  enabledBuiltInBridges: string[]
  builtInWeights?: Record<string, number>
  customBridges: IStripeRotatorCustomBridge[]
  rrCursor?: number
  alertsEnabled?: boolean
  healthMonitorEnabled?: boolean
  alertEmail?: string
  alertCooldownMinutes?: number
  countryBlockingEnabled?: boolean
  blockedCountries?: string[]
  countryBlockMessage?: string
}

export interface IWalletBridgeConfig {
  enabled: boolean
  isConfigured: boolean
  payoutWallet: string
  apiBaseUrl: string
  checkoutBaseUrl: string
  statusBaseUrl: string
  whiteLabelDomain: string
  routingMode: 'multi' | 'provider' | 'selected'
  defaultProvider: string
  allowedProviders: string[]
  webhookBaseUrl: string
}

export interface ISystemConfig extends Document {
  siteName: string
  logoUrl?: string
  faviconUrl?: string
  supportEmail?: string
  supportPhone?: string
  supportTelegram?: string
  supportWhatsapp?: string
  stripe?: {
    publishableKey: string
    secretKey: string
    webhookSecret: string
    isConfigured: boolean
    mode: 'test' | 'live'
  }
  onePay?: {
    liveApiKey: string
    testApiKey: string
    liveWebhookSecret: string
    testWebhookSecret: string
    liveEndpointSecret: string
    testEndpointSecret: string
    webhookUrl: string
    enabled: boolean
    isConfigured: boolean
    customCheckoutEnabled: boolean
    customCheckoutApiBase: string
    customCheckoutFrontendBase: string
  }
  paygate?: IWalletBridgeConfig
  card2crypto?: IWalletBridgeConfig
  ultimate?: IUltimateGatewayConfig
  stripeRotator?: IStripeRotatorConfig
  payeasy?: IPayEasyConfig
  ecomBridges?: IEcomBridgesStripeConfig
  nowPayments?: {
    apiKey: string
    publicKey: string
    ipnSecret: string
    email: string
    password: string
    ipnCallbackUrl: string
    defaultCurrency: string
    autoPayoutEnabled: boolean
    minAutoPayoutUSD: number
    enabled: boolean
    isConfigured: boolean
  }
  cryptoWallets?: {
    btcAddress: string
    usdcEthAddress: string
  }
  mailgun?: {
    apiKey: string
    domain: string
    from: string
  }
  setupFeePriceUSD: number
  setupFeePresetAltUSD: number
  officialGithubHandle: string
  affiliateCommissionRate: number
  updatedAt: Date
  createdAt: Date
}

function createWalletBridgeSchemaFields(defaults: {
  apiBaseUrl: string
  checkoutBaseUrl: string
  statusBaseUrl: string
}) {
  return {
    enabled: { type: Boolean, default: false },
    isConfigured: { type: Boolean, default: false },
    payoutWallet: { type: String, default: '', trim: true },
    apiBaseUrl: { type: String, default: defaults.apiBaseUrl, trim: true },
    checkoutBaseUrl: { type: String, default: defaults.checkoutBaseUrl, trim: true },
    statusBaseUrl: { type: String, default: defaults.statusBaseUrl, trim: true },
    whiteLabelDomain: { type: String, default: '', trim: true },
    routingMode: { type: String, enum: ['multi', 'provider', 'selected'], default: 'multi' },
    defaultProvider: { type: String, default: 'stripe', trim: true },
    allowedProviders: { type: [String], default: [] },
    webhookBaseUrl: {
      type: String,
      default: 'https://api.pgxgateway.com/api/v1/webhooks/wallet-bridge',
      trim: true,
    },
  }
}

function createEcomBridgeStripeSchemaFields() {
  return {
    testPublishableKey: { type: String, default: '', trim: true },
    testSecretKey: { type: String, default: '', trim: true },
    testWebhookSecret: { type: String, default: '', trim: true },
    livePublishableKey: { type: String, default: '', trim: true },
    liveSecretKey: { type: String, default: '', trim: true },
    liveWebhookSecret: { type: String, default: '', trim: true },
  }
}

const SystemConfigSchema = new Schema<ISystemConfig>(
  {
    siteName: {
      type: String,
      required: true,
      default: 'PGX Gateway',
      trim: true,
    },
    logoUrl: {
      type: String,
      default: '',
      trim: true,
    },
    faviconUrl: {
      type: String,
      default: '/favicon.svg',
      trim: true,
    },
    supportEmail: {
      type: String,
      default: 'support@pgxgateway.com',
      trim: true,
    },
    supportPhone: {
      type: String,
      default: '+1 (800) 749-4283',
      trim: true,
    },
    supportTelegram: {
      type: String,
      default: '@pgxsupport',
      trim: true,
    },
    supportWhatsapp: {
      type: String,
      default: '+1 (437) 577-8785',
      trim: true,
    },
    stripe: {
      publishableKey: { type: String, default: '', trim: true },
      secretKey: { type: String, default: '', trim: true },
      webhookSecret: { type: String, default: '', trim: true },
      isConfigured: { type: Boolean, default: false },
      mode: { type: String, enum: ['test', 'live'], default: 'test' },
    },
    onePay: {
      liveApiKey: { type: String, default: '', trim: true },
      testApiKey: { type: String, default: '', trim: true },
      liveWebhookSecret: { type: String, default: '', trim: true },
      testWebhookSecret: { type: String, default: '', trim: true },
      liveEndpointSecret: { type: String, default: '', trim: true },
      testEndpointSecret: { type: String, default: '', trim: true },
      webhookUrl: { type: String, default: 'https://api.pgxgateway.com/api/v1/webhooks/1pay', trim: true },
      enabled: { type: Boolean, default: false },
      isConfigured: { type: Boolean, default: false },
      customCheckoutEnabled: { type: Boolean, default: false },
      customCheckoutApiBase: { type: String, default: 'https://pay.pgxgateway.com/api', trim: true },
      customCheckoutFrontendBase: { type: String, default: 'https://pgxgateway.com', trim: true },
    },
    paygate: createWalletBridgeSchemaFields({
      apiBaseUrl: 'https://api.withoutkyc.to',
      checkoutBaseUrl: 'https://checkout.withoutkyc.to',
      statusBaseUrl: 'https://api.withoutkyc.to',
    }),
    card2crypto: createWalletBridgeSchemaFields({
      apiBaseUrl: 'https://api.card2crypto.org',
      checkoutBaseUrl: 'https://pay.card2crypto.org',
      statusBaseUrl: 'https://api.card2crypto.org',
    }),
    ultimate: {
      enabled: { type: Boolean, default: true },
      dedupeWithOnePay: { type: Boolean, default: true },
      maxPaygateFeePercent: { type: Number, default: 3, min: 1, max: 10 },
      includeCard2CryptoFallback: { type: Boolean, default: true },
      enabledSubBridges: { type: [String], default: ['1pay', 'paygate', 'card2crypto'] },
    },
    stripeRotator: {
      enabled: { type: Boolean, default: true },
      failoverEnabled: { type: Boolean, default: true },
      enabledBuiltInBridges: { type: [String], default: ['marketplace', 'leads'] },
      builtInWeights: {
        type: Schema.Types.Mixed,
        default: { marketplace: 1, leads: 1, zenvora: 1 },
      },
      customBridges: {
        type: [
          new Schema(
            {
              id: { type: String, required: true, trim: true, lowercase: true },
              name: { type: String, required: true, trim: true },
              domain: { type: String, default: '', trim: true },
              url: { type: String, required: true, trim: true },
              secret: { type: String, required: true, trim: true },
              enabled: { type: Boolean, default: true },
              weight: { type: Number, default: 1, min: 1, max: 10 },
              testPublishableKey: { type: String, default: '', trim: true },
              testSecretKey: { type: String, default: '', trim: true },
              testWebhookSecret: { type: String, default: '', trim: true },
              livePublishableKey: { type: String, default: '', trim: true },
              liveSecretKey: { type: String, default: '', trim: true },
              liveWebhookSecret: { type: String, default: '', trim: true },
            },
            { _id: false }
          ),
        ],
        default: [],
      },
      rrCursor: { type: Number, default: 0 },
      alertsEnabled: { type: Boolean, default: true },
      healthMonitorEnabled: { type: Boolean, default: true },
      alertEmail: { type: String, default: 'Register@pgxgateway.com', trim: true },
      alertCooldownMinutes: { type: Number, default: 30, min: 5, max: 1440 },
      countryBlockingEnabled: { type: Boolean, default: true },
      blockedCountries: { type: [String], default: undefined },
      countryBlockMessage: {
        type: String,
        default:
          'Your country is not approved to use Stripe for credit card payments. Please ask host for another payment method.',
        trim: true,
      },
    },
    payeasy: {
      enabled: { type: Boolean, default: false },
      isConfigured: { type: Boolean, default: false },
      siteId: { type: String, default: '', trim: true },
      apiToken: { type: String, default: '', trim: true },
      webhookSecret: { type: String, default: '', trim: true },
      webhookUrl: { type: String, default: 'https://api.pgxgateway.com/api/v1/webhooks/payeasy', trim: true },
    },
    ecomBridges: {
      marketplace: createEcomBridgeStripeSchemaFields(),
      leads: createEcomBridgeStripeSchemaFields(),
      zenvora: createEcomBridgeStripeSchemaFields(),
    },
    nowPayments: {
      apiKey: { type: String, default: '', trim: true },
      publicKey: { type: String, default: '', trim: true },
      ipnSecret: { type: String, default: '', trim: true },
      email: { type: String, default: '', lowercase: true, trim: true },
      password: { type: String, default: '' },
      ipnCallbackUrl: { type: String, default: 'https://api.pgxgateway.com/api/v1/webhooks/nowpayments', trim: true },
      defaultCurrency: { type: String, default: 'usdcmatic', lowercase: true, trim: true },
      autoPayoutEnabled: { type: Boolean, default: false },
      minAutoPayoutUSD: { type: Number, default: 10, min: 1 },
      enabled: { type: Boolean, default: false },
      isConfigured: { type: Boolean, default: false },
    },
    cryptoWallets: {
      btcAddress: { type: String, default: '3DyMA7VZavn4iA4m4scrjMHJyaEn1XRmaz', trim: true },
      usdcEthAddress: { type: String, default: '0x4520FBE6d418c1bAcE97A1E517e5Be2d78eb9598', trim: true },
    },
    mailgun: {
      apiKey: { type: String, default: '', trim: true },
      domain: { type: String, default: 'pgxgateway.com', trim: true },
      from: { type: String, default: 'PGX Gateway <support@pgxgateway.com>', trim: true },
    },
    setupFeePriceUSD: {
      type: Number,
      default: 999.0,
      min: 0,
    },
    setupFeePresetAltUSD: {
      type: Number,
      default: 565.0, // PRD v1.0 Section 01 turnkey VIP tier
      min: 0,
    },
    officialGithubHandle: {
      type: String,
      default: 'huipper-dev',
      trim: true,
    },
    affiliateCommissionRate: {
      type: Number,
      default: 20.0, // 20% commission to referring reseller
      min: 0,
      max: 100,
    },
  },
  {
    timestamps: true,
  }
)

export const SystemConfig = mongoose.model<ISystemConfig>('SystemConfig', SystemConfigSchema)
