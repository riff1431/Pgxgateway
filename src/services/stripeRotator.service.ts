import { config } from '../config/env.js'
import {
  SystemConfig,
  type BridgeProfile,
  type IEcomBridgeStripeCredentials,
  type IStripeRotatorConfig,
  type IStripeRotatorCustomBridge,
  type ISystemConfig,
} from '../models/SystemConfig.js'
import { verifyTimingSafeSecret } from './walletBridge.service.js'
import {
  DEFAULT_STRIPE_BLOCKED_COUNTRIES,
  DEFAULT_STRIPE_COUNTRY_BLOCK_MESSAGE,
  normalizeBlockedCountryCodes,
  resolveEffectiveStripeCountryBlockConfig,
} from '../utils/stripeCountryGuard.js'

export type BuiltInStripeBridgeId = 'marketplace' | 'leads' | 'zenvora'

export const BUILT_IN_STRIPE_BRIDGE_IDS: readonly BuiltInStripeBridgeId[] = [
  'leads',
  'zenvora',
  'marketplace',
] as const

const RESERVED_BRIDGE_IDS = new Set([
  'marketplace',
  'leads',
  'zenvora',
  '1pay',
  'onepay',
  'paygate',
  'card2crypto',
  'ultimate',
  'rotator',
])

export const BUILT_IN_STRIPE_BRIDGE_META: Record<
  BuiltInStripeBridgeId,
  { id: BuiltInStripeBridgeId; shortLabel: string; name: string; defaultDomain: string }
> = {
  leads: {
    id: 'leads',
    shortLabel: 'Leads #2',
    name: 'PGX Leads (Bridge #2 · Stripe #2)',
    defaultDomain: 'pgxleads.shop',
  },
  zenvora: {
    id: 'zenvora',
    shortLabel: 'Zenvora #7',
    name: 'Zenvora Digital (Bridge #7 · Stripe #3)',
    defaultDomain: 'zenvoradigital.shop',
  },
  marketplace: {
    id: 'marketplace',
    shortLabel: 'Market #1',
    name: 'PGX MarketPlace (Bridge #1 · Stripe #1)',
    defaultDomain: 'pgxmarketplace.shop',
  },
}

export interface RotatorTargetBridge {
  id: string
  label: string
  shortLabel: string
  domain: string
  url: string
  secret: string
  weight: number
  isCustom: boolean
  statusPathMode: 'gateway_bridge' | 'legacy_marketplace'
  dbStripeKeys?: Partial<IEcomBridgeStripeCredentials>
}

export interface SerializedStripeRotatorCustomBridge {
  id: string
  name: string
  domain: string
  url: string
  secret: string
  hasSecret: boolean
  enabled: boolean
  weight: number
  testPublishableKey: string
  testSecretKey: string
  testWebhookSecret: string
  livePublishableKey: string
  liveSecretKey: string
  liveWebhookSecret: string
  hasTestSecretKey: boolean
  hasTestWebhookSecret: boolean
  hasLiveSecretKey: boolean
  hasLiveWebhookSecret: boolean
}

export interface SerializedStripeRotatorSettings {
  enabled: boolean
  failoverEnabled: boolean
  alertsEnabled: boolean
  healthMonitorEnabled: boolean
  alertEmail: string
  alertCooldownMinutes: number
  countryBlockingEnabled: boolean
  blockedCountries: string[]
  countryBlockMessage: string
  enabledBuiltInBridges: BuiltInStripeBridgeId[]
  builtInWeights: Record<BuiltInStripeBridgeId, number>
  builtInStatus: Record<
    BuiltInStripeBridgeId,
    {
      configured: boolean
      enabledInEnv: boolean
      domain: string
      name: string
      shortLabel: string
    }
  >
  customBridges: SerializedStripeRotatorCustomBridge[]
  activePoolSummary: Array<{
    id: string
    label: string
    domain: string
    weight: number
    sharePercent: number
    isCustom: boolean
  }>
}

let inMemoryFallbackCursor = 0

function maskSecret(value?: string): string {
  if (!value) return ''
  if (value.length <= 14) return '••••••••'
  return `${value.slice(0, 7)}...${value.slice(-4)}`
}

function isMaskedValue(val: string): boolean {
  return val.includes('...') || val.includes('••••')
}

