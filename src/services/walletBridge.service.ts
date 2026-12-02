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

export const PAYGATE_API_MIRRORS = [
  'https://api.paygate.sbs',
  'https://api.withoutkyc.to',
  'https://api.paygate.to',
] as const

export const WALLET_BRIDGE_PROVIDERS: Record<WalletBridgeProviderId, WalletBridgeProviderMeta> = {
  paygate: {
    id: 'paygate',
    displayName: 'WithoutKYC / PayGate.to',
    defaultApiBaseUrl: 'https://api.paygate.sbs',
    defaultCheckoutBaseUrl: 'https://checkout.withoutkyc.to',
    defaultStatusBaseUrl: 'https://api.paygate.sbs',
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

function getApiBaseCandidates(provider: WalletBridgeProviderId, configuredBase: string): string[] {
  const normalized = configuredBase.trim().replace(/\/+$/, '')
  if (provider === 'card2crypto') {
    return [normalized || WALLET_BRIDGE_PROVIDERS.card2crypto.defaultApiBaseUrl]
  }
  return Array.from(new Set([normalized, ...PAYGATE_API_MIRRORS].filter(Boolean)))
}

async function fetchJsonAcrossMirrors<T>(
  bases: string[],
  buildUrl: (base: string) => string,
  timeoutMs = 10000
): Promise<{ ok: true; endpoint: string; data: T } | { ok: false; lastStatus?: number; lastError?: string }> {
  let lastStatus: number | undefined
  let lastError: string | undefined

  for (const base of bases) {
    const endpoint = buildUrl(base)
    try {
      const resp = await fetch(endpoint, {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!resp.ok) {
        lastStatus = resp.status
        lastError = await resp.text().catch(() => resp.statusText)
        continue
      }
      const data = (await resp.json().catch(() => null)) as T | null
      if (data !== null) {
        return { ok: true, endpoint, data }
      }
      lastStatus = resp.status
      lastError = 'Invalid JSON response'
    } catch (err: any) {
      lastError = err?.message || 'Network request failed'
    }
  }

  return { ok: false, lastStatus, lastError }
}

async function raceJsonAcrossMirrors<T>(
  bases: string[],
  urlsForBase: (base: string) => string[],
  timeoutMs = 4500
): Promise<{ ok: true; endpoint: string; data: T } | { ok: false; lastError?: string }> {
  const endpoints = Array.from(new Set(bases.flatMap(urlsForBase)))
  if (endpoints.length === 0) {
    return { ok: false, lastError: 'No endpoints configured' }
  }

  try {
    return await Promise.any(
      endpoints.map(async (endpoint) => {
        const resp = await fetch(endpoint, {
          method: 'GET',
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status}`)
        }
        const data = (await resp.json().catch(() => null)) as T | null
        if (data === null) {
          throw new Error('Invalid JSON response')
        }
        return { ok: true as const, endpoint, data }
      })
    )
  } catch (err: any) {
    const firstMsg =
      Array.isArray(err?.errors) && err.errors.length > 0
        ? String(err.errors[0]?.message || err.errors[0])
        : err?.message || 'All mirrors failed'
    return { ok: false, lastError: firstMsg }
  }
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

interface CachedProvidersEntry {
  expiresAt: number
  endpointTried: string
  providers: UpstreamCardProviderItem[]
}

const upstreamProvidersCache = new Map<WalletBridgeProviderId, CachedProvidersEntry>()
const fxRatesCache: { expiresAt: number; rates: Record<string, number> } = {
  expiresAt: 0,
  rates: {},
}

async function getUsdFxRates(apiCandidates: string[]): Promise<Record<string, number> | null> {
  if (Date.now() < fxRatesCache.expiresAt && Object.keys(fxRatesCache.rates).length > 0) {
    return fxRatesCache.rates
  }
  const erRes = await fetchJsonAcrossMirrors<{ result?: string; rates?: Record<string, number> }>(
    ['https://open.er-api.com'],
    (base) => `${base}/v6/latest/USD`,
    6000
  )
  if (erRes.ok && erRes.data?.rates && typeof erRes.data.rates.CAD === 'number') {
    fxRatesCache.rates = erRes.data.rates
    fxRatesCache.expiresAt = Date.now() + 15 * 60 * 1000
    return fxRatesCache.rates
  }
  const c2cRes = await fetchJsonAcrossMirrors<{ exchange_rate?: number | string; value_coin?: number | string }>(
    [...apiCandidates, 'https://api.card2crypto.org'],
    (base) => `${base}/control/convert.php?from=CAD&value=1000`,
    5000
  )
  if (c2cRes.ok) {
    const cadToUsd = Number(c2cRes.data?.exchange_rate) || Number(c2cRes.data?.value_coin) / 1000
    if (cadToUsd > 0) {
      fxRatesCache.rates = { USD: 1, CAD: 1 / cadToUsd }
      fxRatesCache.expiresAt = Date.now() + 5 * 60 * 1000
      return fxRatesCache.rates
    }
  }
  return Object.keys(fxRatesCache.rates).length > 0 ? fxRatesCache.rates : null
}

/**
 * Builds the final redirect URL on process-payment.php or pay.php for a stored encrypted address_in.
 * Automatically converts currency via /control/convert.php or FX fallback when USD/CAD rails require it.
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

  // Handle currency limits documented for stripe (USD/EUR), USD-only rails, & CAD-only rails (interac)
  const usdOnlyProviders = new Set(['transfi', 'robinhood', 'bitnovo'])
  const cadOnlyProviders = new Set(['interac'])
  const apiCandidates = getApiBaseCandidates(params.provider, params.config.apiBaseUrl)
  const needsUsdFirst =
    (usdOnlyProviders.has(selectedProviderId) && finalCurrency !== 'USD') ||
    (selectedProviderId === 'stripe' && finalCurrency !== 'USD' && finalCurrency !== 'EUR') ||
    (cadOnlyProviders.has(selectedProviderId) && finalCurrency !== 'USD' && finalCurrency !== 'CAD')

  if (needsUsdFirst) {
    const convResult = await fetchJsonAcrossMirrors<{ value_coin?: number | string }>(
      apiCandidates,
      (base) =>
        `${base}/control/convert.php?from=${encodeURIComponent(finalCurrency)}&value=${encodeURIComponent(checkoutAmount.toFixed(2))}`,
      6000
    )
    let converted = convResult.ok ? Number(convResult.data?.value_coin) : NaN
    if (isNaN(converted) || converted <= 0) {
      const fxRates = await getUsdFxRates(apiCandidates)
      const rateFromUsd = fxRates?.[finalCurrency]
      if (rateFromUsd && rateFromUsd > 0) {
        converted = checkoutAmount / rateFromUsd
      }
    }
    if (!isNaN(converted) && converted > 0) {
      checkoutAmount = Math.round(converted * 100) / 100
      finalCurrency = 'USD'
    }
  }

  if (cadOnlyProviders.has(selectedProviderId) && finalCurrency !== 'CAD') {
    const cadResult = await fetchJsonAcrossMirrors<{
      value_coin?: number | string
      exchange_rate?: number | string
    }>(apiCandidates, (base) => `${base}/control/convert.php?from=CAD&value=1000`, 5000)

    let usdToCadFactor = 0
    if (cadResult.ok) {
      const rateFromEndpoint = Number(cadResult.data?.exchange_rate)
      const usdPer1000Cad = Number(cadResult.data?.value_coin)
      const cadToUsdRate =
        !isNaN(rateFromEndpoint) && rateFromEndpoint > 0
          ? rateFromEndpoint
          : !isNaN(usdPer1000Cad) && usdPer1000Cad > 0
            ? usdPer1000Cad / 1000
            : 0
      if (cadToUsdRate > 0) usdToCadFactor = 1 / cadToUsdRate
    }

    if (usdToCadFactor <= 0) {
      const fxRates = await getUsdFxRates(apiCandidates)
      if (fxRates?.CAD && fxRates.CAD > 0) {
        usdToCadFactor = fxRates.CAD
      }
    }

    if (usdToCadFactor > 0) {
      checkoutAmount = Math.round(checkoutAmount * usdToCadFactor * 100) / 100
      finalCurrency = 'CAD'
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
    console.error(`[WalletBridge:${params.provider}] Gateway disabled in Platform Settings.`)
    throw new Error('This payment option is currently unavailable.')
  }
  if (!isValidEvmAddress(config.payoutWallet)) {
    console.error(`[WalletBridge:${params.provider}] Invalid or missing payout wallet in Platform Settings.`)
    throw new Error('This payment option is temporarily unavailable.')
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
  const apiCandidates = getApiBaseCandidates(params.provider, config.apiBaseUrl)
  const walletResult = await fetchJsonAcrossMirrors<{
    address_in?: string
    polygon_address_in?: string
    ipn_token?: string
  }>(
    apiCandidates,
    (base) =>
      `${base}/control/wallet.php?address=${encodeURIComponent(config.payoutWallet)}&callback=${encodeURIComponent(callbackUrl)}`,
    12000
  )

  if (!walletResult.ok) {
    markWalletBridgeUnhealthy(
      params.provider,
      `Wallet allocation HTTP ${walletResult.lastStatus || 'network'}`
    )
    console.error(
      `[WalletBridge:${params.provider}] Wallet allocation failed across mirrors (${walletResult.lastStatus || 'network'}): ${String(walletResult.lastError || '').slice(0, 300)}`
    )
    throw new Error(
      'This payment option is temporarily busy due to upstream maintenance. Please choose another Express option or Pay with Crypto.'
    )
  }

  const walletData = walletResult.data

  if (!walletData?.address_in) {
    markWalletBridgeUnhealthy(params.provider, 'Missing address_in from upstream wallet response')
    console.error(`[WalletBridge:${params.provider}] Invalid upstream response without address_in.`)
    throw new Error('This payment option is temporarily unavailable. Please choose another option.')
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
  const statusCandidates = getApiBaseCandidates(provider, config.statusBaseUrl)
  const statusRes = await fetchJsonAcrossMirrors<{
    status?: string
    value_coin?: number | string
    txid_out?: string
    coin?: string
  }>(
    statusCandidates,
    (base) => `${base}/control/payment-status.php?ipn_token=${preserveOrEncodeParam(cleanToken)}`,
    10000
  )

  if (!statusRes.ok) {
    return { reachable: false, statusCode: statusRes.lastStatus }
  }

  const data = statusRes.data
  if (!data || !data.status) {
    return { reachable: false }
  }

  const parsedCoin = Number(data.value_coin)
  return {
    reachable: true,
    statusCode: 200,
    status: String(data.status).toLowerCase(),
    valueCoin: !isNaN(parsedCoin) ? parsedCoin : undefined,
    txidOut: data.txid_out ? String(data.txid_out).trim() : undefined,
    coin: data.coin ? String(data.coin).trim() : undefined,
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
  const cached = upstreamProvidersCache.get(provider)
  if (cached && Date.now() < cached.expiresAt && cached.providers.length > 0) {
    return {
      source: 'live',
      endpointTried: cached.endpointTried,
      providers: cached.providers,
    }
  }

  const { config } = await getWalletBridgeDbConfig(provider)
  const apiBases = getApiBaseCandidates(provider, config.apiBaseUrl)
  const candidates = apiBases.flatMap((base) => [
    `${base}/control/provider-status`,
    `${base}/control/provider-status/`,
  ])

  for (const endpoint of candidates) {
    try {
      const resp = await fetch(endpoint, {
        method: 'GET',
        signal: AbortSignal.timeout(8000),
      })
      if (!resp.ok) continue
      const json = (await resp.json().catch(() => null)) as { providers?: UpstreamCardProviderItem[] } | null
      if (json && Array.isArray(json.providers) && json.providers.length > 0) {
        upstreamProvidersCache.set(provider, {
          expiresAt: Date.now() + 10 * 60 * 1000,
          endpointTried: endpoint,
          providers: json.providers,
        })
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

  if (cached && cached.providers.length > 0) {
    return {
      source: 'fallback',
      endpointTried: cached.endpointTried,
      providers: cached.providers,
    }
  }

  return {
    source: 'fallback',
    endpointTried: candidates[0],
    providers: [
      { id: 'stripe', provider_name: 'Stripe (US/EU)', status: 'documented', fees: '2%', minimum_currency: 'USD', minimum_amount: 2 },
      { id: 'paypal', provider_name: 'PayPal', status: 'documented', fees: '2%', minimum_currency: 'USD', minimum_amount: 2 },
      { id: 'revolut', provider_name: 'Revolut', status: 'documented', fees: '2%', minimum_currency: 'EUR', minimum_amount: 10 },
      { id: 'venmo', provider_name: 'Venmo', status: 'documented', fees: '2%', minimum_currency: 'USD', minimum_amount: 2 },
      { id: 'coinbase', provider_name: 'Coinbase Pay', status: 'documented', fees: '3%', minimum_currency: 'USD', minimum_amount: 2 },
      { id: 'alchemypay', provider_name: 'Alchemy Pay', status: 'documented', fees: '3%', minimum_currency: 'USD', minimum_amount: 15 },
      { id: 'sardine', provider_name: 'Sardine', status: 'documented', fees: '2%', minimum_currency: 'USD', minimum_amount: 30 },
      { id: 'interac', provider_name: 'Interac (CAD)', status: 'documented', fees: '2%', minimum_currency: 'CAD', minimum_amount: 20 },
      { id: 'binance', provider_name: 'Binance Connect', status: 'documented', fees: '2%', minimum_currency: 'USD', minimum_amount: 10 },
      { id: 'particle', provider_name: 'Particle', status: 'documented', fees: '2%', minimum_currency: 'USD', minimum_amount: 30 },
      { id: 'creditcard', provider_name: 'Stix', status: 'documented', fees: '5%', minimum_currency: 'USD', minimum_amount: 6 },
      { id: 'applepay', provider_name: 'Apple Pay', status: 'documented', fees: '5%', minimum_currency: 'USD', minimum_amount: 10 },
      { id: 'googlepay', provider_name: 'Google Pay', status: 'documented', fees: '5%', minimum_currency: 'USD', minimum_amount: 10 },
    ],
  }
}

export interface WalletBridgeLiveHealth {
  healthy: boolean
  checkedAt: number
  apiReachable: boolean
  walletAllocatable: boolean
  checkoutReachable: boolean
  activeProviders: UpstreamCardProviderItem[]
  reason?: string
}

interface CachedLiveHealthEntry extends Omit<WalletBridgeLiveHealth, 'healthy'> {
  expiresAt: number
}

const LIVE_HEALTH_OK_TTL_MS = 45_000
const LIVE_HEALTH_DOWN_TTL_MS = 20_000
const liveHealthCache = new Map<WalletBridgeProviderId, CachedLiveHealthEntry>()
const liveHealthInFlight = new Map<WalletBridgeProviderId, Promise<CachedLiveHealthEntry>>()

function evaluateLiveHealth(
  entry: CachedLiveHealthEntry,
  requireWalletAllocation: boolean
): WalletBridgeLiveHealth {
  const healthy =
    entry.apiReachable &&
    entry.checkoutReachable &&
    entry.activeProviders.length > 0 &&
    (!requireWalletAllocation || entry.walletAllocatable)
  return {
    healthy,
    checkedAt: entry.checkedAt,
    apiReachable: entry.apiReachable,
    walletAllocatable: entry.walletAllocatable,
    checkoutReachable: entry.checkoutReachable,
    activeProviders: entry.activeProviders,
    reason: entry.reason,
  }
}

/**
 * Immediately marks a bridge unhealthy for a short cooldown window after a runtime allocation failure.
 */
export function markWalletBridgeUnhealthy(provider: WalletBridgeProviderId, reason?: string): void {
  const prev = liveHealthCache.get(provider)
  liveHealthCache.set(provider, {
    checkedAt: Date.now(),
    expiresAt: Date.now() + LIVE_HEALTH_DOWN_TTL_MS,
    apiReachable: prev?.apiReachable ?? false,
    walletAllocatable: false,
    checkoutReachable: prev?.checkoutReachable ?? false,
    activeProviders: [],
    reason: reason || 'Upstream allocation failed',
  })
  upstreamProvidersCache.delete(provider)
}

/**
 * Clears cached live health state (used by diagnostics/tests).
 */
export function clearWalletBridgeHealthCache(provider?: WalletBridgeProviderId): void {
  if (provider) {
    liveHealthCache.delete(provider)
    liveHealthInFlight.delete(provider)
    return
  }
  liveHealthCache.clear()
  liveHealthInFlight.clear()
}

async function probeCheckoutOriginReachable(checkoutBaseUrl: string, timeoutMs = 4500): Promise<boolean> {
  try {
    const resp = await fetch(`${checkoutBaseUrl.replace(/\/+$/, '')}/`, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
    return resp.status > 0 && resp.status < 500
  } catch {
    return false
  }
}

/**
 * Performs a cached, single-flight live health probe across provider-status, wallet.php allocation,
 * and the white-label checkout host so buyer checkouts hide unavailable upstream rails automatically.
 */
export async function checkWalletBridgeLiveHealth(
  provider: WalletBridgeProviderId,
  options: { requireWalletAllocation?: boolean; forceRefresh?: boolean } = {}
): Promise<WalletBridgeLiveHealth> {
  const requireWalletAllocation = options.requireWalletAllocation !== false
  const cached = liveHealthCache.get(provider)
  if (!options.forceRefresh && cached && Date.now() < cached.expiresAt) {
    return evaluateLiveHealth(cached, requireWalletAllocation)
  }

  const { config } = await getWalletBridgeDbConfig(provider)
  if (!config.enabled || !config.isConfigured) {
    const disabledEntry: CachedLiveHealthEntry = {
      checkedAt: Date.now(),
      expiresAt: Date.now() + LIVE_HEALTH_DOWN_TTL_MS,
      apiReachable: false,
      walletAllocatable: false,
      checkoutReachable: false,
      activeProviders: [],
      reason: 'Bridge disabled or missing payout wallet',
    }
    liveHealthCache.set(provider, disabledEntry)
    return evaluateLiveHealth(disabledEntry, requireWalletAllocation)
  }

  let pending = liveHealthInFlight.get(provider)
  if (!pending) {
    pending = (async (): Promise<CachedLiveHealthEntry> => {
      try {
        const apiBases = getApiBaseCandidates(provider, config.apiBaseUrl)
        const healthCallback = `${config.webhookBaseUrl}/${provider}?health=1`

        const [statusRes, walletRes, checkoutReachable] = await Promise.all([
          raceJsonAcrossMirrors<{ providers?: UpstreamCardProviderItem[] }>(
            apiBases,
            (base) => [`${base}/control/provider-status`, `${base}/control/provider-status/`],
            4500
          ),
          raceJsonAcrossMirrors<{ address_in?: string }>(
            apiBases,
            (base) => [
              `${base}/control/wallet.php?address=${encodeURIComponent(config.payoutWallet)}&callback=${encodeURIComponent(healthCallback)}`,
            ],
            4500
          ),
          probeCheckoutOriginReachable(config.checkoutBaseUrl, 4500),
        ])

        const allProviders =
          statusRes.ok && Array.isArray(statusRes.data?.providers) ? statusRes.data.providers : []
        const activeProviders = allProviders.filter(
          (p) => String(p.status || '').trim().toLowerCase() === 'active'
        )
        const apiReachable = statusRes.ok && activeProviders.length > 0
        const walletAllocatable = walletRes.ok && Boolean(walletRes.data?.address_in)

        if (statusRes.ok && allProviders.length > 0) {
          upstreamProvidersCache.set(provider, {
            expiresAt: Date.now() + 10 * 60 * 1000,
            endpointTried: statusRes.endpoint,
            providers: allProviders,
          })
        }

        const reasons: string[] = []
        if (!apiReachable) reasons.push(`status probe failed (${!statusRes.ok ? statusRes.lastError || 'unreachable' : 'no active providers'})`)
        if (!walletAllocatable) reasons.push(`wallet probe failed (${!walletRes.ok ? walletRes.lastError || 'unreachable' : 'missing address_in'})`)
        if (!checkoutReachable) reasons.push('checkout origin unreachable')

        const allHealthy = apiReachable && walletAllocatable && checkoutReachable
        const entry: CachedLiveHealthEntry = {
          checkedAt: Date.now(),
          expiresAt: Date.now() + (allHealthy ? LIVE_HEALTH_OK_TTL_MS : LIVE_HEALTH_DOWN_TTL_MS),
          apiReachable,
          walletAllocatable,
          checkoutReachable,
          activeProviders,
          reason: reasons.length > 0 ? reasons.join('; ') : undefined,
        }
        liveHealthCache.set(provider, entry)
        return entry
      } finally {
        liveHealthInFlight.delete(provider)
      }
    })()

    liveHealthInFlight.set(provider, pending)
  }

  const settled = await pending
  return evaluateLiveHealth(settled, requireWalletAllocation)
}

/**
 * Checks whether an order amount satisfies a provider's documented minimum threshold
 * using direct currency match or cached USD FX rates.
 */
export async function isAmountEligibleForMinLimit(
  amount: number,
  currency: string,
  minAmount?: number,
  minCurrency?: string
): Promise<boolean> {
  if (!minAmount || typeof minAmount !== 'number' || isNaN(minAmount) || minAmount <= 0 || amount <= 0) {
    return true
  }
  const orderCur = (currency || 'USD').trim().toUpperCase() || 'USD'
  const minCur = (minCurrency || 'USD').trim().toUpperCase() || 'USD'
  if (orderCur === minCur) {
    return amount >= minAmount * 0.98
  }

  const rates = await getUsdFxRates([]).catch(() => null)
  if (!rates) return true

  const orderRate = orderCur === 'USD' ? 1 : rates[orderCur]
  const minRate = minCur === 'USD' ? 1 : rates[minCur]
  if (!orderRate || orderRate <= 0 || !minRate || minRate <= 0) {
    return true
  }

  const orderUsd = amount / orderRate
  const minUsd = minAmount / minRate
  return orderUsd >= minUsd * 0.98
}
