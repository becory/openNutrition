// Web push for the reminders (water, supplements, weigh-in, protein, logging, the week, a fast).
// Quiet hours are kept in sendTo, the one door every push goes through. The VAPID key pair comes from VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY,
// or is created once and kept in app_config, so a fresh server needs no setup. A reminder goes
// out when someone has fallen behind their water goal for the time of day, inside the window
// they chose, at most once per chosen interval. Nothing is sent to anyone who did not turn it on.
import { and, eq, inArray, ne, sql } from 'drizzle-orm'
import webpush from 'web-push'
import { z } from 'zod'
import type { Db } from '@/db'
import { appConfig, bodyWeights, diaryEntries, idempotencyKeys, pushSubscriptions, userSupplements, users, type UserSettings } from '@/db/schema'
import { translator } from '@/i18n/all'
import { isTimeZone, localNow, zoneOf } from '@/lib/localTime'
import { HttpError } from '@/server/http'
import type { User } from '@/server/session'
import { targetHistory, targetsOn } from '../account/service'
import { DRINKS_SLOT, waterMl } from '../diary/service'
import { listStack } from '../supplements/service'
import { restockListText, restockText } from '../supplements/stock'
import { intlLocale } from '@/i18n/locales'

let keys: { publicKey: string; privateKey: string } | null = null

export async function vapidKeys(db: Db) {
  if (keys) return keys
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) keys = { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY }
  else {
    const [row] = await db.select().from(appConfig).where(eq(appConfig.key, 'vapid'))
    if (row) keys = row.value as { publicKey: string; privateKey: string }
    else {
      const k = webpush.generateVAPIDKeys()
      await db.insert(appConfig).values({ key: 'vapid', value: k }).onConflictDoNothing()
      const [again] = await db.select().from(appConfig).where(eq(appConfig.key, 'vapid'))
      keys = (again?.value as typeof k) ?? k
    }
  }
  return keys
}

/** Push services browsers actually use; a subscription pointing anywhere else is refused. */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/, /^web\.push\.apple\.com$/, /(^|\.)push\.apple\.com$/]

export function isPushEndpoint(raw: string): boolean {
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' && PUSH_HOSTS.some((re) => re.test(u.hostname))
  } catch {
    return false
  }
}

export const subscribeSchema = z.object({
  subscription: z.object({
    endpoint: z.url().max(1000).refine(isPushEndpoint, 'Not a known push service'),
    keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(100) }),
  }),
  timezone: z.string().max(60).optional(),
})

export async function subscribe(db: Db, user: User, input: z.infer<typeof subscribeSchema>, userAgent: string | null) {
  const s = input.subscription
  await db
    .insert(pushSubscriptions)
    .values({ userId: user.id, endpoint: s.endpoint, p256dh: s.keys.p256dh, auth: s.keys.auth, userAgent: userAgent?.slice(0, 300) ?? null })
    .onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: { userId: user.id, p256dh: s.keys.p256dh, auth: s.keys.auth } })
  if (input.timezone && isTimeZone(input.timezone) && input.timezone !== user.settings.timezone)
    await db.update(users).set({ settings: { ...user.settings, timezone: input.timezone } }).where(eq(users.id, user.id))
}

export async function unsubscribe(db: Db, userId: string, endpoint: string) {
  await db.delete(pushSubscriptions).where(and(eq(pushSubscriptions.userId, userId), eq(pushSubscriptions.endpoint, endpoint)))
}

export async function subscriptionCount(db: Db, userId: string) {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId))
  return r?.n ?? 0
}

export interface PushMessage {
  title: string
  body: string
  tag?: string
  url?: string
  /** a "Taken" button that logs these doses straight from the notification */
  take?: { date: string; items: { supplementId: string; servings: number; time: string }[]; label: string; done: string }
  /** a "+250 ml" button that logs water straight from the notification */
  drink?: { ml: number; name: string; label: string; date: string; attribution: string; done?: string; doneBody?: string }
}

/**
 * Sends to every device of the user; subscriptions the push service has dropped are removed.
 * Every push of the app goes through here, so this is the one place quiet hours are kept: inside the
 * person's window nothing goes out and 0 comes back, as if no device were set up. A reminder that
 * falls into the window is skipped, not saved for later. Only `force` gets through (the test push,
 * which the person asked for this very second).
 */
