import { Request, Response, NextFunction } from 'express'
import crypto from 'node:crypto'
import {
  SystemConfig,
  ISystemConfig,
  isStripeRotatorBridge,
  type BridgeProfile,
  type IEcomBridgeStripeCredentials,
  type IWalletBridgeConfig,
  type WalletBridgeProviderId,
} from '../models/SystemConfig.js'
import { Merchant, type IMerchant } from '../models/Merchant.js'
import { SetupMessage } from '../models/SetupMessage.js'
import { ResellerConfig } from '../models/ResellerConfig.js'
import { Notification } from '../models/Notification.js'
import { Transaction } from '../models/Transaction.js'
import { createStripeCheckoutSession, getStripeClient, getOrCreateStripeCustomer } from '../services/stripe.service.js'
import { parseMonthlyFee } from '../services/subscription.service.js'
import { emitToAdmins, emitToMerchant, isRoomConnected, WS_EVENTS } from '../services/socket.service.js'
import {
  WALLET_BRIDGE_PROVIDERS,
  fetchWalletBridgeUpstreamProviders,
  isValidEvmAddress,
  isWalletBridgeProviderId,
  normalizeBaseUrl,
  sanitizeProviderIds,
} from '../services/walletBridge.service.js'
import {
  applyStripeRotatorSettingsUpdate,
  checkStripeRotatorPoolHealth,
  serializeStripeRotatorSettings,
} from '../services/stripeRotator.service.js'
import { sendTestBridgeAlertEmail } from '../services/bridgeAlert.service.js'
import { PAYEASY_DEFAULT_WEBHOOK_URL, testPayEasyApiConnection } from '../services/payeasy.service.js'
import { AuthRequest } from '../middleware/auth.middleware.js'
import { AdminRequest } from '../middleware/admin.middleware.js'
import { config as envConfig } from '../config/env.js'
import { syncMerchantMessageActivity } from '../utils/merchantActivity.js'
import { hasSubmittedCryptoPayment, isSetupPaymentPendingStatus, parseSetupFeeUSD } from '../utils/setupFee.js'

type EcomBridgeKey = 'marketplace' | 'leads' | 'zenvora'

function resolveMerchantSetupFeeUSD(merchant: { offer?: { setupFee?: string } }, config: ISystemConfig): number {
  let rawSetupFee = config.setupFeePriceUSD ?? 999.0
  if (rawSetupFee === 450) rawSetupFee = 999.0
  const parsedOfferFee = parseSetupFeeUSD(merchant.offer?.setupFee)
  if (parsedOfferFee !== undefined) {
    rawSetupFee = parsedOfferFee
  }
  return rawSetupFee
}

function resolveSetupBridgeCandidates(merchant: { assignedBridge?: BridgeProfile }): Array<{
  id: EcomBridgeKey
  name: string
  url: string
  secret: string
  enabled: boolean
}> {
  const bridges = envConfig.bridges || {}
  const envPreferred = String(process.env.SETUP_CHECKOUT_BRIDGE || '').trim().toLowerCase()
  const isEcomKey = (v: unknown): v is EcomBridgeKey =>
    v === 'marketplace' || v === 'leads' || v === 'zenvora'

  const orderedKeys: EcomBridgeKey[] = []
  if (isEcomKey(envPreferred)) orderedKeys.push(envPreferred)
  if (isStripeRotatorBridge(merchant.assignedBridge)) {
    for (const k of ['leads', 'zenvora'] as const) {
      if (!orderedKeys.includes(k)) orderedKeys.push(k)
    }
  } else if (merchant.assignedBridge === 'leads_auto') {
    if (!orderedKeys.includes('leads')) orderedKeys.push('leads')
  } else if (isEcomKey(merchant.assignedBridge) && !orderedKeys.includes(merchant.assignedBridge)) {
    orderedKeys.push(merchant.assignedBridge)
  }
  for (const k of ['marketplace', 'leads', 'zenvora'] as const) {
    if (!orderedKeys.includes(k)) orderedKeys.push(k)
  }

  const candidates = orderedKeys
    .map((key) => {
      const entry = bridges[key]
      if (!entry) return null
      return {
        id: key,
        name: entry.name || key,
        url: String(entry.url || '').trim(),
        secret: String(entry.secret || '').trim(),
        enabled: Boolean(entry.enabled),
      }
    })
    .filter((c): c is NonNullable<typeof c> => Boolean(c && c.enabled && c.url && c.secret))

  if (candidates.length === 0 && envConfig.ecomBridge?.enabled && envConfig.ecomBridge?.url && envConfig.ecomBridge?.secret) {
    candidates.push({
      id: 'marketplace',
      name: 'PGX MarketPlace (Legacy E-Com Bridge)',
      url: envConfig.ecomBridge.url.trim(),
      secret: envConfig.ecomBridge.secret.trim(),
      enabled: true,
    })
  }

  return candidates
}

async function getOrCreateSystemConfig(): Promise<ISystemConfig> {
  let config = await SystemConfig.findOne()
  if (!config) {
    config = await SystemConfig.create({
      siteName: 'PGX Gateway',
      setupFeePriceUSD: 999.0,
      setupFeePresetAltUSD: 1499.0,
      officialGithubHandle: 'huipper-dev',
      affiliateCommissionRate: 20.0,
      supportWhatsapp: '+1 (437) 577-8785',
      stripe: {
        publishableKey: '',
        secretKey: '',
        webhookSecret: '',
        isConfigured: false,
        mode: 'test',
      },
      cryptoWallets: {
        btcAddress: '3DyMA7VZavn4iA4m4scrjMHJyaEn1XRmaz',
        usdcEthAddress: '0x4520FBE6d418c1bAcE97A1E517e5Be2d78eb9598',
      },
    })
  } else {
    let changed = false
    if (!config.supportWhatsapp || config.supportWhatsapp === '+1 (800) 749-4283') {
      config.supportWhatsapp = '+1 (437) 577-8785'
      changed = true
    }
    if (!config.cryptoWallets || !config.cryptoWallets.btcAddress || !config.cryptoWallets.usdcEthAddress) {
      config.cryptoWallets = {
        btcAddress: config.cryptoWallets?.btcAddress || '3DyMA7VZavn4iA4m4scrjMHJyaEn1XRmaz',
        usdcEthAddress: config.cryptoWallets?.usdcEthAddress || '0x4520FBE6d418c1bAcE97A1E517e5Be2d78eb9598',
      }
      changed = true
    }
    if (changed) {
      await config.save()
    }
  }
  return config
}

// ----------------------------------------------------
// 1. SUPER ADMIN: Platform Settings
// ----------------------------------------------------
function maskSecretValue(value?: string): string {
  if (!value) return ''
  if (value.length <= 14) return '••••••••'
  return `${value.slice(0, 7)}...${value.slice(-4)}`
}

function serializeOnePaySettings(onePay?: ISystemConfig['onePay']) {
  return {
    liveApiKey: maskSecretValue(onePay?.liveApiKey),
    testApiKey: maskSecretValue(onePay?.testApiKey),
    liveWebhookSecret: maskSecretValue(onePay?.liveWebhookSecret),
    testWebhookSecret: maskSecretValue(onePay?.testWebhookSecret),
    liveEndpointSecret: maskSecretValue(onePay?.liveEndpointSecret),
    testEndpointSecret: maskSecretValue(onePay?.testEndpointSecret),
    hasLiveApiKey: Boolean(onePay?.liveApiKey),
    hasTestApiKey: Boolean(onePay?.testApiKey),
    hasLiveWebhookSecret: Boolean(onePay?.liveWebhookSecret),
    hasTestWebhookSecret: Boolean(onePay?.testWebhookSecret),
    hasLiveEndpointSecret: Boolean(onePay?.liveEndpointSecret),
    hasTestEndpointSecret: Boolean(onePay?.testEndpointSecret),
    webhookUrl: onePay?.webhookUrl || 'https://api.pgxgateway.com/api/v1/webhooks/1pay',
    enabled: Boolean(onePay?.enabled),
    isConfigured: Boolean(onePay?.isConfigured),
    customCheckoutEnabled: Boolean(onePay?.customCheckoutEnabled),
    customCheckoutApiBase: onePay?.customCheckoutApiBase || 'https://pay.pgxgateway.com/api',
    customCheckoutFrontendBase: onePay?.customCheckoutFrontendBase || 'https://pgxgateway.com',
  }
}

