import geoip from 'geoip-lite'
import type { BridgeProfile } from '../models/SystemConfig.js'

export const DEFAULT_STRIPE_COUNTRY_BLOCK_MESSAGE =
  'Your country is not approved to use Stripe for credit card payments. Please ask host for another payment method.'

/**
 * Default ISO 3166-1 alpha-2 country codes blocked from Stripe Checkout.
 * Includes OFAC/sanctioned regions, Stripe-unsupported territories, and high-risk card origins (including Ecuador).
 */
export const DEFAULT_STRIPE_BLOCKED_COUNTRIES: readonly string[] = [
  'EC', // Ecuador
  'CU', // Cuba
  'IR', // Iran
  'KP', // North Korea
  'SY', // Syria
  'RU', // Russia
  'BY', // Belarus
  'AF', // Afghanistan
  'IQ', // Iraq
  'YE', // Yemen
  'LY', // Libya
  'SD', // Sudan
  'SS', // South Sudan
  'SO', // Somalia
  'MM', // Myanmar
  'ZW', // Zimbabwe
  'CF', // Central African Republic
  'CD', // Congo (DRC)
  'CG', // Congo (Republic)
  'ER', // Eritrea
  'ML', // Mali
  'NE', // Niger
  'BF', // Burkina Faso
  'BI', // Burundi
  'TD', // Chad
  'GN', // Guinea
  'GW', // Guinea-Bissau
  'LR', // Liberia
  'SL', // Sierra Leone
  'VE', // Venezuela
  'BO', // Bolivia
  'PY', // Paraguay
  'GT', // Guatemala
  'HN', // Honduras
  'NI', // Nicaragua
  'SV', // El Salvador
  'HT', // Haiti
  'GY', // Guyana
  'SR', // Suriname
  'BZ', // Belize
  'JM', // Jamaica
  'DO', // Dominican Republic
  'NG', // Nigeria
  'GH', // Ghana
  'CM', // Cameroon
  'CI', // Cote d'Ivoire
  'SN', // Senegal
  'TG', // Togo
  'BJ', // Benin
  'PK', // Pakistan
  'BD', // Bangladesh
  'NP', // Nepal
  'LK', // Sri Lanka
  'UZ', // Uzbekistan
  'TM', // Turkmenistan
  'TJ', // Tajikistan
  'KG', // Kyrgyzstan
  'KH', // Cambodia
  'LA', // Laos
  'MV', // Maldives
] as const

const COUNTRY_NAME_ALIASES: Record<string, string> = {
  ECUADOR: 'EC',
  CUBA: 'CU',
  IRAN: 'IR',
  'NORTH KOREA': 'KP',
  SYRIA: 'SY',
  RUSSIA: 'RU',
  'RUSSIAN FEDERATION': 'RU',
  BELARUS: 'BY',
  AFGHANISTAN: 'AF',
  IRAQ: 'IQ',
  YEMEN: 'YE',
  LIBYA: 'LY',
  SUDAN: 'SD',
  'SOUTH SUDAN': 'SS',
  SOMALIA: 'SO',
  MYANMAR: 'MM',
  BURMA: 'MM',
  ZIMBABWE: 'ZW',
  VENEZUELA: 'VE',
  BOLIVIA: 'BO',
  PARAGUAY: 'PY',
  GUATEMALA: 'GT',
  HONDURAS: 'HN',
  NICARAGUA: 'NI',
  'EL SALVADOR': 'SV',
  HAITI: 'HT',
  'DOMINICAN REPUBLIC': 'DO',
  NIGERIA: 'NG',
  GHANA: 'GH',
  CAMEROON: 'CM',
  PAKISTAN: 'PK',
  BANGLADESH: 'BD',
  NEPAL: 'NP',
  'SRI LANKA': 'LK',
  'UNITED STATES': 'US',
  USA: 'US',
  CANADA: 'CA',
  'UNITED KINGDOM': 'GB',
  UK: 'GB',
}

export function isStripeBridgeProfile(bridge?: BridgeProfile | string | null): boolean {
  const b = String(bridge || '').trim().toLowerCase()
  return (
    b === 'marketplace' ||
    b === 'leads' ||
    b === 'leads_auto' ||
    b === 'zenvora' ||
    b === 'rotator' ||
    b === 'rotator_auto'
  )
}

export function normalizeBlockedCountryCodes(raw: unknown): string[] {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[^a-zA-Z]+/)
      : []

  const out: string[] = []
  for (const item of items) {
    const code = String(item || '').trim().toUpperCase()
    if (/^[A-Z]{2}$/.test(code) && !out.includes(code)) {
      out.push(code)
    }
  }
  return out
}

export function normalizeCountryInput(raw?: string | null): string | undefined {
  const trimmed = String(raw || '').trim().toUpperCase()
  if (!trimmed) return undefined
  if (/^[A-Z]{2}$/.test(trimmed)) return trimmed
  if (COUNTRY_NAME_ALIASES[trimmed]) return COUNTRY_NAME_ALIASES[trimmed]
  return undefined
}

