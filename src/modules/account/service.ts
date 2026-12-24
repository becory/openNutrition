import { rm } from 'node:fs/promises'
import { ACCENT_IDS } from '@/lib/accent'
import { cleanToday } from '@/lib/todayLayout'
import { cleanPlan, MAX_PLAN } from '@/lib/mealPlan'
import { offCountryTag } from '@/lib/offCountry'
import { cleanStats } from '@/lib/statsLayout'
import { cleanOverview } from '@/lib/overviewLayout'
import path from 'node:path'
import { and, count, eq, gt, inArray, lte } from 'drizzle-orm'
import { z } from 'zod'
import { DRI_CODES } from '@/lib/nutrients/dri'
import { ALLERGENS } from '@/lib/allergens'
import type { NutrientCode } from '@/lib/nutrients/registry'
import type { Db } from '@/db'
import { checkInvite, claimInvite } from './invites'
import {
  aiAnalyses,
  apiTokens,
  bodyMeasurements,
  dayNotes,
  bodyWeights,
  diaryEntries,
  favouriteFoods,
  foods,
  invites,
  nutritionTargets,
  recentSearches,
  recipeIngredients,
  recipes,
  savedMeals,
  sessions,
  supplementIngredients,
  supplementStockEvents,
  supplementIntakes,
  supplements,
  userSupplements,
  users,
  type MacroTargets,
  type UserSettings,
  userServings,
  checkIns,
  userImports,
  passkeys,
} from '@/db/schema'
import { config } from '@/server/config'
import { HttpError } from '@/server/http'
import { DUMMY_HASH, hashPassword, verifyPassword } from '@/server/password'
import type { User } from '@/server/session'
import { LOCALE_IDS, type Locale } from '@/i18n/locales'

export const DEFAULT_SETTINGS: UserSettings = {
  mealSlots: [
    { id: 'breakfast', name: 'Breakfast' },
    { id: 'lunch', name: 'Lunch' },
    { id: 'dinner', name: 'Dinner' },
    { id: 'snacks', name: 'Snacks' },
  ],
  photoRetentionDays: 0,
  aiPhotoConsent: false,
  showMicronutrients: ['sodium', 'potassium', 'calcium', 'magnesium', 'iron', 'zinc', 'vitamin_c', 'vitamin_d'],
}

const DEFAULT_MEAL_NAMES: Record<string, Record<string, string>> = {
  en: { breakfast: 'Breakfast', lunch: 'Lunch', dinner: 'Dinner', snacks: 'Snacks' },
  de: { breakfast: 'Frühstück', lunch: 'Mittagessen', dinner: 'Abendessen', snacks: 'Snacks' },
  fr: { breakfast: 'Petit-déjeuner', lunch: 'Déjeuner', dinner: 'Dîner', snacks: 'En-cas' },
  it: { breakfast: 'Colazione', lunch: 'Pranzo', dinner: 'Cena', snacks: 'Spuntini' },
  es: { breakfast: 'Desayuno', lunch: 'Almuerzo', dinner: 'Cena', snacks: 'Tentempiés' },
  pt: { breakfast: 'Pequeno-almoço', lunch: 'Almoço', dinner: 'Jantar', snacks: 'Lanches' },
  vi: { breakfast: 'Bữa sáng', lunch: 'Bữa trưa', dinner: 'Bữa tối', snacks: 'Ăn vặt' },
  'zh-Hans': { breakfast: '早餐', lunch: '午餐', dinner: '晚餐', snacks: '加餐' },
  'zh-Hant': { breakfast: '早餐', lunch: '午餐', dinner: '晚餐', snacks: '點心' },
}

/** Default meal names follow the language as long as the user has not renamed them. */
function localizeSlots(slots: UserSettings['mealSlots'], from: string, to: string): UserSettings['mealSlots'] {
  const a = DEFAULT_MEAL_NAMES[from] ?? DEFAULT_MEAL_NAMES.en
  const b = DEFAULT_MEAL_NAMES[to] ?? DEFAULT_MEAL_NAMES.en
  return slots.map((s) => (a[s.id] && a[s.id] === s.name && b[s.id] ? { ...s, name: b[s.id] } : s))
}