function serializeNowPaymentsSettings(np?: ISystemConfig['nowPayments']) {
  return {
    apiKey: maskSecretValue(np?.apiKey),
    publicKey: np?.publicKey || '',
    ipnSecret: maskSecretValue(np?.ipnSecret),
    email: np?.email || '',
    password: np?.password ? '••••••••' : '',
    hasApiKey: Boolean(np?.apiKey),
    hasIpnSecret: Boolean(np?.ipnSecret),
    hasPassword: Boolean(np?.password),
    ipnCallbackUrl: np?.ipnCallbackUrl || 'https://api.pgxgateway.com/api/v1/webhooks/nowpayments',
    defaultCurrency: np?.defaultCurrency || 'usdcmatic',
    autoPayoutEnabled: Boolean(np?.autoPayoutEnabled),
    minAutoPayoutUSD: np?.minAutoPayoutUSD ?? 10,
    enabled: Boolean(np?.enabled),
    isConfigured: Boolean(np?.isConfigured),
  }
}

function serializePayEasySettings(pe?: ISystemConfig['payeasy']) {
  const siteId = (pe?.siteId || '').trim()
  return {
    enabled: Boolean(pe?.enabled),
    isConfigured: Boolean(siteId && pe?.apiToken),
    siteId,
    apiToken: maskSecretValue(pe?.apiToken),
    webhookSecret: maskSecretValue(pe?.webhookSecret),
    hasApiToken: Boolean(pe?.apiToken),
    hasWebhookSecret: Boolean(pe?.webhookSecret),
    webhookUrl: (pe?.webhookUrl || '').trim() || PAYEASY_DEFAULT_WEBHOOK_URL,
  }
}

function applyPayEasySettingsUpdate(config: ISystemConfig, incoming: Record<string, unknown>) {
  if (!config.payeasy) {
    config.payeasy = {
      enabled: false,
      isConfigured: false,
      siteId: '',
      apiToken: '',
      webhookSecret: '',
      webhookUrl: PAYEASY_DEFAULT_WEBHOOK_URL,
    }
  }

  if (typeof incoming.siteId === 'string') {
    config.payeasy.siteId = incoming.siteId.trim()
  }

  for (const field of ['apiToken', 'webhookSecret'] as const) {
    const val = incoming[field]
    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (!trimmed.includes('••••') && !trimmed.includes('...')) {
        config.payeasy[field] = trimmed
      }
    }
  }

  if (typeof incoming.webhookUrl === 'string' && incoming.webhookUrl.trim()) {
    config.payeasy.webhookUrl = incoming.webhookUrl.trim()
  }
  if (typeof incoming.enabled === 'boolean') {
    config.payeasy.enabled = incoming.enabled
  }

  config.payeasy.isConfigured = Boolean(config.payeasy.siteId && config.payeasy.apiToken)
  config.markModified('payeasy')
}

function serializeWalletBridgeSettings(
  provider: WalletBridgeProviderId,
  saved?: IWalletBridgeConfig
) {
  const meta = WALLET_BRIDGE_PROVIDERS[provider]
  const payoutWallet = (saved?.payoutWallet || '').trim()
  const allowedProviders = sanitizeProviderIds(saved?.allowedProviders)
  const routingMode: 'multi' | 'provider' | 'selected' =
    provider === 'paygate' && saved?.routingMode === 'selected'
      ? 'selected'
      : saved?.routingMode === 'provider'
        ? 'provider'
        : 'multi'
  return {
    enabled: Boolean(saved?.enabled),
    isConfigured: isValidEvmAddress(payoutWallet),
    payoutWallet,
    apiBaseUrl: normalizeBaseUrl(saved?.apiBaseUrl, meta.defaultApiBaseUrl),
    checkoutBaseUrl: normalizeBaseUrl(saved?.checkoutBaseUrl, meta.defaultCheckoutBaseUrl),
    statusBaseUrl: normalizeBaseUrl(saved?.statusBaseUrl, meta.defaultStatusBaseUrl),
    whiteLabelDomain: saved?.whiteLabelDomain || '',
    routingMode,
    defaultProvider: saved?.defaultProvider || 'stripe',
    allowedProviders,
    webhookBaseUrl: normalizeBaseUrl(saved?.webhookBaseUrl, meta.defaultWebhookBaseUrl),
  }
}

function applyWalletBridgeSettingsUpdate(
  config: ISystemConfig,
  provider: WalletBridgeProviderId,
  incoming: Record<string, unknown>
): string | null {
  const meta = WALLET_BRIDGE_PROVIDERS[provider]
  const current = serializeWalletBridgeSettings(provider, config[provider])
  const next: IWalletBridgeConfig = {
    enabled: current.enabled,
    isConfigured: current.isConfigured,
    payoutWallet: current.payoutWallet,
    apiBaseUrl: current.apiBaseUrl,
    checkoutBaseUrl: current.checkoutBaseUrl,
    statusBaseUrl: current.statusBaseUrl,
    whiteLabelDomain: current.whiteLabelDomain,
    routingMode: current.routingMode,
    defaultProvider: current.defaultProvider,
    allowedProviders: current.allowedProviders,
    webhookBaseUrl: current.webhookBaseUrl,
  }

  if (typeof incoming.payoutWallet === 'string') {
    const wallet = incoming.payoutWallet.trim()
    if (wallet && !isValidEvmAddress(wallet)) {
      return `${meta.displayName} payout wallet must be a valid Polygon EVM address (0x followed by 40 hex characters).`
    }
    next.payoutWallet = wallet
  }
  if (typeof incoming.apiBaseUrl === 'string' && incoming.apiBaseUrl.trim()) {
    next.apiBaseUrl = normalizeBaseUrl(incoming.apiBaseUrl, meta.defaultApiBaseUrl)
  }
  if (typeof incoming.checkoutBaseUrl === 'string' && incoming.checkoutBaseUrl.trim()) {
    next.checkoutBaseUrl = normalizeBaseUrl(incoming.checkoutBaseUrl, meta.defaultCheckoutBaseUrl)
  }
  if (typeof incoming.statusBaseUrl === 'string' && incoming.statusBaseUrl.trim()) {
    next.statusBaseUrl = normalizeBaseUrl(incoming.statusBaseUrl, meta.defaultStatusBaseUrl)
  }
  if (typeof incoming.whiteLabelDomain === 'string') {
    next.whiteLabelDomain = incoming.whiteLabelDomain.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  }
  if (
    incoming.routingMode === 'provider' ||
    incoming.routingMode === 'multi' ||
    (provider === 'paygate' && incoming.routingMode === 'selected')
  ) {
    next.routingMode = incoming.routingMode
  }
  if (typeof incoming.defaultProvider === 'string' && incoming.defaultProvider.trim()) {
    next.defaultProvider = incoming.defaultProvider.trim().toLowerCase().slice(0, 40)
  }
  if (Array.isArray(incoming.allowedProviders)) {
    next.allowedProviders = sanitizeProviderIds(incoming.allowedProviders)
  }
  if (provider === 'paygate' && next.routingMode === 'selected' && next.allowedProviders.length === 0) {
    return 'Select at least one Gate 4 rail when using "Selected Rails Only" mode.'
  }
  if (typeof incoming.webhookBaseUrl === 'string' && incoming.webhookBaseUrl.trim()) {
    next.webhookBaseUrl = normalizeBaseUrl(incoming.webhookBaseUrl, meta.defaultWebhookBaseUrl)
  }
  if (typeof incoming.enabled === 'boolean') {
    next.enabled = incoming.enabled
  }

  next.isConfigured = isValidEvmAddress(next.payoutWallet)
  config[provider] = next
  config.markModified(provider)
  return null
}

function serializeEcomBridgeEntry(entry?: Partial<IEcomBridgeStripeCredentials>) {
  return {
    testPublishableKey: entry?.testPublishableKey || '',
    testSecretKey: maskSecretValue(entry?.testSecretKey),
    testWebhookSecret: maskSecretValue(entry?.testWebhookSecret),
    livePublishableKey: entry?.livePublishableKey || '',
    liveSecretKey: maskSecretValue(entry?.liveSecretKey),
    liveWebhookSecret: maskSecretValue(entry?.liveWebhookSecret),
    hasTestSecretKey: Boolean(entry?.testSecretKey),
    hasTestWebhookSecret: Boolean(entry?.testWebhookSecret),
    hasLiveSecretKey: Boolean(entry?.liveSecretKey),
    hasLiveWebhookSecret: Boolean(entry?.liveWebhookSecret),
  }
}

