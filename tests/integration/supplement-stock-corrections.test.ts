// The stock stays right when something before the last pack or change is corrected afterwards: an
// intake deleted, logged late or synced from a phone that was offline, a product's brand, a removed item.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { DELETE as delIntake } from '@/app/api/v1/intakes/[id]/route'
import { POST as logIntake } from '@/app/api/v1/intakes/route'
import { PATCH as patchProduct } from '@/app/api/v1/stack/[id]/product/route'
import { POST as restock } from '@/app/api/v1/stack/[id]/restock/route'
import { DELETE as delStack, PATCH as patchStack } from '@/app/api/v1/stack/[id]/route'
import { GET as stack, POST as addStack } from '@/app/api/v1/stack/route'
import { POST as create } from '@/app/api/v1/supplements/route'
import { pushSubscriptions, users } from '@/db/schema'
import { restockTick, supplementTick } from '@/modules/push/service'
import { upsertSupplements } from '@/modules/supplements/service'
import { resetRateLimits } from '@/server/ratelimit'
import { call, freshDb, signUp } from '../helpers'

const { sendNotification } = vi.hoisted(() => ({ sendNotification: vi.fn(async (..._a: unknown[]) => ({})) }))
vi.mock('web-push', async (orig) => {
  const real = ((await orig()) as { default: object }).default
  return { default: { ...real, sendNotification } }
})

let h: Awaited<ReturnType<typeof freshDb>>
let u: Awaited<ReturnType<typeof signUp>>
const at = (time: string, day = '2026-05-04') => vi.setSystemTime(new Date(`${day}T${time}:00Z`))

beforeAll(async () => {
  h = await freshDb()
})
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  at('06:00')
  resetRateLimits()
  sendNotification.mockClear()
  u = await signUp('fix')
  await settings({ timezone: 'UTC' })
})
afterEach(() => vi.useRealTimers())
afterAll(() => h.close())

async function settings(s: object) {
  const [row] = await h.db.select().from(users).where(eq(users.id, u.id))
  await h.db.update(users).set({ settings: { ...row.settings, ...s } }).where(eq(users.id, u.id))
}
const device = () => h.db.insert(pushSubscriptions).values({ userId: u.id, endpoint: `https://fcm.googleapis.com/${u.id}`, p256dh: 'x', auth: 'x' })
const daily = { times: ['08:00'], days: [], servings: 1 }
const own = async () =>
  (await call(create, 'POST', '/x', { cookie: u.cookie, body: { name: 'Magnesium', category: 'mineral', form: 'capsule', servingQuantity: 1, servingUnit: 'capsule', ingredients: [] } })).json.supplement.id as string
const catalogue = async (sourceId: string) =>
  (await upsertSupplements(h.db, [{
    source: 'dsld', sourceId, brand: 'Generic', name: 'Zinc', category: 'mineral', form: 'capsule', servingQuantity: 1, servingUnit: 'capsule', servingWeightG: null, servingsPerContainer: 60,
    barcode: null, barcodeAliases: [], license: 'public-domain', attribution: 'NIH', sourceUrl: null, ingredients: [],
  }]))[0]
const add = async (supplementId: string, over: object = {}) => (await call(addStack, 'POST', '/x', { cookie: u.cookie, body: { supplementId, schedule: daily, stockAmount: 10, ...over } })).json.item.id as string
const patch = (id: string, body: object) => call(patchStack, 'PATCH', '/x', { cookie: u.cookie, params: { id }, body })
const buy = (id: string, amount = 60) => call(restock, 'POST', '/x', { cookie: u.cookie, params: { id }, body: { amount } })
const rebrand = (id: string) => call(patchProduct, 'PATCH', '/x', { cookie: u.cookie, params: { id }, body: { brand: 'Now' } })
const items = async () => (await call(stack, 'GET', `/api/v1/stack?date=${new Date().toISOString().slice(0, 10)}`, { cookie: u.cookie })).json.items
const item = async (id: string) => (await items()).find((i: { id: string }) => i.id === id)
const left = async (id: string) => (await item(id)).stock.remaining
const log = async (supplementId: string, over: object = {}) =>
  (await call(logIntake, 'POST', '/x', { cookie: u.cookie, body: { supplementId, servings: 1, date: new Date().toISOString().slice(0, 10), ...over } })).json.intake.id as string
const unlog = (id: string) => call(delIntake, 'DELETE', '/x', { cookie: u.cookie, params: { id } })

