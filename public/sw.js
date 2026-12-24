// openNutrition service worker.
//  - static build assets: cache first (they are content-hashed)
//  - pages: network first, falling back to the cached page or /offline
//  - read-only API GETs used by the main screens: network first, cached copy when offline,
//    so the last-seen day stays readable without a connection
// Writes are queued by the app itself (src/lib/client/outbox.ts), not here: iOS has no
// background sync, so the page sends them when it is open and online again.
// After sign-in the app asks the worker to warm the main screens, so they open offline too.
const VERSION = 'on-v12'
const STATIC = `${VERSION}-static`
const PAGES = `${VERSION}-pages`
const API = `${VERSION}-api`
const READABLE_API = [
  /^\/api\/v1\/diary\/\d{4}-\d{2}-\d{2}$/,
  /^\/api\/v1\/me$/,
  /^\/api\/v1\/me\/targets/,
  /^\/api\/v1\/stack/,
  /^\/api\/v1\/analytics\/(history|rings)/,
  /^\/api\/v1\/foods\/(recent|categories)$/,
  /^\/api\/v1\/favourites$/,
  /^\/api\/v1\/(meals|recipes)$/,
  /^\/api\/v1\/integration\/opengym\/training/,
  /^\/api\/v1\/ai\/status$/,
]
const SCREENS = ['/', '/add', '/foods', '/stats', '/calendar', '/supplements', '/settings', '/photo', '/scan', '/checkin', '/nutrients', '/shopping']
// what every screen reads first: the account itself. The first visit asks for it before this
// worker is in charge, so it is fetched once more here, or the app could not start offline.
const WARM_API = ['/api/v1/me', '/api/v1/foods/recent', '/api/v1/foods/categories', '/api/v1/favourites']

// the signed-in app asks for this once per load: keep a fresh copy of each main screen.
// On sign-out it asks to forget the account: cached answers and screens are dropped.
self.addEventListener('message', (e) => {
  if (e.data?.type === 'forget') {
    e.waitUntil(
      Promise.all([
        caches.delete(API),
        caches.open(PAGES).then(async (c) => Promise.all((await c.keys()).filter((r) => new URL(r.url).pathname !== '/offline').map((r) => c.delete(r)))),
      ]),
    )
    return
  }
  if (e.data?.type !== 'warm') return
  e.waitUntil(
    Promise.all([caches.open(PAGES), caches.open(STATIC), caches.open(API)]).then(([pages, files, api]) =>
      Promise.all([
        ...WARM_API.map((p) =>
          fetch(p, { credentials: 'same-origin' })
            .then((res) => (res.ok ? api.put(p, res) : null))
            .catch(() => null),
        ),
        ...SCREENS.map((p) =>
          fetch(p, { credentials: 'same-origin' })
            .then(async (res) => {
              if (!res.ok || res.redirected) return
              // the screen's own code too, or a screen never opened online loads its HTML
              // offline and then fails on the first missing chunk
              const html = await res.clone().text()
              await pages.put(p, res)
              const urls = [...new Set(html.match(/\/_next\/static\/[^"'\\\s)]+/g) ?? [])]
              await Promise.all(urls.map(async (u) => (await files.match(u)) ?? files.add(u).catch(() => null)))
            })
            .catch(() => null),
        ),
      ]),
    ),
  )
})

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(PAGES).then((c) => c.addAll(['/offline', '/icons/icon-192.png'])).then(() => self.skipWaiting()))
})

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => !k.startsWith(VERSION)).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  )
})

async function networkFirst(req, cacheName, fallback) {
  const cache = await caches.open(cacheName)
  try {
    const res = await fetch(req)
    if (res.ok) cache.put(req, res.clone())
    return res
  } catch {
    const hit = await cache.match(req)
    if (hit) return hit
    if (fallback) return (await caches.match(fallback)) ?? Response.error()
    return new Response(JSON.stringify({ error: { code: 'offline', message: 'offline' } }), { status: 503, headers: { 'content-type': 'application/json' } })
  }
}