export async function sendTo(db: Db, userId: string, msg: PushMessage, opts: { force?: boolean; now?: Date } = {}): Promise<number> {
  const subs = await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId))
  if (!subs.length) return 0
  if (!opts.force) {
    const [u] = await db.select({ settings: users.settings }).from(users).where(eq(users.id, userId))
    if (u && quietNow(u.settings, opts.now ?? new Date())) return 0
  }
  const k = await vapidKeys(db)
  const subject = process.env.APP_URL?.startsWith('https://') ? process.env.APP_URL : 'mailto:admin@localhost'
  let sent = 0
  const gone: string[] = []
  for (const s of subs) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(msg), { vapidDetails: { subject, publicKey: k.publicKey, privateKey: k.privateKey }, TTL: 3600, urgency: 'normal' })
      sent++
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode
      if (code === 404 || code === 410) gone.push(s.id)
    }
  }
  if (gone.length) await db.delete(pushSubscriptions).where(inArray(pushSubscriptions.id, gone))
  return sent
}

export { isTimeZone, localNow }

const toMin = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5))

/**
 * Whether a clock time (minutes after midnight) is inside the quiet window. `from` counts, `to` does
 * not; a window that ends before it starts runs over midnight (22:00 to 07:00); from = to is no window.
 */
export function inQuietHours(q: { enabled: boolean; from: string; to: string } | null | undefined, minutes: number): boolean {
  if (!q?.enabled) return false
  const a = toMin(q.from)
  const b = toMin(q.to)
  if (!Number.isFinite(a) || !Number.isFinite(b) || a === b) return false
  return a < b ? minutes >= a && minutes < b : minutes >= a || minutes < b
}

/**
 * Quiet hours right now for these settings: the clock in the person's time zone. A day start
 * (dayStartHour) moves the date a late evening belongs to, never the clock, so 01:30 stays 01:30.
 */
export function quietNow(settings: Pick<UserSettings, 'quietHours' | 'timezone' | 'dayStartHour'>, now: Date): boolean {
  if (!settings.quietHours?.enabled) return false
  const tz = settings.timezone && isTimeZone(settings.timezone) ? settings.timezone : 'Europe/Zurich'
  return inQuietHours(settings.quietHours, localNow(now, tz, settings.dayStartHour).minutes)
}

/**
 * Whether a water reminder is due: inside the window, more than a glass behind the share of the
 * goal that should be drunk by now, goal not reached, and the last reminder long enough ago.
 */
export function waterReminderDue(o: { minutes: number; from: string; to: string; everyMin: number; goalMl: number; drankMl: number; lastSentMs: number | null; nowMs: number }): boolean {
  const a = toMin(o.from)
  const b = toMin(o.to)
  if (b <= a || o.minutes < a || o.minutes > b || !o.goalMl) return false
  if (o.drankMl >= o.goalMl) return false
  if (o.lastSentMs !== null && o.nowMs - o.lastSentMs < o.everyMin * 60_000) return false
  const expected = (o.goalMl * (o.minutes - a)) / (b - a)
  return expected - o.drankMl >= 250
}

const lastSent = new Map<string, number>()

