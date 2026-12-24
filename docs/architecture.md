# Architecture

One Next.js (App Router) application: React UI and a versioned JSON API (`/api/v1/...`) in the same
process, PostgreSQL through Drizzle ORM, Zod for every input. No microservices.

```
src/
  app/                 UI routes ((app) signed-in, (auth), (public)) and api/v1 route handlers
  components/          design system and shared UI (openGym idiom)
  db/                  schema.ts (all tables) and the Postgres / PGlite client
  i18n/                en.ts plus de, fr, it, es, pt (every pack defines every key; the compiler checks)
  lib/nutrients/       registry (codes + canonical units), units, calculation engine  <- pure
  lib/barcode.ts       GTIN normalisation (EAN-13/8, UPC-A/E)
  lib/client/          browser API client, cache, formatting, food category names, page stack, edge swipe
  modules/
    account/           register, sign-in, profile, targets, export, deletion
    foods/             catalogue storage, search, barcode lookup, duplicates, contributions
    sources/           provider adapters: off, usda, swiss, dsld, commercial slot, licences
    diary/             entries, snapshots, copy/repeat, favourites, saved meals
    recipes/           recipes computed from ingredients
    supplements/       products, compound chemistry, stack, schedule, intakes
    ai/                vision providers, strict schema, image handling, confirm workflow
    analytics/         history, averages, body weight
    integration/       scoped API tokens, versioned summary for other apps
  server/              config, sessions, password hashing, rate limiting, HTTP helpers, the client's "today"
scripts/               migrate, seed, import/*
mobile/                the iPhone app (Capacitor shell around your own server, docs/APP_STORES.md);
                       its native side is reached from lib/client/native.ts, which does nothing in a browser
```

Route handlers are thin: parse with Zod, authenticate, call a module function, return JSON. Module functions
take `(db, user, input)` and are tested directly and through the handlers.

## Navigation and the page stack

Next renders one route at a time, so the page a back gesture returns to no longer exists by the time the
finger touches the edge. The signed-in shell (`components/PageStack.tsx`) does what iOS does with a
screenshot: every route renders in its own `.page`, and when one leaves, a copy of its DOM is kept with its
scroll position (`lib/client/pageStack.ts`, at most eight, inert and `aria-hidden`). Every history entry
carries its index (`__onIdx` in `history.state`, written by a wrapper around `pushState`/`replaceState`, the
same way react-router keeps `idx`), so the app knows which page is "before" this one and where it was
scrolled. With that:

- a push into a deeper page slides it in over the copy of the old one, as in openGym's settings;
- a back (header button, Android back, the edge swipe of `lib/client/edgeSwipeBack.ts`) lands on the page
  where it was left; if the route is still loading, its copy covers the screen until it is there;
- the edge swipe (home-screen app on iOS, Android) shows that copy underneath, follows the finger, springs
  back or lands. It only acts where the Header shows a back button (`data-back`), never behind a sheet.
- tabs replace each other in history (peers, not levels), and `goBack` only walks entries of this app.

With reduced motion nothing slides; the scroll restoration stays. Playwright runs with reduced motion so a
locator never meets a page twice; `e2e/swipe-back.spec.ts` turns motion on and swipes with CDP touch events.

## Dates

A diary day is the person's local calendar day, never the server's. The client sends its own date
(`date` or `today`); the server takes it when it is within a day and a half of its UTC date
(`src/server/today.ts`) and falls back to UTC otherwise. Between midnight and 02:00 in Zurich the two
disagree, which is exactly when a UTC fallback would leave yesterday out.

## Nutrient rules

- Each nutrient has one code and one canonical unit (`energy` kcal, macros g, minerals mg, some vitamins µg).
  Providers are converted at import; the UI converts only for display (kJ, imperial).
- **Absent key = unknown. `0` = measured zero.** Sums mark a nutrient `partial` (shown as "≥") when any item
  lacks it, with a count of missing items. Nothing is filled in.
- Per-nutrient flags: `trace`, `estimated`, `derived` (kcal from kJ, sodium from salt), `calculated`
  (recipes, chemical forms), `partial`.
- Foods are stored per 100 g, per 100 ml, or per serving (labels without weights). g ↔ ml needs a known density;
  the engine refuses rather than assuming 1 g/ml. USDA densities come from its measured volume portions.
