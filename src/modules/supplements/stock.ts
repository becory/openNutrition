// How much of a supplement is left, and when it runs out. Pure: nothing is stored but the last known
// count (supplement_stock_events), and what is left now is worked out from the packs, the intakes and
// the plan since then. So a deleted, changed or late intake is right without anything to keep in step.
import type { T } from '@/i18n'
import { intlLocale } from '@/i18n/locales'
import { localNow } from '@/lib/localTime'

/** 'count' is capsules, tablets and the like; 'serving' is the fallback for a scoop of unknown weight. */
export type StockUnit = 'g' | 'ml' | 'count' | 'serving'

const DAY_MS = 86_400_000
/** intakes and doses older than this are not looked at, however old the last count is */
export const MAX_DAYS = 400
/** how far back a later event can still be corrected by a deleted, changed or late intake */
const OPEN_DAYS = 31
/** without a plan, daily use is the average over this many days, or since the first intake if that is less */
export const USE_DAYS = 14
/** fewer days than this say nothing about a habit: no estimate instead of a wrong one */
export const MIN_USE_DAYS = 3
/** on top of the delivery time, so the new pack is there before the old one is empty */
export const BUFFER_DAYS = 3

const COUNTED = /^(capsule|tablet|softgel|gummy|gummie)s?$/

export interface ServingSize {
  servingQuantity: number
  servingUnit: string
  servingWeightG?: number | null
}

/** What one serving takes out of the pack, in the unit the pack is counted in. */
export function perServing(p: ServingSize): { unit: StockUnit; amount: number } {
  const u = p.servingUnit.trim().toLowerCase()
  if (u === 'g' || u === 'ml') return { unit: u, amount: p.servingQuantity }
  if (COUNTED.test(u)) return { unit: 'count', amount: p.servingQuantity }
  if (p.servingWeightG) return { unit: 'g', amount: p.servingWeightG }
  return { unit: 'serving', amount: 1 }
}

export interface StockIntake extends ServingSize {
  /** the day it was logged for */
  date: string
  takenAt: Date
  scheduledTime: string | null
  servings: number
}

export interface StockInput {
  /** the newest event; none, or a stop, means the stock is not tracked */
  event: { kind: string; stockAmount: number | null; unit: StockUnit | null; at: Date; baseAmount?: number | null; baseAt?: Date | null; autoSlots?: Record<string, number> } | null
  product: ServingSize
  schedule: { times: string[]; days: number[]; servings: number } | null
  active: boolean
  autoDeduct: boolean
  leadDays: number
  /** this product's intakes since the event's base, and those of the last USE_DAYS days */
  intakes: StockIntake[]
  /** when this product was first taken: someone who began today has not skipped the 13 days before */
  firstTakenAt?: Date | null
  now: Date
  timeZone: string
  dayStartHour?: number
}

export interface Stock {
  unit: StockUnit
  /** can be below zero (then the count was off); null when a recount is needed */
  remaining: number | null
  dailyUse: number
  daysLeft: number | null
  runOutDate: string | null
  dueToBuy: boolean
  /** the product is now measured in another unit than its last count */
  needsRecount: boolean
}

const dayIndex = (iso: string) => Math.round(Date.parse(iso + 'T00:00:00Z') / DAY_MS)
export const isoOfDay = (i: number) => new Date(i * DAY_MS).toISOString().slice(0, 10)
const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5))
const round = (v: number) => Math.round(v * 1000) / 1000 || 0

/** What the next event has to carry on, see supplement_stock_events.base_amount. */
export interface StockBase {
  baseAmount: number
  baseAt: Date
  autoSlots: Record<string, number>
}

export const computeStock = (o: StockInput): Stock | null => stockWithBase(o)?.stock ?? null