export const registerSchema = z.object({
  email: z.email().max(254).transform((e) => e.trim().toLowerCase()),
  password: z.string().min(10, 'Use at least 10 characters').max(256),
  displayName: z.string().trim().min(1).max(60),
  locale: z.enum(LOCALE_IDS).optional(),
  /** needed when registration is closed: a code from the admin */
  invite: z.string().max(64).optional(),
})

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().max(254),
  password: z.string().max(256),
})

export async function register(db: Db, input: z.infer<typeof registerSchema>): Promise<User> {
  // refuse before the slow password hash when this sign-up has no way in anyway
  await registrationGate(db, input.invite)
  return createAccount(db, { email: input.email, displayName: input.displayName, locale: input.locale, invite: input.invite, passwordHash: await hashPassword(input.password) })
}

export type RegistrationMode = 'open' | 'invite' | 'closed'

/**
 * Who may make an account right now. The first account is always allowed (it becomes the admin).
 * After that: everyone when REGISTRATION_OPEN, otherwise only with an invite code. A server that
 * runs without sign-in has its one local user and takes no sign-ups at all.
 */
export async function registrationMode(db: Db): Promise<{ mode: RegistrationMode; first: boolean }> {
  if (!config().LOGIN_REQUIRED) return { mode: 'closed', first: false }
  const [{ n }] = await db.select({ n: count() }).from(users)
  if (n === 0) return { mode: 'open', first: true }
  return { mode: config().REGISTRATION_OPEN ? 'open' : 'invite', first: false }
}

/** Throws unless a sign-up with this invite code (or none) may go ahead. Uses nothing up. */
export async function registrationGate(db: Db, invite?: string): Promise<{ needsInvite: boolean; first: boolean }> {
  const { mode, first } = await registrationMode(db)
  if (mode === 'open') return { needsInvite: false, first }
  if (mode === 'closed') throw new HttpError(403, 'registration_closed', 'Registration is closed on this server')
  if (!invite?.trim()) throw new HttpError(403, 'invite_required', 'This server needs an invite code to sign up')
  await checkInvite(db, invite)
  return { needsInvite: true, first }
}

/** A new account, with a password or (passkey sign-up) without one. The first one administers the server. */
export async function createAccount(db: Db, input: { id?: string; email: string; displayName: string; locale?: Locale; passwordHash: string | null; invite?: string }): Promise<User> {
  const gate = await registrationGate(db, input.invite)
  const existing = await db.select({ id: users.id }).from(users).where(eq(users.email, input.email)).limit(1)
  if (existing[0]) throw new HttpError(409, 'email_taken', 'An account with this email already exists')
  // the invite is used up in the same transaction as the insert: if the account is not created,
  // the code still works, and two people racing for one code cannot both get in
  return db.transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db
    const inviteId = gate.needsInvite ? await claimInvite(tx, input.invite) : null
    const [u] = await tx
      .insert(users)
      .values({
        ...(input.id ? { id: input.id } : {}),
        email: input.email,
        passwordHash: input.passwordHash,
        displayName: input.displayName,
        // the first account on a fresh server administers it (moderation of contributions)
        role: gate.first ? 'admin' : 'user',
        locale: input.locale ?? 'en',
        settings: { ...DEFAULT_SETTINGS, mealSlots: localizeSlots(DEFAULT_SETTINGS.mealSlots, 'en', input.locale ?? 'en') },
      })
      .returning()
    if (inviteId) await tx.update(invites).set({ usedBy: u.id }).where(eq(invites.id, inviteId))
    return u
  })
}

export async function login(db: Db, input: z.infer<typeof loginSchema>): Promise<User> {
  const [u] = await db.select().from(users).where(eq(users.email, input.email)).limit(1)
  const ok = await verifyPassword(input.password, u?.passwordHash ?? DUMMY_HASH)
  if (!u || !ok) throw new HttpError(401, 'invalid_credentials', 'Email or password is wrong')
  return u
}