export function clampWeight(raw: unknown): number {
  const n = Math.round(Number(raw))
  if (isNaN(n) || n < 1) return 1
  return Math.min(10, n)
}

export function sanitizeRotatorBridgeId(raw: unknown): string {
  const slug = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, 32)
  return slug
}

export function extractDomainFromUrl(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return url.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').trim().toLowerCase()
  }
}

export function isBuiltInStripeBridgeId(value: string): value is BuiltInStripeBridgeId {
  return value === 'marketplace' || value === 'leads' || value === 'zenvora'
}

export function normalizeBridgeBaseUrl(rawUrl: string): string {
  return String(rawUrl || '')
    .trim()
    .replace(/\/api\/gateway-bridge\/initiate$/i, '')
    .replace(/\/api\/gateway-bridge$/i, '')
    .replace(/\/+$/, '')
}

export function buildRotatorStatusUrl(target: Pick<RotatorTargetBridge, 'url' | 'statusPathMode'>, sessionId: string): string {
  const cleanBase = String(target.url || '')
    .trim()
    .replace(/\/api\/gateway-bridge\/initiate$/i, '')
    .replace(/\/initiate$/i, '')
    .replace(/\/+$/, '')

  if (target.statusPathMode === 'legacy_marketplace') {
    return `${cleanBase}/session-status/${encodeURIComponent(sessionId)}`
  }

  return `${cleanBase.replace(/\/api\/gateway-bridge$/i, '')}/api/gateway-bridge/session-status/${encodeURIComponent(sessionId)}`
}

export function buildRotatorInitiateUrl(target: Pick<RotatorTargetBridge, 'url'>): string {
  const cleanBase = normalizeBridgeBaseUrl(target.url)
  return `${cleanBase}/api/gateway-bridge/initiate`
}

function getNormalizedBuiltInWeights(raw?: Record<string, number>): Record<BuiltInStripeBridgeId, number> {
  return {
    leads: clampWeight(raw?.leads ?? 1),
    zenvora: clampWeight(raw?.zenvora ?? 1),
    marketplace: clampWeight(raw?.marketplace ?? 1),
  }
}

function getNormalizedEnabledBuiltIns(raw?: string[]): BuiltInStripeBridgeId[] {
  if (!Array.isArray(raw)) return ['marketplace', 'leads']
  const out: BuiltInStripeBridgeId[] = []
  for (const item of raw) {
    const id = String(item || '').trim().toLowerCase()
    if (id === 'zenvora' && !config.bridges.zenvora.enabled) continue
    if (isBuiltInStripeBridgeId(id) && !out.includes(id)) {
      out.push(id)
    }
  }
  return out
}

function resolveBuiltInTarget(
  id: BuiltInStripeBridgeId,
  weight: number,
  ecomBridges?: ISystemConfig['ecomBridges']
): RotatorTargetBridge | null {
  const envEntry = config.bridges?.[id]
  const meta = BUILT_IN_STRIPE_BRIDGE_META[id]
  const url = String(envEntry?.url || (id === 'marketplace' ? config.ecomBridge.url : '') || '').trim()
  const secret = String(envEntry?.secret || (id === 'marketplace' ? config.ecomBridge.secret : '') || '').trim()
  const enabledInEnv = envEntry ? Boolean(envEntry.enabled) : id === 'marketplace' ? Boolean(config.ecomBridge.enabled) : false

  if (!enabledInEnv || !url) return null

  return {
    id,
    label: envEntry?.name || meta.name,
    shortLabel: meta.shortLabel,
    domain: envEntry?.domain || extractDomainFromUrl(url) || meta.defaultDomain,
    url,
    secret,
    weight: clampWeight(weight),
    isCustom: false,
    statusPathMode: id === 'marketplace' ? 'legacy_marketplace' : 'gateway_bridge',
    dbStripeKeys: ecomBridges?.[id],
  }
}