/** One pass of the reminder loop; returns how many users were reminded. */
export async function waterTick(db: Db, now = new Date()): Promise<number> {
  const rows = await db
    .select({ id: users.id, locale: users.locale, settings: users.settings, unitSystem: users.unitSystem })
    .from(users)
    .where(sql`(${users.settings} -> 'waterReminders' ->> 'enabled')::boolean is true`)
  let reminded = 0
  for (const u of rows) {
    const r = u.settings.waterReminders
    if (!r?.enabled) continue
    const tz = u.settings.timezone && isTimeZone(u.settings.timezone) ? u.settings.timezone : 'Europe/Zurich'
    const local = localNow(now, tz, u.settings.dayStartHour)
    const goal = targetsOn(await targetHistory(db, u.id), local.date)?.water
    if (!goal) continue
    // every entry of the day: a drink logged with a meal counts as well
    const drinks = await db
      .select({ mealSlot: diaryEntries.mealSlot, name: diaryEntries.name, snapshot: diaryEntries.snapshot, amount: diaryEntries.amount, unit: diaryEntries.unit, equivalentQuantity: diaryEntries.equivalentQuantity, equivalentUnit: diaryEntries.equivalentUnit, nutrients: diaryEntries.nutrients })
      .from(diaryEntries)
      .where(and(eq(diaryEntries.userId, u.id), eq(diaryEntries.date, local.date)))
    const drank = Math.round(drinks.reduce((a, e) => a + waterMl(e), 0))
    if (!waterReminderDue({ minutes: local.minutes, from: r.from, to: r.to, everyMin: r.everyMin, goalMl: goal, drankMl: drank, lastSentMs: lastSent.get(u.id) ?? null, nowMs: now.getTime() })) continue
    const t = translator(u.locale)
    // litres, or fl oz with Imperial; the one-tap glass is 250 ml or 8 fl oz
    const oz = u.unitSystem === 'imperial'
    const glass = oz ? 237 : 250
    const vol = (ml: number) => (oz ? `${Math.round(ml / 29.5735295625)} fl oz` : `${(ml / 1000).toFixed(1)} l`)
    const glassText = oz ? '8 fl oz' : '250 ml'
    const sent = await sendTo(db, u.id, {
      title: t('push.water.title'),
      body: t('push.water.body', { drank: vol(drank), goal: vol(goal) }),
      tag: 'water',
      url: '/',
      drink: { ml: glass, name: t('drinks.kind.water'), label: t('push.water.action', { glass: glassText }), date: local.date, attribution: t('drinks.attribution'), done: t('push.water.done', { glass: glassText }), doneBody: t('push.water.doneBody', { drank: vol(drank + glass), goal: vol(goal) }) },
    }, { now })
    lastSent.set(u.id, now.getTime())
    if (sent) reminded++
  }
  return reminded
}

/** Doses due in the last few minutes that are still open, grouped by time: one push per time. */
export function dueDoses(items: { supplementId: string; name: string; doses: { time: string; servings: number; taken: boolean }[] }[], minutes: number, windowMin = 10) {
  const out = new Map<string, { supplementId: string; name: string; servings: number; time: string }[]>()
  for (const i of items)
    for (const d of i.doses) {
      const m = toMin(d.time)
      if (d.taken || m > minutes || minutes - m >= windowMin) continue
      out.set(d.time, [...(out.get(d.time) ?? []), { supplementId: i.supplementId, name: i.name, servings: d.servings, time: d.time }])
    }
  return [...out.entries()]
}

/** One pass of the supplement reminders; returns how many pushes went out. */
export async function supplementTick(db: Db, now = new Date()): Promise<number> {
  const rows = await db.select().from(users).where(sql`(${users.settings} ->> 'supplementReminders')::boolean is true`)
  let sent = 0
  for (const u of rows) {
    const tz = u.settings.timezone && isTimeZone(u.settings.timezone) ? u.settings.timezone : 'Europe/Zurich'
    const local = localNow(now, tz, u.settings.dayStartHour)
    const stack = await listStack(db, u, local.date)
    const groups = dueDoses(stack.map((i) => ({ supplementId: i.supplementId, name: i.supplement.name, doses: i.today.doses })), local.minutes)
    for (const [time, list] of groups) {
      // claimed in the database, so a restart inside the window (or a second instance) never
      // sends the same reminder twice; the idempotency table already cleans up after a week
      const [claimed] = await db.insert(idempotencyKeys).values({ userId: u.id, key: `push:supp:${local.date}:${time}`, status: 200, response: null }).onConflictDoNothing().returning({ key: idempotencyKeys.key })
      if (!claimed) continue
      const t = translator(u.locale)
      const n = await sendTo(db, u.id, {
        title: t('push.supp.title'),
        body: list.map((x) => x.name).join(', '),
        tag: `supp-${local.date}-${time}`,
        url: '/supplements',
        take: { date: local.date, items: list.map(({ supplementId, servings, time }) => ({ supplementId, servings, time })), label: t(list.length > 1 ? 'push.supp.takeAll' : 'push.supp.take'), done: t('push.supp.done') },
      }, { now })
      if (n) sent++
    }
  }
  return sent
}

/** a second nudge about the same supplement comes after this long at the earliest */
const RESTOCK_REPEAT_MS = 3 * 86_400_000

