// Supplement stock through the routes: events, buying, switching, a catalogue product's own copy,
// the reminder to buy, and the exports.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { pushSubscriptions, supplementIntakes, supplementStockEvents, userSupplements, users } from '@/db/schema'
import { call, freshDb, signUp } from '../helpers'
import { POST as create } from '@/app/api/v1/supplements/route'
import { GET as getSupp, PUT as putSupp } from '@/app/api/v1/supplements/[id]/route'
import { GET as byBarcode } from '@/app/api/v1/supplements/barcode/[code]/route'
import { GET as stack, POST as addStack } from '@/app/api/v1/stack/route'
import { DELETE as delStack, PATCH as patchStack } from '@/app/api/v1/stack/[id]/route'
import { PATCH as patchProduct } from '@/app/api/v1/stack/[id]/product/route'
import { POST as restock } from '@/app/api/v1/stack/[id]/restock/route'
import { GET as events } from '@/app/api/v1/stack/[id]/stock-events/route'
import { DELETE as delIntake } from '@/app/api/v1/intakes/[id]/route'
import { POST as logIntake } from '@/app/api/v1/intakes/route'
import { GET as exportData } from '@/app/api/v1/me/export/route'
import { restockTick } from '@/modules/push/service'
import { upsertSupplements } from '@/modules/supplements/service'
import { resetRateLimits } from '@/server/ratelimit'

const { sendNotification } = vi.hoisted(() => ({ sendNotification: vi.fn(async (..._a: unknown[]) => ({})) }))
vi.mock('web-push', async (orig) => {
  const real = ((await orig()) as { default: object }).default
  return { default: { ...real, sendNotification } }
})

const DAY = 86_400_000
let h: Awaited<ReturnType<typeof freshDb>>
let u: Awaited<ReturnType<typeof signUp>>
let bob: Awaited<ReturnType<typeof signUp>>

beforeAll(async () => {
  h = await freshDb()
  bob = await signUp('bob')
})
beforeEach(async () => {
  resetRateLimits()
  u = await signUp('stock')
  sendNotification.mockClear()
})
afterAll(() => h.close())

const product = (over: object = {}) => ({
  brand: 'ON', name: 'Creatine', category: 'creatine', form: 'powder', servingQuantity: 5, servingUnit: 'g', servingsPerContainer: 60,
  ingredients: [{ name: 'Creatine monohydrate', amount: 5, unit: 'g', amountBasis: 'ingredient' }], ...over,
})
async function own(over: object = {}, cookie = u.cookie): Promise<string> {
  return (await call(create, 'POST', '/x', { cookie, body: product(over) })).json.supplement.id
}
async function add(supplementId: string, schedule: object | null = { times: ['08:00'], days: [], servings: 1 }): Promise<string> {
  return (await call(addStack, 'POST', '/x', { cookie: u.cookie, body: { supplementId, schedule } })).json.item.id
}
const patch = (id: string, body: object, cookie = u.cookie) => call(patchStack, 'PATCH', '/x', { cookie, params: { id }, body })
const item = async (id: string) => (await call(stack, 'GET', '/api/v1/stack?date=2026-05-04', { cookie: u.cookie })).json.items.find((i: { id: string }) => i.id === id)
const kinds = async (id: string) => (await call(events, 'GET', '/x', { cookie: u.cookie, params: { id } })).json.items.map((e: { kind: string; stockAmount: number | null }) => [e.kind, e.stockAmount])
const log = async (supplementId: string, over: object = {}) => (await call(logIntake, 'POST', '/x', { cookie: u.cookie, body: { supplementId, servings: 1, date: new Date().toISOString().slice(0, 10), ...over } })).json.intake
const dayBefore = (iso: string, days: number) => new Date(Date.parse(iso) - days * DAY).toISOString().slice(0, 10)
/** moves everything about an item's stock into the past, as if the last days had gone by */
const age = async (id: string, days: number) => {
  for (const e of await h.db.select().from(supplementStockEvents).where(eq(supplementStockEvents.userSupplementId, id)))
    await h.db.update(supplementStockEvents).set({ at: new Date(e.at.getTime() - days * DAY), baseAt: e.baseAt && new Date(e.baseAt.getTime() - days * DAY), autoSlots: Object.fromEntries(Object.entries(e.autoSlots).map(([k, v]) => [dayBefore(k.slice(0, 10), days) + k.slice(10), v])) }).where(eq(supplementStockEvents.id, e.id))
}