function resolveCustomTarget(entry: IStripeRotatorCustomBridge): RotatorTargetBridge | null {
  if (!entry || !entry.enabled) return null
  const url = String(entry.url || '').trim()
  const secret = String(entry.secret || '').trim()
  if (!url || !secret) return null
  return {
    id: entry.id,
    label: entry.name || entry.id,
    shortLabel: entry.name || entry.id,
    domain: entry.domain || extractDomainFromUrl(url),
    url,
    secret,
    weight: clampWeight(entry.weight ?? 1),
    isCustom: true,
    statusPathMode: 'gateway_bridge',
    dbStripeKeys: {
      testPublishableKey: entry.testPublishableKey || '',
      testSecretKey: entry.testSecretKey || '',
      testWebhookSecret: entry.testWebhookSecret || '',
      livePublishableKey: entry.livePublishableKey || '',
      liveSecretKey: entry.liveSecretKey || '',
      liveWebhookSecret: entry.liveWebhookSecret || '',
    },
  }
}

/**
 * Resolves the active pool of Stripe bridges configured for Bridge #8 rotation.
 */
export function resolveRotatorPool(
  sysCfg?: Pick<ISystemConfig, 'stripeRotator' | 'ecomBridges'> | null
): { enabled: boolean; failoverEnabled: boolean; pool: RotatorTargetBridge[] } {
  const rot = sysCfg?.stripeRotator
  const enabled = rot?.enabled ?? true
  const failoverEnabled = rot?.failoverEnabled ?? true
  const enabledBuiltIns = rot
    ? getNormalizedEnabledBuiltIns(rot.enabledBuiltInBridges)
    : (['marketplace', 'leads'] as BuiltInStripeBridgeId[])
  const weights = getNormalizedBuiltInWeights(rot?.builtInWeights)

  const pool: RotatorTargetBridge[] = []
  for (const id of enabledBuiltIns) {
    const target = resolveBuiltInTarget(id, weights[id], sysCfg?.ecomBridges)
    if (target) pool.push(target)
  }

  for (const custom of rot?.customBridges || []) {
    const target = resolveCustomTarget(custom)
    if (target && !pool.some((p) => p.id === target.id)) {
      pool.push(target)
    }
  }

  return { enabled, failoverEnabled, pool }
}

/**
 * Builds smoothly interleaved weighted round-robin slots.
 * Example: [{leads, w=2}, {zenvora, w=1}, {stripe4, w=1}] -> [leads, zenvora, stripe4, leads]
 * Equal weights [{leads, w=1}, {zenvora, w=1}] -> [leads, zenvora]
 */
export function buildInterleavedWeightedSlots(pool: RotatorTargetBridge[]): RotatorTargetBridge[] {
  if (pool.length === 0) return []
  const maxWeight = Math.max(...pool.map((p) => clampWeight(p.weight)))
  const slots: RotatorTargetBridge[] = []
  for (let layer = 0; layer < maxWeight; layer++) {
    for (const member of pool) {
      if (clampWeight(member.weight) > layer) {
        slots.push(member)
      }
    }
  }
  return slots
}

/**
 * Deterministically picks the ordered list of Stripe bridges for a checkout given a 1-based cursor.
 * First element is the primary round-robin selection; subsequent elements are unique failover targets.
 */
export function selectOrderedTargetsForCursor(
  pool: RotatorTargetBridge[],
  cursor: number,
  failoverEnabled: boolean
): RotatorTargetBridge[] {
  if (pool.length === 0) return []
  const slots = buildInterleavedWeightedSlots(pool)
  const idx = ((Math.max(1, Math.floor(cursor)) - 1) % slots.length + slots.length) % slots.length
  const primary = slots[idx]
  if (!failoverEnabled || pool.length === 1) {
    return [primary]
  }

  const ordered: RotatorTargetBridge[] = [primary]
  const startPoolIdx = pool.findIndex((p) => p.id === primary.id)
  for (let offset = 1; offset < pool.length; offset++) {
    const candidate = pool[(startPoolIdx + offset) % pool.length]
    if (candidate && !ordered.some((o) => o.id === candidate.id)) {
      ordered.push(candidate)
    }
  }
  return ordered
}

/**
 * Atomically increments MongoDB stripeRotator.rrCursor and returns ordered Stripe targets for this checkout.
 */
