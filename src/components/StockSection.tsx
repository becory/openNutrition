'use client'
// Stock and shopping of one stack item: what is left, "Bought", the product's brand and amount, where
// to buy it. Sits in the supplement's sheet; what is left is worked out by the server.
import { useRouter } from 'next/navigation'
import { useState } from 'react'
import { useApp } from './AppProvider'
import Icon from './Icon'
import { useRestockReminder } from './useRestockReminder'
import { errorText, NumberInput, Sheet, Stepper, Switch, toast } from './ui'
import { api, ApiError, invalidate, useApi } from '@/lib/client/api'
import { localISO } from '@/lib/client/format'
import type { StackItem, StockEvent, Supplement } from '@/lib/client/types'
import { daysText, perServing, stockAmountText, type StockUnit } from '@/modules/supplements/stock'
import type { MessageKey, T } from '@/i18n'

export const unitName = (u: StockUnit, t: T) => (u === 'count' ? t('supp.stock.unit.count') : u === 'serving' ? t('supp.stock.unit.serving') : u)
const isLink = (s: string) => {
  try {
    return /^https?:$/.test(new URL(s).protocol)
  } catch {
    return false
  }
}

/** Planned doses are deducted on this person's clock, which the server may not know yet. */
export function useKnownTimeZone() {
  const { user, setUser } = useApp()
  return async () => {
    if (!user.settings.timezone) setUser((await api<{ user: typeof user }>('/api/v1/me', { method: 'PATCH', body: { settings: { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone } } })).user)
  }
}

/** The short line under a supplement's name: "115 g left · about 23 days". */
export function StockLine({ item }: { item: StackItem }) {
  const { t, user } = useApp()
  const s = item.stock
  if (!s) return null
  if (s.remaining === null) return <span className="lrow-s nt-warn">{t('supp.stock.recount')}</span>
  return (
    <span className={'lrow-s' + (s.dueToBuy ? ' nt-warn' : '')}>
      {[t('supp.stock.left', { amount: stockAmountText(t, user.locale, Math.max(0, s.remaining), s.unit) }), s.daysLeft !== null && t('supp.stock.days', { days: daysText(user.locale, s.daysLeft) }), s.dueToBuy && t('supp.stock.buy')].filter(Boolean).join(' · ')}
    </span>
  )
}

/** The shop page of a supplement, if there is a link that can be opened. */
export const shopUrl = (item: StackItem) => (item.buyUrl && isLink(item.buyUrl) ? item.buyUrl : null)