function isPrivateOrLocalIp(ip: string): boolean {
  if (!ip) return true
  if (ip === '::1' || ip === '127.0.0.1' || ip.startsWith('127.') || ip.startsWith('10.')) return true
  if (ip.startsWith('192.168.') || ip.startsWith('169.254.')) return true
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) return true
  if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:')) return true
  return false
}

export function normalizePublicIp(rawIp?: string | null): string | undefined {
  if (!rawIp) return undefined
  const first = String(rawIp).split(',')[0]?.trim() || ''
  const cleaned = first.replace(/^::ffff:/i, '').trim()
  if (!cleaned || isPrivateOrLocalIp(cleaned)) return undefined
  return cleaned
}

function readGeoHeader(headers?: Record<string, string | string[] | undefined>): string | undefined {
  if (!headers) return undefined
  const keys = [
    'cf-ipcountry',
    'x-vercel-ip-country',
    'cloudfront-viewer-country',
    'x-country-code',
    'x-geo-country',
  ]
  for (const k of keys) {
    const raw = headers[k]
    const val = (Array.isArray(raw) ? raw[0] : raw || '').trim().toUpperCase()
    if (/^[A-Z]{2}$/.test(val) && val !== 'XX' && val !== 'T1') {
      return val
    }
  }
  return undefined
}

export function extractFirstPublicIp(
  headers?: Record<string, string | string[] | undefined>,
  fallbackIp?: string | null
): string | undefined {
  const candidates: string[] = []
  if (headers) {
    for (const hKey of ['cf-connecting-ip', 'true-client-ip', 'x-forwarded-for', 'x-real-ip']) {
      const rawVal = headers[hKey]
      const strVal = Array.isArray(rawVal) ? rawVal.join(',') : rawVal || ''
      for (const part of strVal.split(',')) {
        const cleaned = part.trim().replace(/^::ffff:/i, '')
        if (cleaned) candidates.push(cleaned)
      }
    }
  }
  if (fallbackIp) {
    for (const part of String(fallbackIp).split(',')) {
      const cleaned = part.trim().replace(/^::ffff:/i, '')
      if (cleaned) candidates.push(cleaned)
    }
  }
  return candidates.find((ip) => !isPrivateOrLocalIp(ip))
}

export function resolveCountryFromHeadersOrIp(
  headers?: Record<string, string | string[] | undefined>,
  rawIp?: string | null
): string | undefined {
  const fromHeader = readGeoHeader(headers)
  if (fromHeader) return fromHeader

  const publicIp = extractFirstPublicIp(headers, rawIp)
  if (!publicIp) return undefined

  try {
    const hit = geoip.lookup(publicIp)
    const code = hit?.country ? String(hit.country).trim().toUpperCase() : ''
    if (/^[A-Z]{2}$/.test(code)) return code
  } catch {
    // Non-fatal GeoIP fallback error
  }
  return undefined
}

export function resolveEffectiveStripeCountryBlockConfig(rotatorCfg?: {
  countryBlockingEnabled?: boolean
  blockedCountries?: string[]
  countryBlockMessage?: string
} | null): {
  enabled: boolean
  blockedCountries: string[]
  blockMessage: string
} {
  const enabled = rotatorCfg?.countryBlockingEnabled !== false
  const hasExplicitList = Array.isArray(rotatorCfg?.blockedCountries)
  const blockedCountries = hasExplicitList
    ? normalizeBlockedCountryCodes(rotatorCfg!.blockedCountries)
    : [...DEFAULT_STRIPE_BLOCKED_COUNTRIES]
  const blockMessage =
    String(rotatorCfg?.countryBlockMessage || '').trim() || DEFAULT_STRIPE_COUNTRY_BLOCK_MESSAGE

  return { enabled, blockedCountries, blockMessage }
}

export function checkStripeCountryEligibility(params: {
  explicitCountry?: string
  explicitCustomerIp?: string
  headers?: Record<string, string | string[] | undefined>
  requestIp?: string
  checkRequestGeo?: boolean
  rotatorCfg?: {
    countryBlockingEnabled?: boolean
    blockedCountries?: string[]
    countryBlockMessage?: string
  } | null
}): { allowed: true; detectedCountry?: string } | { allowed: false; country: string; message: string } {
  const cfg = resolveEffectiveStripeCountryBlockConfig(params.rotatorCfg)
  if (!cfg.enabled || cfg.blockedCountries.length === 0) {
    return { allowed: true }
  }

  const blockedSet = new Set(cfg.blockedCountries)

  const candidates = [
    normalizeCountryInput(params.explicitCountry),
    params.explicitCustomerIp ? resolveCountryFromHeadersOrIp(undefined, params.explicitCustomerIp) : undefined,
    params.checkRequestGeo ? resolveCountryFromHeadersOrIp(params.headers, params.requestIp) : undefined,
  ].filter((c): c is string => Boolean(c))

  for (const code of candidates) {
    if (blockedSet.has(code)) {
      return {
        allowed: false,
        country: code,
        message: cfg.blockMessage,
      }
    }
  }

  return { allowed: true, detectedCountry: candidates[0] }
}
