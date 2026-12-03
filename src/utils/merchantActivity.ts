import mongoose from 'mongoose'
import { Merchant } from '../models/Merchant.js'
import { Notification } from '../models/Notification.js'

/**
 * Recomputes a merchant's unread direct-message count for admins and optionally
 * bumps lastMerchantMessageAt / deskSortAt when a merchant sends a new message.
 */
export async function syncMerchantMessageActivity(
  merchantId: string | mongoose.Types.ObjectId,
  options?: { bumpMessageAt?: Date }
): Promise<{ adminUnreadCount: number; hasUnreadAdminMessage: boolean }> {
  const adminUnreadCount = await Notification.countDocuments({
    merchantId,
    senderRole: 'merchant',
    adminRead: { $ne: true },
  })
  const hasUnreadAdminMessage = adminUnreadCount > 0

  const updateOps: Record<string, unknown> = {
    $set: {
      adminUnreadCount,
      hasUnreadAdminMessage,
      ...(options?.bumpMessageAt ? { lastMerchantMessageAt: options.bumpMessageAt } : {}),
    },
  }

  if (options?.bumpMessageAt) {
    updateOps.$max = { deskSortAt: options.bumpMessageAt }
  }

  await Merchant.findByIdAndUpdate(merchantId, updateOps)

  return { adminUnreadCount, hasUnreadAdminMessage }
}