export function StockSection({ item, onChanged, onSwitch }: { item: StackItem; onChanged: () => void; onSwitch: () => void }) {
  const { t, fmt, user } = useApp()
  const knowTimeZone = useKnownTimeZone()
  const reminder = useRestockReminder()
  const router = useRouter()
  const s = item.stock
  const p = item.supplement
  const unit = perServing(p).unit
  const single = p.ingredients.length === 1 ? p.ingredients[0] : null
  const [count, setCount] = useState<number | null>(null)
  const [link, setLink] = useState(item.buyUrl ?? '')
  const [lead, setLead] = useState<number | null>(item.restockLeadDays)
  const [brand, setBrand] = useState(p.brand ?? '')
  const [amount, setAmount] = useState<number | null>(single?.amount ?? null)
  const [buying, setBuying] = useState(false)
  const [busy, setBusy] = useState(false)
  const [showHistory, setShowHistory] = useState(false)
  const history = useApi<{ items: StockEvent[] }>(showHistory ? `/api/v1/stack/${item.id}/stock-events` : null)

  async function run(work: () => Promise<unknown>) {
    setBusy(true)
    try {
      await work()
      onChanged()
      toast(t('common.saved'))
      return true
    } catch (e) {
      toast(errorText(e, t), true)
      return false
    } finally {
      setBusy(false)
    }
  }
  const patch = (body: object) => run(() => api(`/api/v1/stack/${item.id}`, { method: 'PATCH', body }))

  async function saveCount() {
    if (count === null) return
    const ok = await run(async () => {
      await knowTimeZone()
      await api(`/api/v1/stack/${item.id}`, { method: 'PATCH', body: { stockAmount: count } })
    })
    if (ok) setCount(null)
  }

  const linkText = link.trim()
  const badLink = linkText !== '' && !isLink(linkText)
  const brandChanged = brand.trim() !== (p.brand ?? '')
  const amountChanged = !!single && amount !== null && amount !== single.amount
  const saveProduct = () =>
    run(() => api(`/api/v1/stack/${item.id}/product`, { method: 'PATCH', body: { ...(brandChanged ? { brand: brand.trim() || null } : {}), ...(amountChanged ? { ingredient: { amount, unit: single.unit ?? 'mg' } } : {}) } }))

  /** The full editor only takes your own products, so a catalogue product is copied first. */
  async function openEditor() {
    setBusy(true)
    try {
      const own = p.ownerId ? p : (await api<{ supplement: Supplement }>(`/api/v1/stack/${item.id}/product`, { method: 'PATCH', body: {} })).supplement
      invalidate('/api/v1/stack', '/api/v1/supplements')
      router.push(`/supplements/new?edit=${own.id}`)
    } catch (e) {
      toast(errorText(e, t), true)
      setBusy(false)
    }
  }

  return (
    <>
      <details className="fold" open={!!s}>
        <summary>{t('supp.stock')}</summary>
        <div className="card !bg-surface mt-2">
          {s && s.remaining !== null && (
            <div className="flex items-center justify-between gap-3 mb-3">
              <div>
                <div className="text-[1.0625rem] font-semibold">{t('supp.stock.left', { amount: stockAmountText(t, user.locale, Math.max(0, s.remaining), s.unit) })}</div>
                {s.runOutDate && <div className={'small ' + (s.dueToBuy ? 'nt-warn' : 'muted')}>{t('supp.stock.runsOut', { date: fmt.date(s.runOutDate) })}</div>}
              </div>
              <button className="btn tinted sm !w-auto" onClick={() => setBuying(true)}><Icon name="bag" /> {t('supp.stock.bought')}</button>
            </div>
          )}
          {s && s.remaining !== null && s.daysLeft === null && item.active && !item.schedule?.times.length && <p className="small muted mb-3">{t('supp.stock.noEstimate')}</p>}
          {s?.needsRecount && <p className="small nt-warn mb-3">{t('supp.stock.recount')}</p>}
          {s && (s.remaining ?? 0) < 0 && <p className="small nt-warn mb-3">{t('supp.stock.check')}</p>}
          {!s && <p className="small muted mb-3">{t('supp.stock.setUpHint')}</p>}

          <label className="lbl" htmlFor="stock-now">{t('supp.stock.now')} ({unitName(unit, t)})</label>
          <div className="flex gap-2 mb-3">
            <NumberInput id="stock-now" className="field on2" value={count} onChange={setCount} />
            <button className="btn tinted !w-auto flex-none" onClick={() => void saveCount()} disabled={busy || count === null}>{s ? t('common.save') : t('supp.stock.setUp')}</button>
          </div>
          {unit === 'serving' && <button className="btn plain sm !w-full mb-3" onClick={() => void openEditor()} disabled={busy}>{t('supp.stock.gramsHint')}</button>}

          {s && (
            <>
              <div className="flex items-center justify-between gap-3 py-2">
                <div><div className="text-[0.9375rem]">{t('supp.restock')}</div><div className="small muted">{t('supp.restockHint')}</div></div>
                <Switch checked={reminder.on} onChange={(v) => void reminder.set(v)} label={t('supp.restock')} disabled={reminder.busy} />
              </div>
              {!!item.schedule?.times.length && (
                <div className="flex items-center justify-between gap-3 py-2">
                  <div><div className="text-[0.9375rem]">{t('supp.stock.auto')}</div><div className="small muted">{t('supp.stock.autoHint')}</div></div>
                  <Switch checked={item.stockAutoDeduct} onChange={(v) => void patch({ stockAutoDeduct: v })} label={t('supp.stock.auto')} disabled={busy} />
                </div>
              )}
              <label className="lbl" htmlFor="stock-lead">{t('supp.stock.lead')}</label>
              <div className="flex gap-2 mb-3">
                <NumberInput id="stock-lead" className="field on2" value={lead} onChange={(v) => setLead(v === null ? null : Math.min(90, Math.round(v)))} />
                <button className="btn !w-auto flex-none" onClick={() => void patch({ restockLeadDays: lead })} disabled={busy || lead === null || lead === item.restockLeadDays}>{t('common.save')}</button>
              </div>
            </>
          )}

          <label className="lbl" htmlFor="stock-link">{t('supp.stock.link')}</label>
          <div className="flex gap-2">
            <input id="stock-link" className="field on2" type="url" inputMode="url" autoCapitalize="off" value={link} onChange={(e) => setLink(e.target.value)} placeholder="https://" aria-invalid={badLink} />
            <button className="btn !w-auto flex-none" onClick={() => void patch({ buyUrl: linkText || null })} disabled={busy || badLink || linkText === (item.buyUrl ?? '')}>{t('common.save')}</button>
          </div>
          {badLink && <p className="small nt-warn mt-1">{t('supp.stock.badLink')}</p>}
          {item.buyUrl && isLink(item.buyUrl) && <a className="btn plain sm !w-full mt-2" href={item.buyUrl} target="_blank" rel="noreferrer noopener"><Icon name="globe" /> {t('supp.stock.open')}</a>}

          {s && (
            <>
              <button className="btn plain sm !w-full mt-2" aria-expanded={showHistory} onClick={() => setShowHistory((x) => !x)}>{t('supp.stock.history')}</button>
              {showHistory && history.data?.items.map((e) => (
                <div key={e.id} className="small flex justify-between gap-3 py-1">
                  <span className="muted">{fmt.date(localISO(new Date(e.at)))} {fmt.time(e.at)} · {t(`supp.stock.kind.${e.kind}` as MessageKey)}{e.kind === 'restock' && e.containerAmount !== null && e.unit ? ` ${e.containers} × ${stockAmountText(t, user.locale, e.containerAmount, e.unit)}` : ''}</span>
                  <span>{e.stockAmount !== null && e.unit ? stockAmountText(t, user.locale, e.stockAmount, e.unit) : ''}</span>
                </div>
              ))}
              <button className="btn plain sm !w-full" onClick={() => void patch({ stockAmount: null })} disabled={busy}>{t('supp.stock.stop')}</button>
            </>
          )}
        </div>
      </details>

      <details className="fold">
        <summary>{t('supp.productSection')}</summary>
        <div className="card !bg-surface mt-2">
          <label className="lbl" htmlFor="stock-brand">{t('common.brand')}</label>
          <input id="stock-brand" className="field on2 mb-3" maxLength={120} value={brand} onChange={(e) => setBrand(e.target.value)} />
          {single && (
            <>
              <label className="lbl" htmlFor="stock-amount">{t('supp.ingredients')}: {single.name} ({single.unit ?? 'mg'})</label>
              <NumberInput id="stock-amount" className="field on2 mb-3" value={amount} onChange={setAmount} />
            </>
          )}
          {!p.ownerId && <p className="small muted mb-3">{t('supp.ownCopyHint')}</p>}
          <button className="btn tinted" onClick={() => void saveProduct()} disabled={busy || (!brandChanged && !amountChanged)}>{t('common.save')}</button>
          {!single && <button className="btn plain mt-2" onClick={() => void openEditor()} disabled={busy}><Icon name="pencil" /> {t('supp.editIngredients')}</button>}
          <button className="btn plain mt-2" onClick={onSwitch} disabled={busy}><Icon name="repeat" /> {t('supp.switch')}</button>
        </div>
      </details>

      {buying && s && s.remaining !== null && <BoughtSheet item={item} left={Math.max(0, s.remaining)} unit={s.unit} suggested={s.packAmount} onClose={() => setBuying(false)} onChanged={onChanged} />}
    </>
  )
}

