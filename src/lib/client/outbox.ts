'use client'
// Offline outbox. Logging food, drinks, supplements and weight works without a connection:
// the write is stored here (per user, in localStorage), shown at once in the day it belongs to
// (marked as pending), and sent when the connection is back. Every write carries an
// Idempotency-Key from its first attempt, so a retry never logs anything twice.
import { apiFetch } from './transport'
import { nutrientsFor, sumNutrients } from '@/lib/nutrients/calc'
import { VOLUME_UNITS } from '@/lib/nutrients/units'
import type { NutrientMap } from '@/lib/nutrients/registry'
import type { Day, Entry, StackItem } from './types'

export type Preview =
  | { kind: 'entry'; date: string; mealSlot: string; name: string; brand?: string | null; amount: number; unit: string; nutrients: NutrientMap; ml?: number }
  | { kind: 'remove'; id: string }
  | { kind: 'duplicate'; id: string }
  | { kind: 'patch'; id: string; amount?: number; unit?: string; mealSlot?: string }
  | { kind: 'intake'; date: string; supplementId: string; time?: string }

export interface Op {
  id: string
  method: string
  path: string
  body?: unknown
  at: number
  preview?: Preview
  /** a short name for messages: "Banane" */
  label?: string
  /** on its way to the server right now (from this or another tab) */
  sending?: boolean
}

export const PENDING = 'pending:'

/** Writes that may wait for the connection. Everything else (settings, targets) needs it. */
const QUEUEABLE: [string, RegExp][] = [
  ['POST', /^\/api\/v1\/diary\/entries$/],
  ['PATCH', /^\/api\/v1\/diary\/entries\/[^/]+$/],
  ['DELETE', /^\/api\/v1\/diary\/entries\/[^/]+$/],
  ['POST', /^\/api\/v1\/diary\/entries\/[^/]+\/duplicate$/],
  ['POST', /^\/api\/v1\/diary\/copy$/],
  ['POST', /^\/api\/v1\/intakes$/],
  ['DELETE', /^\/api\/v1\/intakes\/[^/]+$/],
  ['POST', /^\/api\/v1\/body-weights$/],
]
export const queueable = (method: string, path: string) => QUEUEABLE.some(([m, r]) => m === method && r.test(path))

// ------------------------------------------------------------------ storage --
// The queue lives in localStorage and is re-read before every change and every send, so two
// tabs never overwrite each other's writes; sending runs under a Web Lock, so only one tab
// sends at a time.

let user: string | null = null
let ops: Op[] = []
/** pending entry (op id) -> the id the server gave it, for writes made after it was sent */
let ids: Record<string, string> = {}
let syncing = false
let lastError: string | null = null
const subs = new Set<() => void>()
const key = () => `on-outbox:${user}`
const idsKey = () => `on-outbox-ids:${user}`

function load() {
  try {
    ops = user ? (JSON.parse(localStorage.getItem(key()) ?? '[]') as Op[]) : []
    ids = user ? (JSON.parse(localStorage.getItem(idsKey()) ?? '{}') as Record<string, string>) : {}
  } catch {
    // unreadable storage: keep what this tab has
  }
}
function publish() {
  snap = { pending: ops.length, syncing, error: lastError }
  subs.forEach((f) => f())
}
function save() {
  try {
    if (user) {
      localStorage.setItem(key(), JSON.stringify(ops))
      const keys = Object.keys(ids)
      if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) delete ids[k]
      localStorage.setItem(idsKey(), JSON.stringify(ids))
    }
  } catch {
    // storage full or blocked: the queue still lives for this session
  }
  publish()
}

export function setOutboxUser(id: string | null) {
  if (id === user) return
  user = id
  ops = []
  ids = {}
  load()
  publish()
  if (ops.length) void flush()
}
export const outboxReady = () => user !== null
export const pendingOps = () => ops

/** The id of a still-waiting entry in a path like /diary/entries/pending:abc, or null. */
function pendingTarget(path: string): string | null {
  const t = /\/diary\/entries\/([^/]+)/.exec(path)?.[1]
  if (!t) return null
  const d = decodeURIComponent(t)
  return d.startsWith(PENDING) ? d.slice(PENDING.length) : null
}
/** Point writes about a pending entry at the id the server gave it. */
function retarget(op: Op, opId: string, serverId: string): Op {
  const path = op.path.replace(encodeURIComponent(PENDING + opId), serverId).replace(PENDING + opId, serverId)
  const p = op.preview && 'id' in op.preview && op.preview.id === PENDING + opId ? { ...op.preview, id: serverId } : op.preview
  return { ...op, path, preview: p as Preview | undefined }
}

// ------------------------------------------------------------------ enqueue --