function serializeEcomBridgesSettings(ecomBridges?: ISystemConfig['ecomBridges']) {
  return {
    marketplace: serializeEcomBridgeEntry(ecomBridges?.marketplace),
    leads: serializeEcomBridgeEntry(ecomBridges?.leads),
    zenvora: serializeEcomBridgeEntry(ecomBridges?.zenvora),
  }
}

function emptyEcomBridgeEntry(): IEcomBridgeStripeCredentials {
  return {
    testPublishableKey: '',
    testSecretKey: '',
    testWebhookSecret: '',
    livePublishableKey: '',
    liveSecretKey: '',
    liveWebhookSecret: '',
  }
}

function serializeUltimateSettings(ult?: ISystemConfig['ultimate']) {
  const subs = sanitizeProviderIds(ult?.enabledSubBridges)
  return {
    enabled: ult?.enabled ?? true,
    dedupeWithOnePay: ult?.dedupeWithOnePay ?? true,
    maxPaygateFeePercent:
      typeof ult?.maxPaygateFeePercent === 'number' && !isNaN(ult.maxPaygateFeePercent)
        ? Math.min(10, Math.max(1, ult.maxPaygateFeePercent))
        : 3,
    includeCard2CryptoFallback: ult?.includeCard2CryptoFallback ?? true,
    enabledSubBridges: subs.length > 0 ? subs : ['1pay', 'paygate', 'card2crypto'],
  }
}

export async function getPlatformSettings(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const config = await getOrCreateSystemConfig()

    const maskedSecretKey = maskSecretValue(config.stripe?.secretKey)

    return res.status(200).json({
      success: true,
      settings: {
        siteName: config.siteName,
        logoUrl: config.logoUrl,
        faviconUrl: config.faviconUrl,
        supportEmail: config.supportEmail,
        supportPhone: config.supportPhone,
        supportTelegram: config.supportTelegram,
        supportWhatsapp: config.supportWhatsapp,
        setupFeePriceUSD: config.setupFeePriceUSD ?? 999.0,
        setupFeePresetAltUSD: config.setupFeePresetAltUSD ?? 565.0,
        officialGithubHandle: config.officialGithubHandle || 'huipper-dev',
        affiliateCommissionRate: config.affiliateCommissionRate ?? 20.0,
        stripe: {
          publishableKey: config.stripe?.publishableKey || '',
          secretKey: maskedSecretKey,
          hasSecretKey: Boolean(config.stripe?.secretKey),
          webhookSecret: config.stripe?.webhookSecret ? '••••••••' : '',
          isConfigured: Boolean(config.stripe?.isConfigured),
          mode: config.stripe?.mode || 'test',
        },
        onePay: serializeOnePaySettings(config.onePay),
        paygate: serializeWalletBridgeSettings('paygate', config.paygate),
        card2crypto: serializeWalletBridgeSettings('card2crypto', config.card2crypto),
        ultimate: serializeUltimateSettings(config.ultimate),
        stripeRotator: serializeStripeRotatorSettings(config),
        payeasy: serializePayEasySettings(config.payeasy),
        ecomBridges: serializeEcomBridgesSettings(config.ecomBridges),
        nowPayments: serializeNowPaymentsSettings(config.nowPayments),
        cryptoWallets: {
          btcAddress: config.cryptoWallets?.btcAddress || '3DyMA7VZavn4iA4m4scrjMHJyaEn1XRmaz',
          usdcEthAddress: config.cryptoWallets?.usdcEthAddress || '0x4520FBE6d418c1bAcE97A1E517e5Be2d78eb9598',
        },
      },
    })
  } catch (error) {
    next(error)
  }
}