export async function getOrderedRotatorTargetsForCheckout(): Promise<{
  enabled: boolean
  failoverEnabled: boolean
  cursor: number
  targets: RotatorTargetBridge[]
}> {
  const updatedCfg = await SystemConfig.findOneAndUpdate(
    {},
    { $inc: { 'stripeRotator.rrCursor': 1 } },
    { new: true, select: 'stripeRotator ecomBridges' }
  ).lean()

  const cursor =
    typeof updatedCfg?.stripeRotator?.rrCursor === 'number' && updatedCfg.stripeRotator.rrCursor > 0
      ? updatedCfg.stripeRotator.rrCursor
      : ++inMemoryFallbackCursor

  const { enabled, failoverEnabled, pool } = resolveRotatorPool(updatedCfg)
  const targets = enabled ? selectOrderedTargetsForCursor(pool, cursor, failoverEnabled) : []

  return {
    enabled,
    failoverEnabled,
    cursor,
    targets,
  }
}

/**
 * Looks up any built-in or custom Stripe bridge target by ID (even if currently toggled off for new checkouts),
 * so pending sessions and webhooks always settle and reconcile cleanly.
 */
export function findRotatorBridgeTargetById(
  bridgeId: string | undefined | null,
  sysCfg?: Pick<ISystemConfig, 'stripeRotator' | 'ecomBridges'> | null
): RotatorTargetBridge | null {
  const cleanId = String(bridgeId || '').trim().toLowerCase()
  if (!cleanId) return null

  if (isBuiltInStripeBridgeId(cleanId)) {
    const envEntry = config.bridges?.[cleanId]
    const meta = BUILT_IN_STRIPE_BRIDGE_META[cleanId]
    const url = String(envEntry?.url || (cleanId === 'marketplace' ? config.ecomBridge.url : '') || '').trim()
    const secret = String(envEntry?.secret || (cleanId === 'marketplace' ? config.ecomBridge.secret : '') || '').trim()
    if (!url) return null
    return {
      id: cleanId,
      label: envEntry?.name || meta.name,
      shortLabel: meta.shortLabel,
      domain: envEntry?.domain || extractDomainFromUrl(url) || meta.defaultDomain,
      url,
      secret,
      weight: 1,
      isCustom: false,
      statusPathMode: cleanId === 'marketplace' ? 'legacy_marketplace' : 'gateway_bridge',
      dbStripeKeys: sysCfg?.ecomBridges?.[cleanId],
    }
  }

  const custom = (sysCfg?.stripeRotator?.customBridges || []).find(
    (b) => String(b.id || '').trim().toLowerCase() === cleanId
  )
  if (!custom || !custom.url) return null

  return {
    id: custom.id,
    label: custom.name || custom.id,
    shortLabel: custom.name || custom.id,
    domain: custom.domain || extractDomainFromUrl(custom.url),
    url: custom.url,
    secret: custom.secret,
    weight: clampWeight(custom.weight ?? 1),
    isCustom: true,
    statusPathMode: 'gateway_bridge',
    dbStripeKeys: {
      testPublishableKey: custom.testPublishableKey || '',
      testSecretKey: custom.testSecretKey || '',
      testWebhookSecret: custom.testWebhookSecret || '',
      livePublishableKey: custom.livePublishableKey || '',
      liveSecretKey: custom.liveSecretKey || '',
      liveWebhookSecret: custom.liveWebhookSecret || '',
    },
  }
}

/**
 * Authenticates an incoming /webhooks/gateway-settle secret against BOTH built-in Stripe bridges
 * and dynamic Bridge #8 custom Stripe bridges.
 */