/**
 * Store a write for later. A write about an entry that is itself still waiting changes that
 * entry's queued request, unless it is being sent right now: then it waits behind it and is
 * pointed at the server's id once that is known.
 */
export function enqueue(op: Op): unknown {
  load()
  const waiting = pendingTarget(op.path)
  if (waiting) {
    const orig = ops.find((o) => o.id === waiting)
    if (orig && !orig.sending) {
      if (op.method === 'DELETE') ops = ops.filter((o) => o.id !== orig.id)
      else if (op.method === 'PATCH') {
        const b = op.body as { amount?: number; unit?: string; mealSlot?: string; date?: string }
        const p = orig.preview?.kind === 'entry' ? orig.preview : null
        if (p && b.amount && p.amount && (b.unit ?? p.unit) === p.unit) p.nutrients = scale(p.nutrients, b.amount / p.amount)
        orig.body = { ...(orig.body as Record<string, unknown>), ...b }
        if (p) Object.assign(p, { amount: b.amount ?? p.amount, unit: b.unit ?? p.unit, mealSlot: b.mealSlot ?? p.mealSlot, date: b.date ?? p.date })
      } else if (op.path.endsWith('/duplicate')) {
        ops.push({ ...orig, id: op.id, at: op.at, preview: orig.preview && { ...orig.preview } })
      }
      save()
      return { queued: true }
    }
    if (ids[waiting]) op = retarget(op, waiting, ids[waiting])
    else if (!orig) return { queued: true } // its request was refused: nothing left to change
  }
  // taken now, sent later: a count in between has this dose out of its amount already
  if (op.method === 'POST' && op.path === '/api/v1/intakes') op = { ...op, body: { takenAt: new Date(op.at).toISOString(), ...(op.body as object) } }
  ops.push(op)
  save()
  return synthetic(op)
}

/** What the caller gets back instead of the server's answer. */
function synthetic(op: Op) {
  const p = op.preview
  if (p?.kind === 'entry') return { queued: true, entry: pendingEntry(op.id, p) }
  return { queued: true }
}

function scale(n: NutrientMap, f: number): NutrientMap {
  const out: NutrientMap = {}
  for (const [k, v] of Object.entries(n)) if (typeof v === 'number') out[k as keyof NutrientMap] = v * f
  return out
}

/** A preview for a new diary entry, worked out from the request body where it can be. */
export function entryPreview(body: Record<string, unknown>, extra?: { name?: string; nutrients?: NutrientMap }): Preview | undefined {
  const date = body.date as string
  const mealSlot = body.mealSlot as string
  const amount = Number(body.amount)
  const unit = String(body.unit)
  const custom = body.custom as { name: string; nutrients: NutrientMap } | undefined
  const snap = body.snapshot as { name: string; brand?: string | null; basisUnit: 'g' | 'ml' | 'serving'; nutrients: NutrientMap; servings?: never[]; defaultServingId?: string | null } | undefined
  let nutrients = extra?.nutrients
  let name = extra?.name
  // a drink logged as "1 glass" or "1 can" counts toward the water goal right away, not only
  // once the server has answered: the ml come from the unit or from the serving's size
  let ml: number | undefined = (VOLUME_UNITS as Record<string, number>)[unit] ? amount * (VOLUME_UNITS as Record<string, number>)[unit] : undefined
  if (custom) {
    nutrients ??= scale(custom.nutrients, amount)
    name ??= custom.name
  } else if (snap) {
    try {
      const r = nutrientsFor({ basisUnit: snap.basisUnit, nutrients: snap.nutrients, servings: snap.servings ?? [], defaultServingId: snap.defaultServingId ?? null }, { amount, unit })
      nutrients ??= r.nutrients
      if (ml === undefined && r.equivalent?.unit === 'ml') ml = r.equivalent.quantity
    } catch {
      nutrients ??= {}
    }
    name ??= snap.name
  }
  if (!date || !mealSlot || !name) return undefined
  return { kind: 'entry', date, mealSlot, name, brand: snap?.brand ?? null, amount, unit, nutrients: nutrients ?? {}, ml }
}

function pendingEntry(id: string, p: Extract<Preview, { kind: 'entry' }>): Entry & { ml: number; pending: true } {
  return {
    id: PENDING + id,
    date: p.date,
    mealSlot: p.mealSlot,
    foodId: null,
    recipeId: null,
    sourceKind: 'pending',
    name: p.name,
    brand: p.brand ?? null,
    amount: p.amount,
    unit: p.unit,
    equivalentQuantity: null,
    equivalentUnit: null,
    nutrients: p.nutrients,
    nutrientFlags: {},
    estimated: false,
    snapshot: { foodId: null, source: 'pending', name: p.name, brand: p.brand ?? null, basisUnit: 'serving', nutrients: p.nutrients, flags: {}, density: null, servings: [], defaultServingId: null },
    ml: p.ml ?? 0,
    pending: true,
  } as unknown as Entry & { ml: number; pending: true }
}

