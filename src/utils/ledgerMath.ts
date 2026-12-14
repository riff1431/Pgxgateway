export interface TransactionFeeInput {
  grossCents: number
  resellerId?: string | null
  platformFeeRate: number
  resellerFeeRate: number
  fixedFeeCents?: number
}

export interface TransactionFeeBreakdown {
  isDirectMerchant: boolean
  platformFeeRate: number
  platformFeeCents: number
  platformFeeAmount: number
  transactionFeeCents: number
  transactionFeeAmount: number
  resellerFeeRate: number
  resellerFeeCents: number
  resellerFeeAmount: number
  resellerProfitCents: number
  resellerProfitAmount: number
  merchantNetCents: number
  merchantNetAmount: number
}

export function isDirectPgxReseller(resellerId?: unknown): boolean {
  const val = String(resellerId ?? '').trim()
  if (!val) return true
  const lower = val.toLowerCase()
  return lower === 'admin_root' || lower === 'pgx'
}

function nthWeekdayOfMonthUtc(year: number, monthZeroIdx: number, weekday: number, nth: number): string {
  const firstDay = new Date(Date.UTC(year, monthZeroIdx, 1))
  const offset = (weekday - firstDay.getUTCDay() + 7) % 7
  const day = 1 + offset + (nth - 1) * 7
  return new Date(Date.UTC(year, monthZeroIdx, day)).toISOString().slice(0, 10)
}

function lastWeekdayOfMonthUtc(year: number, monthZeroIdx: number, weekday: number): string {
  const lastDay = new Date(Date.UTC(year, monthZeroIdx + 1, 0))
  const offset = (lastDay.getUTCDay() - weekday + 7) % 7
  const day = lastDay.getUTCDate() - offset
  return new Date(Date.UTC(year, monthZeroIdx, day)).toISOString().slice(0, 10)
}

function observedFixedHolidayUtc(year: number, monthZeroIdx: number, day: number): string {
  const d = new Date(Date.UTC(year, monthZeroIdx, day))
  const dow = d.getUTCDay()
  if (dow === 6) d.setUTCDate(d.getUTCDate() - 1) // Saturday -> Friday
  else if (dow === 0) d.setUTCDate(d.getUTCDate() + 1) // Sunday -> Monday
  return d.toISOString().slice(0, 10)
}

const holidayCache = new Map<number, Set<string>>()

export function getUsFederalHolidaysForYear(year: number): Set<string> {
  const cached = holidayCache.get(year)
  if (cached) return cached

  const set = new Set<string>([
    observedFixedHolidayUtc(year, 0, 1), // New Year's Day
    nthWeekdayOfMonthUtc(year, 0, 1, 3), // MLK Day (3rd Mon Jan)
    nthWeekdayOfMonthUtc(year, 1, 1, 3), // Presidents' Day (3rd Mon Feb)
    lastWeekdayOfMonthUtc(year, 4, 1), // Memorial Day (Last Mon May)
    observedFixedHolidayUtc(year, 5, 19), // Juneteenth
    observedFixedHolidayUtc(year, 6, 4), // Independence Day
    nthWeekdayOfMonthUtc(year, 8, 1, 1), // Labor Day (1st Mon Sep)
    nthWeekdayOfMonthUtc(year, 9, 1, 2), // Columbus Day (2nd Mon Oct)
    observedFixedHolidayUtc(year, 10, 11), // Veterans Day
    nthWeekdayOfMonthUtc(year, 10, 4, 4), // Thanksgiving (4th Thu Nov)
    observedFixedHolidayUtc(year, 11, 25), // Christmas Day
  ])

  holidayCache.set(year, set)
  return set
}

export function isBusinessDayUtc(date: Date): boolean {
  const dow = date.getUTCDay()
  if (dow === 0 || dow === 6) return false // Weekend (Sun/Sat)
  const key = date.toISOString().slice(0, 10)
  return !getUsFederalHolidaysForYear(date.getUTCFullYear()).has(key)
}

/**
 * Adds `businessDays` (Mon-Fri excluding US federal/bank holidays) to `startDate`.
 */
export function addBusinessDays(startDate: Date, businessDays: number): Date {
  const result = new Date(startDate.getTime())
  const target = Math.max(0, Math.round(businessDays || 0))
  if (target === 0) return result

  let added = 0
  while (added < target) {
    result.setUTCDate(result.getUTCDate() + 1)
    if (isBusinessDayUtc(result)) {
      added += 1
    }
  }
  return result
}

