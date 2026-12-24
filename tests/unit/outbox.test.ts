import { beforeEach, describe, expect, it, vi } from 'vitest'
import { enqueue, entryPreview, overlay, pendingOps, setOutboxUser, type Op } from '@/lib/client/outbox'
import type { Day } from '@/lib/client/types'

const totals = (energy: number) => ({ totals: { energy }, flags: {}, missing: {}, count: energy ? 1 : 0 })
const entry = (id: string, meal: string, energy: number, amount = 100) => ({ id, date: '2026-05-01', mealSlot: meal, name: id, brand: null, amount, unit: 'g', nutrients: { energy }, nutrientFlags: {} })
const day = (): Day =>
  ({
    date: '2026-05-01',
    meals: [{ id: 'breakfast', name: 'Frühstück', entries: [entry('oats', 'breakfast', 300)], subtotal: totals(300) }],
    drinks: { entries: [], ml: 0, subtotal: totals(0) },
    supplementIntakes: [],
    totals: { food: totals(300), supplements: { totals: { protein: 5 }, flags: {}, missing: {}, count: 1 }, combined: totals(300) },
    possibleDoubleCount: [],
  }) as unknown as Day
const op = (o: Partial<Op>): Op => ({ id: crypto.randomUUID(), method: 'POST', path: '/api/v1/diary/entries', at: Date.now(), ...o })
const view = () => overlay('/api/v1/diary/2026-05-01', day()) as Day

let n = 0
beforeEach(() => setOutboxUser(`u${++n}`)) // a fresh, empty queue per test

describe('offline outbox', () => {
  it('shows a queued entry in its day with the totals updated, supplements kept on top', () => {
    const body = { date: '2026-05-01', mealSlot: 'drinks', amount: 250, unit: 'ml', snapshot: { name: 'Wasser', basisUnit: 'ml', nutrients: { energy: 0 } } }
    const r = enqueue(op({ body, preview: entryPreview(body) })) as { queued: boolean; entry: { id: string } }
    expect(r.queued).toBe(true)
    const v = view()
    expect(v.drinks.ml).toBe(250)
    expect(v.drinks.entries[0].pending).toBe(true)
    const body2 = { date: '2026-05-01', mealSlot: 'lunch', foodId: 'x', amount: 150, unit: 'g' }
    enqueue(op({ body: body2, preview: entryPreview(body2, { name: 'Reis', nutrients: { energy: 195 } }) }))
    const v2 = view()
    expect(v2.meals.find((m) => m.id === 'lunch')?.entries[0].name).toBe('Reis')
    expect(v2.totals.food.totals.energy).toBe(495)
    expect(v2.totals.combined.totals.protein).toBe(5)
    // another day is untouched
    const other = { ...day(), date: '2026-05-02' }
    expect(overlay('/api/v1/diary/2026-05-02', other)).toBe(other)
  })

  it('deleting or changing an entry that is still waiting changes the queue, not the server', () => {
    const body = { date: '2026-05-01', mealSlot: 'lunch', foodId: 'x', amount: 100, unit: 'g' }
    const r = enqueue(op({ body, preview: entryPreview(body, { name: 'Reis', nutrients: { energy: 130 } }) })) as { entry: { id: string } }
    enqueue(op({ method: 'PATCH', path: `/api/v1/diary/entries/${encodeURIComponent(r.entry.id)}`, body: { amount: 200, unit: 'g' } }))
    expect(pendingOps()).toHaveLength(1)
    expect((pendingOps()[0].body as { amount: number }).amount).toBe(200)
    expect(view().totals.food.totals.energy).toBe(560)
    enqueue(op({ path: `/api/v1/diary/entries/${encodeURIComponent(r.entry.id)}/duplicate`, body: {} }))
    expect(pendingOps()).toHaveLength(2)
    enqueue(op({ method: 'DELETE', path: `/api/v1/diary/entries/${encodeURIComponent(r.entry.id)}` }))
    expect(pendingOps()).toHaveLength(1)
  })

  it('a queued delete hides a synced entry; a queued duplicate copies it', () => {
    enqueue(op({ method: 'POST', path: '/api/v1/diary/entries/oats/duplicate', body: {}, preview: { kind: 'duplicate', id: 'oats' } }))
    expect(view().meals[0].entries).toHaveLength(2)
    expect(view().totals.food.totals.energy).toBe(600)
    enqueue(op({ method: 'DELETE', path: '/api/v1/diary/entries/oats', preview: { kind: 'remove', id: 'oats' } }))
    expect(view().meals[0].entries.map((e) => e.pending)).toEqual([true])
  })

  it('a queued supplement dose shows as taken', () => {
    enqueue(op({ path: '/api/v1/intakes', body: {}, preview: { kind: 'intake', date: '2026-05-01', supplementId: 's1', time: '08:00' } }))
    const stack = { items: [{ supplementId: 's1', today: { doses: [{ time: '08:00', servings: 1, taken: false }, { time: '20:00', servings: 1, taken: false }], intakeCount: 0 } }] }
    const v = overlay('/api/v1/stack?date=2026-05-01', stack) as typeof stack
    expect(v.items[0].today.doses.map((d) => d.taken)).toEqual([true, false])
  })

  it('a queued dose keeps the moment it was taken, so a restock before the sync comes after it', () => {
    const at = Date.parse('2026-05-01T08:00:00Z')
    enqueue(op({ path: '/api/v1/intakes', at, body: { supplementId: 's1' } }))
    enqueue(op({ path: '/api/v1/intakes', at, body: { supplementId: 's1', takenAt: '2026-04-30T08:00:00.000Z' } }))
    expect(pendingOps().map((o) => (o.body as { takenAt: string }).takenAt)).toEqual(['2026-05-01T08:00:00.000Z', '2026-04-30T08:00:00.000Z'])
  })

  it('a drink queued as servings or dl already counts toward the water goal', () => {
    const can = { name: 'Mineral', basisUnit: 'serving', nutrients: {}, servings: [{ id: 'c', label: 'can', quantity: 330, unit: 'ml' }], defaultServingId: 'c' }
    expect(entryPreview({ date: '2026-05-01', mealSlot: 'drinks', amount: 2, unit: 'serving', snapshot: can })).toMatchObject({ ml: 660 })
    expect(entryPreview({ date: '2026-05-01', mealSlot: 'drinks', amount: 3, unit: 'dl', custom: { name: 'Tee', nutrients: {} } })).toMatchObject({ ml: 300 })
  })
})