// ----------------------------------------------------------------- overlays --

/** The cached answer for `path` with the waiting writes applied on top. */
export function overlay(path: string, data: unknown): unknown {
  if (!ops.length || !data) return data
  const day = /^\/api\/v1\/diary\/(\d{4}-\d{2}-\d{2})$/.exec(path)
  if (day) return overlayDay(data as Day)
  const stack = /^\/api\/v1\/stack\?date=(\d{4}-\d{2}-\d{2})/.exec(path)
  if (stack) return overlayStack(data as { items: StackItem[] }, stack[1])
  return data
}

function overlayDay(src: Day): Day {
  const meals = src.meals.map((m) => ({ ...m, entries: [...m.entries] }))
  let drinks = [...src.drinks.entries]
  let changed = false
  const find = (id: string) => meals.flatMap((m) => m.entries).find((e) => e.id === id) ?? drinks.find((e) => e.id === id)
  const put = (e: Entry & { ml?: number }) => {
    if (e.mealSlot === 'drinks') drinks.push({ ...e, ml: e.ml ?? (e.unit === 'ml' ? e.amount : 0) })
    else {
      let m = meals.find((x) => x.id === e.mealSlot)
      if (!m) meals.push((m = { id: e.mealSlot, name: e.mealSlot, entries: [], subtotal: src.meals[0]?.subtotal }))
      m.entries.push(e)
    }
  }
  for (const op of ops) {
    const p = op.preview
    if (!p) continue
    if (p.kind === 'entry' && p.date === src.date) {
      put(pendingEntry(op.id, p))
      changed = true
    } else if (p.kind === 'remove') {
      const before = drinks.length + meals.reduce((a, m) => a + m.entries.length, 0)
      for (const m of meals) m.entries = m.entries.filter((e) => e.id !== p.id)
      drinks = drinks.filter((e) => e.id !== p.id)
      changed ||= before !== drinks.length + meals.reduce((a, m) => a + m.entries.length, 0)
    } else if (p.kind === 'duplicate') {
      const e = find(p.id)
      if (e) {
        put({ ...e, id: PENDING + op.id, pending: true } as Entry)
        changed = true
      }
    } else if (p.kind === 'patch') {
      const e = find(p.id)
      if (e) {
        const f = p.amount && (p.unit ?? e.unit) === e.unit ? p.amount / e.amount : 1
        const next = { ...e, amount: p.amount ?? e.amount, nutrients: scale(e.nutrients, f), pending: true } as Entry & { ml?: number }
        if ('ml' in e) next.ml = (e as { ml: number }).ml * f
        for (const m of meals) m.entries = m.entries.map((x) => (x.id === e.id ? next : x))
        drinks = drinks.map((x) => (x.id === e.id ? (next as typeof x) : x))
        changed = true
      }
    }
  }
  if (!changed) return src
  const sum = (list: Entry[]) => sumNutrients(list.map((e) => ({ nutrients: e.nutrients, flags: e.nutrientFlags })))
  const all = [...meals.flatMap((m) => m.entries), ...drinks]
  const food = sum(all)
  const combined = { ...food, totals: { ...food.totals } }
  for (const [code, v] of Object.entries(src.totals.supplements.totals)) {
    const k = code as keyof typeof combined.totals
    combined.totals[k] = (combined.totals[k] ?? 0) + (v as number)
  }
  return {
    ...src,
    meals: meals.map((m) => ({ ...m, subtotal: sum(m.entries) })),
    // like the server: alcoholic drinks do not count toward the water goal
    // what was drunk with a meal is the server's sum: it stays as it was until the next load
    drinks: { entries: drinks, ml: Math.round(drinks.reduce((a, e) => a + ((e.nutrients.alcohol ?? 0) > 0 ? 0 : (e.ml ?? 0)), 0)) + (src.drinks.mealMl ?? 0), mealMl: src.drinks.mealMl, subtotal: sum(drinks) },
    totals: { ...src.totals, food, combined },
  }
}