function roundDollars(cents: number): number {
  return Math.round(cents) / 100
}

/**
 * Splits a transaction's gross cents into Platform Fee (% based on merchant/platform agreement),
 * Transaction Fee (flat cents per transaction), Reseller Profit (spread for partner resellers only),
 * and Merchant Net.
 */
export function resolveTransactionFeeBreakdown(input: TransactionFeeInput): TransactionFeeBreakdown {
  const safeGross = Math.max(0, Math.round(input.grossCents || 0))
  const safeFixed = Math.max(0, Math.round(input.fixedFeeCents || 0))
  const isDirectMerchant = isDirectPgxReseller(input.resellerId)

  if (isDirectMerchant) {
    const effectivePlatformRate = Number.isFinite(input.resellerFeeRate)
      ? input.resellerFeeRate
      : input.platformFeeRate
    const platformFeeCents = Math.min(safeGross, Math.round(safeGross * (effectivePlatformRate / 100)))
    const transactionFeeCents = Math.min(Math.max(0, safeGross - platformFeeCents), safeFixed)
    const resellerFeeCents = platformFeeCents + transactionFeeCents
    const resellerProfitCents = 0
    const merchantNetCents = Math.max(0, safeGross - resellerFeeCents)

    return {
      isDirectMerchant: true,
      platformFeeRate: effectivePlatformRate,
      platformFeeCents,
      platformFeeAmount: roundDollars(platformFeeCents),
      transactionFeeCents,
      transactionFeeAmount: roundDollars(transactionFeeCents),
      resellerFeeRate: effectivePlatformRate,
      resellerFeeCents,
      resellerFeeAmount: roundDollars(resellerFeeCents),
      resellerProfitCents,
      resellerProfitAmount: 0,
      merchantNetCents,
      merchantNetAmount: roundDollars(merchantNetCents),
    }
  }

  const effectivePlatformRate = Number.isFinite(input.platformFeeRate) ? input.platformFeeRate : 9.0
  const effectiveResellerRate = Number.isFinite(input.resellerFeeRate)
    ? Math.max(effectivePlatformRate, input.resellerFeeRate)
    : effectivePlatformRate

  const platformFeeCents = Math.min(safeGross, Math.round(safeGross * (effectivePlatformRate / 100)))
  const transactionFeeCents = Math.min(Math.max(0, safeGross - platformFeeCents), safeFixed)
  const resellerFeeCents = Math.min(
    safeGross,
    Math.round(safeGross * (effectiveResellerRate / 100)) + safeFixed
  )
  const resellerProfitCents = Math.max(0, resellerFeeCents - platformFeeCents - transactionFeeCents)
  const merchantNetCents = Math.max(0, safeGross - resellerFeeCents)

  return {
    isDirectMerchant: false,
    platformFeeRate: effectivePlatformRate,
    platformFeeCents,
    platformFeeAmount: roundDollars(platformFeeCents),
    transactionFeeCents,
    transactionFeeAmount: roundDollars(transactionFeeCents),
    resellerFeeRate: effectiveResellerRate,
    resellerFeeCents,
    resellerFeeAmount: roundDollars(resellerFeeCents),
    resellerProfitCents,
    resellerProfitAmount: roundDollars(resellerProfitCents),
    merchantNetCents,
    merchantNetAmount: roundDollars(merchantNetCents),
  }
}

export interface NormalizedLedgerFees {
  resolvedPlatformFeeRate: number
  resolvedPlatformFeeAmount: number
  resolvedTransactionFeeAmount: number
  resolvedMerchantNetAmount: number
  resolvedResellerProfitAmount: number
}

/**
 * Normalizes both historical and new transaction documents for display in the Master Transaction Ledger.
 */
