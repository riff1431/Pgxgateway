import { Router } from 'express'
import {
  getPlatformSettings,
  updatePlatformSettings,
  getMerchantSetupStatus,
  createSetupCheckoutSession,
  submitCollabDetails,
  getSetupMessages,
  sendSetupMessage,
  getAdminIntegrations,
  updateAdminIntegrationStatus,
  testStripeConnection,
  testWalletBridgeConnection,
  testStripeRotatorPool,
  testStripeBridgeAlertEmail,
  testPayEasyConnection,
  submitCryptoPayment,
  verifyCryptoPayment,
} from '../controllers/setup.controller.js'
import { protect } from '../middleware/auth.middleware.js'
import { adminProtect, superAdminOnly } from '../middleware/admin.middleware.js'

const router = Router()

// Merchant Setup & Collab
router.get('/status', protect, getMerchantSetupStatus)
router.post('/checkout', protect, createSetupCheckoutSession)
router.post('/crypto-payment', protect, submitCryptoPayment)
router.post('/collab', protect, submitCollabDetails)

// Direct Messaging (accessible by authenticated Merchant or Admin)
router.get('/chat/:merchantId', getSetupMessages)
router.post('/chat/:merchantId', sendSetupMessage)

// Super Admin Management
router.get('/admin/settings', adminProtect, superAdminOnly, getPlatformSettings)
router.patch('/admin/settings', adminProtect, superAdminOnly, updatePlatformSettings)
router.post('/admin/test-stripe', adminProtect, superAdminOnly, testStripeConnection)
router.get('/admin/wallet-bridge/:provider/providers', adminProtect, superAdminOnly, testWalletBridgeConnection)
router.get('/admin/stripe-rotator/health', adminProtect, superAdminOnly, testStripeRotatorPool)
router.post('/admin/stripe-rotator/test-alert', adminProtect, superAdminOnly, testStripeBridgeAlertEmail)
router.post('/admin/payeasy/test', adminProtect, superAdminOnly, testPayEasyConnection)
router.get('/admin/desk', adminProtect, superAdminOnly, getAdminIntegrations)
router.patch('/admin/desk/:merchantId', adminProtect, superAdminOnly, updateAdminIntegrationStatus)
router.post('/admin/verify-crypto/:merchantId', adminProtect, superAdminOnly, verifyCryptoPayment)

export default router