/**
 * "Time to buy" for supplements that run out before a new pack could arrive. Between 10:00 and 20:00
 * local time, everything that is due in one push, and each supplement at most every three days.
 */
export async function restockTick(db: Db, now = new Date()): Promise<number> {
  const rows = await db.select().from(users).where(sql`(${users.settings} ->> 'restockReminders')::boolean is true`)
  let sent = 0
  for (const u of rows) {
    const local = localNow(now, zoneOf(u.settings), u.settings.dayStartHour)
    if (local.minutes < 10 * 60 || local.minutes >= 20 * 60) continue
    // nothing is claimed during quiet hours, so the reminder still goes out later the same day
    if (quietNow(u.settings, now)) continue
    const due = (await listStack(db, u, local.date, { stockAt: now })).filter((i) => i.stock?.dueToBuy && (!i.restockNotifiedAt || now.getTime() - i.restockNotifiedAt.getTime() > RESTOCK_REPEAT_MS))
    if (!due.length) continue
    const claimed = await db
      .insert(idempotencyKeys)
      .values(due.map((i) => ({ userId: u.id, key: `push:restock:${i.id}:${local.date}`, status: 200, response: null })))
      .onConflictDoNothing()
      .returning({ key: idempotencyKeys.key })
    const mine = due.filter((i) => claimed.some((c) => c.key === `push:restock:${i.id}:${local.date}`))
    if (!mine.length) continue
    const t = translator(u.locale)
    const one = mine.length === 1 ? mine[0] : null
    const n = await sendTo(db, u.id, {
      title: t('push.restock.title'),
      body: one ? restockText(t, u.locale, one.supplement.name, one.stock!) : restockListText(u.locale, mine.map((i) => ({ name: i.supplement.name, stock: i.stock! }))),
      // one that comes due later the same day is shown as well, and does not replace this one
      tag: `restock-${local.date}-${local.minutes}`,
      url: one?.buyUrl ?? '/supplements',
    }, { now })
    if (!n) {
      // no device yet, or the push service was down: the next look tries again
      await db.delete(idempotencyKeys).where(and(eq(idempotencyKeys.userId, u.id), inArray(idempotencyKeys.key, mine.map((i) => `push:restock:${i.id}:${local.date}`))))
      continue
    }
    await db.update(userSupplements).set({ restockNotifiedAt: now }).where(inArray(userSupplements.id, mine.map((i) => i.id)))
    sent++
  }
  return sent
}

export async function sendTest(db: Db, user: User) {
  const t = translator(user.locale)
  // a tag of its own each time: macOS updates a notification it still holds without showing it again
  const n = await sendTo(db, user.id, { title: t('push.test.title'), body: t('push.test.body'), tag: `test-${Date.now()}`, url: '/settings/notifications' }, { force: true })
  if (!n) throw new HttpError(404, 'no_device', 'No device is set up for notifications')
  return n
}

// ------------------------------------------------------------ weekly summary --

export interface WeekDay {
  date: string
  kcal: number | null
  protein: number | null
  proteinTarget: number | null
}

/** The week in three numbers: days logged, average energy on those days, days protein was (nearly) hit. */
export function weekSummary(days: WeekDay[]) {
  const logged = days.filter((d) => d.kcal !== null && d.kcal > 0)
  const avg = logged.length ? Math.round(logged.reduce((a, d) => a + d.kcal!, 0) / logged.length) : null
  const withTarget = logged.filter((d) => d.proteinTarget)
  const proteinHit = withTarget.filter((d) => (d.protein ?? 0) >= 0.9 * d.proteinTarget!).length
  return { logged: logged.length, of: days.length, avgKcal: avg, proteinHit, proteinDays: withTarget.length }
}