export function normalizeLedgerTransactionFees(txn: {
  status?: string
  resellerId?: unknown
  grossAmount?: number
  grossCents?: number
  platformFeeRate?: number
  platformFeeAmount?: number
  platformFeeCents?: number
  resellerFeeRate?: number
  resellerFeeAmount?: number
  resellerFeeCents?: number
  fixedFeeCents?: number
  transactionFeeAmount?: number
  resellerProfitAmount?: number
  merchantNetAmount?: number
  merchantNetCents?: number
  metadata?: Record<string, unknown>
}): NormalizedLedgerFees {
  if (txn.status !== 'succeeded') {
    return {
      resolvedPlatformFeeRate: Number(txn.resellerFeeRate || txn.platformFeeRate || 0),
      resolvedPlatformFeeAmount: 0,
      resolvedTransactionFeeAmount: 0,
      resolvedMerchantNetAmount: 0,
      resolvedResellerProfitAmount: 0,
    }
  }

  const grossCents =
    typeof txn.grossCents === 'number' && txn.grossCents > 0
      ? Math.round(txn.grossCents)
      : Math.round((txn.grossAmount || 0) * 100)
  const rawFixed =
    typeof txn.fixedFeeCents === 'number'
      ? txn.fixedFeeCents
      : Number(txn.metadata?.fixedFeeCents || 0)

  const breakdown = resolveTransactionFeeBreakdown({
    grossCents,
    resellerId: txn.resellerId ? String(txn.resellerId) : undefined,
    platformFeeRate: Number(txn.platformFeeRate ?? 9.0),
    resellerFeeRate: Number(txn.resellerFeeRate ?? txn.platformFeeRate ?? 9.0),
    fixedFeeCents: Number.isFinite(rawFixed) ? rawFixed : 0,
  })

  return {
    resolvedPlatformFeeRate: breakdown.platformFeeRate,
    resolvedPlatformFeeAmount: breakdown.platformFeeAmount,
    resolvedTransactionFeeAmount:
      typeof txn.transactionFeeAmount === 'number' && txn.transactionFeeAmount > 0
        ? txn.transactionFeeAmount
        : breakdown.transactionFeeAmount,
    resolvedMerchantNetAmount:
      typeof txn.merchantNetAmount === 'number' && txn.merchantNetAmount >= 0
        ? txn.merchantNetAmount
        : breakdown.merchantNetAmount,
    resolvedResellerProfitAmount: breakdown.resellerProfitAmount,
  }
}

export interface PaymentDueTxnInput {
  _id?: unknown
  transactionId: string
  merchantId?: unknown
  merchantRefId?: string
  resellerId?: unknown
  orderId?: string
  customerEmail?: string
  grossAmount?: number
  platformFeeAmount?: number
  resellerFeeAmount?: number
  merchantNetAmount?: number
  rollingReserveRate?: number
  rollingReserveAmount?: number
  settlementHoldDays?: number
  settlementEligibleAt?: Date | string
  settlementStatus?: 'on_hold' | 'available' | 'paid_out'
  rollingReserveReleaseAt?: Date | string
  rollingReserveStatus?: 'locked' | 'released'
  status?: string
  bridgeProfile?: string
  metadata?: Record<string, unknown>
  createdAt?: Date | string
}

export interface PaymentDueMerchantInput {
  _id?: unknown
  refId?: string
  fullName?: string
  legalName?: string
  email?: string
  payoutSettings?: {
    preferredMethod?: 'crypto_usdc' | 'bank_swift'
    cryptoUsdc?: { address?: string; network?: string }
    bankSwift?: { bankName?: string; ibanOrAccountNumber?: string; swiftBic?: string }
  }
  payoutHistory?: Array<{ amount?: number; status?: string }>
}

export interface PaymentDueTrancheItem {
  transactionId: string
  orderId?: string
  customerEmail?: string
  kind: 'hold_release' | 'reserve_release'
  dueDate: string
  grossAmount: number
  feeAmount: number
  reserveAmount: number
  originalDueAmount: number
  remainingDueAmount: number
  holdDays?: number
  reserveRate?: number
  bridgeCode?: string
  bridgeLabel?: string
}

export interface PaymentDueMerchantGroup {
  merchantId: string
  merchantRefId: string
  merchantName: string
  merchantEmail?: string
  preferredMethod: 'crypto_usdc' | 'bank_swift'
  payoutDestination?: string
  totalDue: number
  holdDue: number
  reserveDue: number
  itemCount: number
  items: PaymentDueTrancheItem[]
}

export interface PaymentDueDayBucket {
  date: string
  label: string
  isToday: boolean
  totalDue: number
  merchantCount: number
  itemCount: number
  merchants: PaymentDueMerchantGroup[]
}

