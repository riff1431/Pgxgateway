import { config } from '../config/env.js'
import { SystemConfig } from '../models/SystemConfig.js'

export interface SendEmailOptions {
  to: string
  subject: string
  html: string
  text?: string
  from?: string
}

/**
 * Dispatches an email via Mailgun HTTP REST API using standard fetch
 */
export async function sendEmail(options: SendEmailOptions): Promise<{ success: boolean; id?: string; error?: string }> {
  try {
    let apiKey = config.mailgun?.apiKey
    let domain = config.mailgun?.domain || 'pgxgateway.com'
    let from = options.from || config.mailgun?.from || 'PGX Gateway <support@pgxgateway.com>'

    if (!apiKey) {
      // Fallback to SystemConfig in MongoDB
      try {
        const sys = await SystemConfig.findOne()
        if (sys?.mailgun?.apiKey) {
          apiKey = sys.mailgun.apiKey
          domain = sys.mailgun.domain || domain
          from = sys.mailgun.from || from
        }
      } catch {
        // Silently continue
      }
    }

    if (!apiKey) {
      console.warn('[Email Service] Mailgun API key is not configured. Email not sent.')
      return { success: false, error: 'Mailgun API key not configured' }
    }

    const auth = Buffer.from(`api:${apiKey}`).toString('base64')
    const form = new URLSearchParams()
    form.append('from', from)
    form.append('to', options.to)
    form.append('subject', options.subject)
    form.append('html', options.html)
    if (options.text) {
      form.append('text', options.text)
    }

    const endpoint = `https://api.mailgun.net/v3/${domain}/messages`
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(15000),
    })

    if (!res.ok) {
      const errText = await res.text()
      console.error(`[Email Service] Mailgun dispatch failed (${res.status}): ${errText}`)
      return { success: false, error: errText }
    }

    const data = (await res.json()) as any
    console.log(`[Email Service] Dispatched email to ${options.to} (ID: ${data.id})`)
    return { success: true, id: data.id }
  } catch (err: any) {
    console.error(`[Email Service] Error sending email to ${options.to}: ${err.message}`)
    return { success: false, error: err.message }
  }
}

/**
 * Sends a password reset email with secure 1-hour expiration link
 */
