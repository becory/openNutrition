'use client'
// Turn on web push for this device: permission, subscription, and the server told about it.
// Shared by the water and supplement reminders. Throws with a message the user can read.
import { api } from './api'
import type { T } from '@/i18n'

function urlB64ToUint8Array(b64: string) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4)
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)))
}

export const pushSupported = () => typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window

export async function ensurePush(t: T): Promise<void> {
  if (!pushSupported()) throw new Error(t('drinks.push.unsupported'))
  // `next dev` registers no service worker (RegisterSW): waiting for one would never end
  if (process.env.NODE_ENV !== 'production' && !(await navigator.serviceWorker.getRegistration())) throw new Error('Push needs a production build: npm run build, then npm start')
  const perm = await Notification.requestPermission()
  if (perm !== 'granted') throw new Error(t('drinks.push.denied'))
  const reg = await navigator.serviceWorker.ready
  const { publicKey } = await api<{ publicKey: string }>('/api/v1/push')
  const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8Array(publicKey) }))
  const json = sub.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } }
  await api('/api/v1/push/subscribe', { body: { subscription: { endpoint: json.endpoint, keys: json.keys }, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone } })
}