export interface PaymentDueScheduleResult {
  todayDate: string
  summary: {
    todayTotal: number
    todayMerchantCount: number
    todayItemCount: number
    overdueTotal: number
    overdueMerchantCount: number
    weekTotal: number
  }
  overdue: PaymentDueMerchantGroup[]
  days: PaymentDueDayBucket[]
}

function toUtcDateKey(value: Date | string | undefined, fallbackDate: Date): string {
  const d = value ? new Date(value) : fallbackDate
  if (isNaN(d.getTime())) return fallbackDate.toISOString().slice(0, 10)
  return d.toISOString().slice(0, 10)
}

function addDaysUtcKey(dateKey: string, days: number): string {
  const d = new Date(`${dateKey}T00:00:00.000Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

function roundMoney(n: number): number {
  return Math.round(n * 100) / 100
}

function resolveTxnBridgeDisplay(
  txn: Pick<PaymentDueTxnInput, 'transactionId' | 'bridgeProfile' | 'metadata'>
): { bridgeCode: string; bridgeLabel: string } {
  const meta = (txn.metadata || {}) as Record<string, unknown>
  const rawBp = String(txn.bridgeProfile || '').trim().toLowerCase()
  const settled = String(meta.settledProcessor || '').trim().toLowerCase()
  const routed = String(meta.routedBridge || '').trim().toLowerCase()
  const routedLabel = String(meta.settledProcessorLabel || meta.routedBridgeLabel || '').trim()

  if (!rawBp) {
    if (String(txn.transactionId || '').startsWith('TXN_PGX_')) {
      return { bridgeCode: 'legacy_stripe', bridgeLabel: 'Original Stripe (Direct)' }
    }
    return { bridgeCode: 'legacy_ecom_1', bridgeLabel: 'Early E-Com / Bridge #1' }
  }

  if (rawBp === 'rotator' || rawBp === 'rotator_auto') {
    const sub = settled || routed
    const subLabel =
      sub === 'leads'
        ? 'PGX Leads #2'
        : sub === 'zenvora'
          ? 'Zenvora #7'
          : sub === 'marketplace'
            ? 'Market #1'
            : routedLabel || (sub ? sub : 'Pool')
    if (rawBp === 'rotator_auto') {
      return {
        bridgeCode: sub ? `rotator_auto_${sub}` : 'rotator_auto',
        bridgeLabel: `Rotator #10 Auto 3DS → ${subLabel}`,
      }
    }
    return { bridgeCode: sub ? `rotator_${sub}` : 'rotator', bridgeLabel: `Rotator #8 → ${subLabel}` }
  }

  if (rawBp === 'ultimate') {
    const subLabel =
      settled === '1pay'
        ? '1pay #3'
        : settled === 'paygate'
          ? 'PayGate #4'
          : settled === 'card2crypto'
            ? 'C2C #5'
            : 'All-in-One'
    return { bridgeCode: settled ? `ultimate_${settled}` : 'ultimate', bridgeLabel: `Ultimate #6 → ${subLabel}` }
  }

  const labelMap: Record<string, string> = {
    marketplace: 'PGX MarketPlace (Bridge #1)',
    leads: 'PGX Leads (Bridge #2)',
    leads_auto: 'PGX Leads Auto 3DS (Bridge #11)',
    '1pay': '1pay.cx (Bridge #3)',
    paygate: 'PayGate.to (Bridge #4)',
    card2crypto: 'Card2Crypto (Bridge #5)',
    zenvora: 'Zenvora Digital (Bridge #7)',
    payeasy: 'PayEasy Cash App (Bridge #9)',
  }

  return {
    bridgeCode: rawBp,
    bridgeLabel: labelMap[rawBp] || rawBp.toUpperCase(),
  }
}

function formatDayLabel(dateKey: string, todayKey: string): string {
  if (dateKey === todayKey) return 'Today'
  const tomorrowKey = addDaysUtcKey(todayKey, 1)
  if (dateKey === tomorrowKey) return 'Tomorrow'
  const d = new Date(`${dateKey}T00:00:00.000Z`)
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })
}

/**
 * Builds Today's Payment Due, Overdue unpaid items, and a 7-day Weekly Forecast
 * from succeeded transactions and each merchant's payoutHistory.
 */
