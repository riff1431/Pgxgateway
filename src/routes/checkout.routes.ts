import { Router } from 'express'
import {
  getMerchantPublicProfile,
  initiateCheckout,
  getCheckoutSessionStatus,
  getWalletBridgeSession,
  resolveWalletBridgeSessionRail,
  getUltimateCheckoutSession,
  resolveUltimateCheckoutRail,
  getCashAppCheckoutSession,
  initiateCashAppWithEmail,
  pollCashAppSessionStatus,
  retryCashAppAttempt,
} from '../controllers/checkout.controller.js'

const router = Router()

// Public checkout endpoints (accessible by shoppers / merchant stores)
router.get('/public-merchant/:refId', getMerchantPublicProfile)
router.post('/session', initiateCheckout)
router.get('/session/:sessionId', getCheckoutSessionStatus)
router.get('/wallet-session/:sessionId', getWalletBridgeSession)
router.get('/wallet-session/:sessionId/resolve', resolveWalletBridgeSessionRail)
router.get('/ultimate/:sessionId', getUltimateCheckoutSession)
router.get('/ultimate/:sessionId/resolve', resolveUltimateCheckoutRail)
router.get('/cashapp/:sessionId', getCashAppCheckoutSession)
router.post('/cashapp/:sessionId/initiate', initiateCashAppWithEmail)
router.get('/cashapp/:sessionId/status', pollCashAppSessionStatus)
router.post('/cashapp/:sessionId/retry', retryCashAppAttempt)

export default router
