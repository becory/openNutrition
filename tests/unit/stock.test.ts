// What is left of a supplement and when it runs out (modules/supplements/stock.ts).
import { describe, expect, it } from 'vitest'
import { translator } from '@/i18n/all'
import { stockWithBase, computeStock, perServing, restockListText, restockText, type StockInput, type StockIntake } from '@/modules/supplements/stock'

const creatine = { servingQuantity: 5, servingUnit: 'g', servingWeightG: 5 }
const taken = (at: string, extra: Partial<StockIntake> = {}): StockIntake => ({ ...creatine, date: at.slice(0, 10), takenAt: new Date(at), scheduledTime: null, servings: 1, ...extra })
const input = (o: Partial<StockInput> = {}): StockInput => ({
  event: { kind: 'count', stockAmount: 100, unit: 'g', at: new Date('2026-05-01T12:00:00Z') },
  product: creatine,
  schedule: { times: ['08:00'], days: [], servings: 1 },
  active: true,
  autoDeduct: false,
  leadDays: 7,
  intakes: [],
  now: new Date('2026-05-04T12:00:00Z'),
  timeZone: 'UTC',
  ...o,
})
const left = (o: Partial<StockInput> = {}) => computeStock(input(o))!.remaining

describe('the unit of the stock', () => {
  it('follows the serving unit, and a scoop needs its weight', () => {
    const u = (servingUnit: string, servingQuantity = 2, servingWeightG: number | null = null) => perServing({ servingUnit, servingQuantity, servingWeightG })
    expect(u('g', 5)).toEqual({ unit: 'g', amount: 5 })
    expect(u('ml', 10)).toEqual({ unit: 'ml', amount: 10 })
    for (const c of ['capsule', 'Tablets', 'softgel', 'gummy', 'gummies']) expect(u(c), c).toEqual({ unit: 'count', amount: 2 })
    expect(u('scoop', 1, 26)).toEqual({ unit: 'g', amount: 26 })
    expect(u('scoop', 2)).toEqual({ unit: 'serving', amount: 1 })
  })
})