export async function updatePlatformSettings(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const {
      siteName,
      setupFeePriceUSD,
      officialGithubHandle,
      affiliateCommissionRate,
      stripe,
      supportEmail,
      supportPhone,
      supportTelegram,
      supportWhatsapp,
    } = req.body

    const config = await getOrCreateSystemConfig()

    if (siteName !== undefined) config.siteName = siteName.trim()
    if (setupFeePriceUSD !== undefined) config.setupFeePriceUSD = Math.max(0, Number(setupFeePriceUSD))
    if (req.body.setupFeePresetAltUSD !== undefined) config.setupFeePresetAltUSD = Math.max(0, Number(req.body.setupFeePresetAltUSD))
    if (officialGithubHandle !== undefined) config.officialGithubHandle = officialGithubHandle.trim().replace(/^@/, '')
    if (affiliateCommissionRate !== undefined) config.affiliateCommissionRate = Math.min(100, Math.max(0, Number(affiliateCommissionRate)))
    if (supportEmail !== undefined) config.supportEmail = supportEmail.trim()
    if (supportPhone !== undefined) config.supportPhone = supportPhone.trim()
    if (supportTelegram !== undefined) config.supportTelegram = supportTelegram.trim()
    if (supportWhatsapp !== undefined) config.supportWhatsapp = supportWhatsapp.trim()

    if (req.body.cryptoWallets) {
      if (!config.cryptoWallets) {
        config.cryptoWallets = {
          btcAddress: '3DyMA7VZavn4iA4m4scrjMHJyaEn1XRmaz',
          usdcEthAddress: '0x4520FBE6d418c1bAcE97A1E517e5Be2d78eb9598',
        }
      }
      if (req.body.cryptoWallets.btcAddress !== undefined) {
        config.cryptoWallets.btcAddress = req.body.cryptoWallets.btcAddress.trim()
      }
      if (req.body.cryptoWallets.usdcEthAddress !== undefined) {
        config.cryptoWallets.usdcEthAddress = req.body.cryptoWallets.usdcEthAddress.trim()
      }
    }

    if (stripe) {
      if (!config.stripe) {
        config.stripe = {
          publishableKey: '',
          secretKey: '',
          webhookSecret: '',
          isConfigured: false,
          mode: 'test',
        }
      }

      if (stripe.publishableKey !== undefined) {
        config.stripe.publishableKey = stripe.publishableKey.trim()
      }

      // Only update secret key if non-masked new value is provided
      if (stripe.secretKey && !stripe.secretKey.includes('...')) {
        config.stripe.secretKey = stripe.secretKey.trim()
      }

      if (stripe.webhookSecret && !stripe.webhookSecret.includes('••••')) {
        config.stripe.webhookSecret = stripe.webhookSecret.trim()
      }

      if (stripe.mode && ['test', 'live'].includes(stripe.mode)) {
        config.stripe.mode = stripe.mode
      }

      config.stripe.isConfigured = Boolean(config.stripe.publishableKey && config.stripe.secretKey)

      // Sync Stripe credentials to Primary Gateway (admin_root / PlayGroundX)
      // so that both Setup Fees and Sub-Merchant checkouts are routed seamlessly
      try {
        await ResellerConfig.findOneAndUpdate(
          { resellerId: 'admin_root' },
          {
            $set: {
              'stripe.publishableKey': config.stripe.publishableKey,
              ...(config.stripe.secretKey ? { 'stripe.secretKey': config.stripe.secretKey } : {}),
              ...(config.stripe.webhookSecret ? { 'stripe.webhookSecret': config.stripe.webhookSecret } : {}),
              'stripe.mode': config.stripe.mode,
              'stripe.isConfigured': config.stripe.isConfigured,
            },
          },
          { upsert: true }
        )
      } catch (syncErr) {
        console.warn('[Platform Settings] Warning syncing Stripe config to admin_root:', syncErr)
      }
    }

    if (req.body.onePay) {
      const incoming = req.body.onePay as Record<string, unknown>
      if (!config.onePay) {
        config.onePay = {
          liveApiKey: '',
          testApiKey: '',
          liveWebhookSecret: '',
          testWebhookSecret: '',
          liveEndpointSecret: '',
          testEndpointSecret: '',
          webhookUrl: 'https://api.pgxgateway.com/api/v1/webhooks/1pay',
          enabled: false,
          isConfigured: false,
          customCheckoutEnabled: false,
          customCheckoutApiBase: 'https://pay.pgxgateway.com/api',
          customCheckoutFrontendBase: 'https://pgxgateway.com',
        }
      }

      const secretFields = [
        'liveApiKey',
        'testApiKey',
        'liveWebhookSecret',
        'testWebhookSecret',
        'liveEndpointSecret',
        'testEndpointSecret',
      ] as const

      for (const field of secretFields) {
        const rawVal = incoming[field]
        if (typeof rawVal === 'string') {
          const trimmed = rawVal.trim()
          if (trimmed && !trimmed.includes('...') && !trimmed.includes('••••')) {
            config.onePay[field] = trimmed
          }
        }
      }

      if (typeof incoming.webhookUrl === 'string' && incoming.webhookUrl.trim()) {
        config.onePay.webhookUrl = incoming.webhookUrl.trim()
      }
      if (typeof incoming.enabled === 'boolean') {
        config.onePay.enabled = incoming.enabled
      }
      if (typeof incoming.customCheckoutEnabled === 'boolean') {
        config.onePay.customCheckoutEnabled = incoming.customCheckoutEnabled
      }
      if (typeof incoming.customCheckoutApiBase === 'string' && incoming.customCheckoutApiBase.trim()) {
        config.onePay.customCheckoutApiBase = incoming.customCheckoutApiBase.trim().replace(/\/+$/, '')
      }
      if (typeof incoming.customCheckoutFrontendBase === 'string' && incoming.customCheckoutFrontendBase.trim()) {
        config.onePay.customCheckoutFrontendBase = incoming.customCheckoutFrontendBase.trim().replace(/\/+$/, '')
      }

      config.onePay.isConfigured = Boolean(config.onePay.liveApiKey || config.onePay.testApiKey)
    }

    if (req.body.payeasy && typeof req.body.payeasy === 'object') {
      applyPayEasySettingsUpdate(config, req.body.payeasy as Record<string, unknown>)
    }

    if (req.body.nowPayments) {
      const incoming = req.body.nowPayments as Record<string, unknown>
      if (!config.nowPayments) {
        config.nowPayments = {
          apiKey: '',
          publicKey: '',
          ipnSecret: '',
          email: '',
          password: '',
          ipnCallbackUrl: 'https://api.pgxgateway.com/api/v1/webhooks/nowpayments',
          defaultCurrency: 'usdcmatic',
          autoPayoutEnabled: false,
          minAutoPayoutUSD: 10,
          enabled: false,
          isConfigured: false,
        }
      }

      const secretFields = ['apiKey', 'ipnSecret', 'password'] as const
      for (const field of secretFields) {
        const rawVal = incoming[field]
        if (typeof rawVal === 'string') {
          const trimmed = rawVal.trim()
          if (trimmed && !trimmed.includes('...') && !trimmed.includes('••••')) {
            config.nowPayments[field] = trimmed
          }
        }
      }

      if (typeof incoming.publicKey === 'string') {
        config.nowPayments.publicKey = incoming.publicKey.trim()
      }
      if (typeof incoming.email === 'string' && incoming.email.trim()) {
        config.nowPayments.email = incoming.email.trim().toLowerCase()
      }
      if (typeof incoming.ipnCallbackUrl === 'string' && incoming.ipnCallbackUrl.trim()) {
        config.nowPayments.ipnCallbackUrl = incoming.ipnCallbackUrl.trim()
      }
      if (typeof incoming.defaultCurrency === 'string' && incoming.defaultCurrency.trim()) {
        config.nowPayments.defaultCurrency = incoming.defaultCurrency.trim().toLowerCase()
      }
      if (typeof incoming.enabled === 'boolean') {
        config.nowPayments.enabled = incoming.enabled
      }
      if (typeof incoming.autoPayoutEnabled === 'boolean') {
        config.nowPayments.autoPayoutEnabled = incoming.autoPayoutEnabled
      }
      if (incoming.minAutoPayoutUSD !== undefined && !isNaN(Number(incoming.minAutoPayoutUSD))) {
        config.nowPayments.minAutoPayoutUSD = Math.max(1, Number(incoming.minAutoPayoutUSD))
      }

      config.nowPayments.isConfigured = Boolean(
        config.nowPayments.apiKey && config.nowPayments.email && config.nowPayments.password
      )
    }

    for (const provider of ['paygate', 'card2crypto'] as const) {
      if (req.body[provider] && typeof req.body[provider] === 'object') {
        const validationErr = applyWalletBridgeSettingsUpdate(
          config,
          provider,
          req.body[provider] as Record<string, unknown>
        )
        if (validationErr) {
          return res.status(400).json({ success: false, message: validationErr })
        }
      }
    }

    if (req.body.ultimate && typeof req.body.ultimate === 'object') {
      const inc = req.body.ultimate as Record<string, unknown>
      const cur = serializeUltimateSettings(config.ultimate)
      const subs = Array.isArray(inc.enabledSubBridges)
        ? sanitizeProviderIds(inc.enabledSubBridges)
        : cur.enabledSubBridges
      const maxFee =
        inc.maxPaygateFeePercent !== undefined && !isNaN(Number(inc.maxPaygateFeePercent))
          ? Math.min(10, Math.max(1, Number(inc.maxPaygateFeePercent)))
          : cur.maxPaygateFeePercent
      config.ultimate = {
        enabled: typeof inc.enabled === 'boolean' ? inc.enabled : cur.enabled,
        dedupeWithOnePay: typeof inc.dedupeWithOnePay === 'boolean' ? inc.dedupeWithOnePay : cur.dedupeWithOnePay,
        maxPaygateFeePercent: maxFee,
        includeCard2CryptoFallback:
          typeof inc.includeCard2CryptoFallback === 'boolean'
            ? inc.includeCard2CryptoFallback
            : cur.includeCard2CryptoFallback,
        enabledSubBridges: subs.length > 0 ? subs : ['1pay', 'paygate', 'card2crypto'],
      }
      config.markModified('ultimate')
    }

    if (req.body.stripeRotator && typeof req.body.stripeRotator === 'object') {
      const rotatorUpdate = applyStripeRotatorSettingsUpdate(
        config.stripeRotator,
        req.body.stripeRotator as Record<string, unknown>
      )
      if (rotatorUpdate.error) {
        return res.status(400).json({ success: false, message: rotatorUpdate.error })
      }
      if (rotatorUpdate.config) {
        config.stripeRotator = rotatorUpdate.config
        config.markModified('stripeRotator')
      }
    }

    if (req.body.ecomBridges && typeof req.body.ecomBridges === 'object') {
      const incBridges = req.body.ecomBridges as Record<string, unknown>
      if (!config.ecomBridges) {
        config.ecomBridges = {
          marketplace: emptyEcomBridgeEntry(),
          leads: emptyEcomBridgeEntry(),
          zenvora: emptyEcomBridgeEntry(),
        }
      }
      for (const bKey of ['marketplace', 'leads', 'zenvora'] as const) {
        const rawEntry = incBridges[bKey]
        if (!rawEntry || typeof rawEntry !== 'object') continue
        const entryObj = rawEntry as Record<string, unknown>
        if (!config.ecomBridges[bKey]) {
          config.ecomBridges[bKey] = emptyEcomBridgeEntry()
        }
        for (const pubField of ['testPublishableKey', 'livePublishableKey'] as const) {
          if (typeof entryObj[pubField] === 'string') {
            config.ecomBridges[bKey][pubField] = entryObj[pubField].trim()
          }
        }
        for (const secField of [
          'testSecretKey',
          'testWebhookSecret',
          'liveSecretKey',
          'liveWebhookSecret',
        ] as const) {
          const val = entryObj[secField]
          if (typeof val === 'string') {
            const trimmed = val.trim()
            if (trimmed === '') {
              config.ecomBridges[bKey][secField] = ''
            } else if (!trimmed.includes('...') && !trimmed.includes('••••')) {
              config.ecomBridges[bKey][secField] = trimmed
            }
          }
        }
      }
      config.markModified('ecomBridges')
    }

    await config.save()

    return res.status(200).json({
      success: true,
      message: 'Platform settings updated successfully.',
      settings: {
        siteName: config.siteName,
        setupFeePriceUSD: config.setupFeePriceUSD,
        setupFeePresetAltUSD: config.setupFeePresetAltUSD,
        officialGithubHandle: config.officialGithubHandle,
        affiliateCommissionRate: config.affiliateCommissionRate,
        stripe: {
          publishableKey: config.stripe?.publishableKey || '',
          hasSecretKey: Boolean(config.stripe?.secretKey),
          isConfigured: Boolean(config.stripe?.isConfigured),
          mode: config.stripe?.mode || 'test',
        },
        onePay: serializeOnePaySettings(config.onePay),
        paygate: serializeWalletBridgeSettings('paygate', config.paygate),
        card2crypto: serializeWalletBridgeSettings('card2crypto', config.card2crypto),
        ultimate: serializeUltimateSettings(config.ultimate),
        stripeRotator: serializeStripeRotatorSettings(config),
        payeasy: serializePayEasySettings(config.payeasy),
        ecomBridges: serializeEcomBridgesSettings(config.ecomBridges),
        nowPayments: serializeNowPaymentsSettings(config.nowPayments),
      },
    })
  } catch (error) {
    next(error)
  }
}

