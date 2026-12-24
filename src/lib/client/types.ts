// Shapes of API responses as the UI uses them.
import type { Stock, StockUnit } from '@/modules/supplements/stock'
import type { NutrientCode, NutrientFlags, NutrientMap } from '@/lib/nutrients/registry'
import type { Serving } from '@/lib/nutrients/calc'

export interface User {
  id: string
  email: string
  displayName: string
  role: 'user' | 'admin'
  locale: string
  unitSystem: 'metric' | 'imperial'
  energyUnit: 'kcal' | 'kj'
  theme: 'system' | 'dark' | 'light'
  settings: {
    mealSlots: { id: string; name: string }[]
    photoRetentionDays: number
    aiPhotoConsent: boolean
    showMicronutrients: string[]
    onboarded?: boolean
    targetWeightKg?: number | null
    nutrientRefs?: Partial<Record<string, number>>
    mealSplit?: { enabled: boolean; pct: Record<string, number> }
    allergens?: string[]
    seenNews?: string
    accent?: string
    today?: { order: string[]; hidden: string[] } | null
    /** lib/overviewLayout.ts */
    overview?: { tiles: string[]; more?: string[]; compact?: false } | null
    stats?: { order: string[]; hidden: string[] } | null
    offCountry?: string | null
    mealPlan?: { id: string; mealId: string; slot: string; days: number[] }[]
    quietHours?: { enabled: boolean; from: string; to: string }
    proteinNudge?: { enabled: boolean; time: string }
    weighInReminder?: { enabled: boolean; time: string }
    timezone?: string
    waterReminders?: { enabled: boolean; from: string; to: string; everyMin: number }
    supplementReminders?: boolean
    restockReminders?: boolean
    weeklySummary?: boolean
    gettingStartedDone?: boolean
    logReminder?: { enabled: boolean; time: string }
    fasting?: { enabled: boolean; goalHours: number; startedAt: string | null; past: { start: string; end: string }[] }
    dayTargets?: { enabled: boolean; source: 'weekdays' | 'opengym' | 'custom'; weekdays: number[]; extraKcal: number; perDay?: number[] }
    daySwaps?: Record<string, 'train' | 'rest'>
    checkIn?: { kgPerWeek?: number; pctPerWeek?: number; paused?: boolean; taper?: boolean }
    dayStartHour?: number
    macroPerKg?: { protein?: number; fat?: number } | null
    targetWeightSource?: 'opengym' | 'manual'
    rings?: { metric: 'energy' | 'protein' | 'carbohydrate' | 'fat' | 'fibre' | 'water' | 'supplements'; color: string }[]
    profile?: { goal: 'lose' | 'maintain' | 'gain' | 'recomp'; pace?: 'easy' | 'normal' | 'fast'; sex: 'male' | 'female' | 'other'; calcAs?: 'male' | 'female'; birthYear: number; heightCm: number; everyday: 'sitting' | 'mixed' | 'active'; trainingDays: number; restingKcal?: number }
  }
}

export interface Food {
  id: string
  source: 'usda' | 'off' | 'swiss' | 'tfda' | 'csv' | 'user'
  sourceId: string
  name: string
  brand: string | null
  category: string | null
  barcode: string | null
  basisUnit: 'g' | 'ml' | 'serving'
  nutrients: NutrientMap
  nutrientFlags: NutrientFlags
  scores?: { nutriscore?: string; nova?: number; allergens?: string[]; traces?: string[] }
  names?: Partial<Record<string, string>>
  density: number | null
  servings: Serving[]
  defaultServingId: string | null
  packageQuantity: number | null
  packageUnit: 'g' | 'ml' | null
  ingredientsText: string | null
  imageUrl: string | null
  imageLicense: string | null
  license: string
  attribution: string
  sourceUrl: string | null
  completeness: number
  qualityFlags: string[]
  status: 'active' | 'pending' | 'rejected'
  /** who added it (own products: source 'user') */
  createdBy?: string | null
  createdAt: string
  updatedAt: string
  /** recent foods: the portion logged last */
  last?: { amount: number; unit: string; mealSlot: string }
  /** how many times it was logged lately (the "Most often" list) */
  times?: number
}