/** a real clock time, 00:00 to 23:59 */
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/

const mealSlot = z.object({ id: z.string().regex(/^[a-z0-9_-]{1,32}$/), name: z.string().trim().min(1).max(40) })

export const updateMeSchema = z.object({
  displayName: z.string().trim().min(1).max(60).optional(),
  locale: z.enum(LOCALE_IDS).optional(),
  unitSystem: z.enum(['metric', 'imperial']).optional(),
  energyUnit: z.enum(['kcal', 'kj']).optional(),
  theme: z.enum(['system', 'dark', 'light']).optional(),
  settings: z
    .object({
      mealSlots: z.array(mealSlot).min(1).max(10).optional(),
      photoRetentionDays: z.number().int().min(0).max(365).optional(),
      aiPhotoConsent: z.boolean().optional(),
      showMicronutrients: z.array(z.string().max(40)).max(20).optional(),
      onboarded: z.boolean().optional(),
      timezone: z.string().max(60).optional(),
      waterReminders: z
        .object({
          enabled: z.boolean(),
          from: z.string().regex(/^\d{2}:\d{2}$/),
          to: z.string().regex(/^\d{2}:\d{2}$/),
          everyMin: z.number().int().min(30).max(360),
        })
        .optional(),
      supplementReminders: z.boolean().optional(),
      restockReminders: z.boolean().optional(),
      weeklySummary: z.boolean().optional(),
      gettingStartedDone: z.boolean().optional(),
      logReminder: z.object({ enabled: z.boolean(), time: z.string().regex(/^\d{2}:\d{2}$/) }).optional(),
      proteinNudge: z.object({ enabled: z.boolean(), time: z.string().regex(/^\d{2}:\d{2}$/) }).optional(),
      weighInReminder: z.object({ enabled: z.boolean(), time: z.string().regex(/^\d{2}:\d{2}$/) }).optional(),
      fasting: z.object({ enabled: z.boolean(), goalHours: z.number().min(8).max(72), startedAt: z.iso.datetime().nullable(), past: z.array(z.object({ start: z.iso.datetime(), end: z.iso.datetime() })).max(14) }).optional(),
      dayTargets: z.object({ enabled: z.boolean(), source: z.enum(['weekdays', 'opengym', 'custom']), weekdays: z.array(z.number().int().min(0).max(6)).max(7).transform((w) => [...new Set(w)]), extraKcal: z.number().int().min(50).max(1000), perDay: z.array(z.number().int().min(-1500).max(1500)).length(7).optional() }).optional(),
      checkIn: z.object({ kgPerWeek: z.number().min(-1.5).max(1).optional(), pctPerWeek: z.number().min(-1.5).max(1).optional(), paused: z.boolean().optional(), taper: z.boolean().optional() }).optional(),
      dayStartHour: z.number().int().min(0).max(6).optional(),
      macroPerKg: z.object({ protein: z.number().min(0.5).max(4).optional(), fat: z.number().min(0.3).max(2.5).optional() }).nullable().optional(),
      /** your own reference for a vitamin or mineral (a doctor's iron target), instead of the adult value */
      nutrientRefs: z.partialRecord(z.enum(DRI_CODES as [NutrientCode, ...NutrientCode[]]), z.number().positive().max(100000)).optional(),
      allergens: z.array(z.enum(ALLERGENS)).max(14).optional(),
      seenNews: z.string().max(20).optional(),
      /** the accent colour (lib/accent.ts) */
      accent: z.enum(ACCENT_IDS).optional(),
      /** Today's cards: order and what is switched off; unknown ids are dropped, null goes back to the default */
      today: z
        .object({ order: z.array(z.string().max(24)).max(24), hidden: z.array(z.string().max(24)).max(24) })
        .transform((v) => cleanToday(v))
        .nullable()
        .optional(),
      /** Today's overview card (#100): extra tiles and the "More nutrients" list; junk dropped, null (or nothing changed) = the default */
      overview: z
        .object({ tiles: z.array(z.string().max(40)).max(24), more: z.array(z.string().max(40)).max(120).optional(), compact: z.boolean().optional() })
        .transform((v) => cleanOverview(v))
        .nullable()
        .optional(),
      /** Stats cards (#47): same shape and rules as today */
      stats: z
        .object({ order: z.array(z.string().max(24)).max(24), hidden: z.array(z.string().max(24)).max(24) })
        .transform((v) => cleanStats(v))
        .nullable()
        .optional(),
      /** Open Food Facts searches can ask for products sold in this country (ISO code), null = everywhere */
      offCountry: z.string().regex(/^[A-Z]{2}$/).refine((c) => offCountryTag(c) !== null, 'Unknown country').nullable().optional(),
      /** saved meals on certain weekdays, shown on Today until eaten (lib/mealPlan.ts) */
      mealPlan: z
        .array(z.object({ id: z.string().regex(/^[a-z0-9]{1,12}$/), mealId: z.uuid(), slot: z.string().regex(/^[a-z0-9_-]{1,32}$/), days: z.array(z.number().int().min(0).max(6)).max(7) }))
        .max(MAX_PLAN * 2)
        .transform((p) => cleanPlan(p))
        .optional(),
      /** no push inside this window, in the person's own time zone */
      quietHours: z.object({ enabled: z.boolean(), from: z.string().regex(CLOCK), to: z.string().regex(CLOCK) }).optional(),
      mealSplit: z.object({ enabled: z.boolean(), pct: z.record(z.string().max(32), z.number().int().min(0).max(100)).refine((p) => Object.keys(p).length <= 12, 'At most 12 meals') }).optional(),
      targetWeightKg: z.number().min(20).max(400).nullable().optional(),
      targetWeightSource: z.enum(['opengym', 'manual']).optional(),
      rings: z
        .array(
          z.object({
            metric: z.enum(['energy', 'protein', 'carbohydrate', 'fat', 'fibre', 'water', 'supplements']),
            color: z.union([
              z.enum(['pearl', 'coral', 'amber', 'lime', 'jade', 'sky', 'violet', 'rose', 'slate', 'cherry', 'tangerine', 'lemon', 'leaf', 'aqua', 'cobalt', 'grape', 'fuchsia']),
              z.string().regex(/^#[0-9a-fA-F]{6}$/),
            ]),
          }),
        )
        .min(1)
        .max(4)
        .refine((r) => new Set(r.map((x) => x.metric)).size === r.length, 'Each goal can have one ring')
        .optional(),
      profile: z
        .object({
          goal: z.enum(['lose', 'maintain', 'gain', 'recomp']),
          pace: z.enum(['easy', 'normal', 'fast']).optional(),
          sex: z.enum(['male', 'female', 'other']),
          calcAs: z.enum(['male', 'female']).optional(),
          birthYear: z.number().int().min(1900).max(2100),
          heightCm: z.number().min(50).max(260),
          everyday: z.enum(['sitting', 'mixed', 'active']),
          trainingDays: z.number().int().min(0).max(7),
          restingKcal: z.number().min(600).max(5000).optional(),
        })
        .optional(),
    })
    .optional(),
})

export async function updateMe(db: Db, user: User, input: z.infer<typeof updateMeSchema>): Promise<User> {
  const ids = input.settings?.mealSlots?.map((s) => s.id)
  if (ids && new Set(ids).size !== ids.length) throw new HttpError(400, 'duplicate_slot', 'Meal slot ids must be unique')
  let settings = input.settings ? { ...user.settings, ...input.settings } : user.settings
  if (input.locale && input.locale !== user.locale && !input.settings?.mealSlots)
    settings = { ...settings, mealSlots: localizeSlots(settings.mealSlots, user.locale, input.locale) }
  const { settings: _s, ...rest } = input
  const [u] = await db
    .update(users)
    .set({ ...rest, settings, updatedAt: new Date() })
    .where(eq(users.id, user.id))
    .returning()
  return u
}

export const changePasswordSchema = z.object({ current: z.string().max(256).default(''), next: z.string().min(10).max(256) })

export async function changePassword(db: Db, user: User, input: z.infer<typeof changePasswordSchema>, keepSessionId?: string) {
  // a passkey-only account sets its first password without one to confirm
  if (user.passwordHash && !(await verifyPassword(input.current, user.passwordHash))) throw new HttpError(401, 'invalid_credentials', 'Current password is wrong')
  await db.update(users).set({ passwordHash: await hashPassword(input.next), updatedAt: new Date() }).where(eq(users.id, user.id))
  // sign out every other device
  const all = await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, user.id))
  for (const s of all) if (s.id !== keepSessionId) await db.delete(sessions).where(eq(sessions.id, s.id))
}

