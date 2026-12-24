// Supplement dose reminders in the iPhone app. A web view gets no web push, so the app schedules the
// reminders on the phone itself (@capacitor/local-notifications): one repeating notification per
// planned time and weekday, naming every supplement due then. They are rebuilt from the stack
// whenever it loads, so a changed schedule is picked up the next time the app shows it.
import { callNative, hasPlugin } from './native'
import type { StackItem } from './types'
import { BUFFER_DAYS } from '@/modules/supplements/stock'

/** Our notification ids live in their own range: base + weekday (0 = every day) × 1440 + minute. */
export const REMINDER_ID_BASE = 4_200_000
const ID_SPAN = 8 * 1440

export interface PlannedReminder {
  id: number
  title: string
  body: string
  /** Capacitor's weekday: 1 = Sunday … 7 = Saturday; absent = every day */
  schedule: { on: { hour: number; minute: number; weekday?: number }; allowWhileIdle: boolean }
}

const parseTime = (s: string) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s)
  if (!m) return null
  const hour = Number(m[1]), minute = Number(m[2])
  return hour < 24 && minute < 60 ? { hour, minute } : null
}

/**
 * The notifications for a stack: active items with a schedule; days [] means every day, otherwise
 * 0 = Sunday … 6 = Saturday as in SupplementSchedule. Supplements due at the same time on the same
 * day share one notification ("Creatine, Vitamin D").
 */
export function planSupplementReminders(items: Pick<StackItem, 'active' | 'schedule' | 'supplement'>[], title: string): PlannedReminder[] {
  const slots = new Map<string, { hour: number; minute: number; weekday?: number; names: string[] }>()
  for (const item of items) {
    if (!item.active || !item.schedule?.times.length) continue
    const name = item.supplement.name
    const days = item.schedule.days.length ? [...new Set(item.schedule.days)].filter((d) => d >= 0 && d <= 6) : [null]
    for (const time of item.schedule.times) {
      const at = parseTime(time)
      if (!at) continue
      for (const d of days) {
        const weekday = d === null ? undefined : d + 1
        const key = `${weekday ?? 0}-${at.hour}-${at.minute}`
        const slot = slots.get(key) ?? { ...at, weekday, names: [] }
        if (!slot.names.includes(name)) slot.names.push(name)
        slots.set(key, slot)
      }
    }
  }
  return [...slots.values()]
    .map((s) => ({
      id: REMINDER_ID_BASE + (s.weekday ?? 0) * 1440 + s.hour * 60 + s.minute,
      title,
      body: s.names.join(', '),
      schedule: { on: { hour: s.hour, minute: s.minute, ...(s.weekday ? { weekday: s.weekday } : {}) }, allowWhileIdle: true },
    }))
    .sort((a, b) => a.id - b.id)
    // iOS keeps at most 64 pending notifications per app; a stack needing more keeps the first 64
    .slice(0, 64)
}

export const isOurReminder = (id: number) => id >= REMINDER_ID_BASE && id < REMINDER_ID_BASE + ID_SPAN

export const nativeRemindersAvailable = () => hasPlugin('LocalNotifications')

/** Asks for notifications; true when the phone allows them. */
export async function allowNativeReminders(): Promise<boolean> {
  const r = await callNative<{ display: string }>('LocalNotifications', 'requestPermissions')
  return r.display === 'granted'
}

/** False only when Android says exact alarms are not allowed; iOS has no such setting. */
export async function exactAlarmsAllowed(): Promise<boolean> {
  try {
    const r = await callNative<{ exact_alarm?: string }>('LocalNotifications', 'checkExactNotificationSetting')
    return !r?.exact_alarm || r.exact_alarm === 'granted'
  } catch {
    return true
  }
}

/** Replaces what is scheduled with the plan (or with nothing, `on` false). Never throws. */
export async function syncNativeReminders(items: Pick<StackItem, 'active' | 'schedule' | 'supplement'>[], title: string, on: boolean): Promise<void> {
  if (!nativeRemindersAvailable()) return
  try {
    const pending = await callNative<{ notifications?: { id: number }[] }>('LocalNotifications', 'getPending')
    const ours = (pending.notifications ?? []).filter((n) => isOurReminder(Number(n.id)))
    if (ours.length) await callNative('LocalNotifications', 'cancel', { notifications: ours.map((n) => ({ id: Number(n.id) })) })
    if (!on) return
    const plan = planSupplementReminders(items, title)
    if (!plan.length) return
    // Android: an exact alarm the phone does not allow makes the plugin open the system's "Alarms &
    // reminders" page on every schedule. The Google Play build has no USE_EXACT_ALARM (Play keeps
    // it for alarm apps), so there, from Android 13 on, the reminders are inexact instead.
    const exact = await exactAlarmsAllowed()
    await callNative('LocalNotifications', 'schedule', { notifications: exact ? plan : plan.map((n) => ({ ...n, isExactNotification: false })) })
  } catch {
    // no permission or a refused schedule: the reminders row says so when it is switched on
  }
}

// ---------------------------------------------------------------- time to buy --

/** The restock reminders have a range of their own, after the doses'. */
export const RESTOCK_ID_BASE = REMINDER_ID_BASE + ID_SPAN
const RESTOCK_MAX = 64
const RESTOCK_KEY = 'on-restock-planned'
const DAY_MS = 86_400_000