describe('counting and buying', () => {
  it('is off until something is counted, follows the intakes, and stops again', async () => {
    const s = await own()
    const id = await add(s)
    expect((await item(id)).stock).toBeNull()
    expect((await patch(id, { stockAmount: 100 })).status).toBe(200)
    const a = await log(s)
    await log(s, { servings: 2 })
    expect((await item(id)).stock).toMatchObject({ unit: 'g', remaining: 85, dailyUse: 5, daysLeft: 17, dueToBuy: false, packAmount: 300 })
    await call(delIntake, 'DELETE', '/x', { cookie: u.cookie, params: { id: a.id } })
    expect((await item(id)).stock.remaining).toBe(90)
    await patch(id, { stockAmount: null })
    expect((await item(id)).stock).toBeNull()
    expect(await kinds(id)).toEqual([['stop', null], ['count', 100]])
  })
  it('can be counted while the supplement is added', async () => {
    const supplementId = await own()
    const r = await call(addStack, 'POST', '/x', { cookie: u.cookie, body: { supplementId, schedule: null, stockAmount: 80 } })
    expect(r.status).toBe(201)
    expect((await item(r.json.item.id)).stock.remaining).toBe(80)
    // added again without a number: the stock stays
    await call(addStack, 'POST', '/x', { cookie: u.cookie, body: { supplementId, schedule: null } })
    expect(await kinds(r.json.item.id)).toEqual([['count', 80]])
  })
  it('says nothing about days from one day of logging, and follows the plan once there is one', async () => {
    const s = await own({ servingQuantity: 1, servingUnit: 'capsule' })
    const id = await add(s, null)
    await patch(id, { stockAmount: 60 })
    await log(s)
    await log(s)
    expect((await item(id)).stock).toMatchObject({ remaining: 58, daysLeft: null, dueToBuy: false })
    await patch(id, { schedule: { times: ['08:00'], days: [], servings: 1 } })
    expect((await item(id)).stock).toMatchObject({ remaining: 58, dailyUse: 1, daysLeft: 58 })
  })
  it('adds packs, starts from zero when the count went below, and suggests the last size', async () => {
    const s = await own()
    const id = await add(s)
    await patch(id, { stockAmount: 5 })
    await log(s, { servings: 3 })
    expect((await item(id)).stock.remaining).toBe(-10)
    const r = await call(restock, 'POST', '/x', { cookie: u.cookie, params: { id }, body: { amount: 250, containers: 2 } })
    expect(r.status).toBe(201)
    expect(r.json.stock).toMatchObject({ remaining: 500, packAmount: 250 })
    const p = await call(getSupp, 'GET', '/x', { cookie: u.cookie, params: { id: s } })
    expect(p.json.supplement.servingsPerContainer).toBe(60)
  })
  it('belongs to its owner, and refuses links that are not web pages', async () => {
    const id = await add(await own())
    expect((await patch(id, { stockAmount: 1 }, bob.cookie)).status).toBe(404)
    expect((await call(restock, 'POST', '/x', { cookie: bob.cookie, params: { id }, body: { amount: 1 } })).status).toBe(404)
    expect((await call(events, 'GET', '/x', { cookie: bob.cookie, params: { id } })).status).toBe(404)
    expect((await call(patchProduct, 'PATCH', '/x', { cookie: bob.cookie, params: { id }, body: { brand: 'x' } })).status).toBe(404)
    for (const buyUrl of ['javascript:alert(1)', 'ftp://x.test/', 'shop']) expect((await patch(id, { buyUrl })).status, buyUrl).toBe(400)
    expect((await patch(id, { buyUrl: 'https://shop.test/creatine' })).json.item.buyUrl).toBe('https://shop.test/creatine')
  })
  it('two events at the same instant: the later one counts', async () => {
    const s = await own()
    const id = await add(s)
    const at = new Date()
    await h.db.insert(supplementStockEvents).values([10, 20].map((stockAmount) => ({ userSupplementId: id, supplementId: s, kind: 'count' as const, stockAmount, unit: 'g' as const, at })))
    expect((await item(id)).stock.remaining).toBe(20)
  })
  it('goes with the item', async () => {
    const id = await add(await own())
    await patch(id, { stockAmount: 10 })
    await call(delStack, 'DELETE', '/x', { cookie: u.cookie, params: { id } })
    expect(await h.db.select().from(supplementStockEvents).where(eq(supplementStockEvents.userSupplementId, id))).toEqual([])
  })
})