describe('what is left', () => {
  it('is not tracked without an event or after a stop', () => {
    expect(computeStock(input({ event: null }))).toBeNull()
    expect(computeStock(input({ event: { kind: 'stop', stockAmount: null, unit: null, at: new Date() } }))).toBeNull()
  })
  it('takes out the intakes after the event, by when they were taken', () => {
    const intakes = [taken('2026-05-01T11:59:00Z'), taken('2026-05-02T08:00:00Z'), taken('2026-05-03T08:00:00Z', { servings: 2 })]
    expect(left({ intakes })).toBe(85)
    // deleting one gives it back
    expect(left({ intakes: intakes.slice(0, 2) })).toBe(95)
  })
  it('measures an old intake by its own label', () => {
    expect(left({ intakes: [taken('2026-05-02T08:00:00Z', { servingQuantity: 3, servingWeightG: 3 })] })).toBe(97)
  })
  it('deducts planned doses by themselves, a logged one only once', () => {
    // 08:00 on the 2nd, 3rd and 4th
    expect(left({ autoDeduct: true })).toBe(85)
    expect(left({ autoDeduct: true, intakes: [taken('2026-05-03T09:30:00Z', { scheduledTime: '08:00' })] })).toBe(85)
    // an extra one on top
    expect(left({ autoDeduct: true, intakes: [taken('2026-05-03T09:30:00Z')] })).toBe(80)
    expect(left({ autoDeduct: true, active: false })).toBe(100)
  })
  it('does not take a dose out twice when it is logged late, after the event it was already deducted for', () => {
    const late = [taken('2026-05-01T13:00:00Z', { scheduledTime: '08:00' })]
    // counted at 105 the day before, the dose of the 1st went by itself, then an event at noon
    const event = { ...input().event!, kind: 'carry', baseAmount: 105, baseAt: new Date('2026-04-30T12:00:00Z'), autoSlots: { '2026-05-01 08:00': 5 } }
    for (const autoDeduct of [true, false]) expect(left({ autoDeduct, event, intakes: late })).toBe(autoDeduct ? 85 : 100)
    // logged with more than was planned: what was really taken counts
    expect(left({ event, intakes: [taken('2026-05-01T13:00:00Z', { scheduledTime: '08:00', servings: 3 })] })).toBe(90)
    // a count never deducted it: tapping Take after counting does
    for (const autoDeduct of [true, false]) expect(left({ autoDeduct, intakes: late })).toBe(autoDeduct ? 80 : 95)
  })
  it('settles what is older than a month into the base of the next event, and keeps the rest open', () => {
    const o = input({ autoDeduct: true, event: { ...input().event!, at: new Date('2026-03-01T12:00:00Z') }, intakes: [taken('2026-03-10T09:00:00Z', { scheduledTime: '08:00', servings: 2 }), taken('2026-05-02T09:00:00Z')] })
    const { stock, base } = stockWithBase({ ...o, event: { ...o.event!, stockAmount: 1000 } })!
    // 64 doses by themselves (2 March to 4 May), one of them logged as two, and one extra
    expect(stock.remaining).toBe(1000 - 66 * 5)
    expect(base.baseAt).toEqual(new Date('2026-04-03T12:00:00Z'))
    expect(Object.keys(base.autoSlots)).toHaveLength(31)
    expect(base.baseAmount - 32 * 5).toBe(stock.remaining)
  })
  it('covers a planned time that was logged ahead of the count', () => {
    const at = new Date('2026-05-04T07:55:00Z')
    expect(left({ autoDeduct: true, event: { kind: 'count', stockAmount: 50, unit: 'g', at }, intakes: [taken('2026-05-04T07:50:00Z', { scheduledTime: '08:00' })] })).toBe(50)
  })
  it('reads planned times on the clock of the person', () => {
    const o = { autoDeduct: true, event: { kind: 'count', stockAmount: 100, unit: 'g' as const, at: new Date('2026-05-04T00:30:00Z') }, now: new Date('2026-05-04T07:00:00Z') }
    // 07:00 in UTC, but 15:00 in Taipei; the count was at 08:30 there, after the dose
    expect(left(o)).toBe(100)
    expect(left({ ...o, event: { ...o.event, at: new Date('2026-05-03T23:30:00Z') }, timeZone: 'Asia/Taipei' })).toBe(95)
    expect(left({ ...o, timeZone: 'Asia/Taipei' })).toBe(100)
  })
  it('puts a dose after midnight on the day before when the day starts later', () => {
    // Monday only, 01:30, day starts at 4: it is taken on Tuesday 01:30 by the clock
    const o = { autoDeduct: true, dayStartHour: 4, schedule: { times: ['01:30'], days: [1], servings: 1 }, event: { kind: 'count', stockAmount: 100, unit: 'g' as const, at: new Date('2026-05-03T12:00:00Z') } }
    expect(left({ ...o, now: new Date('2026-05-04T23:00:00Z') })).toBe(100)
    expect(left({ ...o, now: new Date('2026-05-05T02:00:00Z') })).toBe(95)
  })
  it('looks back 400 days at most', () => {
    expect(left({ autoDeduct: true, event: { kind: 'count', stockAmount: 10_000, unit: 'g', at: new Date('2020-01-01T00:00:00Z') } })).toBe(8000)
  })
  it('asks for a recount when the unit changed', () => {
    const s = computeStock(input({ product: { servingQuantity: 2, servingUnit: 'capsule' } }))!
    expect(s).toMatchObject({ unit: 'count', remaining: null, needsRecount: true, dueToBuy: false })
    expect(computeStock(input({ intakes: [taken('2026-05-02T08:00:00Z', { servingUnit: 'capsule' })] }))!.needsRecount).toBe(true)
  })
})