/** Sunday 19:00 to 20:00 local time: one summary push per user and week, if they asked for it. */
export async function weeklyTick(db: Db, now = new Date()): Promise<number> {
  const rows = await db.select({ id: users.id, locale: users.locale, settings: users.settings }).from(users).where(sql`(${users.settings} ->> 'weeklySummary')::boolean is true`)
  let sent = 0
  for (const u of rows) {
    const tz = u.settings.timezone && isTimeZone(u.settings.timezone) ? u.settings.timezone : 'Europe/Zurich'
    const local = localNow(now, tz, u.settings.dayStartHour)
    const weekday = new Date(local.date + 'T12:00:00Z').getUTCDay()
    if (weekday !== 0 || local.minutes < 19 * 60 || local.minutes >= 20 * 60) continue
    const [claimed] = await db.insert(idempotencyKeys).values({ userId: u.id, key: `push:week:${local.date}`, status: 200, response: null }).onConflictDoNothing().returning({ key: idempotencyKeys.key })
    if (!claimed) continue
    const from = new Date(Date.parse(local.date + 'T12:00:00Z') - 6 * 86_400_000).toISOString().slice(0, 10)
    const totals = (await db
      .select({ date: diaryEntries.date, kcal: sql<number>`sum((${diaryEntries.nutrients}->>'energy')::float)`, protein: sql<number>`sum((${diaryEntries.nutrients}->>'protein')::float)` })
      .from(diaryEntries)
      .where(and(eq(diaryEntries.userId, u.id), sql`${diaryEntries.date} between ${from} and ${local.date}`))
      .groupBy(diaryEntries.date)) as { date: string; kcal: number | null; protein: number | null }[]
    const targets = await targetHistory(db, u.id)
    const by = new Map(totals.map((x) => [x.date, x]))
    const days: WeekDay[] = []
    for (let i = 6; i >= 0; i--) {
      const date = new Date(Date.parse(local.date + 'T12:00:00Z') - i * 86_400_000).toISOString().slice(0, 10)
      const d = by.get(date)
      days.push({ date, kcal: d?.kcal != null ? Number(d.kcal) : null, protein: d?.protein != null ? Number(d.protein) : null, proteinTarget: targetsOn(targets, date)?.protein ?? null })
    }
    const s = weekSummary(days)
    const t = translator(u.locale)
    const parts = [t('push.week.logged', { n: s.logged, of: s.of })]
    if (s.avgKcal !== null) parts.push(t('push.week.avg', { kcal: s.avgKcal.toLocaleString(intlLocale(u.locale)) }))
    if (s.proteinDays) parts.push(t('push.week.protein', { n: s.proteinHit }))
    const n = await sendTo(db, u.id, { title: s.logged >= 5 ? t('push.week.titleGood') : t('push.week.title'), body: parts.join(' · '), tag: `week-${local.date}`, url: '/stats' }, { now })
    if (n) sent++
  }
  return sent
}

/** A push when a running fast reaches its goal, once per fast. */
export async function fastingTick(db: Db, now = new Date()): Promise<number> {
  const rows = await db.select({ id: users.id, locale: users.locale, settings: users.settings }).from(users).where(sql`(${users.settings} -> 'fasting' ->> 'enabled')::boolean is true and ${users.settings} -> 'fasting' ->> 'startedAt' is not null`)
  let sent = 0
  for (const u of rows) {
    const f = u.settings.fasting
    if (!f?.startedAt) continue
    const hours = (now.getTime() - Date.parse(f.startedAt)) / 3_600_000
    if (hours < f.goalHours || hours > f.goalHours + 6) continue
    const [claimed] = await db.insert(idempotencyKeys).values({ userId: u.id, key: `push:fast:${f.startedAt}`, status: 200, response: null }).onConflictDoNothing().returning({ key: idempotencyKeys.key })
    if (!claimed) continue
    const t = translator(u.locale)
    if (await sendTo(db, u.id, { title: t('push.fast.title'), body: t('push.fast.body', { h: f.goalHours }), tag: 'fast', url: '/' }, { now })) sent++
  }
  return sent
}

/** An evening nudge at the person's chosen time when nothing at all was logged that day. Once a day. */
export async function logReminderTick(db: Db, now = new Date()): Promise<number> {
  const rows = await db.select({ id: users.id, locale: users.locale, settings: users.settings }).from(users).where(sql`(${users.settings} -> 'logReminder' ->> 'enabled')::boolean is true`)
  let sent = 0
  for (const u of rows) {
    const r = u.settings.logReminder
    if (!r?.enabled) continue
    const tz = u.settings.timezone && isTimeZone(u.settings.timezone) ? u.settings.timezone : 'Europe/Zurich'
    const local = localNow(now, tz, u.settings.dayStartHour)
    const at = toMin(r.time)
    if (local.minutes < at || local.minutes >= at + 30) continue
    const [any] = await db.select({ id: diaryEntries.id }).from(diaryEntries).where(and(eq(diaryEntries.userId, u.id), eq(diaryEntries.date, local.date))).limit(1)
    if (any) continue
    const [claimed] = await db.insert(idempotencyKeys).values({ userId: u.id, key: `push:log:${local.date}`, status: 200, response: null }).onConflictDoNothing().returning({ key: idempotencyKeys.key })
    if (!claimed) continue
    const t = translator(u.locale)
    if (await sendTo(db, u.id, { title: t('push.log.title'), body: t('push.log.body'), tag: `log-${local.date}`, url: '/add' }, { now })) sent++
  }
  return sent
}

