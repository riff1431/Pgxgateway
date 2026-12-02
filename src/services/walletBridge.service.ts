import crypto from 'node:crypto'
import {
  SystemConfig,
  type IWalletBridgeConfig,
  type WalletBridgeProviderId,
} from '../models/SystemConfig.js'

export interface WalletBridgeProviderMeta {
  id: WalletBridgeProviderId
  displayName: string
  defaultApiBaseUrl: string
  defaultCheckoutBaseUrl: string
  defaultStatusBaseUrl: string
  defaultWebhookBaseUrl: string
}

export const WALLET_BRIDGE_PROVIDERS: Record<WalletBridgeProviderId, WalletBridgeProviderMeta> = {
  paygate: {
    id: 'paygate',
    displayName: 'WithoutKYC / PayGate.to',
    defaultApiBaseUrl: 'https://api.withoutkyc.to',
    defaultCheckoutBaseUrl: 'https://checkout.withoutkyc.to',
    defaultStatusBaseUrl: 'https://api.withoutkyc.to',
    defaultWebhookBaseUrl: 'https://api.pgxgateway.com/api/v1/webhooks/wallet-bridge',
  },
  card2crypto: {
    id: 'card2crypto',
    displayName: 'Card2Crypto',
    defaultApiBaseUrl: 'https://api.card2crypto.org',
    defaultCheckoutBaseUrl: 'https://pay.card2crypto.org',
    defaultStatusBaseUrl: 'https://api.card2crypto.org',
    defaultWebhookBaseUrl: 'https://api.pgxgateway.com/api/v1/webhooks/wallet-bridge',
  },
}

export interface UpstreamCardProviderItem {
  id: string
  provider_name: string
  status: string
  fees?: string
  minimum_currency?: string
  minimum_amount?: number
}

export function sanitizeProviderIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const cleaned = raw
    .map((item) => String(item || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, ''))
    .filter(Boolean)
  return Array.from(new Set(cleaned)).slice(0, 25)
}

export function isWalletBridgeProviderId(value: string): value is WalletBridgeProviderId {
  return value === 'paygate' || value === 'card2crypto'
}

export function isValidEvmAddress(address?: string): boolean {
  return Boolean(address && /^0x[a-fA-F0-9]{40}$/.test(address.trim()))
}

export function normalizeBaseUrl(raw: string | undefined, fallback: string): string {
  const candidate = (raw || '').trim().replace(/\/+$/, '')
  if (!candidate) return fallback
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return candidate
    }
  } catch {
    // Fall back to default URL when malformed
  }
  return fallback
}

/**
 * Encodes a token/address only when it is not already percent-encoded (PayGate/Card2Crypto
 * wallet.php returns URL-safe percent-encoded address_in and ipn_token values).
 */
function preserveOrEncodeParam(rawValue: string): string {
  const trimmed = rawValue.trim()
  if (!trimmed) return ''
  if (/%[0-9A-Fa-f]{2}/.test(trimmed) && !/[^A-Za-z0-9\-_.~%]/.test(trimmed)) {
    return trimmed
  }
  return encodeURIComponent(trimmed)
}

export function verifyTimingSafeSecret(expected: string, candidate: string): boolean {
  const a = Buffer.from(expected.trim(), 'utf8')
  const b = Buffer.from(candidate.trim(), 'utf8')
  if (a.length === 0 || a.length !== b.length) {
    return false
  }
  return crypto.timingSafeEqual(a, b)
}

/**
 * Loads PayGate.to (Gateway #4) or Card2Crypto (Gateway #5) settings strictly from MongoDB SystemConfig.
 */
export async function getWalletBridgeDbConfig(provider: WalletBridgeProviderId): Promise<{
  meta: WalletBridgeProviderMeta
  config: IWalletBridgeConfig
  frontendBaseUrl: string
}> {
  const meta = WALLET_BRIDGE_PROVIDERS[provider]
  const sysConfig = await SystemConfig.findOne()
  const saved = sysConfig?.[provider]

  const payoutWallet = (saved?.payoutWallet || '').trim()
  const allowedProviders = sanitizeProviderIds(saved?.allowedProviders)
  const rawMode = saved?.routingMode
  const routingMode: 'multi' | 'provider' | 'selected' =
    provider === 'paygate' && rawMode === 'selected'
      ? 'selected'
      : rawMode === 'provider'
        ? 'provider'
        : 'multi'

  const config: IWalletBridgeConfig = {
    enabled: Boolean(saved?.enabled),
    isConfigured: isValidEvmAddress(payoutWallet),
    payoutWallet,
    apiBaseUrl: normalizeBaseUrl(saved?.apiBaseUrl, meta.defaultApiBaseUrl),
    checkoutBaseUrl: normalizeBaseUrl(saved?.checkoutBaseUrl, meta.defaultCheckoutBaseUrl),
    statusBaseUrl: normalizeBaseUrl(saved?.statusBaseUrl, meta.defaultStatusBaseUrl),
    whiteLabelDomain: (saved?.whiteLabelDomain || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, ''),
    routingMode,
    defaultProvider: (saved?.defaultProvider || 'stripe').trim().toLowerCase() || 'stripe',
    allowedProviders,
    webhookBaseUrl: normalizeBaseUrl(saved?.webhookBaseUrl, meta.defaultWebhookBaseUrl),
  }

  const frontendBaseUrl = normalizeBaseUrl(
    sysConfig?.onePay?.customCheckoutFrontendBase,
    'https://pgxgateway.com'
  )

  return { meta, config, frontendBaseUrl }
}