function BoughtSheet({ item, left, unit, suggested, onClose, onChanged }: { item: StackItem; left: number; unit: StockUnit; suggested: number | null; onClose: () => void; onChanged: () => void }) {
  const { t, user } = useApp()
  const [amount, setAmount] = useState<number | null>(suggested)
  const [packs, setPacks] = useState<number | null>(1)
  const [busy, setBusy] = useState(false)
  async function save() {
    setBusy(true)
    try {
      await api(`/api/v1/stack/${item.id}/restock`, { body: { amount, containers: packs } })
      onChanged()
      toast(t('common.saved'))
      onClose()
    } catch (e) {
      toast(errorText(e, t), true)
      setBusy(false)
    }
  }
  return (
    <Sheet open onClose={onClose} title={`${t('supp.stock.bought')}: ${item.supplement.name}`}>
      <label className="lbl" htmlFor="pack-amount">{t('supp.stock.perPack')} ({unitName(unit, t)})</label>
      <NumberInput id="pack-amount" className="field on2 mb-3" value={amount} onChange={setAmount} />
      <div className="flex items-center justify-between gap-3 mb-3">
        <div className="text-[0.9375rem]">{t('supp.stock.packs')}</div>
        <div style={{ width: 150 }}><Stepper value={packs} onChange={setPacks} step={1} min={1} max={100} ariaLabel={t('supp.stock.packs')} /></div>
      </div>
      {amount && packs ? <p className="small muted mb-3" role="status">{t('supp.stock.after', { amount: stockAmountText(t, user.locale, left + amount * packs, unit) })}</p> : null}
      <button className="btn primary" onClick={() => void save()} disabled={busy || !amount || !packs}>{t('supp.stock.bought')}</button>
      <button className="btn plain mt-2" onClick={onClose}>{t('common.cancel')}</button>
    </Sheet>
  )
}