/**
 * Evening protein check (opt-in): at the chosen time, on a day with food logged but protein well short
 * of the target, one push with the gap. Days with nothing logged are the log reminder's job.
 */
export async function proteinNudgeTick(db: Db, now = new Date()): Promise<number> {
  const rows = await db.select({ id: users.id, locale: users.locale, settings: users.settings }).from(users).where(sql`(${users.settings} -> 'proteinNudge' ->> 'enabled')::boolean is true`)
  let sent = 0
  for (const u of rows) {
    const r = u.settings.proteinNudge
    if (!r?.enabled) continue
    const tz = u.settings.timezone && isTimeZone(u.settings.timezone) ? u.settings.timezone : 'Europe/Zurich'
    const local = localNow(now, tz, u.settings.dayStartHour)
    const at = toMin(r.time)
    if (local.minutes < at || local.minutes >= at + 30) continue
    const target = targetsOn(await targetHistory(db, u.id), local.date)?.protein
    if (!target) continue
    // food only: a glass of water is not a day with food
    const entries = await db.select({ nutrients: diaryEntries.nutrients }).from(diaryEntries).where(and(eq(diaryEntries.userId, u.id), eq(diaryEntries.date, local.date), ne(diaryEntries.mealSlot, DRINKS_SLOT)))
    if (!entries.length) continue
    const eaten = entries.reduce((a, e) => a + (e.nutrients.protein ?? 0), 0)
    const gap = Math.round(target - eaten)
    if (eaten >= target * 0.8 || gap < 15) continue
    const [claimed] = await db.insert(idempotencyKeys).values({ userId: u.id, key: `push:protein:${local.date}`, status: 200, response: null }).onConflictDoNothing().returning({ key: idempotencyKeys.key })
    if (!claimed) continue
    const t = translator(u.locale)
    if (await sendTo(db, u.id, { title: t('push.protein.title'), body: t('push.protein.body', { g: gap }), tag: `protein-${local.date}`, url: '/' }, { now })) sent++
  }
  return sent
}

/** Morning weigh-in reminder (opt-in): the check-in needs weigh-ins, the scale is right there. Once a day, only if none yet. */
export async function weighInTick(db: Db, now = new Date()): Promise<number> {
  const rows = await db.select({ id: users.id, locale: users.locale, settings: users.settings }).from(users).where(sql`(${users.settings} -> 'weighInReminder' ->> 'enabled')::boolean is true`)
  let sent = 0
  for (const u of rows) {
    const r = u.settings.weighInReminder
    if (!r?.enabled) continue
    const tz = u.settings.timezone && isTimeZone(u.settings.timezone) ? u.settings.timezone : 'Europe/Zurich'
    const local = localNow(now, tz, u.settings.dayStartHour)
    const at = toMin(r.time)
    if (local.minutes < at || local.minutes >= at + 30) continue
    const [w] = await db.select({ id: bodyWeights.id }).from(bodyWeights).where(and(eq(bodyWeights.userId, u.id), eq(bodyWeights.date, local.date))).limit(1)
    if (w) continue
    const [claimed] = await db.insert(idempotencyKeys).values({ userId: u.id, key: `push:weigh:${local.date}`, status: 200, response: null }).onConflictDoNothing().returning({ key: idempotencyKeys.key })
    if (!claimed) continue
    const t = translator(u.locale)
    if (await sendTo(db, u.id, { title: t('push.weigh.title'), body: t('push.weigh.body'), tag: `weigh-${local.date}`, url: '/stats' }, { now })) sent++
  }
  return sent
}