/**
 * Builds the final redirect URL on process-payment.php or pay.php for a stored encrypted address_in.
 * Automatically converts currency via /control/convert.php when a USD-only provider is selected on non-USD orders.
 */
export async function buildWalletBridgeRedirectUrl(params: {
  provider: WalletBridgeProviderId
  config: IWalletBridgeConfig
  addressInEnc: string
  amount: number
  currency: string
  customerEmail?: string
  targetProviderId?: string
}): Promise<{ url: string; providerUsed: string; routingMode: 'multi' | 'provider' }> {
  const checkoutCurrency = (params.currency || 'USD').trim().toUpperCase().slice(0, 3) || 'USD'
  let checkoutAmount = Math.round(params.amount * 100) / 100
  let finalCurrency = checkoutCurrency

  const selectedProviderId = (params.targetProviderId || params.config.defaultProvider || 'stripe')
    .trim()
    .toLowerCase()
  const encodedAddress = preserveOrEncodeParam(params.addressInEnc)
  const encodedEmail = encodeURIComponent((params.customerEmail || '').trim() || 'buyer@pgxgateway.com')

  // Card2Crypto requires its internal pay.php signature for process-payment.php providers;
  // WithoutKYC/PayGate supports direct process-payment.php per individual provider.
  if (params.provider === 'card2crypto' || !selectedProviderId) {
    let payUrl =
      `${params.config.checkoutBaseUrl}/pay.php` +
      `?address=${encodedAddress}` +
      `&amount=${encodeURIComponent(checkoutAmount.toFixed(2))}` +
      `&email=${encodedEmail}` +
      `&currency=${encodeURIComponent(finalCurrency)}`
    if (params.config.whiteLabelDomain) {
      payUrl += `&domain=${encodeURIComponent(params.config.whiteLabelDomain)}`
    }
    return { url: payUrl, providerUsed: 'multi', routingMode: 'multi' }
  }

  // Handle currency limits documented for stripe (USD/EUR) & USD-only rails (transfi, robinhood, bitnovo)
  const usdOnlyProviders = new Set(['transfi', 'robinhood', 'bitnovo'])
  const needsUsdConversion =
    (usdOnlyProviders.has(selectedProviderId) && finalCurrency !== 'USD') ||
    (selectedProviderId === 'stripe' && finalCurrency !== 'USD' && finalCurrency !== 'EUR')

  if (needsUsdConversion) {
    try {
      const convResp = await fetch(
        `${params.config.apiBaseUrl}/control/convert.php?from=${encodeURIComponent(finalCurrency)}&value=${encodeURIComponent(checkoutAmount.toFixed(2))}`,
        { method: 'GET', signal: AbortSignal.timeout(6000) }
      )
      const convJson = (await convResp.json().catch(() => null)) as { value_coin?: number | string } | null
      const converted = Number(convJson?.value_coin)
      if (!isNaN(converted) && converted > 0) {
        checkoutAmount = Math.round(converted * 100) / 100
        finalCurrency = 'USD'
      }
    } catch {
      // Keep original amount/currency fallback below
    }
  }

  const directUrl =
    `${params.config.checkoutBaseUrl}/process-payment.php` +
    `?address=${encodedAddress}` +
    `&amount=${encodeURIComponent(checkoutAmount.toFixed(2))}` +
    `&provider=${encodeURIComponent(selectedProviderId)}` +
    `&email=${encodedEmail}` +
    `&currency=${encodeURIComponent(finalCurrency)}`

  return { url: directUrl, providerUsed: selectedProviderId, routingMode: 'provider' }
}

/**
 * Calls upstream /control/wallet.php once and returns encrypted address_in + tracking metadata.
 */
