'use client'
// On Today: the supplements that run out before a new pack could arrive. A row opens the supplement
// (with "Bought"), the button its shop page; "in 3 days" hides it on this device, for a pack that is
// on its way. Only for people who track a stock.
import Link from 'next/link'
import { useState } from 'react'
import { useApp } from './AppProvider'
import Icon from './Icon'
import { shopUrl } from './StockSection'
import type { StackItem } from '@/lib/client/types'
import { byUrgency, daysText, stockAmountText } from '@/modules/supplements/stock'

const KEY = 'on-restock-later'
const LATER_MS = 3 * 86_400_000

function readLater(): Record<string, number> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}')
    return v && typeof v === 'object' ? (v as Record<string, number>) : {}
  } catch {
    return {}
  }
}

export function RestockCard({ items }: { items: StackItem[] | undefined }) {
  const { t, user } = useApp()
  const [{ later, now }, setState] = useState(() => ({ later: readLater(), now: Date.now() }))
  const due = (items ?? []).filter((i) => i.stock?.dueToBuy && !(later[i.id] > now)).sort(byUrgency)
  if (!due.length) return null

  function snooze(at: number) {
    // what is over is dropped, so the list never grows
    const next = { ...Object.fromEntries(Object.entries(readLater()).filter(([, until]) => until > at)), ...Object.fromEntries(due.map((i) => [i.id, at + LATER_MS])) }
    setState({ later: next, now: at })
    try {
      localStorage.setItem(KEY, JSON.stringify(next))
    } catch {
      // private mode: hidden until the page is loaded again
    }
  }

  return (
    <section className="card !p-0 overflow-hidden" aria-label={t('push.restock.title')}>
      {due.map((i, n) => (
        <div key={i.id} className={'flex items-center' + (n ? ' border-t border-sep' : '')}>
          <Link href={`/supplements?product=${i.supplementId}`} className="lrow tap flex-1 min-w-0">
            <span className="lrow-i" style={{ '--tint': 'var(--orange)' } as React.CSSProperties}><Icon name="bag" /></span>
            <span className="lrow-m">
              <span className="lrow-t clamp2">{t('supp.stock.buyName', { name: i.supplement.name })}</span>
              <span className="lrow-s nt-warn">
                {t('supp.stock.left', { amount: stockAmountText(t, user.locale, Math.max(0, i.stock!.remaining ?? 0), i.stock!.unit) })} · {t('supp.stock.days', { days: daysText(user.locale, i.stock!.daysLeft ?? 0) })}
              </span>
            </span>
          </Link>
          {shopUrl(i) && <a className="btn tinted xs me-3 flex-none" href={shopUrl(i)!} target="_blank" rel="noreferrer noopener">{t('supp.stock.open')}</a>}
        </div>
      ))}
      <button className="btn plain sm !w-full" onClick={() => snooze(new Date().getTime())}>{t('supp.stock.later')}</button>
    </section>
  )
}
