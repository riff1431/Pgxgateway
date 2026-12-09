import crypto from 'node:crypto'
import { SystemConfig, type IPayEasyConfig } from '../models/SystemConfig.js'

export const PAYEASY_API_BASE = 'https://payeasy.pro'
export const PAYEASY_DEFAULT_WEBHOOK_URL = 'https://api.pgxgateway.com/api/v1/webhooks/payeasy'
export const PAYEASY_MIN_AMOUNT_USD = 20.0
export const PAYEASY_MAX_AMOUNT_USD = 2000.0

export type PayEasyPollStatus = 'pending' | 'paid' | 'partially_paid' | 'failed' | 'expired'

export interface PayEasyCreatePaymentParams {
  amount: number
  currency?: string
  country?: string
  orderId: string
  email: string
  customerName?: string
  phone?: string
  address1?: string
  city?: string
  zip?: string
  ipaddress?: string
}

export interface PayEasyCreatePaymentResult {
  id: string
  transactionId: string
  amount: number
  currency: string
  cashappUrl: string
  qrUrl: string
  payUrl: string
  expiresAt: string
  status: string
  refId: string
  createdAtIso: string
}

export class PayEasyProcessorError extends Error {
  statusCode: number
  code: string
  safeForPayer: boolean

  constructor(message: string, opts?: { statusCode?: number; code?: string; safeForPayer?: boolean }) {
    super(message)
    this.name = 'PayEasyProcessorError'
    this.statusCode = opts?.statusCode ?? 502
    this.code = opts?.code ?? 'PAYEASY_ERROR'
    this.safeForPayer = Boolean(opts?.safeForPayer)
  }
}

export async function getPayEasyDbConfig(): Promise<{
  payeasy?: IPayEasyConfig
}> {
  const sysConfig = await SystemConfig.findOne().select('payeasy').lean()
  return { payeasy: sysConfig?.payeasy }
}

/**
 * Validates PayEasy cashapp_m limits (US only, USD only, $20.00–$2,000.00, valid payer email).
 */
export function validatePayEasyEligibility(params: {
  amount: number
  currency?: string
  country?: string
  email?: string
  requireEmail?: boolean
}): { ok: true; country: 'US'; currency: 'USD'; amount: number; email: string } | { ok: false; code: string; message: string } {
  const amount = Math.round(Number(params.amount) * 100) / 100
  if (!Number.isFinite(amount) || amount < PAYEASY_MIN_AMOUNT_USD) {
    return {
      ok: false,
      code: 'PAYEASY_MIN_AMOUNT',
      message: `Cash App payments require a minimum amount of $${PAYEASY_MIN_AMOUNT_USD.toFixed(2)} USD.`,
    }
  }

  if (amount > PAYEASY_MAX_AMOUNT_USD) {
    return {
      ok: false,
      code: 'PAYEASY_MAX_AMOUNT',
      message: `Cash App payments cannot exceed $${PAYEASY_MAX_AMOUNT_USD.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD per transaction.`,
    }
  }

  const currency = String(params.currency || 'USD').trim().toUpperCase()
  if (currency !== 'USD') {
    return {
      ok: false,
      code: 'PAYEASY_USD_ONLY',
      message: `Cash App only supports USD currency (received ${currency}).`,
    }
  }

  const rawCountry = String(params.country || '').trim().toUpperCase()
  const country = rawCountry || 'US'
  if (country !== 'US' && country !== 'USA' && country !== 'UNITED STATES') {
    return {
      ok: false,
      code: 'PAYEASY_US_ONLY',
      message: 'Cash App is only available for payers with a United States (US) billing address.',
    }
  }

  const email = String(params.email || '').trim().toLowerCase()
  if (params.requireEmail !== false && (!email || !email.includes('@'))) {
    return {
      ok: false,
      code: 'PAYEASY_EMAIL_REQUIRED',
      message: 'A valid payer email address is required to generate a Cash App payment link.',
    }
  }

  return { ok: true, country: 'US', currency: 'USD', amount, email }
}

function splitCustomerName(fullName?: string): { firstname?: string; lastname?: string } {
  const clean = String(fullName || '').trim().replace(/\s+/g, ' ')
  if (!clean) return {}
  const parts = clean.split(' ')
  if (parts.length === 1) {
    return { firstname: parts[0].slice(0, 80) }
  }
  return {
    firstname: parts[0].slice(0, 80),
    lastname: parts.slice(1).join(' ').slice(0, 80),
  }
}

/**
 * Parses PayEasy UTC timestamp ("YYYY-MM-DD HH:MM:SS") to ISO string when present.
 */
export function parsePayEasyUtcDate(raw?: string): string {
  const clean = String(raw || '').trim()
  if (!clean) return ''
  if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(clean)) {
    return `${clean.replace(' ', 'T')}Z`
  }
  const dt = new Date(clean)
  return Number.isNaN(dt.getTime()) ? '' : dt.toISOString()
}

