// Reads and writes supplement_stock_events. The rules for what is left are in stock.ts.
import { and, desc, eq, gte, inArray, min, or, sql } from 'drizzle-orm'
import type { Db } from '@/db'
import { supplementIntakes, supplementStockEvents, type supplements, type userSupplements } from '@/db/schema'
import { localNow, zoneOf } from '@/lib/localTime'
import type { User } from '@/server/session'
import { stockWithBase, MAX_DAYS, perServing, USE_DAYS, type Stock, type StockBase } from './stock'

const DAY_MS = 86_400_000

export type StockOwner = Pick<User, 'id' | 'settings'>
export type StackRow = { item: typeof userSupplements.$inferSelect; supplement: typeof supplements.$inferSelect }
/** The stock as the API answers it: with the size of the last pack, to suggest it again. */
export type StockDto = Stock & { packAmount: number | null }
/** For writing the next event as well: what it has to carry on. */
export type LoadedStock = StockDto & { base: StockBase }

export const stockDto = (s: LoadedStock | undefined): StockDto | null => {
  if (!s) return null
  const { base: _b, ...dto } = s
  return dto
}

/** What is left of these stack items; an item whose stock is not tracked is not in the map. */
export async function loadStock(db: Db, user: StockOwner, rows: StackRow[], now = new Date()): Promise<Map<string, LoadedStock>> {
  const out = new Map<string, LoadedStock>()
  if (!rows.length) return out
  const ids = rows.map((r) => r.item.id)
  const newest = await db
    .selectDistinctOn([supplementStockEvents.userSupplementId])
    .from(supplementStockEvents)
    .where(inArray(supplementStockEvents.userSupplementId, ids))
    .orderBy(supplementStockEvents.userSupplementId, desc(supplementStockEvents.at), desc(supplementStockEvents.seq))
  const tracked = newest.filter((e) => e.kind !== 'stop')
  if (!tracked.length) return out
  const packs = await db
    .selectDistinctOn([supplementStockEvents.userSupplementId])
    .from(supplementStockEvents)
    .where(and(inArray(supplementStockEvents.userSupplementId, tracked.map((e) => e.userSupplementId)), eq(supplementStockEvents.kind, 'restock')))
    .orderBy(supplementStockEvents.userSupplementId, desc(supplementStockEvents.at), desc(supplementStockEvents.seq))

  const mine = rows.filter((r) => tracked.some((e) => e.userSupplementId === r.item.id))
  const timeZone = zoneOf(user.settings)
  const oldest = Math.max(Math.min(...tracked.map((e) => (e.baseAt ?? e.at).getTime())), now.getTime() - MAX_DAYS * DAY_MS)
  const since = new Date(Math.min(oldest, now.getTime() - USE_DAYS * DAY_MS))
  const snap = supplementIntakes.snapshot
  const intakes = await db
    .select({
      supplementId: supplementIntakes.supplementId,
      date: supplementIntakes.date,
      takenAt: supplementIntakes.takenAt,
      scheduledTime: supplementIntakes.scheduledTime,
      servings: supplementIntakes.servings,
      servingQuantity: sql<number>`(${snap} ->> 'servingQuantity')::float`,
      servingUnit: sql<string>`${snap} ->> 'servingUnit'`,
      servingWeightG: sql<number | null>`(${snap} ->> 'servingWeightG')::float`,
    })
    .from(supplementIntakes)
    .where(and(
      eq(supplementIntakes.userId, user.id),
      inArray(supplementIntakes.supplementId, mine.map((r) => r.supplement.id)),
      // by day as well: a dose logged ahead of a count still covers its planned time after it
      or(gte(supplementIntakes.takenAt, since), gte(supplementIntakes.date, localNow(since, timeZone, user.settings.dayStartHour).date)),
    ))

  const first = await db
    .select({ supplementId: supplementIntakes.supplementId, at: min(supplementIntakes.takenAt) })
    .from(supplementIntakes)
    .where(and(eq(supplementIntakes.userId, user.id), inArray(supplementIntakes.supplementId, mine.map((r) => r.supplement.id))))
    .groupBy(supplementIntakes.supplementId)

  for (const { item, supplement } of mine) {
    const event = tracked.find((e) => e.userSupplementId === item.id)!
    const r = stockWithBase({
      event,
      product: supplement,
      schedule: item.schedule,
      active: item.active,
      autoDeduct: item.stockAutoDeduct,
      leadDays: item.restockLeadDays,
      intakes: intakes.filter((i) => i.supplementId === supplement.id),
      firstTakenAt: first.find((f) => f.supplementId === supplement.id)?.at ?? null,
      now,
      timeZone,
      dayStartHour: user.settings.dayStartHour,
    })
    if (!r) continue
    const { stock, base } = r
    const pack = packs.find((p) => p.userSupplementId === item.id && p.unit === stock.unit)?.containerAmount
    const per = perServing(supplement)
    out.set(item.id, { ...stock, base, packAmount: pack ?? (supplement.servingsPerContainer ? supplement.servingsPerContainer * per.amount : null) })
  }
  return out
}

type NewEvent = Omit<typeof supplementStockEvents.$inferInsert, 'userSupplementId' | 'supplementId'>

export async function addStockEvent(db: Db, itemId: string, supplementId: string, e: NewEvent) {
  await db.insert(supplementStockEvents).values({ ...e, userSupplementId: itemId, supplementId })
}

/**
 * Fixes what is left right now as the new starting point, before something changes that the
 * calculation uses (the plan, automatic deduction, pausing, the serving size). Otherwise doses that
 * are already gone would be worked out again with the new values.
 */
export async function carryStock(db: Db, user: StockOwner, row: StackRow, now: Date) {
  const s = (await loadStock(db, user, [row], now)).get(row.item.id)
  if (!s || s.remaining === null) return
  await addStockEvent(db, row.item.id, row.supplement.id, { kind: 'carry', stockAmount: s.remaining, unit: s.unit, ...s.base, at: now })
}