export async function allocateWalletBridgeAddress(params: {
  provider: WalletBridgeProviderId
  merchantRefId?: string
  orderId?: string
}): Promise<{
  sessionId: string
  addressInEnc: string
  polygonAddressIn: string
  ipnToken: string
  callbackSecret: string
}> {
  const { meta, config } = await getWalletBridgeDbConfig(params.provider)

  if (!config.enabled) {
    throw new Error(`${meta.displayName} gateway is disabled in Platform Settings.`)
  }
  if (!isValidEvmAddress(config.payoutWallet)) {
    throw new Error(
      `${meta.displayName} payout wallet (USDC Polygon 0x...) is missing or invalid in Platform Settings.`
    )
  }

  const nonce = `wb_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`
  const callbackSecret = crypto.randomBytes(16).toString('hex')
  const callbackParams = new URLSearchParams({
    nonce,
    token: callbackSecret,
  })
  if (params.merchantRefId?.trim()) {
    callbackParams.set('ref', params.merchantRefId.trim().toUpperCase())
  }
  if (params.orderId?.trim()) {
    callbackParams.set('order', params.orderId.trim())
  }

  const callbackUrl = `${config.webhookBaseUrl}/${params.provider}?${callbackParams.toString()}`
  const walletEndpoint = `${config.apiBaseUrl}/control/wallet.php?address=${encodeURIComponent(config.payoutWallet)}&callback=${encodeURIComponent(callbackUrl)}`

  const walletResp = await fetch(walletEndpoint, {
    method: 'GET',
    signal: AbortSignal.timeout(15000),
  })

  if (!walletResp.ok) {
    const errText = await walletResp.text().catch(() => '')
    throw new Error(
      `${meta.displayName} wallet allocation failed (${walletResp.status}): ${errText || walletResp.statusText}`
    )
  }

  const walletData = (await walletResp.json().catch(() => null)) as {
    address_in?: string
    polygon_address_in?: string
    ipn_token?: string
  } | null

  if (!walletData?.address_in) {
    throw new Error(`${meta.displayName} returned an invalid response without address_in.`)
  }

  return {
    sessionId: nonce,
    addressInEnc: walletData.address_in,
    polygonAddressIn: (walletData.polygon_address_in || '').trim(),
    ipnToken: (walletData.ipn_token || '').trim(),
    callbackSecret,
  }
}

/**
 * Generates an encrypted receiving address via /control/wallet.php and constructs
 * either a direct provider URL (/process-payment.php) or smart multi-provider URL (/pay.php).
 */
export async function createWalletBridgePayment(params: {
  provider: WalletBridgeProviderId
  amount: number
  currency?: string
  merchantRefId?: string
  orderId?: string
  customerEmail?: string
  preferredProvider?: string
  frontendOrigin?: string
}): Promise<{
  sessionId: string
  checkoutUrl: string
  addressInEnc: string
  polygonAddressIn: string
  ipnToken: string
  callbackSecret: string
  routingMode: 'multi' | 'provider' | 'selected'
  providerUsed: string
}> {
  const { config, frontendBaseUrl } = await getWalletBridgeDbConfig(params.provider)
  const alloc = await allocateWalletBridgeAddress({
    provider: params.provider,
    merchantRefId: params.merchantRefId,
    orderId: params.orderId,
  })

  const rawCurrency = (params.currency || 'USD').trim().toUpperCase().slice(0, 3) || 'USD'
  const checkoutAmount = Math.round(params.amount * 100) / 100

  // Gate 4 'selected' mode renders PGX's own branded rail-picker page showing ONLY Admin-chosen rails
  if (
    params.provider === 'paygate' &&
    config.routingMode === 'selected' &&
    config.allowedProviders.length > 0 &&
    !params.preferredProvider
  ) {
    const baseOrigin = normalizeBaseUrl(params.frontendOrigin, frontendBaseUrl)
    return {
      sessionId: alloc.sessionId,
      checkoutUrl: `${baseOrigin}/checkout/wallet/${encodeURIComponent(alloc.sessionId)}`,
      addressInEnc: alloc.addressInEnc,
      polygonAddressIn: alloc.polygonAddressIn,
      ipnToken: alloc.ipnToken,
      callbackSecret: alloc.callbackSecret,
      routingMode: 'selected',
      providerUsed: 'selected',
    }
  }

  const useDirect =
    params.provider === 'paygate' && (Boolean(params.preferredProvider?.trim()) || config.routingMode === 'provider')

  if (!useDirect) {
    const encodedAddress = preserveOrEncodeParam(alloc.addressInEnc)
    const encodedEmail = encodeURIComponent((params.customerEmail || '').trim() || 'buyer@pgxgateway.com')
    let payUrl =
      `${config.checkoutBaseUrl}/pay.php` +
      `?address=${encodedAddress}` +
      `&amount=${encodeURIComponent(checkoutAmount.toFixed(2))}` +
      `&email=${encodedEmail}` +
      `&currency=${encodeURIComponent(rawCurrency)}`
    if (config.whiteLabelDomain) {
      payUrl += `&domain=${encodeURIComponent(config.whiteLabelDomain)}`
    }
    return {
      sessionId: alloc.sessionId,
      checkoutUrl: payUrl,
      addressInEnc: alloc.addressInEnc,
      polygonAddressIn: alloc.polygonAddressIn,
      ipnToken: alloc.ipnToken,
      callbackSecret: alloc.callbackSecret,
      routingMode: 'multi',
      providerUsed: 'multi',
    }
  }

  const direct = await buildWalletBridgeRedirectUrl({
    provider: params.provider,
    config,
    addressInEnc: alloc.addressInEnc,
    amount: checkoutAmount,
    currency: rawCurrency,
    customerEmail: params.customerEmail,
    targetProviderId: params.preferredProvider || config.defaultProvider,
  })

  return {
    sessionId: alloc.sessionId,
    checkoutUrl: direct.url,
    addressInEnc: alloc.addressInEnc,
    polygonAddressIn: alloc.polygonAddressIn,
    ipnToken: alloc.ipnToken,
    callbackSecret: alloc.callbackSecret,
    routingMode: direct.routingMode,
    providerUsed: direct.providerUsed,
  }
}