export const targetsSchema = z.object({
  effectiveFrom: z.iso.date(),
  targets: z.object({
    energy: z.number().min(0).max(20000).optional(),
    protein: z.number().min(0).max(1000).optional(),
    carbohydrate: z.number().min(0).max(2000).optional(),
    fat: z.number().min(0).max(1000).optional(),
    fibre: z.number().min(0).max(300).optional(),
    sugars: z.number().min(0).max(1000).optional(),
    sodium: z.number().min(0).max(20000).optional(),
    water: z.number().min(0).max(10000).optional(),
  }),
  /**
   * The client's today, when targets start in the past: the rows after effectiveFrom up to this
   * date go, so the new targets really cover every day from then on (#94: Dec 6 and Dec 9 kept
   * their older targets). Rows after it (targets planned for later) stay.
   */
  replaceUntil: z.iso.date().optional(),
})

export async function setTargets(db: Db, userId: string, input: z.infer<typeof targetsSchema>) {
  return db.transaction(async (tx) => {
    if (input.replaceUntil && input.replaceUntil > input.effectiveFrom)
      await tx
        .delete(nutritionTargets)
        .where(and(eq(nutritionTargets.userId, userId), gt(nutritionTargets.effectiveFrom, input.effectiveFrom), lte(nutritionTargets.effectiveFrom, input.replaceUntil)))
    const [row] = await tx
      .insert(nutritionTargets)
      .values({ userId, effectiveFrom: input.effectiveFrom, targets: input.targets })
      .onConflictDoUpdate({ target: [nutritionTargets.userId, nutritionTargets.effectiveFrom], set: { targets: input.targets } })
      .returning()
    return row
  })
}

