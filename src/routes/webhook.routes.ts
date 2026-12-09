import { Router, raw, json } from 'express'
import {
  handleStripeWebhook,
  handleGatewaySettlementWebhook,
  handleOnePayWebhook,
  handleWalletBridgeCallback,
  handleNowPaymentsWebhook,
  handlePayEasyWebhook,
  getBridgeStripeConfig,
} from '../controllers/webhook.controller.js'

const router = Router()

// Authenticated DB Stripe config pull for Bridge #1, #2, and #7
router.get('/bridge-stripe-config/:bridgeProfile', getBridgeStripeConfig)

// Internal settlement webhook forwarded from PGX Digital E-Commerce platform
router.post('/gateway-settle', json(), handleGatewaySettlementWebhook)

// Hosted Card-to-Crypto webhook from 1pay.cx (raw body verified via SystemConfig secrets)
router.post('/1pay', raw({ type: 'application/json' }), handleOnePayWebhook)

// Cash App webhook from PayEasy (raw body verified via X-Payeasy-Signature HMAC-SHA256)
router.post('/payeasy', raw({ type: 'application/json' }), handlePayEasyWebhook)

// Verified GET settlement callback from Gateway #4 (PayGate.to/WithoutKYC) & Gateway #5 (Card2Crypto)
router.get('/wallet-bridge/:provider', handleWalletBridgeCallback)

// Automated Crypto Payout IPN webhook from NOWPayments (HMAC-SHA512 verified via SystemConfig ipnSecret)
router.post('/nowpayments', json(), handleNowPaymentsWebhook)

// Use express.raw parser specifically for Stripe webhook payload signature verification
router.post('/stripe', raw({ type: 'application/json' }), handleStripeWebhook)
router.post('/super-admin/stripe', raw({ type: 'application/json' }), handleStripeWebhook)
router.post('/stripe/:resellerId', raw({ type: 'application/json' }), handleStripeWebhook)

export default router