describe('the past stays as it was', () => {
  // a dose at midnight UTC: four days back always means four of them
  const plan = { times: ['00:00'], days: [], servings: 1 }
  async function aged() {
    await h.db.update(users).set({ settings: { ...(await h.db.select().from(users).where(eq(users.id, u.id)))[0].settings, timezone: 'UTC' } }).where(eq(users.id, u.id))
    const s = await own()
    const id = await add(s, plan)
    await patch(id, { stockAutoDeduct: true, stockAmount: 100 })
    await age(id, 4)
    expect((await item(id)).stock.remaining).toBe(80)
    return { s, id }
  }
  it('when the plan changes, by either route', async () => {
    const { s, id } = await aged()
    await patch(id, { schedule: { ...plan, servings: 3 } })
    expect((await item(id)).stock).toMatchObject({ remaining: 80, dailyUse: 15 })
    await age(id, 1)
    await call(addStack, 'POST', '/x', { cookie: u.cookie, body: { supplementId: s, schedule: plan } })
    expect((await item(id)).stock).toMatchObject({ remaining: 65, dailyUse: 5 })
    // saving the same plan again writes nothing
    const n = (await kinds(id)).length
    await patch(id, { schedule: { servings: 1, days: [], times: ['00:00'] }, favourite: true })
    expect(await kinds(id)).toHaveLength(n)
  })
  it('a dose whose time was over before the count is deducted when it is taken', async () => {
    // counted, then switched on, then Take on a dose from earlier today
    const { s, id } = await aged()
    await patch(id, { stockAutoDeduct: false })
    await patch(id, { stockAmount: 80 })
    await patch(id, { stockAutoDeduct: true })
    await log(s, { scheduledTime: '00:00' })
    expect((await item(id)).stock.remaining).toBe(75)
  })
  it('a dose that was deducted by itself is not deducted again when it is logged after a restock', async () => {
    const { s, id } = await aged()
    await call(restock, 'POST', '/x', { cookie: u.cookie, params: { id }, body: { amount: 100 } })
    await patch(id, { schedule: { times: ['00:00', '00:01'], days: [], servings: 1 } })
    const before = (await item(id)).stock
    expect(before.remaining).toBe(180)
    expect(before.base).toBeUndefined()
    await log(s, { scheduledTime: '00:00' })
    expect((await item(id)).stock.remaining).toBe(180)
    // the time that was only just added was never deducted
    await log(s, { scheduledTime: '00:01' })
    expect((await item(id)).stock.remaining).toBe(175)
  })
  it('when it is paused and resumed', async () => {
    const { id } = await aged()
    await patch(id, { active: false })
    await age(id, 5)
    expect((await item(id)).stock).toMatchObject({ remaining: 80, daysLeft: null, dueToBuy: false })
    await patch(id, { active: true })
    expect((await item(id)).stock.remaining).toBe(80)
  })
  it('when automatic deduction is switched on or off', async () => {
    const { id } = await aged()
    await patch(id, { stockAutoDeduct: false })
    expect((await item(id)).stock.remaining).toBe(80)
    await age(id, 3)
    await patch(id, { stockAutoDeduct: true })
    expect((await item(id)).stock.remaining).toBe(80)
  })
  it('when the serving size changes; another unit asks for a recount', async () => {
    const { s, id } = await aged()
    const { servingsPerContainer: _n, ...form } = product({ servingQuantity: 10 })
    const put = await call(putSupp, 'PUT', '/x', { cookie: u.cookie, params: { id: s }, body: form })
    // the form does not send it, and it is not lost
    expect(put.json.supplement.servingsPerContainer).toBe(60)
    expect((await item(id)).stock).toMatchObject({ remaining: 80, dailyUse: 10 })
    await call(putSupp, 'PUT', '/x', { cookie: u.cookie, params: { id: s }, body: product({ servingUnit: 'capsule' }) })
    expect((await item(id)).stock).toMatchObject({ unit: 'count', remaining: null, needsRecount: true })
    expect((await call(restock, 'POST', '/x', { cookie: u.cookie, params: { id }, body: { amount: 1 } })).json.error.code).toBe('stock_recount')
  })
})

