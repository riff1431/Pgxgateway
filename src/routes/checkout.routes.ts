import { Router } from 'express'
import {
  getMerchantPublicProfile,
  initiateCheckout,
  getCheckoutSessionStatus,
  getWalletBridgeSession,
  resolveWalletBridgeSessionRail,
} from '../controllers/checkout.controller.js'

const router = Router()

// Public checkout endpoints (accessible by shoppers / merchant stores)
router.get('/public-merchant/:refId', getMerchantPublicProfile)
router.post('/session', initiateCheckout)
router.get('/session/:sessionId', getCheckoutSessionStatus)
router.get('/wallet-session/:sessionId', getWalletBridgeSession)
router.get('/wallet-session/:sessionId/resolve', resolveWalletBridgeSessionRail)

export default router