describe('when it runs out', () => {
  it('uses the plan', () => {
    expect(computeStock(input())).toMatchObject({ dailyUse: 5, daysLeft: 20, runOutDate: '2026-05-24', dueToBuy: false })
    const mwf = computeStock(input({ schedule: { times: ['08:00', '20:00'], days: [1, 3, 5], servings: 1 } }))!
    expect(mwf.dailyUse).toBeCloseTo(30 / 7, 2)
    expect(mwf.daysLeft).toBe(23)
  })
  it('without a plan uses the average of 14 days, also from before the event', () => {
    const s = computeStock(input({ schedule: null, intakes: [taken('2026-04-19T08:00:00Z'), taken('2026-04-25T08:00:00Z'), taken('2026-05-02T08:00:00Z', { servings: 6 })] }))!
    expect(s.remaining).toBe(70)
    expect(s.dailyUse).toBe(2.5)
    expect(s.daysLeft).toBe(28)
  })
  it('without a plan does not count the days before the first intake', () => {
    const days = (firstTakenAt: string, intakes: StockIntake[]) => computeStock(input({ schedule: null, firstTakenAt: new Date(firstTakenAt), intakes, event: { kind: 'count', stockAmount: 60, unit: 'g', at: new Date('2026-05-02T06:00:00Z') }, product: { servingQuantity: 1, servingUnit: 'g' } }))!.daysLeft
    const one = (at: string) => taken(at, { servingQuantity: 1 })
    // one day says nothing, however often it was logged; three days do
    expect(days('2026-05-04T08:00:00Z', [one('2026-05-04T08:00:00Z')])).toBeNull()
    expect(days('2026-05-04T08:00:00Z', [one('2026-05-04T08:00:00Z'), one('2026-05-04T08:01:00Z'), one('2026-05-04T08:02:00Z')])).toBeNull()
    expect(days('2026-05-02T08:00:00Z', [one('2026-05-02T08:00:00Z'), one('2026-05-03T08:00:00Z'), one('2026-05-04T08:00:00Z')])).toBe(57)
    // taken for months, but only once in two weeks
    expect(days('2026-01-01T08:00:00Z', [one('2026-05-04T08:00:00Z')])).toBe(826)
  })
  it('says nothing without any use, or while paused', () => {
    expect(computeStock(input({ schedule: null }))).toMatchObject({ remaining: 100, daysLeft: null, runOutDate: null, dueToBuy: false })
    expect(computeStock(input({ active: false, event: { kind: 'count', stockAmount: 1, unit: 'g', at: new Date('2026-05-01T12:00:00Z') } }))).toMatchObject({ remaining: 1, daysLeft: null, dueToBuy: false })
  })
  it('is due to buy at delivery time plus three days', () => {
    const at = new Date('2026-05-01T12:00:00Z')
    const due = (stockAmount: number) => computeStock(input({ event: { kind: 'count', stockAmount, unit: 'g', at } }))!.dueToBuy
    expect(due(55)).toBe(false) // 11 days
    expect(due(50)).toBe(true) // 10 days
  })
  it('can go below zero, and is then used up today', () => {
    expect(computeStock(input({ intakes: [taken('2026-05-02T08:00:00Z', { servings: 30 })] }))).toMatchObject({ remaining: -50, daysLeft: 0, runOutDate: '2026-05-04', dueToBuy: true })
  })
  it('does not lose a day to floating point', () => {
    const p = { servingQuantity: 0.1, servingUnit: 'g' }
    expect(computeStock(input({ product: p, event: { kind: 'count', stockAmount: 0.3, unit: 'g', at: new Date('2026-05-04T11:00:00Z') } }))!.daysLeft).toBe(3)
  })
})

it('says how much is left and for how long', () => {
  const t = translator('zh-Hant')
  expect(restockText(t, 'zh-Hant', '鎂', { remaining: 6, unit: 'count', daysLeft: 3 })).toBe('鎂剩 6 顆，大約 3 天後吃完。')
  expect(restockText(t, 'zh-Hant', '鎂', { remaining: -2, unit: 'count', daysLeft: 0 })).toBe('鎂應該已經吃完了。')
})

it('a reminder about several names the most urgent first, each with its days', () => {
  const of = (name: string, daysLeft: number) => ({ name, stock: { daysLeft } })
  const items = [of('CoQ10', 10), of('D3', 1), of('Zinc', 6), of('Iron', 0)]
  expect(restockListText('en', items)).toBe('Iron 0 days, D3 1 day, Zinc 6 days, CoQ10 10 days')
  expect(restockListText('zh-Hant', items)).toBe('Iron 0 天、D3 1 天、Zinc 6 天、CoQ10 10 天')
  for (const l of ['de', 'fr', 'it', 'es', 'pt', 'vi', 'zh']) expect(restockListText(l, items), l).toMatch(/^Iron 0.+D3 1.+Zinc 6.+CoQ10 10/)
})
