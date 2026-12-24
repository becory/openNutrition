// Settings, Notifications: the new settings keys are validated, quiet hours hold every push back
// in one place (sendTo), and the test push reaches only the caller's own devices.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { and, eq } from 'drizzle-orm'

const sent = vi.hoisted(() => ({ calls: [] as { endpoint: string; payload: { title: string; tag?: string; url?: string } }[] }))
vi.mock('web-push', () => ({
  default: {
    generateVAPIDKeys: () => ({ publicKey: 'test-public', privateKey: 'test-private' }),
    sendNotification: async (sub: { endpoint: string }, payload: string) => {
      sent.calls.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) })
    },
  },
}))

import { call, freshDb, signUp } from '../helpers'
import { GET as getMe, PATCH as patchMe } from '@/app/api/v1/me/route'
import { PUT as putTargets } from '@/app/api/v1/me/targets/route'
import { POST as addEntry } from '@/app/api/v1/diary/entries/route'
import { POST as subscribeRoute } from '@/app/api/v1/push/subscribe/route'
import { POST as testPush } from '@/app/api/v1/push/test/route'
import { idempotencyKeys } from '@/db/schema'
import { proteinNudgeTick, sendTo } from '@/modules/push/service'
import { LIMITS, resetRateLimits } from '@/server/ratelimit'

let h: Awaited<ReturnType<typeof freshDb>>
let ana: Awaited<ReturnType<typeof signUp>>
let ben: Awaited<ReturnType<typeof signUp>>
const endpoint = (name: string) => `https://fcm.googleapis.com/fcm/send/${name}`
const subscribe = (who: { cookie: string }, name: string) =>
  call(subscribeRoute, 'POST', '/x', { cookie: who.cookie, body: { subscription: { endpoint: endpoint(name), keys: { p256dh: 'p', auth: 'a' } }, timezone: 'Europe/Zurich' } })
const patch = (who: { cookie: string }, settings: unknown) => call(patchMe, 'PATCH', '/x', { cookie: who.cookie, body: { settings } })
const me = async (who: { cookie: string }) => (await call(getMe, 'GET', '/x', { cookie: who.cookie })).json.user.settings

beforeAll(async () => {
  h = await freshDb()
  ana = await signUp('ana')
  ben = await signUp('ben')
})
afterAll(() => h.close())
beforeEach(() => {
  sent.calls.length = 0
  resetRateLimits()
})

describe('settings validation', () => {
  it('accent: a known one is kept, anything else is refused', async () => {
    expect((await patch(ana, { accent: 'sky' })).status).toBe(200)
    expect((await me(ana)).accent).toBe('sky')
    for (const bad of ['brand', '#a3e635', 'url(x)', '', 7, null]) expect((await patch(ana, { accent: bad })).status, String(bad)).toBe(400)
    expect((await me(ana)).accent).toBe('sky')
    expect((await patch(ana, { accent: 'lime' })).status).toBe(200)
  })

  it('today: unknown ids are dropped, the always-on cards cannot be hidden, null resets', async () => {
    const r = await patch(ana, { today: { order: ['meals', 'bogus', 'overview', 'meals'], hidden: ['drinks', 'overview', 'meals', 'training', 'nope'] } })
    expect(r.status).toBe(200)
    const saved = (await me(ana)).today
    expect(saved.order).toEqual(['week', 'meals', 'supplements', 'note', 'overview', 'fits', 'drinks', 'fasting'])
    expect(saved.hidden.sort()).toEqual(['drinks', 'training'])
    expect((await patch(ana, { today: null })).status).toBe(200)
    expect((await me(ana)).today).toBeNull()
  })

  it('today: refuses the wrong shape and oversized lists', async () => {
    expect((await patch(ana, { today: { order: 'meals', hidden: [] } })).status).toBe(400)
    expect((await patch(ana, { today: { order: [] } })).status).toBe(400)
    expect((await patch(ana, { today: { order: Array(30).fill('meals'), hidden: [] } })).status).toBe(400)
    expect((await patch(ana, { today: { order: ['x'.repeat(40)], hidden: [] } })).status).toBe(400)
  })

  it('quiet hours: real clock times only, and the other settings stay as they were', async () => {
    await patch(ana, { logReminder: { enabled: true, time: '20:00' } })
    expect((await patch(ana, { quietHours: { enabled: true, from: '22:30', to: '06:45' } })).status).toBe(200)
    const s = await me(ana)
    expect(s.quietHours).toEqual({ enabled: true, from: '22:30', to: '06:45' })
    expect(s.logReminder).toEqual({ enabled: true, time: '20:00' })
    for (const bad of [{ enabled: true, from: '24:00', to: '07:00' }, { enabled: true, from: '22:00', to: '7:00' }, { enabled: true, from: '22:60', to: '07:00' }, { enabled: 'yes', from: '22:00', to: '07:00' }, { enabled: true, from: '22:00' }, { from: '22:00', to: '07:00' }])
      expect((await patch(ana, { quietHours: bad })).status, JSON.stringify(bad)).toBe(400)
    expect((await patch(ana, { quietHours: { enabled: false, from: '22:30', to: '06:45' } })).status).toBe(200)
  })
})