export function stockWithBase(o: StockInput): { stock: Stock; base: StockBase } | null {
  const e = o.event
  if (!e || e.kind === 'stop' || e.stockAmount === null || !e.unit) return null
  const per = perServing(o.product)
  const h = o.dayStartHour && o.dayStartHour > 0 && o.dayStartHour <= 6 ? Math.floor(o.dayStartHour) : 0
  // Moments as minutes on the person's own calendar. A day that starts at 4 runs to 3:59, so a dose
  // planned for 01:30 is the last of its day, not the first.
  const slotKey = (day: number, minutes: number) => day * 1440 + ((minutes - h * 60 + 1440) % 1440)
  const keyAt = (at: Date) => {
    const l = localNow(at, o.timeZone, h)
    return { day: dayIndex(l.date), key: slotKey(dayIndex(l.date), l.minutes) }
  }
  const oldest = o.now.getTime() - MAX_DAYS * DAY_MS
  const from = keyAt(new Date(Math.max(e.at.getTime(), oldest)))
  const to = keyAt(o.now)
  const baseAt = Math.max((e.baseAt ?? e.at).getTime(), oldest)

  // planned doses that went by without being logged: those the event knows of, and those since then
  const slots: Record<string, number> = { ...e.autoSlots }
  const logged = new Set(o.intakes.filter((i) => i.scheduledTime).map((i) => `${i.date} ${i.scheduledTime}`))
  const times = [...new Set(o.schedule?.times ?? [])]
  const days = [...new Set(o.schedule?.days ?? [])]
  if (o.autoDeduct && o.active && o.schedule) {
    for (let d = from.day; d <= to.day; d++) {
      const iso = isoOfDay(d)
      if (days.length && !days.includes(new Date(d * DAY_MS).getUTCDay())) continue
      for (const time of times) {
        const key = slotKey(d, minutesOf(time))
        const slot = `${iso} ${time}`
        // one the event knows of already: after a move to another time zone its hour can come round again
        if (key > from.key && key <= to.key && !logged.has(slot) && !(slot in slots)) slots[slot] = o.schedule.servings * per.amount
      }
    }
  }

  // The base for the next event moves along behind by OPEN_DAYS: what is older is settled into its amount.
  const settledAt = Math.max(baseAt, o.now.getTime() - OPEN_DAYS * DAY_MS)
  const settledDay = to.day - OPEN_DAYS
  const open: Record<string, number> = {}
  let used = 0
  let settled = 0
  for (const [slot, amount] of Object.entries(slots)) {
    // logged after all: the intake itself says how much it was
    if (logged.has(slot)) continue
    used += amount
    if (dayIndex(slot.slice(0, 10)) > settledDay) open[slot] = amount
    else settled += amount
  }
  let mismatch = per.unit !== e.unit
  for (const i of o.intakes) {
    if (i.takenAt.getTime() <= baseAt) continue
    const p = perServing(i)
    if (p.unit !== e.unit) {
      mismatch = true
      continue
    }
    used += i.servings * p.amount
    if (i.takenAt.getTime() <= settledAt) settled += i.servings * p.amount
  }

  const amount = e.baseAmount ?? e.stockAmount
  const base = { baseAmount: round(amount - settled), baseAt: new Date(settledAt), autoSlots: open }
  const none = { daysLeft: null, runOutDate: null, dueToBuy: false }
  if (mismatch) return { stock: { unit: per.unit, remaining: null, dailyUse: 0, ...none, needsRecount: true }, base }

  const remaining = round(amount - used)
  const useDays = o.firstTakenAt ? Math.min(USE_DAYS, to.day - keyAt(o.firstTakenAt).day + 1) : USE_DAYS
  const dailyUse = times.length
    ? (o.schedule!.servings * per.amount * times.length * (days.length || 7)) / 7
    : useDays < MIN_USE_DAYS ? 0 : o.intakes.reduce((a, i) => a + (i.takenAt.getTime() > o.now.getTime() - USE_DAYS * DAY_MS ? i.servings * amountIn(i, per.unit) : 0), 0) / useDays
  if (!o.active || dailyUse <= 0) return { stock: { unit: per.unit, remaining, dailyUse: round(dailyUse), ...none, needsRecount: false }, base }
  // the small amount absorbs what floats lose: 0.3 g at 0.1 g a day is three days, not two
  const daysLeft = Math.floor(Math.max(0, remaining) / dailyUse + 1e-6)
  return { stock: { unit: per.unit, remaining, dailyUse: round(dailyUse), daysLeft, runOutDate: isoOfDay(to.day + daysLeft), dueToBuy: daysLeft <= o.leadDays + BUFFER_DAYS, needsRecount: false }, base }
}

/** An intake's serving in `unit`, or 0 when the product was measured differently then. */
function amountIn(i: ServingSize, unit: StockUnit): number {
  const p = perServing(i)
  return p.unit === unit ? p.amount : 0
}

/** "115 g", "6 pcs" */
export function stockAmountText(t: T, locale: string, amount: number, unit: StockUnit): string {
  const n = new Intl.NumberFormat(intlLocale(locale), { maximumFractionDigits: 1 }).format(amount)
  return `${n} ${unit === 'count' ? t('supp.stock.unit.count') : unit === 'serving' ? t('supp.stock.unit.serving') : unit}`
}

/** "1 day", "6 days", in the person's language. */
export const daysText = (locale: string, n: number) => new Intl.NumberFormat(intlLocale(locale), { style: 'unit', unit: 'day', unitDisplay: 'long' }).format(n)

/** What a reminder about one supplement says. */
export function restockText(t: T, locale: string, name: string, s: Pick<Stock, 'remaining' | 'unit' | 'daysLeft'>): string {
  if ((s.remaining ?? 0) <= 0) return t('push.restock.out', { name })
  return t('push.restock.one', { name, amount: stockAmountText(t, locale, s.remaining!, s.unit), days: daysText(locale, s.daysLeft ?? 0) })
}

/** What runs out first comes first. */
export const byUrgency = (a: { stock?: Pick<Stock, 'daysLeft'> | null }, b: { stock?: Pick<Stock, 'daysLeft'> | null }) => (a.stock?.daysLeft ?? 0) - (b.stock?.daysLeft ?? 0)

/** What one reminder about several supplements says: each with its days, the most urgent first, as the end may be cut off. */
export function restockListText(locale: string, items: { name: string; stock: Pick<Stock, 'daysLeft'> }[]): string {
  return [...items].sort(byUrgency).map((i) => `${i.name} ${daysText(locale, i.stock.daysLeft ?? 0)}`).join(locale.startsWith('zh') ? '、' : ', ')
}