// ----------------------------------------------------
// 1.1 SUPER ADMIN: Test Stripe API Connection
// ----------------------------------------------------
export async function testStripeConnection(req: AdminRequest, res: Response, _next: NextFunction) {
  try {
    const { secretKey } = req.body
    let keyToTest = (secretKey || '').trim()

    // If key not passed or masked, fall back to saved config
    if (!keyToTest || keyToTest.includes('••••') || keyToTest.includes('...')) {
      const config = await getOrCreateSystemConfig()
      keyToTest = config.stripe?.secretKey || ''
    }

    if (!keyToTest) {
      return res.status(400).json({
        success: false,
        message: 'No Stripe Secret Key found to test. Please enter a valid Stripe Secret Key (sk_live_... or sk_test_...).',
      })
    }

    // Call Stripe official API directly to test authentication
    const stripe = getStripeClient(keyToTest)
    const balance = await stripe.balance.retrieve()

    const currencies = Array.from(new Set(balance.available.map((b) => b.currency.toUpperCase())))

    return res.status(200).json({
      success: true,
      livemode: balance.livemode,
      currencies,
      message: `Stripe authenticated successfully! Connected in ${balance.livemode ? 'LIVE PRODUCTION' : 'TEST'} mode. Supported currencies: ${currencies.join(', ') || 'USD'}.`,
    })
  } catch (error: any) {
    console.error('[Stripe Test Connection] Error:', error)
    return res.status(400).json({
      success: false,
      message: error?.message || 'Failed to authenticate with Stripe. Please check your Secret Key.',
    })
  }
}

// ----------------------------------------------------
// 1.2 SUPER ADMIN: Inspect Live Wallet-Bridge Providers (#4 & #5)
// ----------------------------------------------------
export async function testWalletBridgeConnection(req: AdminRequest, res: Response, _next: NextFunction) {
  try {
    const providerRaw = String(req.params.provider || '').trim().toLowerCase()
    if (!isWalletBridgeProviderId(providerRaw)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid provider. Expected "paygate" or "card2crypto".',
      })
    }

    const result = await fetchWalletBridgeUpstreamProviders(providerRaw)
    return res.status(200).json({
      success: true,
      provider: providerRaw,
      ...result,
    })
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: error?.message || 'Failed to inspect upstream providers.',
    })
  }
}

// ----------------------------------------------------
// 1.3 SUPER ADMIN: Check Bridge #8 Stripe Rotator Pool Health
// ----------------------------------------------------
export async function testStripeRotatorPool(_req: AdminRequest, res: Response, _next: NextFunction) {
  try {
    const health = await checkStripeRotatorPoolHealth()
    return res.status(200).json({
      success: true,
      ...health,
    })
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: error?.message || 'Failed to check Bridge #8 Stripe rotator pool health.',
    })
  }
}

export async function testStripeBridgeAlertEmail(req: AdminRequest, res: Response, _next: NextFunction) {
  try {
    const overrideEmail = typeof req.body?.alertEmail === 'string' ? req.body.alertEmail.trim() : undefined
    const result = await sendTestBridgeAlertEmail(overrideEmail)
    if (!result.success) {
      return res.status(400).json({
        success: false,
        to: result.to,
        message: result.error || 'Failed to send test alert email. Verify Mailgun credentials.',
      })
    }
    return res.status(200).json({
      success: true,
      to: result.to,
      message: `Test bridge alert email sent to ${result.to}.`,
    })
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: error?.message || 'Failed to dispatch test alert email.',
    })
  }
}

export async function testPayEasyConnection(req: AdminRequest, res: Response) {
  try {
    const rawSiteId = typeof req.body?.siteId === 'string' ? req.body.siteId.trim() : undefined
    const rawToken = typeof req.body?.apiToken === 'string' ? req.body.apiToken.trim() : undefined
    const cleanToken =
      rawToken && !rawToken.includes('••••') && !rawToken.includes('...') ? rawToken : undefined

    const outcome = await testPayEasyApiConnection({
      siteId: rawSiteId || undefined,
      apiToken: cleanToken,
    })
    return res.status(outcome.ok ? 200 : outcome.statusCode || 400).json({
      success: outcome.ok,
      message: outcome.message,
    })
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: error?.message || 'Failed to verify PayEasy Cash App connection.',
    })
  }
}

// ----------------------------------------------------
// 2. MERCHANT: Setup Status & Checkout Session
// ----------------------------------------------------
export async function getMerchantSetupStatus(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const merchant = req.merchant
    if (!merchant) {
      return res.status(401).json({ success: false, message: 'Authentication required' })
    }

    const config = await getOrCreateSystemConfig()
    const rawSetupFee = resolveMerchantSetupFeeUSD(merchant, config)

    if (
      rawSetupFee === 0 &&
      isSetupPaymentPendingStatus(merchant.setupStatus) &&
      (merchant.accountMode === 'live' || merchant.offer?.accepted)
    ) {
      merchant.setupFeeAmount = 0
      merchant.setupPaidAt = merchant.setupPaidAt || new Date()
      merchant.setupStatus = 'paid_setup'
      await merchant.save()
    }

    const resolvedSetupFeeAmount =
      rawSetupFee === 0
        ? 0
        : merchant.setupFeeAmount !== undefined && merchant.setupFeeAmount !== null
          ? merchant.setupFeeAmount
          : rawSetupFee

    return res.status(200).json({
      success: true,
      setup: {
        merchantId: merchant._id,
        refId: merchant.refId,
        fullName: merchant.fullName,
        businessEmail: merchant.businessEmail,
        websiteDomain: merchant.websiteDomain || merchant.website || '',
        gitRepoUrl: merchant.gitRepoUrl || '',
        setupStatus: merchant.setupStatus || 'pending_payment',
        setupFeeAmount: resolvedSetupFeeAmount,
        setupPaidAt: merchant.setupPaidAt || null,
        gitCollabStatus: merchant.gitCollabStatus || 'pending',
        envConfig: merchant.envConfig || '',
        officialGithubHandle: config.officialGithubHandle || 'huipper-dev',
        setupFeePriceUSD: rawSetupFee,
        setupFeePresetAltUSD: config.setupFeePresetAltUSD || 565.0,
        resellerId: merchant.resellerId || 'admin_root',
        isStripeReady: Boolean(config.stripe?.isConfigured && config.stripe?.secretKey),
        supportWhatsapp: config.supportWhatsapp && config.supportWhatsapp !== '+1 (800) 749-4283' ? config.supportWhatsapp : '+1 (437) 577-8785',
        hostingProvider: merchant.hostingProvider || '',
        techStack: merchant.techStack || '',
        companyDescription: merchant.companyDescription || '',
        brandLogoUrl: merchant.brandLogoUrl || '',
        primaryColor: merchant.primaryColor || '#D946EF',
        secondaryColor: merchant.secondaryColor || '#00F0FF',
        preferredDomain: merchant.preferredDomain || '',
        altDomain: merchant.altDomain || '',
        integrationNotes: merchant.integrationNotes || '',
        subscription: merchant.subscription || {
          status: 'none',
          monthlyFee: parseMonthlyFee(merchant.offer?.monthlyFee) || 99.0,
          autoRenew: true,
        },
        cryptoWallets: {
          btcAddress: config.cryptoWallets?.btcAddress || '3DyMA7VZavn4iA4m4scrjMHJyaEn1XRmaz',
          usdcEthAddress: config.cryptoWallets?.usdcEthAddress || '0x4520FBE6d418c1bAcE97A1E517e5Be2d78eb9598',
        },
        cryptoPayment: hasSubmittedCryptoPayment(merchant.cryptoPayment) ? merchant.cryptoPayment : null,
      },
    })
  } catch (error) {
    next(error)
  }
}

export interface SetupCheckoutOptions {
  baseAmountUSD: number
  /** Adds the 3% card processing surcharge on top of the base amount */
  includeStripeFee: boolean
  successUrl: string
  cancelUrl: string
  generatedByAdmin?: boolean
  adminEmail?: string
}

export type SetupCheckoutResult =
  | {
      ok: true
      checkoutUrl: string
      sessionId: string
      amount: number
      baseAmount: number
      surcharge: number
      bridgeUsed: string
    }
  | { ok: false; status: number; message: string }