/** Another product takes the item's place; a tracked stock needs to know what the new pack holds. */
export function SwitchSheet({ item, to, onClose, onChanged }: { item: StackItem; to: Supplement; onClose: () => void; onChanged: () => void }) {
  const { t } = useApp()
  const [amount, setAmount] = useState<number | null>(to.servingsPerContainer ? to.servingsPerContainer * perServing(to).amount : null)
  const [busy, setBusy] = useState(false)
  async function save() {
    setBusy(true)
    try {
      await api(`/api/v1/stack/${item.id}`, { method: 'PATCH', body: { supplementId: to.id, ...(amount !== null ? { stockAmount: amount } : {}) } })
      onChanged()
      toast(t('common.saved'))
      onClose()
    } catch (e) {
      toast((e as ApiError).code === 'already_in_stack' ? t('supp.inStackAlready') : errorText(e, t), true)
      setBusy(false)
    }
  }
  return (
    <Sheet open onClose={onClose} title={to.name}>
      <p className="small muted mb-3">{t('supp.switchHint')}{item.stock && <> {t('supp.switchOldStock')}</>}</p>
      <label className="lbl" htmlFor="switch-amount">{t('supp.stock.perPack')} ({unitName(perServing(to).unit, t)})</label>
      <NumberInput id="switch-amount" className="field on2 mb-3" value={amount} onChange={setAmount} placeholder={item.stock ? undefined : t('common.optional')} />
      <button className="btn primary" onClick={() => void save()} disabled={busy || (!!item.stock && amount === null)}>{t('supp.switch')}</button>
      <button className="btn plain mt-2" onClick={onClose}>{t('common.cancel')}</button>
    </Sheet>
  )
}