function overlayStack(src: { items: StackItem[] }, date: string) {
  const taken = ops.flatMap((o) => (o.preview?.kind === 'intake' && o.preview.date === date ? [o.preview] : []))
  if (!taken.length) return src
  return {
    ...src,
    items: src.items.map((i) => {
      const mine = taken.filter((x) => x.supplementId === i.supplementId)
      if (!mine.length) return i
      const doses = i.today.doses.map((d) => ({ ...d }))
      for (const x of mine) {
        const d = doses.find((d) => !d.taken && (!x.time || d.time === x.time)) ?? doses.find((d) => !d.taken)
        if (d) d.taken = true
      }
      return { ...i, today: { ...i.today, doses, intakeCount: i.today.intakeCount + mine.length } }
    }),
  }
}

// -------------------------------------------------------------------- flush --

let retryAt = 0
let backoff = 5000
let onSynced: (() => void) | null = null
let onFailed: ((label: string, message: string) => void) | null = null
export function onOutbox(synced: () => void, failed: (label: string, message: string) => void) {
  onSynced = synced
  onFailed = failed
}

/** Send what is waiting, oldest first. Stops at the first network problem and tries again later. */
export async function flush(force = false): Promise<void> {
  if (syncing || !user) return
  load()
  if (!ops.length) return
  if (!force && Date.now() < retryAt) return
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return
  const locks = typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManager }).locks : undefined
  if (locks) await locks.request(`on-outbox:${user}`, { ifAvailable: true }, (lock) => (lock ? send() : undefined))
  else await send()
}

async function send(): Promise<void> {
  syncing = true
  lastError = null
  publish()
  let sent = 0
  const later = () => {
    retryAt = Date.now() + backoff
    // try again on its own once the wait is over, not only on the next 20 s tick
    setTimeout(() => void flush(), backoff + 50)
    backoff = Math.min(backoff * 2, 120_000)
  }
  const release = (id: string) => {
    load()
    ops = ops.map((o) => (o.id === id ? { ...o, sending: false } : o))
    save()
  }
  try {
    for (;;) {
      load()
      let op = ops[0]
      if (!op) break
      // a write about an entry that was sent meanwhile: use its real id, or drop it if it never made it
      const waiting = pendingTarget(op.path)
      if (waiting) {
        if (!ids[waiting]) {
          ops = ops.filter((o) => o.id !== op.id)
          save()
          continue
        }
        op = retarget(op, waiting, ids[waiting])
      }
      ops = ops.map((o) => (o.id === op.id ? { ...op, sending: true } : o))
      save()
      let res: Response
      try {
        res = await apiFetch(op.path, {
          method: op.method,
          headers: { accept: 'application/json', 'idempotency-key': op.id, 'x-outbox-user': user ?? '', ...(op.body !== undefined ? { 'content-type': 'application/json' } : {}) },
          body: op.body !== undefined ? JSON.stringify(op.body) : undefined,
          credentials: 'same-origin',
          signal: AbortSignal.timeout(15000),
        })
      } catch {
        release(op.id)
        later()
        return
      }
      const data = (await res.json().catch(() => null)) as { entry?: { id?: string }; error?: { code?: string; message?: string } } | null
      const code = data?.error?.code
      // signed out, or signed in as someone else in another tab: keep it for its own account
      if (res.status === 401 || code === 'wrong_account') {
        release(op.id)
        return
      }
      if (res.status >= 500 || res.status === 429 || code === 'in_progress') {
        lastError = `HTTP ${res.status}`
        release(op.id)
        later()
        return
      }
      load()
      ops = ops.filter((o) => o.id !== op.id)
      const created = res.ok ? data?.entry?.id : undefined
      if (created) {
        ids[op.id] = created
        ops = ops.map((o) => (pendingTarget(o.path) === op.id || (o.preview && 'id' in o.preview && o.preview.id === PENDING + op.id) ? retarget(o, op.id, created) : o))
      }
      // a delete of something already gone is done, so is a dose already logged (from a
      // notification); any other refusal will not get better by retrying
      if (!res.ok && !(op.method === 'DELETE' && res.status === 404) && code !== 'already_taken') onFailed?.(op.label ?? '', data?.error?.message ?? `HTTP ${res.status}`)
      sent++
      save()
    }
    backoff = 5000
  } finally {
    syncing = false
    publish()
    if (sent) onSynced?.()
  }
}

if (typeof window !== 'undefined') {
  // another tab changed the queue: show it here too
  window.addEventListener('storage', (e) => {
    if (user && (e.key === key() || e.key === idsKey())) {
      load()
      publish()
    }
  })
  window.addEventListener('online', () => void flush(true))
  window.addEventListener('focus', () => void flush())
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && void flush())
  setInterval(() => void flush(), 20_000)
}

// -------------------------------------------------------------------- state --

let snap = { pending: 0, syncing: false, error: null as string | null }
export const outboxSnapshot = () => snap
export function subscribeOutbox(cb: () => void) {
  subs.add(cb)
  return () => {
    subs.delete(cb)
  }
}