export function authenticateGatewayBridgeWebhook(
  incomingSecret: string,
  bodyBridgeProfile: unknown,
  sysCfg?: Pick<ISystemConfig, 'stripeRotator'> | null
): {
  authorized: boolean
  detectedBridge: BridgeProfile
  settledProcessorId: string
  settledProcessorLabel?: string
} {
  const cleanSecret = (incomingSecret || '').trim()
  if (!cleanSecret) {
    return { authorized: false, detectedBridge: 'marketplace', settledProcessorId: 'marketplace' }
  }

  const bodyId = String(bodyBridgeProfile || '').trim().toLowerCase()

  const builtInMatches: BuiltInStripeBridgeId[] = []
  for (const b of ['zenvora', 'leads', 'marketplace'] as const) {
    const s = config.bridges?.[b]?.secret?.trim()
    if (s && verifyTimingSafeSecret(cleanSecret, s)) {
      builtInMatches.push(b)
    }
  }

  const legacySecret = config.ecomBridge?.secret?.trim()
  const legacyMatch = Boolean(legacySecret && verifyTimingSafeSecret(cleanSecret, legacySecret))

  const customBridges = sysCfg?.stripeRotator?.customBridges || []
  const customMatches = customBridges.filter(
    (c) => c.secret?.trim() && verifyTimingSafeSecret(cleanSecret, c.secret.trim())
  )

  if (builtInMatches.length === 0 && !legacyMatch && customMatches.length === 0) {
    return { authorized: false, detectedBridge: 'marketplace', settledProcessorId: 'marketplace' }
  }

  // Prefer explicit body match when secrets are shared across bridges
  if (bodyId) {
    const matchedCustom = customMatches.find((c) => c.id.toLowerCase() === bodyId)
    if (matchedCustom) {
      return {
        authorized: true,
        detectedBridge: 'rotator',
        settledProcessorId: matchedCustom.id,
        settledProcessorLabel: matchedCustom.name || matchedCustom.id,
      }
    }
    if (isBuiltInStripeBridgeId(bodyId) && (builtInMatches.includes(bodyId) || (bodyId === 'marketplace' && legacyMatch))) {
      return {
        authorized: true,
        detectedBridge: bodyId,
        settledProcessorId: bodyId,
        settledProcessorLabel: BUILT_IN_STRIPE_BRIDGE_META[bodyId].shortLabel,
      }
    }
  }

  // Unique match on custom bridge
  if (customMatches.length === 1 && builtInMatches.length === 0) {
    const cm = customMatches[0]
    return {
      authorized: true,
      detectedBridge: 'rotator',
      settledProcessorId: cm.id,
      settledProcessorLabel: cm.name || cm.id,
    }
  }

  // Unique match on built-in bridge
  if (builtInMatches.length === 1) {
    const bm = builtInMatches[0]
    return {
      authorized: true,
      detectedBridge: bm,
      settledProcessorId: bm,
      settledProcessorLabel: BUILT_IN_STRIPE_BRIDGE_META[bm].shortLabel,
    }
  }

  // Shared-secret fallback: respect valid body bridgeProfile if supplied
  if (bodyId === 'zenvora' || bodyId === 'leads' || bodyId === 'marketplace' || bodyId === '1pay') {
    return {
      authorized: true,
      detectedBridge: bodyId,
      settledProcessorId: bodyId,
      settledProcessorLabel: isBuiltInStripeBridgeId(bodyId) ? BUILT_IN_STRIPE_BRIDGE_META[bodyId].shortLabel : undefined,
    }
  }

  if (builtInMatches.length > 0) {
    const bm = builtInMatches[0]
    return {
      authorized: true,
      detectedBridge: bm,
      settledProcessorId: bm,
      settledProcessorLabel: BUILT_IN_STRIPE_BRIDGE_META[bm].shortLabel,
    }
  }

  if (customMatches.length > 0) {
    const cm = customMatches[0]
    return {
      authorized: true,
      detectedBridge: 'rotator',
      settledProcessorId: cm.id,
      settledProcessorLabel: cm.name || cm.id,
    }
  }

  return {
    authorized: true,
    detectedBridge: 'marketplace',
    settledProcessorId: 'marketplace',
    settledProcessorLabel: BUILT_IN_STRIPE_BRIDGE_META.marketplace.shortLabel,
  }
}

