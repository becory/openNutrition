// Spreadsheet-friendly exports next to the full JSON one: one CSV per kind of record, nutrients as
// columns in canonical units, empty cell = unknown (never 0).
import { asc, eq } from 'drizzle-orm'
import type { Db } from '@/db'
import { bodyMeasurements, bodyWeights, dayNotes, diaryEntries, supplementIntakes, supplements, supplementStockEvents, userSupplements } from '@/db/schema'
import { NUTRIENT_BY_CODE, NUTRIENT_CODES, type NutrientCode, type NutrientMap } from '@/lib/nutrients/registry'
import type { User } from '@/server/session'

export const CSV_KINDS = ['diary', 'weights', 'intakes', 'stock', 'measurements', 'notes'] as const
export type CsvKind = (typeof CSV_KINDS)[number]

type Cell = string | number | boolean | null | undefined

/** RFC 4180: quote when needed; a leading = + - @ gets a ' so spreadsheets don't run it as a formula. */
export function csvCell(v: Cell): string {
  if (v === null || v === undefined) return ''
  let s = typeof v === 'number' ? String(Math.round(v * 1000) / 1000) : String(v)
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = "'" + s
  return /[",\r\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function toCsv(rows: Cell[][]): string {
  return rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n'
}

/** Only the nutrients that occur somewhere, in registry order, so the sheet stays readable. */
function nutrientColumns(maps: NutrientMap[]): NutrientCode[] {
  const seen = new Set<string>()
  for (const m of maps) for (const k of Object.keys(m)) seen.add(k)
  return NUTRIENT_CODES.filter((c) => seen.has(c))
}

export async function exportCsv(db: Db, user: User, kind: CsvKind): Promise<string> {
  const uid = user.id
  if (kind === 'weights') {
    const rows = await db.select().from(bodyWeights).where(eq(bodyWeights.userId, uid)).orderBy(asc(bodyWeights.date))
    return toCsv([['date', 'weight_kg', 'source', 'note'], ...rows.map((r) => [r.date, r.weightKg, r.source, r.note])])
  }
  if (kind === 'measurements') {
    const rows = await db.select().from(bodyMeasurements).where(eq(bodyMeasurements.userId, uid)).orderBy(asc(bodyMeasurements.date), asc(bodyMeasurements.kind))
    return toCsv([['date', 'kind', 'value', 'unit'], ...rows.map((r) => [r.date, r.kind, r.value, r.kind === 'bodyFat' ? '%' : 'cm'])])
  }
  if (kind === 'notes') {
    const rows = await db.select().from(dayNotes).where(eq(dayNotes.userId, uid)).orderBy(asc(dayNotes.date))
    return toCsv([['date', 'note'], ...rows.map((r) => [r.date, r.text])])
  }
  if (kind === 'stock') {
    const rows = await db
      .select({ e: supplementStockEvents, name: supplements.name })
      .from(supplementStockEvents)
      .innerJoin(userSupplements, eq(userSupplements.id, supplementStockEvents.userSupplementId))
      .leftJoin(supplements, eq(supplements.id, supplementStockEvents.supplementId))
      .where(eq(userSupplements.userId, uid))
      .orderBy(asc(supplementStockEvents.at), asc(supplementStockEvents.seq))
    return toCsv([
      ['at', 'supplement', 'event', 'left', 'unit', 'pack_size', 'packs'],
      ...rows.map(({ e, name }) => [e.at.toISOString(), name, e.kind, e.stockAmount, e.unit, e.containerAmount, e.containers]),
    ])
  }
  if (kind === 'intakes') {
    const rows = await db.select().from(supplementIntakes).where(eq(supplementIntakes.userId, uid)).orderBy(asc(supplementIntakes.date), asc(supplementIntakes.takenAt))
    const cols = nutrientColumns(rows.map((r) => r.nutrients))
    return toCsv([
      ['date', 'taken_at', 'supplement', 'servings', 'scheduled_time', ...cols.map(head)],
      ...rows.map((r) => [r.date, r.takenAt.toISOString(), r.snapshot?.name, r.servings, r.scheduledTime, ...cols.map((c) => r.nutrients[c])]),
    ])
  }
  const rows = await db.select().from(diaryEntries).where(eq(diaryEntries.userId, uid)).orderBy(asc(diaryEntries.date), asc(diaryEntries.mealSlot), asc(diaryEntries.position))
  const cols = nutrientColumns(rows.map((r) => r.nutrients))
  return toCsv([
    ['date', 'meal', 'name', 'brand', 'amount', 'unit', 'grams_or_ml', 'estimated', ...cols.map(head)],
    ...rows.map((r) => [r.date, r.mealSlot, r.name, r.brand, r.amount, unitLabel(r.unit, r.snapshot?.servings), r.equivalentQuantity, r.estimated, ...cols.map((c) => r.nutrients[c])]),
  ])
}

function unitLabel(unit: string, servings: { id: string; label: string }[] | undefined): string {
  if (!unit.startsWith('serving:')) return unit
  return servings?.find((s) => `serving:${s.id}` === unit)?.label ?? 'serving'
}

function head(code: NutrientCode): string {
  const d = NUTRIENT_BY_CODE[code]
  return `${code}_${d.unit === 'µg' ? 'ug' : d.unit}`
}