export const isRestockReminder = (id: number) => id >= RESTOCK_ID_BASE && id < RESTOCK_ID_BASE + RESTOCK_MAX

export type RestockItem = Pick<StackItem, 'id' | 'active' | 'buyUrl' | 'restockLeadDays' | 'stock' | 'supplement'>
/** per stack item: when its reminder is planned for (once that is over, it was shown) and when one was last shown */
export type PlannedRestocks = Record<string, { at: number; shown?: number }>

export interface RestockReminder {
  id: number
  title: string
  body: string
  schedule: { at: string; allowWhileIdle: boolean }
  extra: { url: string | null }
}

/** The item as it will be on the day the reminder shows: its text is fixed when it is planned. */
function onDay(item: RestockItem, at: Date, now: Date): RestockItem {
  const s = item.stock!
  const days = Math.round((Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()) - Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) / DAY_MS)
  if (days <= 0 || s.remaining === null) return item
  const left = s.remaining - s.dailyUse * days
  return { ...item, stock: { ...s, remaining: s.unit === 'count' ? Math.round(left) : left, daysLeft: Math.max(0, (s.daysLeft ?? 0) - days) } }
}

const tenOClock = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 10)

/**
 * One notification per supplement, at 10:00 on the day a new pack should be ordered. When that day is
 * over: the next 10:00, or three days after the last reminder about it.
 */
export function planRestockReminders(items: RestockItem[], text: { title: string; body: (i: RestockItem) => string }, planned: PlannedRestocks, now: Date): { reminders: RestockReminder[]; planned: PlannedRestocks } {
  const out: { at: Date; item: RestockItem; shown?: number }[] = []
  const kept: PlannedRestocks = {}
  for (const item of items) {
    if (!item.active || !item.stock?.runOutDate) continue
    const [y, m, d] = item.stock.runOutDate.split('-').map(Number)
    let at = new Date(y, m - 1, d - item.restockLeadDays - BUFFER_DAYS, 10)
    let shown: number | undefined
    if (at <= now) {
      const before = planned[item.id]
      shown = before && before.at <= now.getTime() ? before.at : before?.shown
      const next = tenOClock(now)
      if (next <= now) next.setDate(next.getDate() + 1)
      const again = shown ? tenOClock(new Date(shown + 3 * DAY_MS)) : null
      at = again && again > next ? again : next
    }
    out.push({ at, item, shown })
  }
  out.sort((a, b) => a.at.getTime() - b.at.getTime())
  const reminders = out.slice(0, RESTOCK_MAX).map(({ at, item, shown }, i) => {
    kept[item.id] = { at: at.getTime(), ...(shown ? { shown } : {}) }
    return { id: RESTOCK_ID_BASE + i, title: text.title, body: text.body(onDay(item, at, now)), schedule: { at: at.toISOString(), allowWhileIdle: true }, extra: { url: item.buyUrl } }
  })
  return { reminders, planned: kept }
}

/** Replaces the restock reminders on the phone with what the stack says now. Never throws. */
export async function syncRestockReminders(items: RestockItem[], text: { title: string; body: (i: RestockItem) => string }, on: boolean, now = new Date()): Promise<void> {
  if (!nativeRemindersAvailable()) return
  try {
    const pending = (await callNative<{ notifications?: { id: number }[] }>('LocalNotifications', 'getPending')).notifications ?? []
    const ours = pending.filter((n) => isRestockReminder(Number(n.id)))
    if (ours.length) await callNative('LocalNotifications', 'cancel', { notifications: ours.map((n) => ({ id: Number(n.id) })) })
    if (!on) return localStorage.removeItem(RESTOCK_KEY)
    let before: PlannedRestocks = {}
    try {
      before = JSON.parse(localStorage.getItem(RESTOCK_KEY) ?? '{}') as PlannedRestocks
    } catch {
      // unreadable: as if nothing was shown yet
    }
    const plan = planRestockReminders(items, text, before, now)
    // iOS keeps 64 per app, and the doses go first
    const list = plan.reminders.slice(0, Math.max(0, 64 - (pending.length - ours.length)))
    if (list.length) await callNative('LocalNotifications', 'schedule', { notifications: list.map((n) => ({ ...n, isExactNotification: false })) })
    localStorage.setItem(RESTOCK_KEY, JSON.stringify(plan.planned))
  } catch {
    // no permission or a refused schedule: the setting says so when it is switched on
  }
}

type TapBridge = { addListener?: (plugin: string, event: string, cb: (data: { notification?: { id?: number; extra?: { url?: string | null } } }) => void) => { remove?: () => void } | undefined }

/** A tap on a restock reminder opens the shop page in the browser, or the supplements. Returns the way to stop listening. */
export function onRestockTap(open: (url: string) => void): () => void {
  if (!nativeRemindersAvailable()) return () => {}
  const cap = (window as unknown as { Capacitor?: TapBridge }).Capacitor
  const sub = cap?.addListener?.('LocalNotifications', 'localNotificationActionPerformed', (d) => {
    if (!isRestockReminder(Number(d?.notification?.id))) return
    const url = d.notification?.extra?.url
    open(url && /^https?:\/\//.test(url) ? url : '/supplements')
  })
  return () => sub?.remove?.()
}