export interface Totals {
  totals: NutrientMap
  flags: NutrientFlags
  missing: Partial<Record<NutrientCode, number>>
  count: number
}

export interface Entry {
  id: string
  /** logged offline, not sent yet (see outbox.ts) */
  pending?: boolean
  date: string
  mealSlot: string
  foodId: string | null
  recipeId: string | null
  /** the saved meal it came from (a planned meal is eaten when one is there) */
  savedMealId?: string | null
  sourceKind: string
  name: string
  brand: string | null
  amount: number
  unit: string
  equivalentQuantity: number | null
  equivalentUnit: 'g' | 'ml' | null
  nutrients: NutrientMap
  nutrientFlags: NutrientFlags
  snapshot: {
    foodId: string | null
    source: string
    name: string
    brand: string | null
    basisUnit: 'g' | 'ml' | 'serving'
    nutrients: NutrientMap
    flags: NutrientFlags
    density: number | null
    servings: Serving[]
    defaultServingId: string | null
    packageQuantity: { quantity: number; unit: 'g' | 'ml' } | null
    license: string | null
    attribution: string | null
  }
  estimated: boolean
  note: string | null
}

export interface Intake {
  id: string
  supplementId: string | null
  date: string
  takenAt: string
  scheduledTime: string | null
  servings: number
  countsTowardTotals: boolean
  nutrients: NutrientMap
  snapshot: { name: string; brand: string | null; servingQuantity: number; servingUnit: string; ingredients: SupplementIngredient[] }
}

export interface Day {
  date: string
  meals: { id: string; name: string; entries: Entry[]; subtotal: Totals }[]
  /** `ml` counts toward the water goal; `mealMl` of it was drunk with a meal, not logged under Drinks */
  drinks: { entries: (Entry & { ml: number })[]; ml: number; mealMl?: number; subtotal: Totals }
  supplementIntakes: Intake[]
  totals: { food: Totals; supplements: Totals; combined: Totals }
  possibleDoubleCount: string[]
  note?: string | null
}

export interface SupplementIngredient {
  id?: string
  name: string
  amount: number | null
  unit: string | null
  form: string | null
  amountBasis: 'nutrient' | 'compound' | 'ingredient'
  nutrientCode: string | null
  elementalAmount: number | null
  elementalSource: 'declared' | 'calculated' | null
  notes?: string | null
}

export interface Supplement {
  id: string
  ownerId: string | null
  source: 'dsld' | 'user' | 'off'
  sourceId: string
  brand: string | null
  name: string
  category: string
  form: string
  servingQuantity: number
  servingUnit: string
  servingWeightG: number | null
  servingsPerContainer: number | null
  barcode: string | null
  license: string
  attribution: string
  sourceUrl: string | null
  ingredients: SupplementIngredient[]
}

export interface StockEvent {
  id: string
  kind: 'count' | 'restock' | 'switch' | 'carry' | 'stop'
  supplementName: string | null
  stockAmount: number | null
  unit: StockUnit | null
  containerAmount: number | null
  containers: number | null
  at: string
}

export interface StackItem {
  id: string
  supplementId: string
  schedule: { times: string[]; days: number[]; servings: number } | null
  favourite: boolean
  countsTowardTotals: boolean
  notes: string | null
  active: boolean
  stockAutoDeduct: boolean
  restockLeadDays: number
  buyUrl: string | null
  supplement: Supplement
  today: { doses: { time: string; servings: number; taken: boolean }[]; intakeCount: number }
  /** null while the stock is not tracked */
  stock: (Stock & { packAmount: number | null }) | null
}

export type Targets = Partial<Record<'energy' | 'protein' | 'carbohydrate' | 'fat' | 'fibre' | 'sugars' | 'sodium' | 'water', number>>
