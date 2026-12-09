import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  parsePayEasyUtcDate,
  validatePayEasyEligibility,
  verifyPayEasyWebhookSignature,
} from '../services/payeasy.service.js'

function run() {
  // 1. Amount limits validation ($20.00 - $2,000.00 USD)
  const underMin = validatePayEasyEligibility({ amount: 19.99, currency: 'USD', country: 'US', email: 'a@b.com' })
  assert.equal(underMin.ok, false)

  const exactMin = validatePayEasyEligibility({ amount: 20.0, currency: 'USD', country: 'US', email: 'a@b.com' })
  assert.equal(exactMin.ok, true)

  const exactMax = validatePayEasyEligibility({ amount: 2000.0, currency: 'USD', country: 'US', email: 'a@b.com' })
  assert.equal(exactMax.ok, true)

  const overMax = validatePayEasyEligibility({ amount: 2000.01, currency: 'USD', country: 'US', email: 'a@b.com' })
  assert.equal(overMax.ok, false)

  // 2. Currency & country limits
  const badCurr = validatePayEasyEligibility({ amount: 25, currency: 'EUR', country: 'US', email: 'a@b.com' })
  assert.equal(badCurr.ok, false)

  const badCountry = validatePayEasyEligibility({ amount: 25, currency: 'USD', country: 'CA', email: 'a@b.com' })
  assert.equal(badCountry.ok, false)

  const omittedCountry = validatePayEasyEligibility({ amount: 25, currency: 'USD', email: 'Buyer@Example.com' })
  assert.equal(omittedCountry.ok, true)
  if (omittedCountry.ok) {
    assert.equal(omittedCountry.country, 'US')
    assert.equal(omittedCountry.email, 'buyer@example.com')
  }

  // 3. Email requirement toggle
  const noEmailStrict = validatePayEasyEligibility({ amount: 25, currency: 'USD', requireEmail: true })
  assert.equal(noEmailStrict.ok, false)
  const noEmailDeferred = validatePayEasyEligibility({ amount: 25, currency: 'USD', requireEmail: false })
  assert.equal(noEmailDeferred.ok, true)

  // 4. UTC date parser
  assert.equal(parsePayEasyUtcDate('2026-11-26 18:35:39'), '2026-11-26T18:35:39Z')

  // 5. Webhook signature verification (hex HMAC-SHA256 over raw body)
  const secret = 'whsec_test_secret_123'
  const rawBody = Buffer.from(
    JSON.stringify({
      orderId: 'ORDER-10045',
      status: 'CAPTURED',
      amount: 49.9,
      currency: 'USD',
      id: 184533,
      message: 'Payment confirmed.',
    }),
    'utf8'
  )
  const validSig = crypto.createHmac('sha256', secret).update(rawBody).digest('hex')

  assert.equal(verifyPayEasyWebhookSignature(rawBody, validSig, secret).valid, true)
  assert.equal(verifyPayEasyWebhookSignature(rawBody, validSig.toUpperCase(), secret).valid, true)
  assert.equal(verifyPayEasyWebhookSignature(Buffer.from('tampered'), validSig, secret).valid, false)
  assert.equal(verifyPayEasyWebhookSignature(rawBody, 'short', secret).valid, false)
  assert.equal(verifyPayEasyWebhookSignature(rawBody, undefined, secret).valid, false)
  assert.equal(verifyPayEasyWebhookSignature(rawBody, validSig, '').valid, false)

  console.log('ALL PAYEASY BRIDGE #9 CHECKS PASSED')
}

run()