describe('send a test notification', () => {
  it('needs a signed-in user', async () => {
    expect((await call(testPush, 'POST', '/api/v1/push/test')).status).toBe(401)
    expect(sent.calls).toHaveLength(0)
  })

  it('says so when no device is set up', async () => {
    const r = await call(testPush, 'POST', '/x', { cookie: ana.cookie })
    expect(r.status).toBe(404)
    expect(r.json.error.code).toBe('no_device')
  })

  it('goes to every device of the caller and to nobody else', async () => {
    expect((await subscribe(ana, 'ana-phone')).status).toBe(201)
    await subscribe(ana, 'ana-laptop')
    await subscribe(ben, 'ben-phone')
    const r = await call(testPush, 'POST', '/x', { cookie: ana.cookie })
    expect(r.status).toBe(200)
    expect(r.json.sent).toBe(2)
    expect(sent.calls.map((c) => c.endpoint).sort()).toEqual([endpoint('ana-laptop'), endpoint('ana-phone')])
    expect(sent.calls[0].payload.tag).toMatch(/^test-\d+$/)
    expect(sent.calls[0].payload.url).toBe('/settings/notifications')
  })

  it('is rate limited per user', async () => {
    for (let i = 0; i < LIMITS.pushTest.max; i++) expect((await call(testPush, 'POST', '/x', { cookie: ana.cookie })).status).toBe(200)
    const r = await call(testPush, 'POST', '/x', { cookie: ana.cookie })
    expect(r.status).toBe(429)
    expect(r.json.error.code).toBe('rate_limited')
    // somebody else is not held back by it
    expect((await call(testPush, 'POST', '/x', { cookie: ben.cookie })).status).toBe(200)
    expect(sent.calls.filter((c) => c.endpoint === endpoint('ben-phone'))).toHaveLength(1)
  })
})

describe('quiet hours hold every push back', () => {
  const night = new Date('2026-11-17T01:00:00Z') // 02:00 in Zurich
  const noon = new Date('2026-11-17T11:00:00Z') // 12:00 in Zurich

  it('off by default: a push goes out at night', async () => {
    expect(await sendTo(h.db, ben.id, { title: 'x', body: 'y' }, { now: night })).toBe(1)
  })

  it('inside the window nothing is sent, outside it is, and only the test gets through', async () => {
    await patch(ben, { quietHours: { enabled: true, from: '22:00', to: '07:00' } })
    expect(await sendTo(h.db, ben.id, { title: 'x', body: 'y' }, { now: night })).toBe(0)
    expect(sent.calls).toHaveLength(0)
    expect(await sendTo(h.db, ben.id, { title: 'x', body: 'y' }, { now: noon })).toBe(1)
    expect(await sendTo(h.db, ben.id, { title: 'x', body: 'y' }, { now: night, force: true })).toBe(1)
    // the test push is asked for by the person, this very second: it ignores the window
    await patch(ben, { quietHours: { enabled: true, from: '00:00', to: '23:59' } })
    sent.calls.length = 0
    expect((await call(testPush, 'POST', '/x', { cookie: ben.cookie })).status).toBe(200)
    expect(sent.calls).toHaveLength(1)
  })

  it('uses the time zone the device reported', async () => {
    await patch(ben, { quietHours: { enabled: true, from: '22:00', to: '07:00' }, timezone: 'Asia/Tokyo' })
    // 01:00 UTC is 10:00 in Tokyo: awake. 15:00 UTC is midnight there: quiet.
    expect(await sendTo(h.db, ben.id, { title: 'x', body: 'y' }, { now: night })).toBe(1)
    expect(await sendTo(h.db, ben.id, { title: 'x', body: 'y' }, { now: new Date('2026-11-17T15:00:00Z') })).toBe(0)
    await patch(ben, { timezone: 'Europe/Zurich' })
  })

  it('a reminder honours it without its own check: the evening protein push stays silent', async () => {
    await call(putTargets, 'PUT', '/x', { cookie: ben.cookie, body: { effectiveFrom: '2026-10-01', targets: { energy: 2000, protein: 140 } } })
    await patch(ben, { proteinNudge: { enabled: true, time: '19:00' }, quietHours: { enabled: true, from: '18:00', to: '21:00' } })
    const eat = (date: string) => call(addEntry, 'POST', '/x', { cookie: ben.cookie, body: { date, mealSlot: 'lunch', custom: { name: 'x', nutrients: { energy: 500, protein: 40 } }, amount: 1, unit: 'serving', sourceKind: 'custom' } })
    await eat('2026-11-17')
    sent.calls.length = 0
    expect(await proteinNudgeTick(h.db, new Date('2026-11-17T18:05:00Z'))).toBe(0) // 19:05 in Zurich, inside the window
    expect(sent.calls).toHaveLength(0)
    // skipped, not saved for later: the day's reminder is used up
    expect((await h.db.select().from(idempotencyKeys).where(and(eq(idempotencyKeys.userId, ben.id), eq(idempotencyKeys.key, 'push:protein:2026-11-17')))).length).toBe(1)
    // the next day, with quiet hours off, it comes as usual
    await patch(ben, { quietHours: { enabled: false, from: '18:00', to: '21:00' } })
    await eat('2026-11-18')
    expect(await proteinNudgeTick(h.db, new Date('2026-11-18T18:05:00Z'))).toBe(1)
    expect(sent.calls.map((c) => c.endpoint)).toEqual([endpoint('ben-phone')])
  })
})