describe('another product or brand', () => {
  it('switches the product and keeps the plan, but not onto one already there', async () => {
    const [a, b, c] = [await own(), await own({ name: 'Caps', servingQuantity: 3, servingUnit: 'capsule' }), await own({ name: 'Third' })]
    const id = await add(a)
    await add(c)
    await patch(id, { stockAmount: 50, buyUrl: 'https://shop.test/' })
    await log(a)
    expect((await patch(id, { supplementId: c, stockAmount: 1 })).json.error.code).toBe('already_in_stack')
    expect((await patch(id, { supplementId: b })).json.error.code).toBe('stock_amount_required')
    expect((await patch(id, { supplementId: b, stockAmount: 120 })).status).toBe(200)
    const i = await item(id)
    expect(i).toMatchObject({ supplementId: b, schedule: { times: ['08:00'] }, buyUrl: 'https://shop.test/', stock: { unit: 'count', remaining: 120, daysLeft: 40 } })
    const list = (await call(events, 'GET', '/x', { cookie: u.cookie, params: { id } })).json.items
    expect(list.map((e: { kind: string; supplementId: string }) => [e.kind, e.supplementId])).toEqual([['switch', b], ['count', a]])
  })
  it('makes an own copy of a catalogue product and leaves history and stock alone', async () => {
    const [cat] = await upsertSupplements(h.db, [{
      source: 'dsld', sourceId: 'stock-mg', brand: 'Generic', name: 'Magnesium', category: 'mineral', form: 'capsule', servingQuantity: 2, servingUnit: 'capsule', servingWeightG: null, servingsPerContainer: 60,
      barcode: '4006381333931', barcodeAliases: [], license: 'public-domain', attribution: 'NIH', sourceUrl: null,
      ingredients: [{ name: 'Magnesium', amount: 200, unit: 'mg', form: null, amountBasis: 'nutrient', nutrientCode: 'magnesium', elementalAmount: 200, elementalSource: 'declared', notes: null }],
    }])
    const id = await add(cat)
    await patch(id, { stockAmount: 100 })
    const logged = await log(cat)
    const r = await call(patchProduct, 'PATCH', '/x', { cookie: u.cookie, params: { id }, body: { brand: 'Now', ingredient: { amount: 0.15, unit: 'g' } } })
    expect(r.status).toBe(200)
    expect(r.json.supplement).toMatchObject({ ownerId: u.id, brand: 'Now', name: 'Magnesium', attribution: 'NIH', servingQuantity: 2, ingredients: [{ amount: 0.15, unit: 'g', elementalAmount: 150 }] })
    const mine = r.json.supplement.id
    expect(await item(id)).toMatchObject({ supplementId: mine, stock: { remaining: 98 } })
    expect(await kinds(id)).toEqual([['count', 100]])
    const [old] = await h.db.select().from(supplementIntakes).where(eq(supplementIntakes.id, logged.id))
    expect(old).toMatchObject({ supplementId: mine, nutrients: { magnesium: 200 }, snapshot: { supplementId: cat, brand: 'Generic' } })
    // the catalogue is untouched, a scan finds the copy, a second change does not copy again
    expect((await call(getSupp, 'GET', '/x', { cookie: bob.cookie, params: { id: cat } })).json.supplement).toMatchObject({ brand: 'Generic', ingredients: [{ amount: 200 }] })
    expect((await call(byBarcode, 'GET', '/x', { cookie: u.cookie, params: { code: '4006381333931' } })).json.supplement.id).toBe(mine)
    expect((await call(patchProduct, 'PATCH', '/x', { cookie: u.cookie, params: { id }, body: { brand: null } })).json.supplement).toMatchObject({ id: mine, brand: null })
  })
  it('changes one ingredient only when there is just one', async () => {
    const two = await own({ ingredients: [{ name: 'A', amount: 1, unit: 'g', amountBasis: 'ingredient' }, { name: 'B', amount: 1, unit: 'g', amountBasis: 'ingredient' }] })
    const r = await call(patchProduct, 'PATCH', '/x', { cookie: u.cookie, params: { id: await add(two) }, body: { ingredient: { amount: 2, unit: 'g' } } })
    expect(r.json.error.code).toBe('not_single_ingredient')
  })
})