/** A page: the network, else this page cached, else the same screen without its query, else /offline. */
async function navigate(req) {
  const cache = await caches.open(PAGES)
  const url = new URL(req.url)
  try {
    const res = await fetch(req)
    // one copy per screen (the page reads ?date= itself), so the cache stays small
    if (res.ok && !res.redirected) cache.put(url.pathname, res.clone())
    return res
  } catch {
    return (await cache.match(url.pathname)) ?? (await cache.match('/offline')) ?? Response.error()
  }
}

self.addEventListener('fetch', (e) => {
  const req = e.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/_next/static/') || url.pathname.startsWith('/icons/')) {
    e.respondWith(caches.open(STATIC).then(async (c) => (await c.match(req)) ?? fetch(req).then((res) => (res.ok && c.put(req, res.clone()), res))))
    return
  }
  if (url.pathname.startsWith('/api/')) {
    if (READABLE_API.some((r) => r.test(url.pathname))) e.respondWith(networkFirst(req, API))
    return
  }
  if (req.mode === 'navigate') e.respondWith(navigate(req))
})

// ------------------------------------------------------------------- push --
// Water reminders. A "+250 ml" button logs a glass straight from the notification (same-origin
// request with the session cookie), then confirms quietly.
self.addEventListener('push', (e) => {
  let msg = {}
  try {
    msg = e.data ? e.data.json() : {}
  } catch {
    msg = { title: 'openNutrition', body: e.data ? e.data.text() : '' }
  }
  const actions = msg.drink ? [{ action: 'drink', title: msg.drink.label }] : msg.take ? [{ action: 'take', title: msg.take.label }] : []
  e.waitUntil(
    self.registration.showNotification(msg.title || 'openNutrition', {
      body: msg.body || '',
      tag: msg.tag || 'opennutrition',
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      data: msg,
      actions,
      renotify: true,
    }),
  )
})

function localDate() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

async function openApp(url) {
  // a shop page gets a window of its own; the app stays where it is
  if (/^https?:\/\//.test(url) && new URL(url).origin !== self.location.origin) return self.clients.openWindow(url)
  const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  for (const c of list) {
    try {
      if ('navigate' in c) await c.navigate(url)
      if ('focus' in c) return c.focus()
    } catch {
      // a window this worker does not control cannot be navigated; open a fresh one below
    }
  }
  return self.clients.openWindow(url)
}

self.addEventListener('notificationclick', (e) => {
  const msg = e.notification.data || {}
  e.notification.close()
  if (e.action === 'drink' && msg.drink) {
    const d = msg.drink
    e.waitUntil(
      // the day is the device's day at the moment of the tap, not when the reminder was sent
      fetch('/api/v1/diary/entries', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ date: localDate(), mealSlot: 'drinks', amount: d.ml, unit: 'ml', sourceKind: 'drink', estimated: false, snapshot: { name: d.name, source: 'drink', sourceId: 'water', basisUnit: 'ml', nutrients: { energy: 0, protein: 0, carbohydrate: 0, fat: 0, sugars: 0, fibre: 0, alcohol: 0 }, servings: [], license: null, attribution: d.attribution } }),
      })
        .then((res) => {
          if (!res.ok) throw new Error(String(res.status))
          return self.registration.showNotification(d.done || '✓', { body: d.doneBody || '', tag: 'water', icon: '/icons/icon-192.png', silent: true })
        })
        .catch(() => openApp('/')),
    )
    return
  }
  if (e.action === 'take' && msg.take) {
    const k = msg.take
    e.waitUntil(
      // one request per dose; the key makes a second tap (or a retry) harmless
      Promise.all(
        k.items.map((it) =>
          fetch('/api/v1/intakes', {
            method: 'POST',
            credentials: 'same-origin',
            // a fresh key per tap; a second tap is answered "already taken" by the server
            headers: { 'content-type': 'application/json', accept: 'application/json', 'idempotency-key': `push:${Date.now()}:${it.supplementId}` },
            body: JSON.stringify({ supplementId: it.supplementId, servings: it.servings, date: k.date, scheduledTime: it.time }),
          }).then((res) => {
            if (!res.ok && res.status !== 409) throw new Error(String(res.status))
          }),
        ),
      )
        .then(() => self.registration.showNotification(k.done || '✓', { tag: msg.tag, icon: '/icons/icon-192.png', silent: true }))
        .catch(() => openApp(msg.url || '/supplements')),
    )
    return
  }
  e.waitUntil(openApp(msg.url || '/'))
})