/**
 * Shared Stripe (E-Commerce Bridge) setup-fee checkout creator.
 * Used by both merchant self-checkout and SuperAdmin "Generate Setup Fee Link".
 * Never changes merchant Live status. Payment completion is recorded via gateway-settle webhook.
 */
export async function initiateSetupBridgeCheckout(
  merchant: IMerchant,
  config: ISystemConfig,
  opts: SetupCheckoutOptions
): Promise<SetupCheckoutResult> {
  const baseAmount = Math.round(Number(opts.baseAmountUSD) * 100) / 100
  const stripeSurcharge = opts.includeStripeFee ? Math.round(baseAmount * 0.03 * 100) / 100 : 0
  const totalAmount = Math.round((baseAmount + stripeSurcharge) * 100) / 100

  const bridgeCandidates = resolveSetupBridgeCandidates(merchant)
  if (bridgeCandidates.length === 0) {
    return {
      ok: false,
      status: 503,
      message: 'E-Commerce payment gateway bridge is currently offline or disabled. Please contact administration.',
    }
  }

  const setupOrderId = `SETUP-${merchant._id.toString().slice(-6).toUpperCase()}`
  let lastErrorStatus = 502
  let lastErrorMessage = 'Failed to connect to E-Commerce payment bridge.'

  const setupMode: 'test' | 'live' = config.stripe?.mode === 'live' ? 'live' : 'test'

  for (const activeBridge of bridgeCandidates) {
    try {
      const bridgeStripeCfg = config.ecomBridges?.[activeBridge.id]
      const dbStripeKey = (
        setupMode === 'test' ? bridgeStripeCfg?.testSecretKey : bridgeStripeCfg?.liveSecretKey
      )?.trim()

      const bridgeEndpoint = `${activeBridge.url.replace(/\/+$/, '')}/api/gateway-bridge/initiate`
      console.log(
        `[Setup Checkout] Routing setup fee payment through ${activeBridge.name} (${activeBridge.id}): ${bridgeEndpoint} for merchant ${merchant.refId}${opts.generatedByAdmin ? ' [admin link]' : ''}`
      )

      const bridgeRes = await fetch(bridgeEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-gateway-bridge-secret': activeBridge.secret,
        },
        body: JSON.stringify({
          merchantRefId: merchant.refId || String(merchant._id),
          resellerId: merchant.resellerId || 'admin_root',
          orderId: setupOrderId,
          amount: totalAmount,
          currency: 'USD',
          customerEmail: merchant.businessEmail,
          customerName: merchant.legalName || merchant.fullName,
          productName: `PGX Enterprise Software License & Merchant Onboarding Kit`,
          successUrl: opts.successUrl,
          cancelUrl: opts.cancelUrl,
          mode: setupMode,
          ...(dbStripeKey ? { stripeSecretKey: dbStripeKey } : {}),
        }),
        signal: AbortSignal.timeout(20000),
      })

      if (!bridgeRes.ok) {
        const errText = await bridgeRes.text()
        console.warn(`[Setup Checkout] Bridge ${activeBridge.id} returned ${bridgeRes.status}: ${errText}`)
        lastErrorStatus = bridgeRes.status
        lastErrorMessage = `E-Commerce payment bridge error: ${errText || bridgeRes.statusText}`
        continue
      }

      const bridgeData = (await bridgeRes.json()) as any
      const sessionId = bridgeData.sessionId || bridgeData.data?.sessionId
      const checkoutUrl = bridgeData.checkoutUrl || bridgeData.data?.checkoutUrl
      if (!sessionId || !checkoutUrl) {
        lastErrorStatus = 502
        lastErrorMessage = 'E-Commerce payment bridge did not return a checkout URL.'
        continue
      }

      // Persist pending setup fee transaction keyed by stripeSessionId so gateway-settle reliably
      // identifies SETUP- payments even when the bridge normalizes Stripe metadata oid to ORD-XXXX.
      const setupCleanNum = setupOrderId.replace(/\D/g, '').slice(-4) || Date.now().toString().slice(-4)
      try {
        await Transaction.create({
          transactionId: `TXN_SETUP_PEND_${Date.now().toString().slice(-4)}_${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
          resellerId: merchant.resellerId || 'admin_root',
          merchantId: merchant._id,
          merchantRefId: merchant.refId || String(merchant._id),
          bridgeProfile: activeBridge.id,
          stripeSessionId: sessionId,
          paymentRef: `pgx_${setupCleanNum}`,
          orderId: setupOrderId,
          currency: 'USD',
          grossAmount: totalAmount,
          grossCents: Math.round(totalAmount * 100),
          platformFeeRate: 100,
          platformFeeAmount: totalAmount,
          platformFeeCents: Math.round(totalAmount * 100),
          resellerFeeRate: 0,
          resellerFeeAmount: 0,
          resellerFeeCents: 0,
          resellerProfitAmount: 0,
          resellerProfitCents: 0,
          merchantNetAmount: 0,
          merchantNetCents: 0,
          status: 'pending',
          customerEmail: merchant.businessEmail,
          metadata: {
            type: 'setup_fee',
            setupOrderId,
            setupBaseAmount: baseAmount,
            setupSurcharge: stripeSurcharge,
            generatedByAdmin: Boolean(opts.generatedByAdmin),
            ...(opts.adminEmail ? { generatedBy: opts.adminEmail } : {}),
          },
        })
      } catch (pendingErr: any) {
        console.warn(`[Setup Checkout] Non-blocking pending setup transaction save notice: ${pendingErr.message}`)
      }

      return {
        ok: true,
        checkoutUrl,
        sessionId,
        amount: totalAmount,
        baseAmount,
        surcharge: stripeSurcharge,
        bridgeUsed: activeBridge.id,
      }
    } catch (bridgeErr: any) {
      console.error(`[Setup Checkout] Failed to reach Bridge ${activeBridge.id}: ${bridgeErr.message}`)
      lastErrorStatus = 502
      lastErrorMessage = `Failed to connect to E-Commerce payment bridge: ${bridgeErr.message}`
    }
  }

  return { ok: false, status: lastErrorStatus, message: lastErrorMessage }
}

export async function createSetupCheckoutSession(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const merchant = req.merchant
    if (!merchant) {
      return res.status(401).json({ success: false, message: 'Authentication required' })
    }

    const { websiteDomain, gitRepoUrl } = req.body
    if (websiteDomain) merchant.websiteDomain = websiteDomain.trim()
    if (gitRepoUrl) merchant.gitRepoUrl = gitRepoUrl.trim()

    const config = await getOrCreateSystemConfig()

    const appOrigin = req.headers.origin || 'https://pgxgateway.com'
    const successUrl = `${appOrigin}/dashboard?tab=integration&setup_payment=success&session_id={CHECKOUT_SESSION_ID}`
    const cancelUrl = `${appOrigin}/dashboard?tab=integration&setup_payment=cancelled`

    const rawSetupFee = resolveMerchantSetupFeeUSD(merchant, config)
    if (rawSetupFee <= 0) {
      if (isSetupPaymentPendingStatus(merchant.setupStatus)) {
        merchant.setupFeeAmount = 0
        merchant.setupPaidAt = merchant.setupPaidAt || new Date()
        merchant.setupStatus = 'paid_setup'
        await merchant.save()
      }
      return res.status(400).json({
        success: false,
        message: 'Setup fee is waived ($0). No card payment is required.',
      })
    }

    const result = await initiateSetupBridgeCheckout(merchant, config, {
      baseAmountUSD: rawSetupFee,
      includeStripeFee: true,
      successUrl,
      cancelUrl,
    })

    if (!result.ok) {
      return res.status(result.status).json({ success: false, message: result.message })
    }

    return res.status(200).json({
      success: true,
      checkoutUrl: result.checkoutUrl,
      sessionId: result.sessionId,
      amount: result.amount,
      baseAmount: result.baseAmount,
      surcharge: result.surcharge,
      bridgeUsed: result.bridgeUsed,
      mode: 'ecom_bridge',
    })
  } catch (error) {
    next(error)
  }
}

// ----------------------------------------------------
// 3. MERCHANT: Submit Collaboration & .env Variables
// ----------------------------------------------------
export async function submitCollabDetails(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const merchant = req.merchant
    if (!merchant) {
      return res.status(401).json({ success: false, message: 'Authentication required' })
    }

    const {
      websiteDomain,
      gitRepoUrl,
      envConfig,
      inviteSent,
      hostingProvider,
      techStack,
      companyDescription,
      brandLogoUrl,
      primaryColor,
      secondaryColor,
      preferredDomain,
      altDomain,
      integrationNotes,
    } = req.body

    if (websiteDomain) merchant.websiteDomain = websiteDomain.trim()
    if (gitRepoUrl) merchant.gitRepoUrl = gitRepoUrl.trim()
    if (envConfig !== undefined) merchant.envConfig = envConfig.trim()
    if (hostingProvider !== undefined) merchant.hostingProvider = hostingProvider.trim()
    if (techStack !== undefined) merchant.techStack = techStack.trim()
    if (companyDescription !== undefined) merchant.companyDescription = companyDescription.trim()
    if (brandLogoUrl !== undefined) merchant.brandLogoUrl = brandLogoUrl.trim()
    if (primaryColor !== undefined) merchant.primaryColor = primaryColor.trim()
    if (secondaryColor !== undefined) merchant.secondaryColor = secondaryColor.trim()
    if (preferredDomain !== undefined) merchant.preferredDomain = preferredDomain.trim()
    if (altDomain !== undefined) merchant.altDomain = altDomain.trim()
    if (integrationNotes !== undefined) merchant.integrationNotes = integrationNotes.trim()

    if (inviteSent) {
      merchant.gitCollabStatus = 'invite_sent'
    }

    // Advance status to under_review / collab_submitted per PRD Section 06
    if (
      merchant.setupStatus === 'paid_setup' ||
      merchant.setupStatus === 'pending_payment' ||
      merchant.setupStatus === 'payment_pending' ||
      merchant.setupStatus === 'information_pending'
    ) {
      merchant.setupStatus = 'under_review'
    }

    await merchant.save()

    // Notify Super Admin
    await Notification.create({
      merchantId: merchant._id,
      title: 'GitHub Collaboration & .env Submitted',
      content: `Merchant ${merchant.fullName} (${merchant.businessEmail}) submitted GitHub repo and environment credentials for setup.`,
      type: 'system',
    })

    emitToAdmins(WS_EVENTS.DOCUMENT_UPLOADED, {
      merchantId: merchant._id,
      fullName: merchant.fullName,
      businessEmail: merchant.businessEmail,
      gitRepoUrl: merchant.gitRepoUrl,
      setupStatus: merchant.setupStatus,
    })

    return res.status(200).json({
      success: true,
      message: 'Integration collaboration details and environment config saved successfully.',
      setup: {
        merchantId: merchant._id,
        websiteDomain: merchant.websiteDomain,
        gitRepoUrl: merchant.gitRepoUrl,
        gitCollabStatus: merchant.gitCollabStatus,
        setupStatus: merchant.setupStatus,
        envConfig: merchant.envConfig,
      },
    })
  } catch (error) {
    next(error)
  }
}

// ----------------------------------------------------
// 4. MESSAGING: Merchant <-> Super Admin Setup Chat
// ----------------------------------------------------
export async function getSetupMessages(req: Request, res: Response, next: NextFunction) {
  try {
    const merchantId = String(req.params.merchantId || '')
    if (!merchantId) {
      return res.status(400).json({ success: false, message: 'merchantId is required' })
    }

    const viewer = String(req.query.viewer || '').trim().toLowerCase()
    if (viewer === 'merchant' || viewer === 'super_admin') {
      const targetSenderRole = viewer === 'merchant' ? 'super_admin' : 'merchant'
      const now = new Date()
      await Promise.all([
        SetupMessage.updateMany(
          { merchantId, senderRole: targetSenderRole, deliveredAt: null },
          { $set: { deliveredAt: now } }
        ),
        SetupMessage.updateMany(
          { merchantId, senderRole: targetSenderRole, read: { $ne: true } },
          { $set: { read: true, readAt: now } }
        ),
      ])
    }

    const messages = await SetupMessage.find({ merchantId }).sort({ createdAt: 1 }).lean()

    return res.status(200).json({
      success: true,
      messages,
    })
  } catch (error) {
    next(error)
  }
}

export async function sendSetupMessage(req: Request, res: Response, next: NextFunction) {
  try {
    const merchantId = String(req.params.merchantId || '')
    const { message, senderRole, senderName } = req.body

    if (!merchantId || !message || !message.trim()) {
      return res.status(400).json({ success: false, message: 'Message content is required.' })
    }

    const cleanSenderRole = senderRole === 'super_admin' ? 'super_admin' : 'merchant'
    const cleanSenderName = senderName?.trim() || (cleanSenderRole === 'super_admin' ? 'Super Admin Support' : 'Merchant')
    const now = new Date()
    const isRecipientOnline =
      cleanSenderRole === 'super_admin'
        ? isRoomConnected(`merchant:${merchantId}`)
        : isRoomConnected('admin:desk')

    const newMsg = await SetupMessage.create({
      merchantId,
      senderRole: cleanSenderRole,
      senderName: cleanSenderName,
      message: message.trim(),
      read: false,
      deliveredAt: isRecipientOnline ? now : null,
      readAt: null,
    })

    // If super admin sent message, notify merchant
    if (cleanSenderRole === 'super_admin') {
      emitToMerchant(merchantId, 'setup_message_received', newMsg)
      await Notification.create({
        merchantId,
        title: 'New Integration Message from Super Admin',
        content: message.slice(0, 120),
        type: 'system',
      })
    } else {
      // If merchant sent message, bump merchant activity to top and notify admins
      const adminActivity = await syncMerchantMessageActivity(merchantId, { bumpMessageAt: now })
      emitToAdmins('setup_message_received', {
        merchantId,
        message: newMsg,
        adminUnreadCount: adminActivity.adminUnreadCount,
        lastMerchantMessageAt: now.toISOString(),
      })
    }

    return res.status(201).json({
      success: true,
      message: newMsg,
    })
  } catch (error) {
    next(error)
  }
}

// ----------------------------------------------------
// 5. SUPER ADMIN: Integrations Desk & Status Management
// ----------------------------------------------------
export async function getAdminIntegrations(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const { status, search } = req.query

    const filter: any = {}
    if (status && status !== 'all') {
      filter.setupStatus = status
    }

    if (search && typeof search === 'string') {
      filter.$or = [
        { fullName: { $regex: search, $options: 'i' } },
        { businessEmail: { $regex: search, $options: 'i' } },
        { websiteDomain: { $regex: search, $options: 'i' } },
        { gitRepoUrl: { $regex: search, $options: 'i' } },
      ]
    }

    const merchants = await Merchant.find(filter)
      .select('fullName businessEmail phone website websiteDomain gitRepoUrl setupStatus setupFeeAmount setupPaidAt gitCollabStatus envConfig resellerId hostingProvider techStack companyDescription preferredDomain altDomain integrationNotes lastMerchantMessageAt deskSortAt adminUnreadCount hasUnreadAdminMessage createdAt')
      .sort({ hasUnreadAdminMessage: -1, deskSortAt: -1, updatedAt: -1 })
      .lean()

    // Count statistics matching PRD Section 06
    const stats = {
      total: merchants.length,
      payment_pending: merchants.filter((m) => ['payment_pending', 'pending_payment'].includes(m.setupStatus as string)).length,
      information_pending: merchants.filter((m) => ['information_pending', 'paid_setup'].includes(m.setupStatus as string)).length,
      under_review: merchants.filter((m) => ['under_review', 'collab_submitted'].includes(m.setupStatus as string)).length,
      in_development: merchants.filter((m) => ['in_development', 'in_progress'].includes(m.setupStatus as string)).length,
      integration_testing: merchants.filter((m) => m.setupStatus === 'integration_testing').length,
      completed: merchants.filter((m) => m.setupStatus === 'completed').length,
      delivered: merchants.filter((m) => m.setupStatus === 'delivered').length,
    }

    return res.status(200).json({
      success: true,
      stats,
      merchants,
    })
  } catch (error) {
    next(error)
  }
}

export async function updateAdminIntegrationStatus(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const { merchantId } = req.params
    const { setupStatus, gitCollabStatus } = req.body

    const update: any = {}
    if (setupStatus) update.setupStatus = setupStatus
    if (gitCollabStatus) update.gitCollabStatus = gitCollabStatus

    const updated = await Merchant.findByIdAndUpdate(merchantId, { $set: update }, { new: true })
    if (!updated) {
      return res.status(404).json({ success: false, message: 'Merchant not found' })
    }

    // Notify merchant
    await Notification.create({
      merchantId: updated._id,
      title: 'Integration Status Update',
      content: `Your website integration status has been updated to: ${updated.setupStatus?.toUpperCase()}`,
      type: 'system',
    })

    emitToMerchant(String(updated._id), 'setup_status_updated', {
      setupStatus: updated.setupStatus,
      gitCollabStatus: updated.gitCollabStatus,
    })

    return res.status(200).json({
      success: true,
      message: 'Integration status updated successfully',
      merchant: updated,
    })
  } catch (error) {
    next(error)
  }
}

// ----------------------------------------------------
// 7. CRYPTO PAYMENT: Submit Proof & Verify (BTC / USDC)
// ----------------------------------------------------
export async function submitCryptoPayment(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const merchant = req.merchant
    if (!merchant) {
      return res.status(401).json({ success: false, message: 'Authentication required' })
    }

    const { currency, txHash, senderAddress, websiteDomain, gitRepoUrl } = req.body
    if (!currency || !['BTC', 'USDC'].includes(currency)) {
      return res.status(400).json({ success: false, message: 'Invalid currency. Must be BTC or USDC.' })
    }
    if (!txHash || typeof txHash !== 'string' || txHash.trim().length < 8) {
      return res.status(400).json({ success: false, message: 'Valid blockchain Transaction Hash (TxID) is required.' })
    }

    if (websiteDomain) merchant.websiteDomain = websiteDomain.trim()
    if (gitRepoUrl) merchant.gitRepoUrl = gitRepoUrl.trim()

    const config = await getOrCreateSystemConfig()
    const rawSetupFee = resolveMerchantSetupFeeUSD(merchant, config)

    const network = currency === 'USDC' ? 'Ethereum (ERC-20)' : 'Bitcoin Network'

    merchant.cryptoPayment = {
      currency,
      network,
      txHash: txHash.trim(),
      senderAddress: senderAddress ? String(senderAddress).trim() : '',
      amount: rawSetupFee,
      submittedAt: new Date(),
      status: 'pending',
    }
    merchant.setupStatus = 'crypto_pending'
    await merchant.save()

    // Notify Super Admin
    await Notification.create({
      merchantId: merchant._id,
      title: '🪙 Crypto Payment Proof Submitted',
      content: `Merchant ${merchant.fullName} (${merchant.refId || 'N/A'}) submitted ${currency} transfer proof (${txHash.trim()}) for Setup Fee ($${rawSetupFee}). Verification required.`,
      type: 'system',
    })

    emitToAdmins('admin_crypto_payment_received', {
      merchantId: merchant._id,
      merchantName: merchant.fullName,
      refId: merchant.refId,
      currency,
      network,
      txHash: txHash.trim(),
      amount: rawSetupFee,
      submittedAt: new Date(),
    })

    return res.status(200).json({
      success: true,
      message: 'Crypto payment proof submitted successfully. Super Admin will verify on blockchain and activate your gateway integration.',
      cryptoPayment: merchant.cryptoPayment,
    })
  } catch (error) {
    next(error)
  }
}

export async function verifyCryptoPayment(req: AdminRequest, res: Response, next: NextFunction) {
  try {
    const { merchantId } = req.params
    const { action, notes, activateLive } = req.body // action: 'approve' | 'reject'

    const merchant = await Merchant.findById(merchantId)
    if (!merchant) {
      return res.status(404).json({ success: false, message: 'Merchant not found' })
    }

    if (!hasSubmittedCryptoPayment(merchant.cryptoPayment)) {
      if (action === 'reject') {
        merchant.cryptoPayment = undefined
        await merchant.save()
        return res.status(200).json({
          success: true,
          message: 'Cleared empty crypto payment status',
          merchant,
        })
      }
      if (!activateLive) {
        return res.status(400).json({ success: false, message: 'No crypto payment submission found for this merchant' })
      }
    }

    const config = await getOrCreateSystemConfig()

    if (action === 'reject' && merchant.cryptoPayment) {
      merchant.cryptoPayment.status = 'rejected'
      merchant.cryptoPayment.notes = notes || 'Transaction hash could not be verified on blockchain.'
      merchant.setupStatus = 'pending_payment'
      merchant.setupFeePaid = false
      await merchant.save()

      await Notification.create({
        merchantId: merchant._id,
        title: 'Crypto Payment Verification Declined',
        content: `Your crypto payment proof could not be verified: ${merchant.cryptoPayment.notes}. Please check your TxID or contact support.`,
        type: 'system',
      })

      return res.status(200).json({
        success: true,
        message: 'Crypto payment rejected',
        merchant,
      })
    }

    // Approve / Verify
    const hasRealCryptoProof = hasSubmittedCryptoPayment(merchant.cryptoPayment)
    if (hasRealCryptoProof && merchant.cryptoPayment) {
      merchant.cryptoPayment.status = 'verified'
      merchant.cryptoPayment.verifiedAt = new Date()
      merchant.cryptoPayment.verifiedBy = req.admin?.email || 'super_admin'
      if (notes) merchant.cryptoPayment.notes = notes
    } else {
      merchant.cryptoPayment = undefined
    }

    let rawSetupFee =
      hasRealCryptoProof &&
      merchant.cryptoPayment?.amount !== undefined &&
      merchant.cryptoPayment?.amount !== null &&
      merchant.cryptoPayment?.amount !== 450
        ? merchant.cryptoPayment.amount
        : (config.setupFeePriceUSD ?? 999.0)
    const parsedOfferFee = parseSetupFeeUSD(merchant.offer?.setupFee)
    if (parsedOfferFee !== undefined) {
      rawSetupFee = parsedOfferFee
    }
    merchant.setupFeeAmount = rawSetupFee
    merchant.setupFeePaid = hasRealCryptoProof || rawSetupFee > 0
    merchant.setupPaidAt = merchant.setupPaidAt || new Date()
    if (isSetupPaymentPendingStatus(merchant.setupStatus) || merchant.setupStatus === 'crypto_pending') {
      merchant.setupStatus = rawSetupFee === 0 ? 'paid_setup' : 'information_pending'
    }

    if (activateLive) {
      merchant.applicationStatus = 'approved'
      merchant.accountMode = 'live'
      merchant.trial = {
        isActive: false,
        startedAt: merchant.trial?.startedAt,
        expiresAt: merchant.trial?.expiresAt,
        trialDurationHours: merchant.trial?.trialDurationHours || 24,
        status: 'converted',
        maxTestAmount: merchant.trial?.maxTestAmount || 100,
      }
      if (merchant.liveActivationRequest && merchant.liveActivationRequest.status === 'pending') {
        merchant.liveActivationRequest.status = 'approved'
        merchant.liveActivationRequest.reviewedAt = new Date()
        merchant.liveActivationRequest.reviewedBy = req.admin?.email || 'super_admin'
      }
    }

    // Accrue 20% affiliate commission if merchant belongs to a reseller
    if (merchant.resellerId && merchant.resellerId !== 'admin_root') {
      const commissionRate = config.affiliateCommissionRate || 20.0
      const commissionEarned = (rawSetupFee * commissionRate) / 100.0
      merchant.affiliateCommissionEarned = commissionEarned

      await ResellerConfig.findOneAndUpdate(
        { resellerId: merchant.resellerId },
        {
          $inc: {
            prepaidBalance: commissionEarned,
            totalResellerProfit: commissionEarned,
          },
        }
      )
    }

    await merchant.save()

    // Notify Merchant
    await Notification.create({
      merchantId: merchant._id,
      title: activateLive ? 'Live Processing Activated & Confirmed' : '✅ Crypto Payment Verified & Confirmed',
      content: hasRealCryptoProof
        ? `Your ${merchant.cryptoPayment?.currency || 'Crypto'} setup payment ($${rawSetupFee}) has been verified on blockchain. Gateway integration is now unlocked!`
        : `Your setup status ($${rawSetupFee}) has been confirmed and Live Processing is now active!`,
      type: 'system',
    })

    emitToMerchant(String(merchant._id), 'setup_status_updated', {
      setupStatus: merchant.setupStatus,
      accountMode: merchant.accountMode,
      applicationStatus: merchant.applicationStatus,
    })

    emitToMerchant(String(merchant._id), WS_EVENTS.APPLICATION_UPDATED, {
      applicationStatus: merchant.applicationStatus,
      accountMode: merchant.accountMode,
      setupStatus: merchant.setupStatus,
      trial: merchant.trial,
      refId: merchant.refId,
    })

    return res.status(200).json({
      success: true,
      message: 'Crypto payment verified successfully',
      merchant,
    })
  } catch (error) {
    next(error)
  }
}