export function serializeStripeRotatorSettings(
  sysCfg?: Pick<ISystemConfig, 'stripeRotator' | 'ecomBridges'> | null
): SerializedStripeRotatorSettings {
  const rot = sysCfg?.stripeRotator
  const enabled = rot?.enabled ?? true
  const failoverEnabled = rot?.failoverEnabled ?? true
  const enabledBuiltInBridges = rot
    ? getNormalizedEnabledBuiltIns(rot.enabledBuiltInBridges)
    : (['marketplace', 'leads'] as BuiltInStripeBridgeId[])
  const builtInWeights = getNormalizedBuiltInWeights(rot?.builtInWeights)

  const builtInStatus = {} as SerializedStripeRotatorSettings['builtInStatus']
  for (const id of BUILT_IN_STRIPE_BRIDGE_IDS) {
    const envEntry = config.bridges?.[id]
    const meta = BUILT_IN_STRIPE_BRIDGE_META[id]
    const url = String(envEntry?.url || (id === 'marketplace' ? config.ecomBridge.url : '') || '').trim()
    const secret = String(envEntry?.secret || (id === 'marketplace' ? config.ecomBridge.secret : '') || '').trim()
    const enabledInEnv = envEntry
      ? Boolean(envEntry.enabled)
      : id === 'marketplace'
        ? Boolean(config.ecomBridge.enabled)
        : false
    builtInStatus[id] = {
      configured: Boolean(url && secret),
      enabledInEnv,
      domain: envEntry?.domain || extractDomainFromUrl(url) || meta.defaultDomain,
      name: envEntry?.name || meta.name,
      shortLabel: meta.shortLabel,
    }
  }

  const customBridges: SerializedStripeRotatorCustomBridge[] = (rot?.customBridges || []).map((c) => ({
    id: c.id,
    name: c.name,
    domain: c.domain || extractDomainFromUrl(c.url),
    url: c.url,
    secret: maskSecret(c.secret),
    hasSecret: Boolean(c.secret),
    enabled: Boolean(c.enabled),
    weight: clampWeight(c.weight ?? 1),
    testPublishableKey: c.testPublishableKey || '',
    testSecretKey: maskSecret(c.testSecretKey),
    testWebhookSecret: maskSecret(c.testWebhookSecret),
    livePublishableKey: c.livePublishableKey || '',
    liveSecretKey: maskSecret(c.liveSecretKey),
    liveWebhookSecret: maskSecret(c.liveWebhookSecret),
    hasTestSecretKey: Boolean(c.testSecretKey),
    hasTestWebhookSecret: Boolean(c.testWebhookSecret),
    hasLiveSecretKey: Boolean(c.liveSecretKey),
    hasLiveWebhookSecret: Boolean(c.liveWebhookSecret),
  }))

  const { pool } = resolveRotatorPool(sysCfg)
  const totalWeight = pool.reduce((sum, p) => sum + clampWeight(p.weight), 0)
  const activePoolSummary = pool.map((p) => ({
    id: p.id,
    label: p.shortLabel,
    domain: p.domain,
    weight: clampWeight(p.weight),
    sharePercent: totalWeight > 0 ? Math.round((clampWeight(p.weight) / totalWeight) * 1000) / 10 : 0,
    isCustom: p.isCustom,
  }))

  const countryBlocking = resolveEffectiveStripeCountryBlockConfig(rot)

  return {
    enabled,
    failoverEnabled,
    alertsEnabled: rot?.alertsEnabled ?? true,
    healthMonitorEnabled: rot?.healthMonitorEnabled ?? true,
    alertEmail: String(rot?.alertEmail || '').trim() || 'Register@pgxgateway.com',
    alertCooldownMinutes:
      typeof rot?.alertCooldownMinutes === 'number' && !isNaN(rot.alertCooldownMinutes) && rot.alertCooldownMinutes >= 5
        ? Math.min(1440, Math.round(rot.alertCooldownMinutes))
        : 30,
    countryBlockingEnabled: countryBlocking.enabled,
    blockedCountries: countryBlocking.blockedCountries,
    countryBlockMessage: countryBlocking.blockMessage,
    enabledBuiltInBridges,
    builtInWeights,
    builtInStatus,
    customBridges,
    activePoolSummary,
  }
}