describe('the reminder to buy', () => {
  const noon = (days = 0) => new Date(Date.parse(new Date().toISOString().slice(0, 10) + 'T12:00:00Z') + days * DAY)
  async function setUp(settings: object = {}) {
    const [row] = await h.db.select().from(users).where(eq(users.id, u.id))
    await h.db.update(users).set({ settings: { ...row.settings, timezone: 'UTC', restockReminders: true, ...settings } }).where(eq(users.id, u.id))
    await h.db.insert(pushSubscriptions).values({ userId: u.id, endpoint: `https://fcm.googleapis.com/${u.id}`, p256dh: 'x', auth: 'x' })
  }
  const bodies = () => sendNotification.mock.calls.map((c) => JSON.parse(c[1] as string) as { body: string; url: string })
  const low = async (name: string) => {
    const id = await add(await own({ name }))
    await patch(id, { stockAmount: 15, buyUrl: 'https://shop.test/' + name })
    await age(id, 2)
    return id
  }

  it('goes out once, again after three days, and starts over after a count', async () => {
    await setUp()
    const id = await low('Zinc')
    expect(await restockTick(h.db, noon())).toBe(1)
    expect(bodies()).toEqual([expect.objectContaining({ body: 'Zinc: 15 g left, enough for about 3 days.', url: 'https://shop.test/Zinc' })])
    expect(await restockTick(h.db, new Date(noon().getTime() + 5 * 60_000))).toBe(0)
    expect(await restockTick(h.db, noon(2))).toBe(0)
    expect(await restockTick(h.db, noon(4))).toBe(1)
    await patch(id, { stockAmount: 15 })
    expect((await h.db.select().from(userSupplements).where(eq(userSupplements.id, id)))[0].restockNotifiedAt).toBeNull()
    expect(await restockTick(h.db, noon(5))).toBe(1)
    await patch(id, { stockAmount: 5000 })
    expect(await restockTick(h.db, noon(9))).toBe(0)
  })
  it('puts several into one, and keeps to the daytime and the quiet hours', async () => {
    await setUp()
    await low('Zinc')
    await patch(await low('Iron'), { stockAmount: 10 })
    for (const hour of [-3, 8]) expect(await restockTick(h.db, new Date(noon().getTime() + hour * 3_600_000)), String(hour)).toBe(0)
    await setUpQuiet(true)
    expect(await restockTick(h.db, noon())).toBe(0)
    await setUpQuiet(false)
    expect(await restockTick(h.db, noon())).toBe(1)
    expect(bodies()).toHaveLength(1)
    expect(bodies()[0]).toMatchObject({ url: '/supplements' })
    expect(bodies()[0].body).toBe('Iron 2 days, Zinc 3 days')
  })
  const setUpQuiet = async (enabled: boolean) => {
    const [row] = await h.db.select().from(users).where(eq(users.id, u.id))
    await h.db.update(users).set({ settings: { ...row.settings, quietHours: { enabled, from: '11:00', to: '13:00' } } }).where(eq(users.id, u.id))
  }
  it('says nothing to people who did not ask, or do not track', async () => {
    await setUp({ restockReminders: false })
    const id = await low('Zinc')
    expect(await restockTick(h.db, noon())).toBe(0)
    await patch(id, { stockAmount: null })
    const [row] = await h.db.select().from(users).where(eq(users.id, u.id))
    await h.db.update(users).set({ settings: { ...row.settings, restockReminders: true } }).where(eq(users.id, u.id))
    expect(await restockTick(h.db, noon())).toBe(0)
    expect(bodies()).toEqual([])
  })
})

it('exports the stock with everything else', async () => {
  const id = await add(await own())
  await patch(id, { stockAmount: 40 })
  await call(restock, 'POST', '/x', { cookie: u.cookie, params: { id }, body: { amount: 300 } })
  const all = await call(exportData, 'GET', '/api/v1/me/export', { cookie: u.cookie })
  expect(all.json.supplementStockEvents.map((e: { kind: string }) => e.kind)).toEqual(['count', 'restock'])
  const csv = await call(exportData, 'GET', '/api/v1/me/export?format=csv&kind=stock', { cookie: u.cookie })
  expect(csv.json).toMatch(/at,supplement,event,left,unit,pack_size,packs/)
  expect(csv.json).toMatch(/Creatine,restock,340,g,300,1/)
})