describe('sending', () => {
  it('a pending entry deleted while it is being sent: nothing else is lost, the delete follows with the real id', async () => {
    const { flush } = await import('@/lib/client/outbox')
    const calls: string[] = []
    let releaseFirst: () => void = () => {}
    const firstDone = new Promise<void>((r) => (releaseFirst = r))
    const fetchMock = vi.fn(async (path: string, init: RequestInit) => {
      calls.push(`${init.method} ${path}`)
      if (calls.length === 1) await firstDone
      return new Response(JSON.stringify(path === '/api/v1/diary/entries' ? { entry: { id: 'srv-a' } } : { ok: true }), { status: 201 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const body = { date: '2026-05-01', mealSlot: 'drinks', amount: 250, unit: 'ml', snapshot: { name: 'Wasser', basisUnit: 'ml', nutrients: { energy: 0 } } }
    const a = enqueue(op({ body, preview: entryPreview(body) })) as { entry: { id: string } }
    enqueue(op({ path: '/api/v1/body-weights', body: { date: '2026-05-01', weightKg: 80 } }))
    const sending = flush(true)
    await new Promise((r) => setTimeout(r, 10)) // the first request is on its way
    enqueue(op({ method: 'DELETE', path: `/api/v1/diary/entries/${encodeURIComponent(a.entry.id)}`, preview: { kind: 'remove', id: a.entry.id } }))
    releaseFirst()
    await sending
    expect(calls).toEqual(['POST /api/v1/diary/entries', 'POST /api/v1/body-weights', 'DELETE /api/v1/diary/entries/srv-a'])
    expect(pendingOps()).toHaveLength(0)
    vi.unstubAllGlobals()
  })
})