export function applyStripeRotatorSettingsUpdate(
  existing: IStripeRotatorConfig | undefined,
  incoming: Record<string, unknown>
): { config?: IStripeRotatorConfig; error?: string } {
  const curEnabled = existing?.enabled ?? true
  const curFailover = existing?.failoverEnabled ?? true
  const curBuiltIns = existing
    ? getNormalizedEnabledBuiltIns(existing.enabledBuiltInBridges)
    : (['marketplace', 'leads'] as BuiltInStripeBridgeId[])
  const curWeights = getNormalizedBuiltInWeights(existing?.builtInWeights)
  const curCustom = Array.isArray(existing?.customBridges) ? existing.customBridges : []
  const existingById = new Map(curCustom.map((c) => [c.id.toLowerCase(), c]))

  const nextBuiltIns = Array.isArray(incoming.enabledBuiltInBridges)
    ? getNormalizedEnabledBuiltIns(incoming.enabledBuiltInBridges as string[])
    : curBuiltIns

  const nextWeights: Record<string, number> = { ...curWeights }
  if (incoming.builtInWeights && typeof incoming.builtInWeights === 'object') {
    const rawW = incoming.builtInWeights as Record<string, unknown>
    for (const id of BUILT_IN_STRIPE_BRIDGE_IDS) {
      if (rawW[id] !== undefined) {
        nextWeights[id] = clampWeight(rawW[id])
      }
    }
  }

  let nextCustom: IStripeRotatorCustomBridge[] = curCustom
  if (Array.isArray(incoming.customBridges)) {
    const seenIds = new Set<string>()
    const parsed: IStripeRotatorCustomBridge[] = []

    for (const rawItem of incoming.customBridges) {
      if (!rawItem || typeof rawItem !== 'object') continue
      const item = rawItem as Record<string, unknown>
      const name = String(item.name || '').trim().slice(0, 80)
      const rawId = sanitizeRotatorBridgeId(item.id || name)
      const url = normalizeBridgeBaseUrl(String(item.url || ''))

      if (!name || !url) {
        return { error: 'Each custom Stripe bridge requires both a display name and a valid Bridge URL.' }
      }
      if (!/^https?:\/\/.+/i.test(url)) {
        return { error: `Invalid Bridge URL for "${name}". Must start with https:// or http://.` }
      }
      if (!rawId || RESERVED_BRIDGE_IDS.has(rawId)) {
        return {
          error: `Bridge ID "${rawId || name}" is reserved or invalid. Use a unique slug like "stripe_4" or "apex_digital".`,
        }
      }
      if (seenIds.has(rawId)) {
        return { error: `Duplicate custom Stripe bridge ID "${rawId}". Each bridge must have a unique ID.` }
      }
      seenIds.add(rawId)

      const prev = existingById.get(rawId)

      const resolveSecret = (incomingVal: unknown, prevVal?: string): string => {
        if (typeof incomingVal !== 'string') return prevVal || ''
        const trimmed = incomingVal.trim()
        if (trimmed === '') return ''
        if (isMaskedValue(trimmed)) return prevVal || ''
        return trimmed
      }

      const secret = resolveSecret(item.secret, prev?.secret)
      if (!secret) {
        return { error: `Shared Bridge Secret is required for custom Stripe bridge "${name}".` }
      }

      const domain = String(item.domain || '').trim() || extractDomainFromUrl(url)

      parsed.push({
        id: rawId,
        name,
        domain,
        url,
        secret,
        enabled: item.enabled !== undefined ? Boolean(item.enabled) : true,
        weight: clampWeight(item.weight ?? prev?.weight ?? 1),
        testPublishableKey:
          typeof item.testPublishableKey === 'string'
            ? item.testPublishableKey.trim()
            : prev?.testPublishableKey || '',
        testSecretKey: resolveSecret(item.testSecretKey, prev?.testSecretKey),
        testWebhookSecret: resolveSecret(item.testWebhookSecret, prev?.testWebhookSecret),
        livePublishableKey:
          typeof item.livePublishableKey === 'string'
            ? item.livePublishableKey.trim()
            : prev?.livePublishableKey || '',
        liveSecretKey: resolveSecret(item.liveSecretKey, prev?.liveSecretKey),
        liveWebhookSecret: resolveSecret(item.liveWebhookSecret, prev?.liveWebhookSecret),
      })
    }

    nextCustom = parsed
  }

  const nextAlertEmail =
    typeof incoming.alertEmail === 'string'
      ? incoming.alertEmail.trim().slice(0, 320)
      : String(existing?.alertEmail || '').trim() || 'Register@pgxgateway.com'
  const rawCooldown =
    incoming.alertCooldownMinutes !== undefined
      ? Number(incoming.alertCooldownMinutes)
      : Number(existing?.alertCooldownMinutes ?? 30)
  const nextCooldown = !isNaN(rawCooldown) && rawCooldown >= 5 ? Math.min(1440, Math.round(rawCooldown)) : 30
  const curCountryCfg = resolveEffectiveStripeCountryBlockConfig(existing)
  const nextCountryBlockingEnabled =
    typeof incoming.countryBlockingEnabled === 'boolean'
      ? incoming.countryBlockingEnabled
      : curCountryCfg.enabled
  const nextBlockedCountries =
    incoming.blockedCountries !== undefined
      ? normalizeBlockedCountryCodes(incoming.blockedCountries)
      : existing?.blockedCountries ?? [...DEFAULT_STRIPE_BLOCKED_COUNTRIES]
  const nextCountryBlockMessage =
    typeof incoming.countryBlockMessage === 'string'
      ? incoming.countryBlockMessage.trim().slice(0, 500) || DEFAULT_STRIPE_COUNTRY_BLOCK_MESSAGE
      : curCountryCfg.blockMessage

  return {
    config: {
      enabled: typeof incoming.enabled === 'boolean' ? incoming.enabled : curEnabled,
      failoverEnabled: typeof incoming.failoverEnabled === 'boolean' ? incoming.failoverEnabled : curFailover,
      enabledBuiltInBridges: nextBuiltIns,
      builtInWeights: nextWeights,
      customBridges: nextCustom,
      rrCursor: existing?.rrCursor ?? 0,
      alertsEnabled:
        typeof incoming.alertsEnabled === 'boolean'
          ? incoming.alertsEnabled
          : existing?.alertsEnabled ?? true,
      healthMonitorEnabled:
        typeof incoming.healthMonitorEnabled === 'boolean'
          ? incoming.healthMonitorEnabled
          : existing?.healthMonitorEnabled ?? true,
      alertEmail: nextAlertEmail || 'Register@pgxgateway.com',
      alertCooldownMinutes: nextCooldown,
      countryBlockingEnabled: nextCountryBlockingEnabled,
      blockedCountries: nextBlockedCountries,
      countryBlockMessage: nextCountryBlockMessage,
    },
  }
}