/**
 * Creates a Cash App payment session via PayEasy POST /api/transactions/{siteId}.
 */
export async function createPayEasyCashAppPayment(
  params: PayEasyCreatePaymentParams
): Promise<PayEasyCreatePaymentResult> {
  const { payeasy } = await getPayEasyDbConfig()
  if (!payeasy || !payeasy.enabled) {
    throw new PayEasyProcessorError('PayEasy Cash App (Bridge #9) is currently disabled in Platform Settings.', {
      statusCode: 503,
      code: 'PAYEASY_DISABLED',
    })
  }

  const siteId = String(payeasy.siteId || '').trim()
  const apiToken = String(payeasy.apiToken || '').trim()
  if (!siteId || !apiToken) {
    throw new PayEasyProcessorError('PayEasy Site ID or API Token is not configured in Platform Settings.', {
      statusCode: 503,
      code: 'PAYEASY_NOT_CONFIGURED',
    })
  }

  const check = validatePayEasyEligibility({
    amount: params.amount,
    currency: params.currency,
    country: params.country,
    email: params.email,
    requireEmail: true,
  })
  if (!check.ok) {
    throw new PayEasyProcessorError(check.message, {
      statusCode: 400,
      code: check.code,
      safeForPayer: true,
    })
  }

  const { firstname, lastname } = splitCustomerName(params.customerName)
  const payload: Record<string, unknown> = {
    payMethod: 'cashapp_m',
    amount: check.amount,
    currency: 'USD',
    country: 'US',
    orderId: String(params.orderId || '').trim().slice(0, 120),
    email: check.email.slice(0, 200),
  }

  if (firstname) payload.firstname = firstname
  if (lastname) payload.lastname = lastname
  if (params.phone?.trim()) payload.phone = params.phone.trim().slice(0, 40)
  if (params.address1?.trim()) payload.address1 = params.address1.trim().slice(0, 200)
  if (params.city?.trim()) payload.city = params.city.trim().slice(0, 100)
  if (params.zip?.trim()) payload.zip = params.zip.trim().slice(0, 30)
  if (params.ipaddress?.trim()) payload.ipaddress = params.ipaddress.trim().slice(0, 64)

  const endpoint = `${PAYEASY_API_BASE}/api/transactions/${encodeURIComponent(siteId)}`
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  })

  const rawText = await res.text()
  let data: Record<string, any> = {}
  try {
    data = rawText ? (JSON.parse(rawText) as Record<string, any>) : {}
  } catch {
    data = {}
  }

  if (res.status === 401) {
    throw new PayEasyProcessorError('PayEasy authentication failed (invalid API token).', {
      statusCode: 502,
      code: 'PAYEASY_UNAUTHENTICATED',
    })
  }

  if (res.status === 429) {
    throw new PayEasyProcessorError(
      String(data.message || 'Too many attempts. Please wait a moment and try again.'),
      { statusCode: 429, code: 'PAYEASY_RATE_LIMITED', safeForPayer: true }
    )
  }

  if (res.status === 400) {
    throw new PayEasyProcessorError(
      String(data.error || data.message || 'Cash App payment gate could not be allocated for this order.'),
      { statusCode: 400, code: 'PAYEASY_ALLOCATION_ERROR', safeForPayer: true }
    )
  }

  if (!res.ok) {
    throw new PayEasyProcessorError(
      String(data.error || data.message || `PayEasy returned HTTP ${res.status}`),
      { statusCode: 502, code: 'PAYEASY_HTTP_ERROR' }
    )
  }

  if (data.success === false || String(data.status || '').toLowerCase() === 'declined') {
    const safeMsg = String(
      data.message || data.error || 'This payment method is temporarily unavailable. Please choose another payment method.'
    )
    throw new PayEasyProcessorError(safeMsg, {
      statusCode: 400,
      code: 'PAYEASY_DECLINED',
      safeForPayer: true,
    })
  }

  const cashappUrl = String(data.cashappUrl || data.payUrl || '').trim()
  const qrUrl = String(data.qrUrl || '').trim()
  const payeasyId = String(data.id ?? data.transactionId ?? '').trim()

  if (!payeasyId || (!cashappUrl && !qrUrl)) {
    throw new PayEasyProcessorError('PayEasy returned an incomplete Cash App payment payload.', {
      statusCode: 502,
      code: 'PAYEASY_INVALID_RESPONSE',
    })
  }

  return {
    id: payeasyId,
    transactionId: String(data.transactionId ?? payeasyId),
    amount: typeof data.amount === 'number' ? data.amount : check.amount,
    currency: String(data.currency || 'USD').toUpperCase(),
    cashappUrl: cashappUrl || qrUrl,
    qrUrl,
    payUrl: String(data.payUrl || cashappUrl || ''),
    expiresAt: String(data.expiresAt || ''),
    status: String(data.status || 'pending').toLowerCase(),
    refId: String(data.ref_id || params.orderId),
    createdAtIso: new Date().toISOString(),
  }
}