export async function sendPasswordResetEmail(email: string, resetUrl: string, name?: string): Promise<boolean> {
  const greeting = name ? `Hello ${name},` : 'Hello,'
  const subject = 'Reset Your PGX Gateway Password'

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Reset Your Password - PGX Gateway</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #040714; color: #e2e8f0; margin: 0; padding: 24px 0; }
    .container { max-width: 560px; margin: 0 auto; background: #070d24; border: 1px solid rgba(0, 240, 255, 0.25); border-radius: 16px; padding: 36px 32px; box-shadow: 0 10px 40px rgba(0, 0, 0, 0.5); }
    .logo { font-size: 24px; font-weight: 800; color: #ffffff; letter-spacing: -0.5px; margin-bottom: 24px; }
    .logo span { color: #00f0ff; }
    h1 { font-size: 20px; font-weight: 700; color: #ffffff; margin-top: 0; margin-bottom: 16px; }
    p { font-size: 14px; line-height: 1.6; color: #94a3b8; margin: 0 0 18px 0; }
    .btn-container { text-align: center; margin: 32px 0; }
    .btn { display: inline-block; background: linear-gradient(135deg, #00f0ff 0%, #a855f7 100%); color: #ffffff !important; text-decoration: none; font-weight: 700; font-size: 14px; padding: 14px 32px; border-radius: 10px; box-shadow: 0 0 20px rgba(0, 240, 255, 0.4); }
    .footer { font-size: 12px; color: #64748b; margin-top: 32px; padding-top: 20px; border-top: 1px solid rgba(255, 255, 255, 0.08); }
    .fallback-link { word-break: break-all; color: #00f0ff; font-size: 12px; }
    .note { background: rgba(0, 240, 255, 0.05); border-left: 3px solid #00f0ff; padding: 12px; border-radius: 4px; font-size: 13px; color: #cbd5e1; margin: 20px 0; }
  </style>
</head>
<body>
  <div class="container">
    <div class="logo">PGX <span>GATEWAY</span></div>
    <h1>Password Reset Request</h1>
    <p>${greeting}</p>
    <p>We received a request to reset your PGX Gateway account password. Click the button below to choose a new secure password:</p>
    <div class="btn-container">
      <a href="${resetUrl}" class="btn" target="_blank">Reset Password</a>
    </div>
    <div class="note">
      This password reset link is valid for <strong>60 minutes</strong>. If you did not make this request, you can safely ignore this email; your account remains secure.
    </div>
    <p style="font-size: 12px; color: #64748b;">If the button above does not work, copy and paste this link into your browser:</p>
    <p class="fallback-link">${resetUrl}</p>
    <div class="footer">
      &copy; ${new Date().getFullYear()} PGX Gateway &bull; High-Velocity Fintech & Global Acquirer Rails.<br>
      Automated System Message &bull; Please do not reply directly to this email.
    </div>
  </div>
</body>
</html>`

  const text = `${greeting}\n\nWe received a request to reset your PGX Gateway password.\n\nPlease reset your password using the link below:\n${resetUrl}\n\nThis link will expire in 60 minutes.\n\nIf you did not request this, please ignore this email.`

  const result = await sendEmail({ to: email, subject, html, text })
  return result.success
}

/**
 * Sends a welcome email upon new merchant registration
 */
export async function sendWelcomeEmail(email: string, name: string, refId: string): Promise<boolean> {
  const subject = 'Welcome to PGX Gateway - Account Provisioned'
  const dashboardUrl = 'https://pgxgateway.com/login'

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Welcome to PGX Gateway</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #040714; color: #e2e8f0; margin: 0; padding: 24px 0; }
    .container { max-width: 560px; margin: 0 auto; background: #070d24; border: 1px solid rgba(0, 240, 255, 0.25); border-radius: 16px; padding: 36px 32px; box-shadow: 0 10px 40px rgba(0, 0, 0, 0.5); }
    .logo { font-size: 24px; font-weight: 800; color: #ffffff; letter-spacing: -0.5px; margin-bottom: 24px; }
    .logo span { color: #00f0ff; }
    h1 { font-size: 20px; font-weight: 700; color: #ffffff; margin-top: 0; margin-bottom: 16px; }
    p { font-size: 14px; line-height: 1.6; color: #94a3b8; margin: 0 0 18px 0; }
    .badge { display: inline-block; background: rgba(0, 240, 255, 0.1); border: 1px solid rgba(0, 240, 255, 0.4); color: #00f0ff; font-family: monospace; font-size: 15px; font-weight: 700; padding: 6px 14px; border-radius: 6px; margin: 12px 0; }
    .btn-container { text-align: center; margin: 28px 0; }
    .btn { display: inline-block; background: linear-gradient(135deg, #00f0ff 0%, #a855f7 100%); color: #ffffff !important; text-decoration: none; font-weight: 700; font-size: 14px; padding: 14px 32px; border-radius: 10px; box-shadow: 0 0 20px rgba(0, 240, 255, 0.4); }
    .footer { font-size: 12px; color: #64748b; margin-top: 32px; padding-top: 20px; border-top: 1px solid rgba(255, 255, 255, 0.08); }
  </style>
</head>
<body>
  <div class="container">
    <div class="logo">PGX <span>GATEWAY</span></div>
    <h1>Welcome to PGX Gateway</h1>
    <p>Hello ${name},</p>
    <p>Your merchant portal account has been provisioned. Your unique account reference identifier is:</p>
    <div style="text-align: center;">
      <div class="badge">${refId}</div>
    </div>
    <p>You can now sign in to your merchant dashboard to configure integrations, review transactions, and access acquiring rails:</p>
    <div class="btn-container">
      <a href="${dashboardUrl}" class="btn" target="_blank">Access Merchant Dashboard</a>
    </div>
    <div class="footer">
      &copy; ${new Date().getFullYear()} PGX Gateway &bull; High-Velocity Fintech & Global Acquirer Rails.<br>
      Dedicated Underwriting Desk &bull; support@pgxgateway.com
    </div>
  </div>
</body>
</html>`

  const text = `Hello ${name},\n\nWelcome to PGX Gateway!\nYour account reference ID is: ${refId}\n\nSign in to your merchant dashboard at: ${dashboardUrl}\n\nBest regards,\nPGX Gateway Team`

  const result = await sendEmail({ to: email, subject, html, text })
  return result.success
}

/**
 * Sends a payment confirmation notification email to merchant upon checkout completion
 */
export async function sendPaymentSuccessEmail(email: string, name: string, txn: {
  transactionId: string
  orderId?: string
  grossAmount: number
  currency: string
  merchantNetAmount?: number
}): Promise<boolean> {
  const subject = `Payment Confirmed: ${txn.currency} ${txn.grossAmount.toFixed(2)} (Order #${txn.orderId || txn.transactionId})`

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Payment Received - PGX Gateway</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #040714; color: #e2e8f0; margin: 0; padding: 24px 0; }
    .container { max-width: 560px; margin: 0 auto; background: #070d24; border: 1px solid rgba(0, 240, 255, 0.25); border-radius: 16px; padding: 36px 32px; }
    .logo { font-size: 22px; font-weight: 800; color: #ffffff; margin-bottom: 20px; }
    .logo span { color: #00f0ff; }
    .amount-box { background: rgba(0, 240, 255, 0.08); border: 1px solid rgba(0, 240, 255, 0.3); border-radius: 12px; padding: 20px; text-align: center; margin: 20px 0; }
    .amount { font-size: 32px; font-weight: 800; color: #00f0ff; }
    .detail-row { display: flex; justify-content: space-between; padding: 8px 0; border-bottom: 1px solid rgba(255, 255, 255, 0.06); font-size: 13px; }
    .detail-label { color: #94a3b8; }
    .detail-val { color: #ffffff; font-weight: 600; }
    .footer { font-size: 12px; color: #64748b; margin-top: 24px; padding-top: 16px; border-top: 1px solid rgba(255, 255, 255, 0.08); }
  </style>
</head>
<body>
  <div class="container">
    <div class="logo">PGX <span>GATEWAY</span></div>
    <h2 style="color: #ffffff; margin: 0 0 12px 0; font-size: 18px;">Payment Settlement Confirmed</h2>
    <p style="color: #94a3b8; font-size: 14px; margin: 0;">Hello ${name}, a card payment has been successfully verified through your PGX checkout integration:</p>
    
    <div class="amount-box">
      <div style="font-size: 12px; color: #94a3b8; text-transform: uppercase; letter-spacing: 1px;">Gross Amount</div>
      <div class="amount">${txn.currency} ${txn.grossAmount.toFixed(2)}</div>
    </div>

    <table style="width: 100%; border-collapse: collapse; font-size: 13px; color: #e2e8f0;">
      <tr style="border-bottom: 1px solid rgba(255,255,255,0.06);">
        <td style="padding: 8px 0; color: #94a3b8;">Transaction ID</td>
        <td style="padding: 8px 0; text-align: right; font-family: monospace; font-weight: 600;">${txn.transactionId}</td>
      </tr>
      <tr style="border-bottom: 1px solid rgba(255,255,255,0.06);">
        <td style="padding: 8px 0; color: #94a3b8;">Order Reference</td>
        <td style="padding: 8px 0; text-align: right; font-weight: 600;">${txn.orderId || 'N/A'}</td>
      </tr>
      ${txn.merchantNetAmount !== undefined ? `
      <tr style="border-bottom: 1px solid rgba(255,255,255,0.06);">
        <td style="padding: 8px 0; color: #94a3b8;">Net Credited to Balance</td>
        <td style="padding: 8px 0; text-align: right; font-weight: 600; color: #34d399;">${txn.currency} ${txn.merchantNetAmount.toFixed(2)}</td>
      </tr>` : ''}
    </table>

    <div style="text-align: center; margin-top: 24px;">
      <a href="https://pgxgateway.com/login" style="color: #00f0ff; font-size: 13px; text-decoration: none; font-weight: 600;">View In Merchant Dashboard &rarr;</a>
    </div>

    <div class="footer">
      &copy; ${new Date().getFullYear()} PGX Gateway &bull; Automated Settlement Engine
    </div>
  </div>
</body>
</html>`

  const result = await sendEmail({ to: email, subject, html })
  return result.success
}

function escapeEmailHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function buildPgxEmailWrapper(title: string, bodyHtml: string, footerNote: string): string {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>${escapeEmailHtml(title)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #040714; color: #e2e8f0; margin: 0; padding: 24px 0; }
    .container { max-width: 560px; margin: 0 auto; background: #070d24; border: 1px solid rgba(0, 240, 255, 0.25); border-radius: 16px; padding: 36px 32px; box-shadow: 0 10px 40px rgba(0, 0, 0, 0.5); }
    .logo { font-size: 24px; font-weight: 800; color: #ffffff; letter-spacing: -0.5px; margin-bottom: 24px; }
    .logo span { color: #00f0ff; }
    h1 { font-size: 20px; font-weight: 700; color: #ffffff; margin-top: 0; margin-bottom: 16px; }
    p { font-size: 14px; line-height: 1.6; color: #cbd5e1; margin: 0 0 16px 0; }
    .box { background: rgba(0, 240, 255, 0.06); border: 1px solid rgba(0, 240, 255, 0.28); border-radius: 10px; padding: 14px 16px; margin: 18px 0; }
    .btn-container { text-align: center; margin: 28px 0; }
    .btn { display: inline-block; background: linear-gradient(135deg, #00f0ff 0%, #a855f7 100%); color: #ffffff !important; text-decoration: none; font-weight: 700; font-size: 14px; padding: 14px 32px; border-radius: 10px; }
    .footer { font-size: 12px; color: #64748b; margin-top: 28px; padding-top: 18px; border-top: 1px solid rgba(255, 255, 255, 0.08); }
  </style>
</head>
<body>
  <div class="container">
    <div class="logo">PGX <span>GATEWAY</span></div>
    ${bodyHtml}
    <div class="footer">
      &copy; ${new Date().getFullYear()} PGX Gateway &bull; ${escapeEmailHtml(footerNote)}
    </div>
  </div>
</body>
</html>`
}

/**
 * 15-minute post-registration email reminding new PGX merchants to upload minimum ID & company docs.
 */
export async function sendMissingDocsReminderEmail(params: {
  email: string
  name: string
  refId?: string
  missingItems: string[]
}): Promise<boolean> {
  const safeName = escapeEmailHtml(params.name || 'Merchant')
  const dashboardUrl = 'https://pgxgateway.com/login'
  const itemsHtml = params.missingItems
    .map((item) => `<li style="margin: 6px 0; color: #f8fafc;">${escapeEmailHtml(item)}</li>`)
    .join('')

  const subject = 'Welcome to PGX Gateway — Complete Verification by Uploading Your Documents'
  const bodyHtml = `
    <h1>Welcome to PGX Gateway — Action Needed to Go Live</h1>
    <p>Hello ${safeName},</p>
    <p>Welcome aboard! Thank you for registering your merchant account${params.refId ? ` (<strong>${escapeEmailHtml(params.refId)}</strong>)` : ''} with PGX Gateway.</p>
    <p>We noticed you haven&apos;t uploaded your minimum verification documents yet. To move your application into underwriting review, please sign in and upload:</p>
    <div class="box">
      <ul style="margin: 0; padding-left: 18px; font-size: 13px;">${itemsHtml}</ul>
    </div>
    <p>Once your documents are uploaded, our underwriting desk can finalize your account terms and activate your processing rails quickly.</p>
    <div class="btn-container">
      <a href="${dashboardUrl}" class="btn" target="_blank">Upload Documents Now</a>
    </div>
    <p style="font-size: 12px; color: #94a3b8;">Need help? Reply to this email or contact us at support@pgxgateway.com or WhatsApp +1 (437) 577-8785.</p>
  `
  const html = buildPgxEmailWrapper(subject, bodyHtml, 'Underwriting & Onboarding Desk • support@pgxgateway.com')
  const text = `Hello ${params.name || 'Merchant'},\n\nWelcome to PGX Gateway! We noticed you haven't uploaded your verification documents yet.\n\nPlease upload:\n${params.missingItems.map((i) => `- ${i}`).join('\n')}\n\nSign in here to complete your onboarding: ${dashboardUrl}\n\nBest regards,\nPGX Gateway Onboarding Team`

  const res = await sendEmail({
    to: params.email,
    subject,
    html,
    text,
    from: 'PGX Gateway Onboarding <support@pgxgateway.com>',
  })
  return res.success
}

/**
 * 24-hour management follow-up email for merchants who have not progressed toward going live.
 */
export async function sendManagementFollowUpEmail(params: {
  email: string
  name: string
  refId?: string
  legalName?: string
  hasDocs: boolean
}): Promise<boolean> {
  const safeName = escapeEmailHtml(params.name || 'Partner')
  const dashboardUrl = 'https://pgxgateway.com/login'
  const progressLine = params.hasDocs
    ? 'We noticed there has been no update on activating your account and going live since you registered 24 hours ago.'
    : 'We noticed your profile is still waiting on verification details with no update toward going live since your registration 24 hours ago.'

  const subject = 'Checking In From PGX Management — Ready to Help You Go Live'
  const bodyHtml = `
    <h1>No Update on Your Profile Going Live — How Can We Assist?</h1>
    <p>Hello ${safeName},</p>
    <p>This is a quick follow-up directly from the <strong>PGX Gateway Management Team</strong> regarding your application${params.legalName ? ` for <strong>${escapeEmailHtml(params.legalName)}</strong>` : ''}.</p>
    <p>${progressLine}</p>
    <div class="box">
      <p style="margin: 0; font-size: 13px; color: #e2e8f0;">
        <strong>What is stopping you from proceeding?</strong> Whether you have questions about required documents, custom pricing rates, integration, or setup timing, our management team can step in and assist you directly.
      </p>
    </div>
    <p>You can jump straight back into your portal below, or simply reply directly to this email / message us on WhatsApp or Telegram so we can fast-track your setup.</p>
    <div class="btn-container">
      <a href="${dashboardUrl}" class="btn" target="_blank">Continue Onboarding to Go Live</a>
    </div>
    <p style="font-size: 12px; color: #94a3b8;">
      Direct Management Desk: <strong style="color: #e2e8f0;">support@pgxgateway.com</strong> &bull;
      WhatsApp: <strong style="color: #e2e8f0;">+1 (437) 577-8785</strong> &bull;
      Telegram: <strong style="color: #e2e8f0;">@pgxsupport</strong>
    </p>
  `
  const html = buildPgxEmailWrapper(subject, bodyHtml, 'Executive & Management Desk • PGX Gateway')
  const text = `Hello ${params.name || 'Partner'},\n\nThis is a follow-up from the PGX Gateway Management Team.\n\n${progressLine}\n\nWhat is stopping you from proceeding? If there is anything blocking your onboarding, pricing terms, or integration, management is ready to assist directly.\n\nResume your application here: ${dashboardUrl}\nOr reach us on WhatsApp: +1 (437) 577-8785 / Telegram: @pgxsupport / Email: support@pgxgateway.com\n\nBest regards,\nPGX Gateway Management`

  const res = await sendEmail({
    to: params.email,
    subject,
    html,
    text,
    from: 'PGX Gateway Management <support@pgxgateway.com>',
  })
  return res.success
}

/**
 * Dispatches an admin notification email to SystemConfig alertEmail (default Register@pgxgateway.com)
 * and config.superAdmin.email (deduplicated). Never throws.
 */
export async function sendAdminAlertEmail(params: {
  subject: string
  heading: string
  intro: string
  rows: Array<{ label: string; value: string }>
  footerNote?: string
}): Promise<{ sent: number; total: number }> {
  try {
    const sysCfg = await SystemConfig.findOne()
      .select('stripeRotator.alertEmail')
      .lean()
      .catch(() => null)
    const alertInbox = String(sysCfg?.stripeRotator?.alertEmail || '').trim() || 'Register@pgxgateway.com'
    const superAdminInbox = String(config.superAdmin?.email || '').trim()

    const seen = new Set<string>()
    const recipients: string[] = []
    for (const candidate of [alertInbox, superAdminInbox]) {
      if (!candidate) continue
      const key = candidate.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      recipients.push(candidate)
    }

    const rowsHtml = params.rows
      .map(
        (r) =>
          `<tr><td style="padding:8px 12px;color:#94a3b8;font-size:12px;font-weight:600;border-bottom:1px solid rgba(255,255,255,0.06);white-space:nowrap;">${escapeEmailHtml(r.label)}</td><td style="padding:8px 12px;color:#f8fafc;font-size:13px;border-bottom:1px solid rgba(255,255,255,0.06);word-break:break-word;">${escapeEmailHtml(r.value || '—')}</td></tr>`
      )
      .join('')

    const bodyHtml = `
      <h1>${escapeEmailHtml(params.heading)}</h1>
      <p>${escapeEmailHtml(params.intro)}</p>
      <table style="width:100%;border-collapse:collapse;background:#040819;border:1px solid rgba(255,255,255,0.08);border-radius:10px;overflow:hidden;margin:16px 0;">
        ${rowsHtml}
      </table>
      ${params.footerNote ? `<p style="font-size:12px;color:#94a3b8;margin-top:16px;">${escapeEmailHtml(params.footerNote)}</p>` : ''}
    `

    const html = buildPgxEmailWrapper(params.subject, bodyHtml, 'PGX Gateway Admin Notifications')
    const text = [
      params.heading,
      params.intro,
      '',
      ...params.rows.map((r) => `${r.label}: ${r.value || '-'}`),
      params.footerNote ? `\n${params.footerNote}` : '',
    ]
      .filter(Boolean)
      .join('\n')

    const results = await Promise.all(
      recipients.map(async (to) => {
        const res = await sendEmail({ to, subject: params.subject, html, text })
        if (!res.success) {
          console.warn(`[Admin Alert Email] Failed to send "${params.subject}" to ${to}: ${res.error}`)
        }
        return res
      })
    )

    const sent = results.filter((r) => r.success).length
    console.log(`[Admin Alert Email] Dispatched ${sent}/${recipients.length} email(s) for "${params.subject}"`)
    return { sent, total: recipients.length }
  } catch (err: any) {
    console.warn(`[Admin Alert Email] Error dispatching "${params.subject}": ${err?.message || err}`)
    return { sent: 0, total: 0 }
  }
}