export async function targetHistory(db: Db, userId: string) {
  return db.select().from(nutritionTargets).where(eq(nutritionTargets.userId, userId)).orderBy(nutritionTargets.effectiveFrom)
}

/**
 * The targets in effect on each date: the latest row with effectiveFrom <= date. Days before
 * the very first targets use those first ones, so history logged before setting goals still
 * has something to be measured against.
 */
export function targetsOn(history: { effectiveFrom: string; targets: MacroTargets }[], date: string): MacroTargets | null {
  let cur: MacroTargets | null = history[0]?.targets ?? null
  for (const h of history) if (h.effectiveFrom <= date) cur = h.targets
  return cur
}

// ----------------------------------------------------------- export / delete --

/** Everything stored about a user, as plain JSON. */
export async function exportUserData(db: Db, user: User) {
  const uid = user.id
  const myRecipes = await db.select().from(recipes).where(eq(recipes.userId, uid))
  const ingredients = myRecipes.length
    ? await db.select().from(recipeIngredients).where(inArray(recipeIngredients.recipeId, myRecipes.map((r) => r.id)))
    : []
  const mySupps = await db.select().from(supplements).where(eq(supplements.ownerId, uid))
  const suppIngr = mySupps.length
    ? await db.select().from(supplementIngredients).where(inArray(supplementIngredients.supplementId, mySupps.map((s) => s.id)))
    : []
  return {
    format: 'opennutrition-export',
    version: 1,
    exportedAt: new Date().toISOString(),
    account: {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      locale: user.locale,
      unitSystem: user.unitSystem,
      energyUnit: user.energyUnit,
      settings: user.settings,
      createdAt: user.createdAt,
    },
    targets: await db.select().from(nutritionTargets).where(eq(nutritionTargets.userId, uid)),
    diary: await db.select().from(diaryEntries).where(eq(diaryEntries.userId, uid)).orderBy(diaryEntries.date),
    recipes: myRecipes.map((r) => ({ ...r, ingredients: ingredients.filter((i) => i.recipeId === r.id) })),
    savedMeals: await db.select().from(savedMeals).where(eq(savedMeals.userId, uid)),
    favouriteFoods: await db.select().from(favouriteFoods).where(eq(favouriteFoods.userId, uid)),
    servings: await db.select().from(userServings).where(eq(userServings.userId, uid)),
    checkIns: await db.select().from(checkIns).where(eq(checkIns.userId, uid)).orderBy(checkIns.date),
    imports: await db.select().from(userImports).where(eq(userImports.userId, uid)),
    passkeys: (await db.select().from(passkeys).where(eq(passkeys.userId, uid))).map(({ publicKey: _k, ...p }) => p),
    contributedFoods: await db.select().from(foods).where(eq(foods.createdBy, uid)),
    supplements: mySupps.map((s) => ({ ...s, ingredients: suppIngr.filter((i) => i.supplementId === s.id) })),
    supplementStack: await db.select().from(userSupplements).where(eq(userSupplements.userId, uid)),
    supplementStockEvents: (await db.select({ event: supplementStockEvents }).from(supplementStockEvents).innerJoin(userSupplements, eq(userSupplements.id, supplementStockEvents.userSupplementId)).where(eq(userSupplements.userId, uid)).orderBy(supplementStockEvents.at, supplementStockEvents.seq)).map((r) => r.event),
    supplementIntakes: await db.select().from(supplementIntakes).where(eq(supplementIntakes.userId, uid)).orderBy(supplementIntakes.date),
    bodyWeights: await db.select().from(bodyWeights).where(eq(bodyWeights.userId, uid)).orderBy(bodyWeights.date),
    dayNotes: await db.select().from(dayNotes).where(eq(dayNotes.userId, uid)).orderBy(dayNotes.date),
    bodyMeasurements: await db.select().from(bodyMeasurements).where(eq(bodyMeasurements.userId, uid)).orderBy(bodyMeasurements.date),
    aiAnalyses: (await db.select().from(aiAnalyses).where(eq(aiAnalyses.userId, uid))).map(({ imagePath: _p, ...a }) => a),
    recentSearches: await db.select().from(recentSearches).where(eq(recentSearches.userId, uid)),
    apiTokens: (await db.select().from(apiTokens).where(eq(apiTokens.userId, uid))).map(({ tokenHash: _h, ...t }) => t),
  }
}

/**
 * Delete the account and everything owned by it. Rows cascade from users; contributed catalogue
 * foods that are already public stay (anonymised, created_by -> null) because other people's
 * diaries and recipes may reference them; pending contributions are removed.
 */
export async function deleteAccount(db: Db, user: User, password: string, uploadDir: string, passkeyOwner?: string) {
  // proof that the owner is here: the password, or for a passkey-only account a fresh passkey tap
  const ok = user.passwordHash ? await verifyPassword(password, user.passwordHash) : passkeyOwner === user.id
  if (!ok) throw new HttpError(401, 'invalid_credentials', user.passwordHash ? 'Password is wrong' : 'Confirm with your passkey')
  await db.transaction(async (tx) => {
    const pending = await tx.select({ id: foods.id, status: foods.status }).from(foods).where(eq(foods.createdBy, user.id))
    const drop = pending.filter((f) => f.status !== 'active').map((f) => f.id)
    if (drop.length) await tx.delete(foods).where(inArray(foods.id, drop))
    await tx.delete(users).where(eq(users.id, user.id))
  })
  await rm(path.join(uploadDir, 'meal-photos', user.id), { recursive: true, force: true })
}
