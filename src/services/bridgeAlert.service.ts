import mongoose from 'mongoose'
import { SystemConfig } from '../models/SystemConfig.js'
import { sendEmail } from './email.service.js'
import {
  BUILT_IN_STRIPE_BRIDGE_IDS,
  checkStripeRotatorPoolHealth,
  findRotatorBridgeTargetById,
  resolveRotatorPool,
} from './stripeRotator.service.js'

async function inspectStripeAccountStatus(secretKey: string): Promise<{
  ok: boolean
  chargesEnabled?: boolean
  disabledReason?: string | null
  errorMessage?: string
  httpStatus?: number
}> {
  try {
    const resp = await fetch('https://api.stripe.com/v1/account', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${secretKey}`,
      },
      signal: AbortSignal.timeout(8000),
    })
    const body = (await resp.json().catch(() => ({}))) as any
    if (!resp.ok) {
      return {
        ok: false,
        httpStatus: resp.status,
        errorMessage: body?.error?.message || `Stripe /v1/account returned HTTP ${resp.status}`,
      }
    }
    return {
      ok: true,
      chargesEnabled: body?.charges_enabled !== false,
      disabledReason: body?.requirements?.disabled_reason || null,
    }
  } catch (err: any) {
    return {
      ok: false,
      errorMessage: err?.message || 'Failed to query Stripe account status',
    }
  }
}

export const DEFAULT_BRIDGE_ALERT_EMAIL = 'Register@pgxgateway.com'
export const DEFAULT_ALERT_COOLDOWN_MINUTES = 30

export type BridgeAlertSeverity = 'critical_ban' | 'offline' | 'checkout_error'

export interface BridgeFailureAlertInput {
  bridgeId: string
  bridgeLabel: string
  domain: string
  errorMessage: string
  httpStatus?: number
  source: 'checkout' | 'rotator_checkout' | 'health_monitor'
  merchantRefId?: string
  failoverSucceededTo?: string
  allBridgesFailed?: boolean
}

interface IncidentState {
  bridgeId: string
  bridgeLabel: string
  domain: string
  severity: BridgeAlertSeverity
  lastAlertedAt: number
  suppressedCount: number
  lastError: string
}

const activeIncidents = new Map<string, IncidentState>()

function escapeHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Classifies an error string / HTTP status into critical Stripe ban/restriction, bridge offline, or checkout error.
 */
export function classifyStripeBridgeIssue(
  errorMessage: string,
  httpStatus?: number
): { severity: BridgeAlertSeverity; titleTag: string; explanation: string } {
  const lower = String(errorMessage || '').toLowerCase()

  const banPatterns = [
    'cannot currently make live charges',
    'account cannot currently',
    'account_invalid',
    'account has been disabled',
    'charges_enabled',
    'disabled_reason',
    'restricted',
    'suspended',
    'revoked',
    'invalid api key',
    'expired api key',
    'secret rejected',
    'cannot process live charges',
    'capabilities',
    'stripe account',
  ]

  if (banPatterns.some((p) => lower.includes(p)) || httpStatus === 401 || httpStatus === 403) {
    return {
      severity: 'critical_ban',
      titleTag: 'CRITICAL — STRIPE RESTRICTED / AUTH ISSUE',
      explanation:
        'Stripe rejected live charges or authentication failed. This usually indicates a Stripe account restriction, ban, disabled capability, or invalid API/bridge secret.',
    }
  }

  const offlinePatterns = [
    'fetch failed',
    'econnrefused',
    'enotfound',
    'etimedout',
    'timed out',
    'aborterror',
    'socket hang up',
    'network',
    'bad gateway',
    'service unavailable',
    'gateway timeout',
  ]

  if (offlinePatterns.some((p) => lower.includes(p)) || (httpStatus !== undefined && httpStatus >= 500)) {
    return {
      severity: 'offline',
      titleTag: 'BRIDGE OFFLINE / UNREACHABLE',
      explanation:
        'The bridge server could not be reached or returned a 5xx server error. Check container/VPS uptime and domain routing.',
    }
  }

  return {
    severity: 'checkout_error',
    titleTag: 'CHECKOUT FAILURE',
    explanation:
      'The Stripe bridge returned an error while initiating a checkout session. Inspect the exact upstream error below.',
  }
}

export async function getBridgeAlertConfig(): Promise<{
  alertsEnabled: boolean
  healthMonitorEnabled: boolean
  alertEmail: string
  cooldownMinutes: number
}> {
  if (mongoose.connection.readyState !== 1) {
    return {
      alertsEnabled: true,
      healthMonitorEnabled: true,
      alertEmail: DEFAULT_BRIDGE_ALERT_EMAIL,
      cooldownMinutes: DEFAULT_ALERT_COOLDOWN_MINUTES,
    }
  }
  try {
    const sysCfg = await SystemConfig.findOne().select('stripeRotator').lean()
    const rot = sysCfg?.stripeRotator
    const rawEmail = String(rot?.alertEmail || '').trim()
    const rawCooldown = Number(rot?.alertCooldownMinutes)
    return {
      alertsEnabled: rot?.alertsEnabled ?? true,
      healthMonitorEnabled: rot?.healthMonitorEnabled ?? true,
      alertEmail: rawEmail || DEFAULT_BRIDGE_ALERT_EMAIL,
      cooldownMinutes:
        !isNaN(rawCooldown) && rawCooldown >= 5 ? Math.min(1440, Math.round(rawCooldown)) : DEFAULT_ALERT_COOLDOWN_MINUTES,
    }
  } catch {
    return {
      alertsEnabled: true,
      healthMonitorEnabled: true,
      alertEmail: DEFAULT_BRIDGE_ALERT_EMAIL,
      cooldownMinutes: DEFAULT_ALERT_COOLDOWN_MINUTES,
    }
  }
}

function buildAlertHtml(params: {
  badgeColor: string
  badgeBg: string
  titleTag: string
  heading: string
  explanation: string
  rows: Array<{ label: string; value: string }>
  rawError?: string
}): string {
  const rowsHtml = params.rows
    .map(
      (r) => `
        <tr>
          <td style="padding:8px 12px;color:#94a3b8;font-size:12px;font-weight:600;border-bottom:1px solid rgba(255,255,255,0.06);white-space:nowrap;">${escapeHtml(r.label)}</td>
          <td style="padding:8px 12px;color:#f8fafc;font-size:13px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;border-bottom:1px solid rgba(255,255,255,0.06);word-break:break-word;">${escapeHtml(r.value)}</td>
        </tr>`
    )
    .join('')

  const errBlock = params.rawError
    ? `<div style="margin-top:18px;padding:14px;border-radius:10px;background:#0f172a;border:1px solid rgba(248,113,113,0.35);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:#fca5a5;white-space:pre-wrap;word-break:break-word;">${escapeHtml(params.rawError)}</div>`
    : ''

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>${escapeHtml(params.heading)}</title></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background-color:#040714;color:#e2e8f0;margin:0;padding:24px 12px;">
  <div style="max-width:600px;margin:0 auto;background:#070d24;border:1px solid rgba(99,102,241,0.35);border-radius:16px;padding:28px 24px;">
    <div style="font-size:20px;font-weight:800;color:#ffffff;margin-bottom:16px;">PGX <span style="color:#00f0ff;">GATEWAY</span> <span style="font-size:11px;font-weight:700;padding:3px 10px;border-radius:999px;background:${params.badgeBg};color:${params.badgeColor};margin-left:8px;vertical-align:middle;">${escapeHtml(params.titleTag)}</span></div>
    <h1 style="font-size:18px;font-weight:700;color:#ffffff;margin:0 0 10px 0;">${escapeHtml(params.heading)}</h1>
    <p style="font-size:13px;line-height:1.6;color:#94a3b8;margin:0 0 18px 0;">${escapeHtml(params.explanation)}</p>
    <table style="width:100%;border-collapse:collapse;background:#040819;border-radius:10px;overflow:hidden;border:1px solid rgba(255,255,255,0.08);">
      ${rowsHtml}
    </table>
    ${errBlock}
    <p style="font-size:12px;color:#94a3b8;margin:20px 0 0 0;">
      Manage active Stripe bridges &amp; rotation weights in <strong>SuperAdmin &rarr; Platform Settings &rarr; PGX Stripe Rotator (Bridge #8)</strong>.
    </p>
    <div style="font-size:11px;color:#64748b;margin-top:22px;padding-top:14px;border-top:1px solid rgba(255,255,255,0.08);">
      PGX Gateway Automated Bridge Monitor &bull; ${new Date().toUTCString()}
    </div>
  </div>
</body>
</html>`
}

/**
 * Dispatches an instant (cooldown-protected) email alert when a Stripe bridge is banned, restricted, offline, or failing.
 * Never throws so checkout / failover paths are never blocked.
 */
export async function notifyStripeBridgeFailure(input: BridgeFailureAlertInput): Promise<{ sent: boolean; reason?: string }> {
  try {
    const cfg = await getBridgeAlertConfig()
    if (!cfg.alertsEnabled || !cfg.alertEmail) {
      return { sent: false, reason: 'alerts_disabled' }
    }

    const { severity, titleTag, explanation } = classifyStripeBridgeIssue(input.errorMessage, input.httpStatus)
    const now = Date.now()
    const cooldownMs = cfg.cooldownMinutes * 60 * 1000
    const prev = activeIncidents.get(input.bridgeId)

    // Escalate immediately if severity jumps to critical_ban or allBridgesFailed even inside cooldown
    const escalated =
      Boolean(input.allBridgesFailed) ||
      (prev !== undefined && prev.severity !== 'critical_ban' && severity === 'critical_ban')

    if (prev && !escalated && now - prev.lastAlertedAt < cooldownMs) {
      prev.suppressedCount += 1
      prev.lastError = input.errorMessage
      return { sent: false, reason: 'cooldown_active' }
    }

    const suppressedSinceLast = prev?.suppressedCount || 0
    activeIncidents.set(input.bridgeId, {
      bridgeId: input.bridgeId,
      bridgeLabel: input.bridgeLabel,
      domain: input.domain,
      severity,
      lastAlertedAt: now,
      suppressedCount: 0,
      lastError: input.errorMessage,
    })

    const isCritical = severity === 'critical_ban' || Boolean(input.allBridgesFailed)
    const failoverNote = input.allBridgesFailed
      ? 'CRITICAL — All bridges in Bridge #8 failed (checkout blocked)'
      : input.failoverSucceededTo
        ? `Auto-failover succeeded → routed to ${input.failoverSucceededTo} (customer paid smoothly)`
        : input.source === 'health_monitor'
          ? 'Detected proactively by 5-minute background monitor'
          : 'Direct single-bridge checkout failed'

    const subjectPrefix = isCritical
      ? '🚨 [CRITICAL]'
      : severity === 'offline'
        ? '⚠️ [OFFLINE]'
        : '⚠️ [BRIDGE ISSUE]'
    const failoverTag = input.failoverSucceededTo ? ' (Auto-Failover OK)' : input.allBridgesFailed ? ' (ALL BRIDGES FAILED)' : ''
    const subject = `${subjectPrefix} Stripe Bridge Alert: ${input.bridgeLabel} (${input.domain})${failoverTag}`

    const rows: Array<{ label: string; value: string }> = [
      { label: 'Bridge', value: `${input.bridgeLabel} [${input.bridgeId}]` },
      { label: 'Domain', value: input.domain },
      { label: 'Severity', value: titleTag },
      { label: 'Trigger Source', value: input.source },
      { label: 'Failover / Impact', value: failoverNote },
    ]
    if (input.merchantRefId) {
      rows.push({ label: 'Merchant Ref ID', value: input.merchantRefId })
    }
    if (input.httpStatus !== undefined) {
      rows.push({ label: 'HTTP Status', value: String(input.httpStatus) })
    }
    if (suppressedSinceLast > 0) {
      rows.push({ label: 'Additional Errors (Cooldown)', value: `${suppressedSinceLast} more occurrence(s)` })
    }

    const html = buildAlertHtml({
      badgeColor: isCritical ? '#fecaca' : '#fde68a',
      badgeBg: isCritical ? 'rgba(239,68,68,0.25)' : 'rgba(245,158,11,0.22)',
      titleTag,
      heading: `${input.bridgeLabel} (${input.domain}) reported an issue`,
      explanation,
      rows,
      rawError: input.errorMessage,
    })

    const text = [
      `PGX GATEWAY STRIPE BRIDGE ALERT — ${titleTag}`,
      `Bridge: ${input.bridgeLabel} (${input.bridgeId})`,
      `Domain: ${input.domain}`,
      `Impact: ${failoverNote}`,
      input.merchantRefId ? `Merchant: ${input.merchantRefId}` : '',
      `Error: ${input.errorMessage}`,
      `Time: ${new Date().toUTCString()}`,
    ]
      .filter(Boolean)
      .join('\n')

    const result = await sendEmail({
      to: cfg.alertEmail,
      subject,
      html,
      text,
    })

    if (!result.success) {
      console.warn(`[Bridge Alert] Failed to dispatch email alert for ${input.bridgeId}: ${result.error}`)
      return { sent: false, reason: result.error }
    }

    return { sent: true }
  } catch (err: any) {
    console.warn(`[Bridge Alert] Non-blocking alert notice: ${err?.message || err}`)
    return { sent: false, reason: err?.message }
  }
}

/**
 * Clears an active incident and sends a recovery email when a previously failing Stripe bridge comes back online.
 */
export async function notifyStripeBridgeHealthy(
  bridgeId: string,
  bridgeLabel: string,
  domain: string
): Promise<void> {
  const prev = activeIncidents.get(bridgeId)
  if (!prev) return
  activeIncidents.delete(bridgeId)

  try {
    const cfg = await getBridgeAlertConfig()
    if (!cfg.alertsEnabled || !cfg.alertEmail) return

    const downMinutes = Math.max(1, Math.round((Date.now() - prev.lastAlertedAt) / 60000))
    const subject = `✅ [RECOVERED] Stripe Bridge Back Online: ${bridgeLabel} (${domain})`
    const html = buildAlertHtml({
      badgeColor: '#a7f3d0',
      badgeBg: 'rgba(16,185,129,0.22)',
      titleTag: 'RECOVERED',
      heading: `${bridgeLabel} (${domain}) is healthy again`,
      explanation:
        'This Stripe bridge has recovered and successfully responded to checks/checkout traffic.',
      rows: [
        { label: 'Bridge', value: `${bridgeLabel} [${bridgeId}]` },
        { label: 'Domain', value: domain },
        { label: 'Previous Incident', value: prev.lastError.slice(0, 200) },
        { label: 'Approx. Recovery Time', value: `~${downMinutes} minute(s) since last alert` },
      ],
    })

    await sendEmail({
      to: cfg.alertEmail,
      subject,
      html,
      text: `PGX Gateway Recovery: ${bridgeLabel} (${domain}) is back online and healthy.`,
    })
  } catch (err: any) {
    console.warn(`[Bridge Alert] Failed to send recovery email for ${bridgeId}: ${err?.message || err}`)
  }
}

/**
 * Sends a manual test alert email from SuperAdmin Platform Settings to verify Mailgun delivery.
 */
export async function sendTestBridgeAlertEmail(overrideEmail?: string): Promise<{
  success: boolean
  to: string
  error?: string
}> {
  const cfg = await getBridgeAlertConfig()
  const targetEmail = (overrideEmail || '').trim() || cfg.alertEmail || DEFAULT_BRIDGE_ALERT_EMAIL
  const subject = '✅ [TEST] PGX Gateway Stripe Bridge Alert Monitor Active'
  const html = buildAlertHtml({
    badgeColor: '#a5f3fc',
    badgeBg: 'rgba(6,182,212,0.22)',
    titleTag: 'TEST ALERT',
    heading: 'Stripe Bridge Email Alerts Are Working',
    explanation:
      'This is a test notification confirming PGX Gateway can deliver instant Stripe bridge ban, restriction, and outage alerts to your inbox before merchants report them.',
    rows: [
      { label: 'Recipient', value: targetEmail },
      { label: 'Alerts Enabled', value: cfg.alertsEnabled ? 'Yes' : 'No (currently paused)' },
      { label: '5-Min Background Monitor', value: cfg.healthMonitorEnabled ? 'Active' : 'Paused' },
      { label: 'Anti-Spam Cooldown', value: `${cfg.cooldownMinutes} minutes per bridge` },
    ],
  })

  const res = await sendEmail({
    to: targetEmail,
    subject,
    html,
    text: `PGX Gateway Test Alert: Stripe bridge ban/outage email notifications are configured and delivering to ${targetEmail}.`,
  })

  return {
    success: res.success,
    to: targetEmail,
    error: res.error,
  }
}

/**
 * Proactive background monitor (invoked every 5 minutes by cron.service.ts):
 * 1. Probes reachability + secret auth for all active Bridge #8 Stripe bridges.
 * 2. For any bridge with a DB-stored live Stripe secret key, also checks Stripe account.charges_enabled
 *    directly via read-only accounts.retrieve() so account bans/restrictions are caught BEFORE customers pay.
 */
export async function runProactiveStripeBridgeHealthCheck(): Promise<{
  checked: number
  unhealthy: number
  alertsSent: number
}> {
  const cfg = await getBridgeAlertConfig()
  if (!cfg.healthMonitorEnabled) {
    return { checked: 0, unhealthy: 0, alertsSent: 0 }
  }

  let checked = 0
  let unhealthy = 0
  let alertsSent = 0

  try {
    const sysCfg = await SystemConfig.findOne().select('stripeRotator ecomBridges').lean()
    const poolHealth = await checkStripeRotatorPoolHealth()

    for (const item of poolHealth.bridges) {
      checked++
      if (!item.reachable || !item.authenticated) {
        unhealthy++
        const res = await notifyStripeBridgeFailure({
          bridgeId: item.id,
          bridgeLabel: item.label,
          domain: item.domain,
          errorMessage: item.message,
          httpStatus: item.statusCode,
          source: 'health_monitor',
        })
        if (res.sent) alertsSent++
        continue
      }

      // Optional deep Stripe account capability check when liveSecretKey is stored in MongoDB
      const target = findRotatorBridgeTargetById(item.id, sysCfg)
      const liveKey = target?.dbStripeKeys?.liveSecretKey?.trim()
      if (liveKey && liveKey.startsWith('sk_live_')) {
        const acct = await inspectStripeAccountStatus(liveKey)
        if (!acct.ok) {
          unhealthy++
          const res = await notifyStripeBridgeFailure({
            bridgeId: item.id,
            bridgeLabel: item.label,
            domain: item.domain,
            errorMessage: `Stripe API check failed: ${acct.errorMessage || 'Unknown Stripe error'}`,
            httpStatus: acct.httpStatus,
            source: 'health_monitor',
          })
          if (res.sent) alertsSent++
          continue
        }
        if (acct.chargesEnabled === false || acct.disabledReason) {
          unhealthy++
          const reason = acct.disabledReason
            ? `Stripe account disabled (${acct.disabledReason}) — charges_enabled=${String(acct.chargesEnabled)}`
            : 'Stripe account cannot currently make live charges (charges_enabled=false)'
          const res = await notifyStripeBridgeFailure({
            bridgeId: item.id,
            bridgeLabel: item.label,
            domain: item.domain,
            errorMessage: reason,
            source: 'health_monitor',
          })
          if (res.sent) alertsSent++
          continue
        }
      }

      await notifyStripeBridgeHealthy(item.id, item.label, item.domain)
    }

    // Also verify built-in Stripe bridges that have DB live keys even if toggled out of Bridge #8 pool
    const checkedIds = new Set(poolHealth.bridges.map((b) => b.id))
    const { pool } = resolveRotatorPool(sysCfg)
    for (const p of pool) checkedIds.add(p.id)

    for (const builtInId of BUILT_IN_STRIPE_BRIDGE_IDS) {
      if (checkedIds.has(builtInId)) continue
      const target = findRotatorBridgeTargetById(builtInId, sysCfg)
      const liveKey = target?.dbStripeKeys?.liveSecretKey?.trim()
      if (!target || !liveKey || !liveKey.startsWith('sk_live_')) continue

      checked++
      const acct = await inspectStripeAccountStatus(liveKey)
      if (!acct.ok) {
        unhealthy++
        const res = await notifyStripeBridgeFailure({
          bridgeId: target.id,
          bridgeLabel: target.shortLabel,
          domain: target.domain,
          errorMessage: `Stripe API check failed: ${acct.errorMessage || 'Unknown Stripe error'}`,
          httpStatus: acct.httpStatus,
          source: 'health_monitor',
        })
        if (res.sent) alertsSent++
      } else if (acct.chargesEnabled === false || acct.disabledReason) {
        unhealthy++
        const reason = acct.disabledReason
          ? `Stripe account disabled (${acct.disabledReason})`
          : 'Stripe account cannot currently make live charges (charges_enabled=false)'
        const res = await notifyStripeBridgeFailure({
          bridgeId: target.id,
          bridgeLabel: target.shortLabel,
          domain: target.domain,
          errorMessage: reason,
          source: 'health_monitor',
        })
        if (res.sent) alertsSent++
      } else {
        await notifyStripeBridgeHealthy(target.id, target.shortLabel, target.domain)
      }
    }
  } catch (err: any) {
    console.warn(`[Bridge Health Monitor] Cycle error: ${err?.message || err}`)
  }

  return { checked, unhealthy, alertsSent }
}

/**
 * Helper for tests to reset in-memory cooldown state.
 */
export function resetBridgeAlertState(): void {
  activeIncidents.clear()
}