export function buildPaymentDueSchedule(params: {
  transactions: PaymentDueTxnInput[]
  merchants: PaymentDueMerchantInput[]
  anchorDate?: Date
  daysAhead?: number
}): PaymentDueScheduleResult {
  const anchor = params.anchorDate || new Date()
  const todayKey = anchor.toISOString().slice(0, 10)
  const daysAhead = Math.max(1, Math.min(30, params.daysAhead ?? 7))
  const endWeekKey = addDaysUtcKey(todayKey, daysAhead - 1)

  const merchantById = new Map<string, PaymentDueMerchantInput>()
  const merchantByRef = new Map<string, PaymentDueMerchantInput>()
  for (const m of params.merchants) {
    if (m._id) merchantById.set(String(m._id), m)
    if (m.refId) merchantByRef.set(m.refId.toUpperCase().trim(), m)
  }

  interface RawTranche extends PaymentDueTrancheItem {
    merchantKey: string
    merchantRefId: string
  }

  const tranchesByMerchant = new Map<string, RawTranche[]>()

  for (const txn of params.transactions) {
    if (txn.status !== 'succeeded' || txn.settlementStatus === 'paid_out') continue

    const merchantDoc =
      (txn.merchantId ? merchantById.get(String(txn.merchantId)) : undefined) ||
      (txn.merchantRefId ? merchantByRef.get(txn.merchantRefId.toUpperCase().trim()) : undefined)

    const merchantKey = merchantDoc?._id
      ? String(merchantDoc._id)
      : String(txn.merchantId || txn.merchantRefId || 'unknown')
    const merchantRefId = merchantDoc?.refId || txn.merchantRefId || 'PGX'

    const gross = Number(txn.grossAmount || 0)
    const fee = Number(txn.resellerFeeAmount || txn.platformFeeAmount || 0)
    const reserve = Number(txn.rollingReserveAmount || 0)
    const netSettlement = roundMoney(Math.max(0, gross - fee - reserve))

    const list = tranchesByMerchant.get(merchantKey) || []
    const createdFallback = txn.createdAt ? new Date(txn.createdAt) : anchor
    const { bridgeCode, bridgeLabel } = resolveTxnBridgeDisplay(txn)

    if (netSettlement > 0) {
      // Always derive hold maturity from createdAt + business days when holdDays > 0
      // so legacy calendar-day settlementEligibleAt values never cause premature overdue jumps.
      const effectiveHoldAt =
        txn.createdAt && (txn.settlementHoldDays ?? 0) > 0
          ? addBusinessDays(createdFallback, txn.settlementHoldDays ?? 14)
          : txn.settlementEligibleAt
      const holdDateKey = toUtcDateKey(effectiveHoldAt, createdFallback)
      list.push({
        merchantKey,
        merchantRefId,
        transactionId: txn.transactionId,
        orderId: txn.orderId,
        customerEmail: txn.customerEmail,
        kind: 'hold_release',
        dueDate: holdDateKey,
        grossAmount: roundMoney(gross),
        feeAmount: roundMoney(fee),
        reserveAmount: roundMoney(reserve),
        originalDueAmount: netSettlement,
        remainingDueAmount: netSettlement,
        holdDays: txn.settlementHoldDays ?? 14,
        bridgeCode,
        bridgeLabel,
      })
    }

    if (reserve > 0) {
      const reserveDateKey = toUtcDateKey(txn.rollingReserveReleaseAt, createdFallback)
      list.push({
        merchantKey,
        merchantRefId,
        transactionId: txn.transactionId,
        orderId: txn.orderId,
        customerEmail: txn.customerEmail,
        kind: 'reserve_release',
        dueDate: reserveDateKey,
        grossAmount: roundMoney(gross),
        feeAmount: roundMoney(fee),
        reserveAmount: roundMoney(reserve),
        originalDueAmount: roundMoney(reserve),
        remainingDueAmount: roundMoney(reserve),
        reserveRate: txn.rollingReserveRate ?? 10,
        bridgeCode,
        bridgeLabel,
      })
    }

    tranchesByMerchant.set(merchantKey, list)
  }

  // Apply FIFO deduction of already-disbursed payoutHistory against matured (<= today) tranches
  const activeTranches: RawTranche[] = []
  for (const [merchantKey, list] of tranchesByMerchant.entries()) {
    const merchantDoc = merchantById.get(merchantKey)
    let remainingPaid = (merchantDoc?.payoutHistory || []).reduce((sum, p) => {
      if (p.status === 'completed' || p.status === 'processing' || p.status === 'pending') {
        return sum + Number(p.amount || 0)
      }
      return sum
    }, 0)

    const sorted = [...list].sort((a, b) => a.dueDate.localeCompare(b.dueDate))
    for (const item of sorted) {
      if (item.dueDate <= todayKey && remainingPaid > 0) {
        const deduct = Math.min(item.remainingDueAmount, remainingPaid)
        item.remainingDueAmount = roundMoney(item.remainingDueAmount - deduct)
        remainingPaid = roundMoney(remainingPaid - deduct)
      }
      if (item.remainingDueAmount > 0.009) {
        activeTranches.push(item)
      }
    }
  }

  const groupByMerchant = (items: RawTranche[]): PaymentDueMerchantGroup[] => {
    const map = new Map<string, PaymentDueMerchantGroup>()
    for (const item of items) {
      const m = merchantById.get(item.merchantKey)
      const existing = map.get(item.merchantKey) || {
        merchantId: item.merchantKey,
        merchantRefId: item.merchantRefId,
        merchantName: (m?.legalName || m?.fullName || '').trim() || 'Direct Merchant',
        merchantEmail: m?.email,
        preferredMethod: m?.payoutSettings?.preferredMethod === 'bank_swift' ? 'bank_swift' : 'crypto_usdc',
        payoutDestination:
          m?.payoutSettings?.preferredMethod === 'bank_swift'
            ? m?.payoutSettings?.bankSwift?.ibanOrAccountNumber
            : m?.payoutSettings?.cryptoUsdc?.address,
        totalDue: 0,
        holdDue: 0,
        reserveDue: 0,
        itemCount: 0,
        items: [],
      }

      existing.totalDue = roundMoney(existing.totalDue + item.remainingDueAmount)
      if (item.kind === 'hold_release') {
        existing.holdDue = roundMoney(existing.holdDue + item.remainingDueAmount)
      } else {
        existing.reserveDue = roundMoney(existing.reserveDue + item.remainingDueAmount)
      }
      existing.itemCount += 1
      existing.items.push({
        transactionId: item.transactionId,
        orderId: item.orderId,
        customerEmail: item.customerEmail,
        kind: item.kind,
        dueDate: item.dueDate,
        grossAmount: item.grossAmount,
        feeAmount: item.feeAmount,
        reserveAmount: item.reserveAmount,
        originalDueAmount: item.originalDueAmount,
        remainingDueAmount: item.remainingDueAmount,
        holdDays: item.holdDays,
        reserveRate: item.reserveRate,
        bridgeCode: item.bridgeCode,
        bridgeLabel: item.bridgeLabel,
      })
      map.set(item.merchantKey, existing)
    }

    return Array.from(map.values()).sort((a, b) => b.totalDue - a.totalDue)
  }

  const overdueItems = activeTranches.filter((t) => t.dueDate < todayKey)
  const overdueGroups = groupByMerchant(overdueItems)

  const days: PaymentDueDayBucket[] = []
  let weekTotal = 0

  for (let i = 0; i < daysAhead; i++) {
    const dateKey = addDaysUtcKey(todayKey, i)
    const dayItems = activeTranches.filter((t) => t.dueDate === dateKey && dateKey <= endWeekKey)
    const merchants = groupByMerchant(dayItems)
    const totalDue = roundMoney(merchants.reduce((s, m) => s + m.totalDue, 0))
    const itemCount = merchants.reduce((s, m) => s + m.itemCount, 0)
    weekTotal = roundMoney(weekTotal + totalDue)

    days.push({
      date: dateKey,
      label: formatDayLabel(dateKey, todayKey),
      isToday: i === 0,
      totalDue,
      merchantCount: merchants.length,
      itemCount,
      merchants,
    })
  }

  const todayBucket = days[0]
  const overdueTotal = roundMoney(overdueGroups.reduce((s, m) => s + m.totalDue, 0))

  return {
    todayDate: todayKey,
    summary: {
      todayTotal: todayBucket?.totalDue ?? 0,
      todayMerchantCount: todayBucket?.merchantCount ?? 0,
      todayItemCount: todayBucket?.itemCount ?? 0,
      overdueTotal,
      overdueMerchantCount: overdueGroups.length,
      weekTotal,
    },
    overdue: overdueGroups,
    days,
  }
}
