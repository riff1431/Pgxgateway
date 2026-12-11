import { Router } from 'express'
import {
  authenticateResellerKey,
  onboardArxoMerchant,
  getArxoOverview,
  getArxoApplicationByExternalId,
  attachArxoMerchantDocuments,
} from '../controllers/reseller.controller.js'

const router = Router()

// All reseller routes require valid x-reseller-key
router.use(authenticateResellerKey)

// ARXO Pay specific endpoints
router.post('/arxo/onboard', onboardArxoMerchant)
router.post('/arxo/documents', attachArxoMerchantDocuments)
router.get('/arxo/application/:applicationId', getArxoApplicationByExternalId)
router.get('/arxo/overview', getArxoOverview)

export default router
