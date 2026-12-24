'use client'
import { unitWord } from '@/components/units'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import { useApp } from '@/components/AppProvider'
import { SwipeRow } from '@/components/SwipeRow'
import Icon from '@/components/Icon'
import { shopUrl, StockLine, StockSection, SwitchSheet, unitName, useKnownTimeZone } from '@/components/StockSection'
import { SupplementLabel } from '@/components/SupplementParts'
import { Empty, ErrorBox, Header, NumberInput, Sheet, Skeleton, Stepper, Switch, toast, errorText, Tip } from '@/components/ui'
import { nativeRemindersAvailable, syncNativeReminders, syncRestockReminders } from '@/lib/client/nativeReminders'
import { api, ApiError, invalidate, useApi } from '@/lib/client/api'
import { addDays, localISO } from '@/lib/client/format'
import { repeatIntakePayload } from '@/lib/client/supplements'
import type { Intake, StackItem, Supplement } from '@/lib/client/types'
import type { MessageKey } from '@/i18n'
import { perServing, restockText } from '@/modules/supplements/stock'

export default function SupplementsPage() {
  const { t, fmt, user } = useApp()
  const params = useSearchParams()
  const router = useRouter()
  const date = params.get('date') ?? localISO()
  const stack = useApi<{ items: StackItem[] }>(`/api/v1/stack?date=${date}`)
  const history = useApi<{ items: Intake[] }>(`/api/v1/intakes?from=${addDays(date, -13)}&to=${date}`)
  const [finding, setFinding] = useState(false)
  const [open, setOpen] = useState<{ supplement: Supplement; item: StackItem | null; mode: 'log' | 'manage' } | null>(null)
  const [findMode, setFindMode] = useState<'log' | 'manage'>('manage')
  const productParam = params.get('product')
  const [switching, setSwitching] = useState<{ item: StackItem; to: Supplement | null } | null>(null)
  const [picking, setPicking] = useState(params.get('log') === '1' && !productParam)
  const repeatingRef = useRef<Set<string>>(new Set())
  const [repeatingIds, setRepeatingIds] = useState<Set<string>>(() => new Set())
  // the iPhone app schedules dose reminders on the phone (no web push in a web view): rebuilt
  // from the stack every time it loads, so a changed schedule is what the phone has
  const remindersOn = !!user.settings.supplementReminders
  const restockOn = !!user.settings.restockReminders
  useEffect(() => {
    if (!stack.data || !nativeRemindersAvailable()) return
    const items = stack.data.items
    // one after the other: the second counts what the first has planned
    void syncNativeReminders(items, t('tab.supplements'), remindersOn).then(() =>
      syncRestockReminders(items, { title: t('push.restock.title'), body: (i) => restockText(t, user.locale, i.supplement.name, i.stock!) }, restockOn),
    )
  }, [stack.data, remindersOn, restockOn, t, user.locale])

  useEffect(() => {
    if (!productParam) return
    let live = true
    api<{ supplement: Supplement }>(`/api/v1/supplements/${productParam}`)
      .then((r) => live && setOpen({ supplement: r.supplement, item: null, mode: 'manage' }))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [productParam])

  async function take(i: StackItem, time: string | null, servings: number) {
    try {
      await api('/api/v1/intakes', { body: { supplementId: i.supplementId, servings, date, scheduledTime: time } })
      refresh()
      toast(t('supp.taken'))
    } catch (e) {
      toast((e as ApiError).code === 'already_taken' ? t('supp.alreadyTaken') : errorText(e, t), true)
    }
  }
  const refresh = () => invalidate('/api/v1/stack', '/api/v1/intakes', '/api/v1/diary/', '/api/v1/analytics/')
  async function removeFromStack(i: StackItem) {
    try {
      await api(`/api/v1/stack/${i.id}`, { method: 'DELETE' })
      toast(t('supp.removed', { name: i.supplement.name }), false, {
        label: t('common.undo'),
        run: () =>
          // the stock comes back with what was left; its history went with the item
          void api('/api/v1/stack', { body: { supplementId: i.supplementId, schedule: i.schedule, countsTowardTotals: i.countsTowardTotals, favourite: i.favourite, stockAutoDeduct: i.stockAutoDeduct, restockLeadDays: i.restockLeadDays, buyUrl: i.buyUrl, ...(i.stock && i.stock.remaining !== null ? { stockAmount: Math.max(0, i.stock.remaining) } : {}) } })
            .then(refresh)
            .catch((e) => toast(errorText(e, t), true)),
      })
      refresh()
    } catch (e) {
      toast(errorText(e, t), true)
    }
  }
  async function removeIntake(h: Intake) {
    try {
      await api(`/api/v1/intakes/${h.id}`, { method: 'DELETE' })
      toast(t('common.deleted'), false, {
        label: t('common.undo'),
        run: () =>
          void (h.supplementId
            ? api('/api/v1/intakes', { body: { supplementId: h.supplementId, servings: h.servings, date: h.date, scheduledTime: h.scheduledTime ?? undefined, countsTowardTotals: h.countsTowardTotals, takenAt: h.takenAt } })
                .then(refresh)
                .catch((e) => toast(errorText(e, t), true))
            : undefined),
      })
      refresh()
    } catch (e) {
      toast(errorText(e, t), true)
    }
  }
  async function repeatIntake(h: Intake) {
    const payload = repeatIntakePayload(h, date, items)
    if (!payload || repeatingRef.current.has(h.id)) return
    repeatingRef.current.add(h.id)
    setRepeatingIds(new Set(repeatingRef.current))
    try {
      const r = await api<{ intake?: Intake; queued?: boolean }>('/api/v1/intakes', {
        body: payload,
        hint: { name: h.snapshot.name },
      })
      if (r.intake) {
        const added = r.intake
        history.setData((prev) => ({ items: [added, ...(prev?.items.filter((x) => x.id !== added.id) ?? [])] }))
      }
      refresh()
      toast(
        r.queued ? t('sync.pending') : t('supp.taken'),
        false,
        r.intake?.id
          ? {
              label: t('common.undo'),
              run: () =>
                void api(`/api/v1/intakes/${r.intake!.id}`, { method: 'DELETE' })
                  .then(refresh)
                  .catch((e) => toast(errorText(e, t), true)),
            }
          : undefined,
      )
    } catch (e) {
      toast((e as ApiError).code === 'already_taken' ? t('supp.alreadyTaken') : errorText(e, t), true)
    } finally {
      repeatingRef.current.delete(h.id)
      setRepeatingIds(new Set(repeatingRef.current))
    }
  }
  const items = stack.data?.items ?? []
  const due = items.filter((i) => i.today.doses.length)
  // the sheet shows the item as it is now, also after its stock or product changed (opened by a link
  // it only knows the product, so the first change notes the item)
  const fresh = open && items.find((i) => (open.item ? i.id === open.item.id : i.supplementId === open.supplement.id))
  const current = open && fresh ? { ...open, item: fresh, supplement: fresh.supplement } : open
  const openItem = (i: StackItem, mode: 'log' | 'manage' = 'manage') => setOpen({ supplement: i.supplement, item: i, mode })

  return (
    <>
      <Header
        title={t('supp.title')}
        sub={date === localISO() ? undefined : fmt.date(date)}
        right={<button data-tour="supp-add" className="iconbtn !bg-acc-soft !text-acc-ink" onClick={() => { setFindMode('manage'); setFinding(true) }} aria-label={t('supp.find')}><Icon name="plus" /></button>}
      />
      {stack.error && <ErrorBox error={stack.error} onRetry={stack.reload} t={t} stale={!!stack.data} />}

      {due.length > 0 && (
        <>
          <div className="sec-t"><span>{t('supp.due')}</span></div>
          <section className="sect-b mb-3">
            {due
              .flatMap((i) => i.today.doses.map((d) => ({ i, d })))
              .sort((a, b) => a.d.time.localeCompare(b.d.time))
              .map(({ i, d }) => (
                <div key={i.id + d.time} className="lrow">
                  <span className="lrow-m">
                    <span className="lrow-t clamp2">{i.supplement.name}</span>
                    <span className="lrow-s">{d.time} · {d.servings} × {i.supplement.servingQuantity} {unitWord(i.supplement.servingUnit, t)}</span>
                  </span>
                  {d.taken ? <span className="tag acc"><Icon name="check" /> {t('supp.taken')}</span> : <button className="btn tinted xs" onClick={() => take(i, d.time, d.servings)}>{t('supp.take')}</button>}
                </div>
              ))}
          </section>
        </>
      )}

      <div className="sec-t"><span>{t('supp.stack')}</span><button className="text-acc-ink hit" onClick={() => setPicking(true)}>{t('supp.logIntake')}</button></div>
      {stack.loading && <Skeleton h={60} />}
      {stack.data && !items.length && (
        <Empty icon="pill" title={t('supp.stackEmpty')} action={<button className="btn tinted sm" onClick={() => { setFindMode('manage'); setFinding(true) }}>{t('supp.find')}</button>}>
          {t('supp.stackEmptyHint')}
        </Empty>
      )}
      {items.length > 0 && <Tip id="swipe-supp" icon="pill">{t('tip.swipeSupp')}</Tip>}
      {items.length > 0 && (
        <section className="sect-b mb-3" data-tour="supp-stack">
          {items.map((i, idx) => (
            <SwipeRow key={i.id} peek={idx === 0 ? 'supp' : undefined} onCopy={() => take(i, i.today.doses.find((d) => !d.taken)?.time ?? null, i.schedule?.servings ?? 1)} copyIcon="check" copyLabel={t('supp.take')} onDelete={() => removeFromStack(i)} deleteIcon="minus" deleteLabel={t('supp.removeShort')}>
            {/* the button covers the whole row, the shop link lies on top of it */}
            <div className="lrow tap">
            <button className="flex items-center gap-3 flex-1 min-w-0 text-start after:absolute after:inset-0" onClick={() => openItem(i)}>
              <span className="lrow-i" style={{ '--tint': CAT_TINT[i.supplement.category] ?? 'var(--green)' } as React.CSSProperties}><Icon name="pill" /></span>
              <span className="lrow-m">
                <span className="lrow-t flex items-center gap-1.5 min-w-0">{i.favourite && <Icon name="starFill" className="text-acc-ink flex-none text-[0.875rem]" label={t('supp.favourite')} />}<span className="truncate">{i.supplement.name}</span></span>
                <span className="lrow-s truncate">
                  {[i.supplement.brand, t(`supp.cat.${i.supplement.category}` as MessageKey), i.schedule?.times.join(', ')].filter(Boolean).join(' · ')}
                  {!i.active && ' · off'}
                </span>
                <StockLine item={i} />
              </span>
            </button>
            {/* 12 px row gap + 4 px: 1rem to the chevron */}
            {i.stock?.dueToBuy && shopUrl(i) && <a className="btn tinted xs relative z-10 me-1 flex-none" href={shopUrl(i)!} target="_blank" rel="noreferrer noopener">{t('supp.stock.open')}</a>}
            <span className="lrow-c"><Icon name="chevronRight" /></span>
            </div>
            </SwipeRow>
          ))}
        </section>
      )}

      {items.some((i) => i.schedule?.times.length || i.stock) && <ReminderRow doses={items.some((i) => i.schedule?.times.length)} stock={items.some((i) => i.stock)} />}

      <div className="sec-t"><span>{t('supp.history')}</span><span>{fmt.date(addDays(date, -13), { day: 'numeric', month: 'short' })} – {fmt.date(date, { day: 'numeric', month: 'short' })}</span></div>
      {history.data && !history.data.items.length && <p className="small muted px-1">{t('supp.noHistory')}</p>}
      {history.data && history.data.items.length > 0 && (
        <section className="sect-b mb-3">
          {history.data.items.slice(0, 40).map((h) => {
            const canRepeat = !!h.supplementId
            const busy = repeatingIds.has(h.id)
            return (
              <SwipeRow
                key={h.id}
                onCopy={canRepeat ? () => void repeatIntake(h) : undefined}
                copyIcon="repeat"
                copyLabel={t('supp.repeatShort')}
                onDelete={() => removeIntake(h)}
                deleteLabel={t('common.delete')}
              >
                <div className="lrow">
                  <span className="lrow-m">
                    <span className="lrow-t clamp2">{h.snapshot.name}</span>
                    <span className="lrow-s">{fmt.date(h.date)} {fmt.time(h.takenAt)} · {h.servings} × {h.snapshot.servingQuantity} {unitWord(h.snapshot.servingUnit, t)}{!h.countsTowardTotals ? ` · ${t('supp.notCounted')}` : ''}</span>
                  </span>
                  {canRepeat && (
                    <button
                      type="button"
                      className="iconbtn !bg-acc-soft !text-acc-ink"
                      aria-label={t('supp.repeat')}
                      title={t('supp.repeat')}
                      aria-busy={busy || undefined}
                      disabled={busy}
                      onClick={() => void repeatIntake(h)}
                    >
                      <Icon name="repeat" />
                    </button>
                  )}
                  <button type="button" className="iconbtn" aria-label={t('common.delete')} onClick={() => removeIntake(h)}><Icon name="trash" /></button>
                </div>
              </SwipeRow>
            )
          })}
        </section>
      )}

      <FindSheet open={finding} onClose={() => { setFinding(false); setSwitching(null) }} onOpen={(s) => { setFinding(false); if (switching) return setSwitching({ ...switching, to: s }); setOpen({ supplement: s, item: items.find((i) => i.supplementId === s.id) ?? null, mode: findMode }) }} />
      <ProductSheet key={(open?.supplement.id ?? 'none') + (open?.mode ?? '') + (current?.item?.id ?? '')} data={current} date={date} onSwitch={(item) => { setOpen(null); setSwitching({ item, to: null }); setFinding(true) }} onClose={() => { setOpen(null); if (productParam) router.replace('/supplements') }} onChanged={() => { if (current?.item) setOpen(current); refresh() }} />
      {switching?.to && <SwitchSheet item={switching.item} to={switching.to} onClose={() => setSwitching(null)} onChanged={refresh} />}
      <Sheet open={picking} onClose={() => setPicking(false)} title={t('supp.logIntake')}>
        {items.length > 0 && (
          <section className="sect-b mb-3">
            {items.map((i) => (
              <div key={i.id} className="lrow-quick">
                <button className="lrow tap" onClick={() => { setPicking(false); openItem(i, 'log') }}>
                  <span className="lrow-i" style={{ '--tint': CAT_TINT[i.supplement.category] ?? 'var(--green)' } as React.CSSProperties}><Icon name="pill" /></span>
                  <span className="lrow-m"><span className="lrow-t clamp2">{i.supplement.name}</span><span className="lrow-s truncate">{(i.schedule?.servings ?? 1)} × {i.supplement.servingQuantity} {unitWord(i.supplement.servingUnit, t)}</span></span>
                </button>
                {/* one tap: the usual servings, counted as the next open dose; the row opens the details */}
                <span className="grid place-items-center pe-3">
                  <button className="btn tinted xs" onClick={() => { setPicking(false); void take(i, i.today.doses.find((d) => !d.taken)?.time ?? null, i.schedule?.servings ?? 1) }}>{t('supp.take')}</button>
                </span>
              </div>
            ))}
          </section>
        )}
        {!items.length && <p className="small muted mb-3">{t('supp.stackEmptyHint')}</p>}
        <button className="btn tinted" onClick={() => { setPicking(false); setFindMode('log'); setFinding(true) }}><Icon name="magnifier" /> {t('supp.logOther')}</button>
      </Sheet>
    </>
  )
}

/** The dose reminder moved to Settings, Notifications (2026-11-17); these rows say what is on and lead there. */
function ReminderRow({ doses, stock }: { doses: boolean; stock: boolean }) {
  const { t, user } = useApp()
  return (
    <section className="sect-b mb-3">
      {doses && <Link className="lrow tap" href="/settings/notifications">
        <span className="lrow-i" style={{ '--tint': 'var(--orange)' } as React.CSSProperties}><Icon name="bell" /></span>
        <span className="lrow-m"><span className="lrow-t">{t('supp.remind')}</span><span className="lrow-s">{t('notif.movedSub')}</span></span>
        <span className="lrow-v">{user.settings.supplementReminders ? t('settings.on') : t('settings.off')}</span>
        <span className="lrow-c"><Icon name="chevronRight" /></span>
      </Link>}
      {stock && <Link className="lrow tap" href="/settings/notifications">
        <span className="lrow-i" style={{ '--tint': 'var(--indigo)' } as React.CSSProperties}><Icon name="bag" /></span>
        <span className="lrow-m"><span className="lrow-t">{t('supp.restock')}</span><span className="lrow-s">{t('supp.restockHint')}</span></span>
        <span className="lrow-v">{user.settings.restockReminders ? t('settings.on') : t('settings.off')}</span>
        <span className="lrow-c"><Icon name="chevronRight" /></span>
      </Link>}
    </section>
  )
}

function FindSheet({ open, onClose, onOpen }: { open: boolean; onClose: () => void; onOpen: (s: Supplement) => void }) {
  const { t } = useApp()
  const [q, setQ] = useState('')
  const [dq, setDq] = useState('')
  const [dsld, setDsld] = useState<{ id: string; brand: string; name: string; offMarket: boolean }[] | null>(null)
  const [dsldBusy, setDsldBusy] = useState(false)
  const [dsldErr, setDsldErr] = useState<ApiError | null>(null)
  useEffect(() => {
    const id = setTimeout(() => setDq(q.trim()), 250)
    return () => clearTimeout(id)
  }, [q])
  const r = useApi<{ items: Supplement[] }>(open ? `/api/v1/supplements?q=${encodeURIComponent(dq)}&pageSize=20` : null)
  async function searchDsld() {
    setDsldBusy(true)
    setDsldErr(null)
    try {
      setDsld((await api<{ items: { id: string; brand: string; name: string; offMarket: boolean }[] }>(`/api/v1/supplements/dsld?q=${encodeURIComponent(dq)}`)).items)
    } catch (e) {
      setDsldErr(e as ApiError)
    } finally {
      setDsldBusy(false)
    }
  }
  async function importLabel(id: string) {
    try {
      const res = await api<{ supplement: Supplement }>(`/api/v1/supplements/dsld/${id}`, { method: 'POST' })
      invalidate('/api/v1/supplements')
      onOpen(res.supplement)
    } catch (e) {
      toast(errorText(e, t), true)
    }
  }
  return (
    <Sheet open={open} onClose={onClose} title={t('supp.find')} full>
      <input className="field on2 mb-3" type="search" enterKeyHint="search" autoFocus value={q} onChange={(e) => { setQ(e.target.value); setDsld(null) }} placeholder={t('supp.searchPlaceholder')} aria-label={t('supp.searchPlaceholder')} />
      {r.data && r.data.items.length > 0 && (
        <section className="sect-b mb-3">
          {r.data.items.map((s) => (
            <button key={s.id} className="lrow tap" onClick={() => onOpen(s)}>
              <span className="lrow-m"><span className="lrow-t clamp2">{s.name}</span><span className="lrow-s truncate">{[s.brand, t(`supp.cat.${s.category}` as MessageKey), t(`source.${s.source}` as MessageKey)].filter(Boolean).join(' · ')}</span></span>
              <span className="lrow-c"><Icon name="chevronRight" /></span>
            </button>
          ))}
        </section>
      )}
      {dq.length >= 2 && (
        <button className="btn mb-3" onClick={searchDsld} disabled={dsldBusy}><Icon name="globe" /> {dsldBusy ? t('common.loading') : t('supp.searchDsld')}</button>
      )}
      {dsldErr && <ErrorBox error={dsldErr} t={t} />}
      {dsld && (
        <section className="sect-b mb-3">
          {dsld.length === 0 && <div className="lrow muted">{t('add.noResults')}</div>}
          {dsld.map((d) => (
            <div key={d.id} className="lrow">
              <span className="lrow-m"><span className="lrow-t clamp2">{d.name}</span><span className="lrow-s truncate">{d.brand}{d.offMarket ? ` · ${t('supp.offMarket')}` : ''}</span></span>
              <button className="btn tinted xs" onClick={() => importLabel(d.id)}>{t('supp.import')}</button>
            </div>
          ))}
        </section>
      )}
      <Link href="/supplements/new" className="btn plain sm !w-full"><Icon name="pencil" /> {t('supp.addOwn')}</Link>
    </Sheet>
  )
}

const DAYS = [1, 2, 3, 4, 5, 6, 0]
const CAT_TINT: Record<string, string> = {
  creatine: 'var(--blue)',
  protein: 'var(--orange)',
  preworkout: 'var(--red)',
  electrolyte: 'var(--teal)',
  vitamin: 'var(--yellow)',
  mineral: 'var(--indigo)',
  multivitamin: 'var(--purple)',
  omega3: 'var(--teal)',
}

function ProductSheet({ data, date, onClose, onChanged, onSwitch }: { data: { supplement: Supplement; item: StackItem | null; mode: 'log' | 'manage' } | null; date: string; onClose: () => void; onChanged: () => void; onSwitch: (item: StackItem) => void }) {
  const { t } = useApp()
  const item = data?.item ?? null
  const [servings, setServings] = useState<number | null>(item?.schedule?.servings ?? 1)
  const [times, setTimes] = useState<string[]>(item?.schedule?.times ?? [])
  const [days, setDays] = useState<number[]>(item?.schedule?.days ?? [])
  const [newTime, setNewTime] = useState('')
  const [counts, setCounts] = useState(item?.countsTowardTotals ?? true)
  const [fav, setFav] = useState(item?.favourite ?? false)
  const [left, setLeft] = useState<number | null>(null)
  const knowTimeZone = useKnownTimeZone()
  const [busy, setBusy] = useState(false)
  if (!data) return null
  const s = data.supplement
  const dayNames = t('weekday.short').split(',')
  // a time that is picked counts, also without tapping + (that is for a second one)
  const planned = newTime && !times.includes(newTime) && times.length < 6 ? [...times, newTime] : times

  async function saveStack() {
    setBusy(true)
    const schedule = planned.length ? { times: [...planned].sort(), days, servings: servings ?? 1 } : null
    try {
      if (item) await api(`/api/v1/stack/${item.id}`, { method: 'PATCH', body: { schedule, countsTowardTotals: counts, favourite: fav } })
      else {
        if (left !== null) await knowTimeZone()
        await api('/api/v1/stack', { body: { supplementId: s.id, schedule, countsTowardTotals: counts, favourite: fav, ...(left !== null ? { stockAmount: left } : {}) } })
      }
      onChanged()
      toast(t('common.saved'))
      onClose()
    } catch (e) {
      toast(errorText(e, t), true)
    } finally {
      setBusy(false)
    }
  }
  async function logNow() {
    if (!servings) return
    try {
      // counts as the next scheduled dose of the day that is still open
      const next = item?.today.doses.find((d) => !d.taken)?.time ?? null
      await api('/api/v1/intakes', { body: { supplementId: s.id, servings, date, countsTowardTotals: counts, scheduledTime: next } })
      onChanged()
      toast(t('supp.taken'))
      onClose()
    } catch (e) {
      toast(errorText(e, t), true)
    }
  }
  async function remove() {
    if (!item) return
    await api(`/api/v1/stack/${item.id}`, { method: 'DELETE' })
    onChanged()
    onClose()
  }

  // logging is the main thing; the schedule and the label fold away (open when managing the stack)
  const logMode = data.mode === 'log'
  return (
    <Sheet open onClose={onClose} title={s.name}>
      <div className="small muted mb-3">{[s.brand, t(`supp.cat.${s.category}` as MessageKey), t(`supp.form.${s.form}` as MessageKey)].filter(Boolean).join(' · ')}</div>

      <div className="card !bg-surface">
        <div className="flex items-center justify-between gap-3 mb-3">
          <div>
            <div className="text-[0.9375rem]">{t('supp.servingsPerDose')}</div>
            <div className="small muted">{servings ? `${fmtNum(servings * s.servingQuantity)} ${unitWord(s.servingUnit, t)}` : '–'}</div>
          </div>
          <div style={{ width: 150 }}><Stepper value={servings} onChange={setServings} step={1} min={0.5} max={50} ariaLabel={t('supp.servingsPerDose')} /></div>
        </div>
        <button className="btn primary" onClick={logNow} disabled={!servings}><Icon name="check" /> {t('supp.logIntake')}</button>
      </div>

      <details className="fold" open={!logMode}>
        <summary>{t('supp.label')}</summary>
        <div className="card !bg-surface mt-2"><SupplementLabel s={s} /></div>
        {s.ownerId && s.source === 'user' && (
          <Link className="btn plain mt-2" href={`/supplements/new?edit=${s.id}`}><Icon name="pencil" /> {t('supp.editOwn')}</Link>
        )}
      </details>

      {item && !logMode && <StockSection key={item.supplementId} item={item} onChanged={onChanged} onSwitch={() => onSwitch(item)} />}

      <details className="fold" open={!logMode}>
        <summary>{item ? t('supp.planSection') : t('supp.addToStack')}</summary>
        <div className="card !bg-surface mt-2">
          <div className="lbl">{t('supp.times')}</div>
          <div className="flex flex-wrap gap-2 mb-3">
            {times.map((tm) => (
              <button key={tm} className="chip on inline-flex items-center gap-1" onClick={() => setTimes((x) => x.filter((y) => y !== tm))} aria-label={`${tm} ×`}>{tm} <Icon name="xmark" /></button>
            ))}
            <span className="inline-flex gap-1">
              <input type="time" className="field on2 !py-1 !w-[110px]" value={newTime} onChange={(e) => setNewTime(e.target.value)} aria-label={t('supp.times')} />
              <button className="iconbtn" disabled={!newTime} onClick={() => { setTimes(planned); setNewTime('') }} aria-label={t('common.add')}><Icon name="plus" /></button>
            </span>
          </div>
          {!planned.length && <p className="small muted mb-3">{t('supp.noTimes')}</p>}
          <div className="lbl">{t('supp.days')}</div>
          <div className="flex flex-wrap gap-1.5 mb-3">
            <button className={'chip' + (planned.length > 0 && days.length === 0 ? ' on' : '')} onClick={() => setDays([])}>{t('supp.everyDay')}</button>
            {DAYS.map((d) => (
              <button key={d} className={'chip' + (days.includes(d) ? ' on' : '')} aria-pressed={days.includes(d)} onClick={() => setDays((x) => (x.includes(d) ? x.filter((y) => y !== d) : [...x, d]))}>{dayNames[d]}</button>
            ))}
          </div>
          <div className="flex items-center justify-between gap-3 py-2">
            <div><div className="text-[0.9375rem]">{t('supp.counts')}</div><div className="small muted">{t('supp.countsHint')}</div></div>
            <Switch checked={counts} onChange={setCounts} label={t('supp.counts')} />
          </div>
          <div className="flex items-center justify-between gap-3 py-2">
            <div className="text-[0.9375rem]">{t('supp.favourite')}</div>
            <Switch checked={fav} onChange={setFav} label={t('supp.favourite')} />
          </div>
          {!item && (
            <div className="py-2">
              <label className="lbl" htmlFor="add-stock">{t('supp.stock.now')} ({unitName(perServing(s).unit, t)})</label>
              <NumberInput id="add-stock" className="field on2" value={left} onChange={setLeft} placeholder={t('common.optional')} />
              <p className="small muted mt-1">{t('supp.stock.setUpHint')}</p>
            </div>
          )}
          <button className="btn tinted mt-2" onClick={saveStack} disabled={busy}>{item ? t('common.save') : t('supp.addToStack')}</button>
          {item && <button className="btn danger mt-2" onClick={remove}>{t('supp.remove')}</button>}
        </div>
      </details>
    </Sheet>
  )
}

const fmtNum = (v: number) => String(Math.round(v * 100) / 100)