describe('an intake corrected after a pack was bought or the plan changed', () => {
  it('deleted: it comes back, also when logged again', async () => {
    const s = await own()
    const id = await add(s)
    at('09:00')
    const intake = await log(s, { scheduledTime: '08:00' })
    at('10:00')
    await buy(id)
    expect(await left(id)).toBe(69)
    await unlog(intake)
    expect(await left(id)).toBe(70)
    at('11:00')
    await log(s, { scheduledTime: '08:00' })
    expect(await left(id)).toBe(69)
  })
  it('deleted after automatic deduction was switched on', async () => {
    const s = await own()
    const id = await add(s)
    at('09:00')
    const intake = await log(s)
    at('10:00')
    await patch(id, { stockAutoDeduct: true })
    await unlog(intake)
    expect(await left(id)).toBe(10)
  })
  it('synced late: taken before the pack was bought, it is deducted; taken before a count, it is not', async () => {
    const s = await own()
    const id = await add(s)
    at('10:00')
    await buy(id)
    at('11:00')
    await log(s, { takenAt: '2026-05-04T09:00:00Z' })
    expect(await left(id)).toBe(69)
    await patch(id, { stockAmount: 50 })
    at('12:00')
    await log(s, { takenAt: '2026-05-04T10:30:00Z' })
    expect(await left(id)).toBe(50)
  })
  it('logged with more than the dose that was deducted by itself', async () => {
    const s = await own()
    const id = await add(s, { stockAutoDeduct: true })
    at('09:00')
    await buy(id)
    expect(await left(id)).toBe(69)
    await log(s, { scheduledTime: '08:00', servings: 3 })
    expect(await left(id)).toBe(67)
  })
})

it('a dose is not deducted again when its hour comes round in another time zone', async () => {
  await settings({ timezone: 'Asia/Taipei' })
  at('23:00', '2026-05-03')
  const id = await add(await own(), { stockAutoDeduct: true })
  at('00:30')
  await buy(id, 10)
  expect(await left(id)).toBe(19)
  await settings({ timezone: 'America/New_York' })
  at('12:30')
  expect(await left(id)).toBe(19)
})

describe('a catalogue product whose brand is corrected', () => {
  it('keeps today’s dose taken, in the stock and for the reminder', async () => {
    const s = await catalogue('fix-1')
    const id = await add(s, { stockAutoDeduct: true })
    await settings({ supplementReminders: true })
    await device()
    at('07:30')
    await log(s, { scheduledTime: '08:00' })
    await rebrand(id)
    at('08:01')
    expect(await supplementTick(h.db)).toBe(0)
    expect(await item(id)).toMatchObject({ today: { doses: [{ taken: true }] }, stock: { remaining: 9 } })
  })
  it('keeps the estimate from what was logged, and leaves other people’s intakes alone', async () => {
    const s = await catalogue('fix-2')
    const id = await add(s, { schedule: null, stockAmount: 20 })
    const me = u
    u = await signUp('other')
    const theirs = await add(s, { schedule: null })
    await log(s)
    u = me
    for (const day of ['04', '05', '06', '07', '08']) {
      at('09:00', `2026-05-${day}`)
      await log(s)
    }
    expect((await item(id)).stock).toMatchObject({ remaining: 15, daysLeft: 15 })
    await rebrand(id)
    expect((await item(id)).stock).toMatchObject({ remaining: 15, daysLeft: 15 })
    const [other] = await h.db.query.userSupplements.findMany({ where: (t, { eq: is }) => is(t.id, theirs) })
    expect(other.supplementId).toBe(s)
  })
})

it('a removed item comes back whole in one request', async () => {
  const s = await own()
  const id = await add(s)
  await call(delStack, 'DELETE', '/x', { cookie: u.cookie, params: { id } })
  const again = await add(s, { stockAmount: 7, stockAutoDeduct: true, restockLeadDays: 14, buyUrl: 'https://shop.test/' })
  expect(await item(again)).toMatchObject({ stockAutoDeduct: true, restockLeadDays: 14, buyUrl: 'https://shop.test/', stock: { remaining: 7 } })
  expect((await call(addStack, 'POST', '/x', { cookie: u.cookie, body: { supplementId: s, buyUrl: 'javascript:alert(1)' } })).status).toBe(400)
})

it('a reminder that could not be sent is tried again the same day', async () => {
  await settings({ restockReminders: true })
  await add(await own(), { stockAmount: 3 })
  at('10:00', '2026-05-05')
  expect(await restockTick(h.db)).toBe(0) // no device yet
  await device()
  sendNotification.mockRejectedValueOnce(Object.assign(new Error('down'), { statusCode: 503 }))
  at('10:05', '2026-05-05')
  expect(await restockTick(h.db)).toBe(0)
  at('10:10', '2026-05-05')
  expect(await restockTick(h.db)).toBe(1)
  at('10:15', '2026-05-05')
  expect(await restockTick(h.db)).toBe(0)
})