/**
 * Polls PayEasy server-to-server status endpoint (GET /api/transactions/{siteId}/status/{id}).
 */
export async function getPayEasyPaymentStatus(
  payeasyPaymentId: string
): Promise<{ found: boolean; id: string; status: PayEasyPollStatus }> {
  const { payeasy } = await getPayEasyDbConfig()
  const siteId = String(payeasy?.siteId || '').trim()
  const apiToken = String(payeasy?.apiToken || '').trim()
  if (!siteId || !apiToken) {
    throw new PayEasyProcessorError('PayEasy credentials are missing in Platform Settings.', {
      statusCode: 503,
      code: 'PAYEASY_NOT_CONFIGURED',
    })
  }

  const cleanId = String(payeasyPaymentId || '').trim()
  if (!cleanId) {
    return { found: false, id: '', status: 'pending' }
  }

  const endpoint = `${PAYEASY_API_BASE}/api/transactions/${encodeURIComponent(siteId)}/status/${encodeURIComponent(cleanId)}`
  const res = await fetch(endpoint, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${apiToken}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(12000),
  })

  if (res.status === 404) {
    return { found: false, id: cleanId, status: 'pending' }
  }

  if (res.status === 401) {
    throw new PayEasyProcessorError('PayEasy authentication failed (invalid API token).', {
      statusCode: 502,
      code: 'PAYEASY_UNAUTHENTICATED',
    })
  }

  const data = (await res.json().catch(() => ({}))) as Record<string, any>
  if (!res.ok) {
    throw new PayEasyProcessorError(
      String(data.message || data.error || `PayEasy status lookup returned HTTP ${res.status}`),
      { statusCode: 502, code: 'PAYEASY_STATUS_ERROR' }
    )
  }

  const rawStatus = String(data.status || 'pending').trim().toLowerCase()
  const normalized: PayEasyPollStatus =
    rawStatus === 'paid' ||
    rawStatus === 'partially_paid' ||
    rawStatus === 'failed' ||
    rawStatus === 'expired'
      ? rawStatus
      : 'pending'

  return {
    found: true,
    id: String(data.id ?? cleanId),
    status: normalized,
  }
}

/**
 * Verifies X-Payeasy-Signature hex HMAC-SHA256 over the exact raw request body.
 */
export function verifyPayEasyWebhookSignature(
  rawBody: Buffer | string,
  signatureHeader: string | undefined,
  webhookSecret: string | undefined
): { valid: boolean; reason?: string } {
  const secret = String(webhookSecret || '').trim()
  if (!secret) {
    return { valid: false, reason: 'PayEasy webhook secret is not configured.' }
  }

  const given = String(signatureHeader || '').trim().toLowerCase()
  if (!given) {
    return { valid: false, reason: 'Missing X-Payeasy-Signature header.' }
  }

  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex').toLowerCase()
  const givenBuf = Buffer.from(given, 'utf8')
  const expectedBuf = Buffer.from(expected, 'utf8')

  if (givenBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(givenBuf, expectedBuf)) {
    return { valid: false, reason: 'X-Payeasy-Signature verification failed.' }
  }

  return { valid: true }
}

/**
 * Lightweight connectivity & credential check via status endpoint on nonexistent ID (expects 404 JSON).
 */
export async function testPayEasyApiConnection(overrides?: {
  siteId?: string
  apiToken?: string
}): Promise<{ ok: boolean; statusCode: number; message: string }> {
  const { payeasy } = await getPayEasyDbConfig()
  const siteId = String(overrides?.siteId ?? payeasy?.siteId ?? '').trim()
  const apiToken = String(overrides?.apiToken ?? payeasy?.apiToken ?? '').trim()

  if (!siteId || !apiToken) {
    return { ok: false, statusCode: 400, message: 'Site ID and API Token are required.' }
  }

  try {
    const endpoint = `${PAYEASY_API_BASE}/api/transactions/${encodeURIComponent(siteId)}/status/0`
    const res = await fetch(endpoint, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(10000),
    })

    if (res.status === 401) {
      return { ok: false, statusCode: 401, message: 'Unauthenticated — PayEasy API token was rejected.' }
    }

    if (res.status === 404 || res.ok) {
      return {
        ok: true,
        statusCode: res.status,
        message: `Connected to PayEasy Site ID "${siteId}" successfully (Bearer token verified).`,
      }
    }

    const body = (await res.json().catch(() => ({}))) as Record<string, any>
    return {
      ok: false,
      statusCode: res.status,
      message: String(body.message || body.error || `PayEasy responded with HTTP ${res.status}`),
    }
  } catch (err: any) {
    return {
      ok: false,
      statusCode: 502,
      message: err?.message || 'Failed to reach https://payeasy.pro.',
    }
  }
}
