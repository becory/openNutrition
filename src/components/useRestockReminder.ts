'use client'
// The "remind me to buy" switch, wherever it is shown (Settings, a supplement's stock): saves the
// choice and sets this device up for it. The phone apps plan it on the phone, everything else gets a push.
import { useState } from 'react'
import { useApp } from './AppProvider'
import { errorText, toast } from './ui'
import { api, invalidate } from '@/lib/client/api'
import { localISO } from '@/lib/client/format'
import { allowNativeReminders, nativeRemindersAvailable, syncRestockReminders } from '@/lib/client/nativeReminders'
import { ensurePush, pushSupported } from '@/lib/client/push'
import type { StackItem, User } from '@/lib/client/types'
import { restockText } from '@/modules/supplements/stock'

export function useRestockReminder() {
  const { t, user, setUser } = useApp()
  const [busy, setBusy] = useState(false)
  async function set(on: boolean) {
    setBusy(true)
    try {
      const native = nativeRemindersAvailable()
      // a device that cannot show them still saves the choice for the others, and says so
      const here = native || (pushSupported() && Notification.permission !== 'denied')
      if (on && native && !(await allowNativeReminders())) throw new Error(t('iphone.notifyDenied'))
      if (on && !native && here) {
        await ensurePush(t)
        invalidate('/api/v1/push')
      }
      // the stock is worked out on this person's clock
      const settings = { restockReminders: on, ...(user.settings.timezone ? {} : { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }) }
      setUser((await api<{ user: User }>('/api/v1/me', { method: 'PATCH', body: { settings } })).user)
      if (native) {
        const stack = await api<{ items: StackItem[] }>(`/api/v1/stack?date=${localISO()}`)
        await syncRestockReminders(stack.items, { title: t('push.restock.title'), body: (i) => restockText(t, user.locale, i.supplement.name, i.stock!) }, on)
      }
      if (on) toast(here ? t('supp.remindOn') : t(pushSupported() ? 'drinks.push.denied' : 'drinks.push.unsupported'), !here)
    } catch (e) {
      toast(errorText(e, t), true)
    } finally {
      setBusy(false)
    }
  }
  return { on: !!user.settings.restockReminders, set, busy }
}