- Diary entries store the nutrients for the logged amount **and** a snapshot of the source record. Editing the
  amount recomputes from the snapshot, so catalogue updates never rewrite history.

## Supplements

Ingredients record what their amount means: the nutrient itself (US labels: "Magnesium 200 mg as citrate"),
the weight of a chemical form ("magnesium citrate 1000 mg"), or another ingredient (creatine, caffeine, herbs).
Compound weights become elemental amounts only for exactly defined compounds (formula and hydration state in
`modules/supplements/compounds.ts`), computed from atomic masses and flagged `calculated`. Vitamin D IU is the
only IU conversion (1 µg = 40 IU); vitamin A/E IU depend on the form and are not converted. Within one label a
nutrient is counted once (declared beats calculated). Intakes snapshot the label. Supplement nutrients are shown
separately and in a combined total; a product logged both as food and as supplement on one day triggers a
warning, and each stack item can be excluded from totals.

What is left of a supplement is never stored as a running number. `supplement_stock_events` keeps the counts,
purchases and product changes, and `supplements/stock.ts` starts from the last count, adds the packs bought
since and subtracts the intakes (and, with automatic deduction, the planned doses) on every read. Anything that
would change the past part of that calculation (the plan, pausing, the serving size) writes a `carry` event
first. A purchase or a `carry` keeps the count it goes back to (`base_amount`, `base_at`) and the doses that
were deducted by themselves, so an intake deleted or synced afterwards still comes out right, up to a month back.

## Search

`search_text` holds a lowercased, accent-free name + brand (+ synonyms) with a pg_trgm GIN index. Queries match
all tokens or by trigram word similarity (typos), ranked by prefix, token match, first-word match and
similarity. Live provider searches run only on an explicit button press and are throttled to each provider's
published limits; results are stored so they get stable ids.

## Security

- Passwords: scrypt (N=2^15). Sessions: 256-bit random token in an HttpOnly, SameSite=Lax cookie; only its
  SHA-256 is stored; sliding expiry; password change signs out other devices.
- Every query on user data filters by `user_id`; other users' ids answer 404. Tests cover isolation.
- Writes from browsers must come from the app's origin. Inputs are validated with Zod; SQL is parameterised.
- Rate limits (in memory, per process): sign-in, registration, AI analysis, provider lookups, export.
- Uploads: size checked before and after reading, decoded by sharp (real format check, pixel limit),
  re-encoded to JPEG without metadata, resized to 1280 px.
- API tokens for integrations are scoped (`summary:read`, `coach:read`; the person picks them in Settings), shown once, stored hashed, revocable.
- No telemetry; Next.js telemetry is disabled in the image.

Single-process assumptions: the rate limiter, barcode miss cache and in-flight de-duplication live in memory.
Running several replicas works but each keeps its own limits; move them to Postgres or Redis if you scale out.

## Personalisation (accent, text size, Today, notifications)

No tables of its own. Per-account choices live in the jsonb `users.settings` and are validated in
`updateMeSchema` (`src/modules/account/service.ts`); the merge is shallow, so a client always sends a whole
key. Per-device choices live in `localStorage`.

| What | Where it is kept | Code |
|---|---|---|
| Accent colour | `settings.accent` (one of nine ids), mirrored in `localStorage['on-accent']` | `src/lib/accent.ts` holds the palette; `accentCss()` generates the `data-accent` blocks in `globals.css`, and `tests/unit/accent.test.ts` fails when the two drift apart or a shade drops under 4.5:1 |
| Text size, motion | `localStorage['on-display']` = `{ text, motion }`, this device only | `src/lib/client/display.ts`; font sizes in `globals.css` are in rem and the root size is the scale |
| Today's cards | `settings.today = { order, hidden }` or absent | `src/lib/todayLayout.ts`: unknown ids are ignored, a card added later appears at its default place, overview and meals cannot be hidden |
| Quiet hours | `settings.quietHours = { enabled, from, to }` | `sendTo` in `src/modules/push/service.ts`, the one function every push goes through; a reminder inside the window is skipped, not postponed. Only the test push (`POST /api/v1/push/test`, rate limited) passes `force` |

`BOOT_SCRIPT` (in `display.ts`, inlined in `<head>` by `app/layout.tsx`) applies theme, accent, text size and
motion from `localStorage` before the first paint; `AppProvider` applies the account's theme and accent again
once `/api/v1/me` has answered, which is how a choice reaches a second device.