/**
 * Authoritative status check against <statusBaseUrl>/control/payment-status.php?ipn_token=...
 */
export async function verifyWalletBridgePaymentStatus(
  provider: WalletBridgeProviderId,
  ipnToken: string
): Promise<{
  reachable: boolean
  statusCode?: number
  status?: 'paid' | 'unpaid' | string
  valueCoin?: number
  txidOut?: string
  coin?: string
}> {
  const cleanToken = (ipnToken || '').trim()
  if (!cleanToken) {
    return { reachable: false }
  }

  const { config } = await getWalletBridgeDbConfig(provider)
  const url = `${config.statusBaseUrl}/control/payment-status.php?ipn_token=${preserveOrEncodeParam(cleanToken)}`

  try {
    const resp = await fetch(url, {
      method: 'GET',
      signal: AbortSignal.timeout(10000),
    })

    if (!resp.ok) {
      return { reachable: false, statusCode: resp.status }
    }

    const data = (await resp.json().catch(() => null)) as {
      status?: string
      value_coin?: number | string
      txid_out?: string
      coin?: string
    } | null

    if (!data || !data.status) {
      return { reachable: false, statusCode: resp.status }
    }

    const parsedCoin = Number(data.value_coin)
    return {
      reachable: true,
      statusCode: resp.status,
      status: String(data.status).toLowerCase(),
      valueCoin: !isNaN(parsedCoin) ? parsedCoin : undefined,
      txidOut: data.txid_out ? String(data.txid_out).trim() : undefined,
      coin: data.coin ? String(data.coin).trim() : undefined,
    }
  } catch {
    return { reachable: false }
  }
}

/**
 * Fetches live upstream provider statuses (e.g., Stripe US/EU, Stix, Apple Pay, Banxa)
 * for Super Admin diagnostics in Platform Settings.
 */
export async function fetchWalletBridgeUpstreamProviders(provider: WalletBridgeProviderId): Promise<{
  source: 'live' | 'fallback'
  endpointTried: string
  providers: UpstreamCardProviderItem[]
}> {
  const { config } = await getWalletBridgeDbConfig(provider)
  const candidates = [
    `${config.apiBaseUrl}/control/provider-status`,
    `${config.apiBaseUrl}/control/provider-status/`,
  ]

  for (const endpoint of candidates) {
    try {
      const resp = await fetch(endpoint, {
        method: 'GET',
        signal: AbortSignal.timeout(8000),
      })
      if (!resp.ok) continue
      const json = (await resp.json().catch(() => null)) as { providers?: UpstreamCardProviderItem[] } | null
      if (json && Array.isArray(json.providers)) {
        return {
          source: 'live',
          endpointTried: endpoint,
          providers: json.providers,
        }
      }
    } catch {
      // Try next endpoint variant
    }
  }

  return {
    source: 'fallback',
    endpointTried: candidates[0],
    providers: [
      { id: 'stripe', provider_name: 'Stripe (US/EU)', status: 'documented', minimum_currency: 'USD', minimum_amount: 2 },
      { id: 'creditcard', provider_name: 'Stix', status: 'documented', minimum_currency: 'USD', minimum_amount: 6 },
      { id: 'applepay', provider_name: 'Apple Pay', status: 'documented', minimum_currency: 'USD', minimum_amount: 10 },
      { id: 'googlepay', provider_name: 'Google Pay', status: 'documented', minimum_currency: 'USD', minimum_amount: 10 },
      { id: 'banxa', provider_name: 'Banxa', status: 'documented', minimum_currency: 'USD', minimum_amount: 20 },
      { id: 'meld', provider_name: 'Meld (Multi)', status: 'documented', minimum_currency: 'USD', minimum_amount: 30 },
    ],
  }
}