export interface RotatorBridgeHealthItem {
  id: string
  label: string
  domain: string
  isCustom: boolean
  weight: number
  reachable: boolean
  authenticated: boolean
  statusCode?: number
  latencyMs: number
  message: string
}

export async function checkStripeRotatorPoolHealth(): Promise<{
  enabled: boolean
  failoverEnabled: boolean
  healthyCount: number
  totalCount: number
  bridges: RotatorBridgeHealthItem[]
}> {
  const sysCfg = await SystemConfig.findOne().select('stripeRotator ecomBridges').lean()
  const { enabled, failoverEnabled, pool } = resolveRotatorPool(sysCfg)

  const checks = await Promise.all(
    pool.map(async (target): Promise<RotatorBridgeHealthItem> => {
      const start = Date.now()
      const probeUrl = buildRotatorStatusUrl(target, 'pgx_health_probe')
      try {
        const resp = await fetch(probeUrl, {
          method: 'GET',
          headers: {
            'x-gateway-bridge-secret': target.secret,
          },
          signal: AbortSignal.timeout(8000),
        })
        const latencyMs = Date.now() - start
        if (resp.status === 401 || resp.status === 403) {
          return {
            id: target.id,
            label: target.shortLabel,
            domain: target.domain,
            isCustom: target.isCustom,
            weight: target.weight,
            reachable: true,
            authenticated: false,
            statusCode: resp.status,
            latencyMs,
            message: 'Reachable, but bridge secret rejected (401/403)',
          }
        }
        // For session-status probe with dummy ID, 200/400/404 confirms authenticated bridge service is online
        const ok = resp.status === 200 || resp.status === 400 || resp.status === 404
        return {
          id: target.id,
          label: target.shortLabel,
          domain: target.domain,
          isCustom: target.isCustom,
          weight: target.weight,
          reachable: ok,
          authenticated: ok,
          statusCode: resp.status,
          latencyMs,
          message: ok ? `Online & secret verified (${latencyMs}ms)` : `Bridge returned HTTP ${resp.status}`,
        }
      } catch (err: any) {
        return {
          id: target.id,
          label: target.shortLabel,
          domain: target.domain,
          isCustom: target.isCustom,
          weight: target.weight,
          reachable: false,
          authenticated: false,
          latencyMs: Date.now() - start,
          message: err?.message || 'Connection failed / timed out',
        }
      }
    })
  )

  return {
    enabled,
    failoverEnabled,
    healthyCount: checks.filter((c) => c.reachable && c.authenticated).length,
    totalCount: checks.length,
    bridges: checks,
  }
}
