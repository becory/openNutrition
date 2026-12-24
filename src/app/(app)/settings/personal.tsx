'use client'
// Settings that make the app yours, in the places openGym keeps them: Look & Today (theme, accent
// colour, text size, motion, the Today screen) and Notifications (every push in one place, quiet
// hours, a test push).
import { useCallback, useEffect, useState } from 'react'
import { useApp } from '@/components/AppProvider'
import Icon from '@/components/Icon'
import { Row, Section, Segmented, Sheet, Switch, toast, errorText } from '@/components/ui'
import { ACCENTS, ACCENT_IDS, accentId, applyAccent, type AccentId } from '@/lib/accent'
import { api, invalidate, useApi } from '@/lib/client/api'
import { TEXT_ORDER, applyDisplay, followsSystemText, readDisplay, systemTextScale, type Display, type Motion, type TextSize } from '@/lib/client/display'
import { localISO } from '@/lib/client/format'
import { useHasPlugin } from '@/lib/client/native'
import { allowNativeReminders, syncNativeReminders } from '@/lib/client/nativeReminders'
import { ensurePush, pushSupported } from '@/lib/client/push'
import type { StackItem, Targets, User } from '@/lib/client/types'
import { TODAY_ALWAYS, TODAY_CARDS, isDefaultToday, moveCard, todayHidden, todayOrder, type TodayCard, type TodayId } from '@/lib/todayLayout'
import type { MessageKey } from '@/i18n'
import { MAX_MORE, MAX_TILES, OVERVIEW_TILES, cleanOverview, isDefaultOverview, isMoreCode, moreNutrients, moveItem, overviewTiles, type OverviewConf, type OverviewTile, isCompact } from '@/lib/overviewLayout'
import { NUTRIENTS, type NutrientCode, type NutrientGroup } from '@/lib/nutrients/registry'
import { nutrientIcon } from '@/lib/client/icons'
import { userRings } from '@/lib/client/rings'
import { useRestockReminder } from '@/components/useRestockReminder'
import { SettingsLink } from './sections'
import { usePatchMe } from './usePatchMe'
import { STATS_CARDS, isDefaultStats, moveStatsCard, statsHidden, statsOrder, statsVisible, type StatsCard } from '@/lib/statsLayout'

// --------------------------------------------------------------------- look --

export function LookPage() {
  const { t, user } = useApp()
  const patch = usePatchMe()
  const themes = ['system', 'dark', 'light'] as const
  const accent = accentId(user.settings.accent)
  const fasting = !!user.settings.fasting?.enabled
  const listed = TODAY_CARDS.filter((id) => id !== 'fasting' || fasting)
  const hidden = todayHidden(user.settings.today)
  const shown = listed.filter((id) => !hidden.has(id)).length
  const statsShown = statsVisible(user.settings.stats).length

  function pickAccent(id: AccentId) {
    // on the page at once; the account follows (and brings it to the other devices)
    applyAccent(id)
    void patch({ settings: { accent: id } })
  }

  return (
    <>
      <Section title={t('settings.theme')}>
        {themes.map((v) => (
          <Row key={v} icon={v === 'dark' ? 'moon' : v === 'light' ? 'sun' : 'gear'} tint={v === 'dark' ? 'var(--indigo)' : v === 'light' ? 'var(--orange)' : 'var(--grey)'} title={t(`settings.theme.${v}` as MessageKey)} onClick={() => patch({ theme: v })}>
            {user.theme === v && <span className="text-acc-ink text-[1.125rem]"><Icon name="check" label={t('settings.on')} /></span>}
          </Row>
        ))}
      </Section>

      <Section title={t('look.accent')} footer={t('look.accentHint')}>
        <div className="lrow !block">
          <div className="acc-swatches" role="radiogroup" aria-label={t('look.accent')}>
            {ACCENT_IDS.map((id) => (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={id === accent}
                aria-label={t(`accent.${id}` as MessageKey)}
                title={t(`accent.${id}` as MessageKey)}
                className={'swatch acc-sw' + (id === accent ? ' on' : '')}
                style={{ '--sw-d': ACCENTS[id].dark.acc, '--sw-l': ACCENTS[id].light.acc, '--sw-on-d': ACCENTS[id].dark.on, '--sw-on-l': ACCENTS[id].light.on } as React.CSSProperties}
                onClick={() => pickAccent(id)}
              >
                {id === accent && <Icon name="check" />}
              </button>
            ))}
          </div>
          <p className="acc-name">{t(`accent.${accent}` as MessageKey)}</p>
        </div>
      </Section>

      <DisplaySection />

      <Section tour="look-today">
        <SettingsLink id="today" value={t('today.custom.count', { n: shown, of: listed.length })} />
        <SettingsLink id="stats" value={t('today.custom.count', { n: statsShown, of: STATS_CARDS.length })} />
      </Section>
    </>
  )
}

function textOptions(t: ReturnType<typeof useApp>['t']) {
  const phone = followsSystemText()
  const label: Record<TextSize, string> = {
    smallest: t('look.text.smallest'),
    small: t('look.text.small'),
    default: phone ? t('look.text.phone') : t('look.text.default'),
    large: t('look.text.large'),
    larger: t('look.text.larger'),
    largest: t('look.text.largest'),
  }
  const sub: Partial<Record<TextSize, string>> = {
    default: phone ? t('look.text.phoneSub', { pct: Math.round(systemTextScale() * 100) }) : undefined,
    larger: t('look.text.largerSub'),
    largest: t('look.text.largestSub'),
  }
  return TEXT_ORDER.map((value) => ({ value, label: label[value], subtitle: sub[value] }))
}

/** Text size and Motion: this device only (lib/client/display.ts). */
function DisplaySection() {
  const { t } = useApp()
  // the device's own choice is only known in the browser: the server render and the first paint agree on the defaults
  const [d, setD] = useState<Display>({ text: 'default', motion: 'system' })
  const [ready, setReady] = useState(false)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- localStorage is read after mount, never during render
    setD(readDisplay())
    setReady(true)
  }, [])
  const set = (patch: Partial<Display>) => setD((prev) => applyDisplay({ ...prev, ...patch }, { save: true }))
  const opts = ready ? textOptions(t) : []
  const cur = opts.find((o) => o.value === d.text)
  return (
    <>
      <Section footer={t('look.deviceNote')}>
        <Row icon="note" tint="var(--blue)" title={t('look.textSize')} value={cur?.label ?? ''} chevron onClick={() => setOpen(true)} />
        <div className="lrow !flex-wrap gap-y-2">
          <span className="lrow-i" style={{ '--tint': 'var(--teal)' } as React.CSSProperties}><Icon name="sparkles" /></span>
          <span className="lrow-m" style={{ minWidth: '8rem' }}><span className="lrow-t">{t('look.motion')}</span><span className="lrow-s">{t('look.motionHint')}</span></span>
          <span className="seg-fit">
            <Segmented<Motion> label={t('look.motion')} value={d.motion} onChange={(v) => set({ motion: v })} options={[{ value: 'system', label: t('look.motion.system') }, { value: 'less', label: t('look.motion.less') }]} />
          </span>
        </div>
      </Section>
      {/* a tap applies at once and the sheet stays open: the preview, the sheet and the app behind it already show the size */}
      <Sheet open={open} onClose={() => setOpen(false)} title={t('look.textSize')}>
        <div className="tsz-preview" aria-live="polite">
          <div className="tsz-p-t">{t('look.text.previewTitle')}</div>
          <div className="tsz-p-s">{t('look.text.previewSub')}</div>
          <div className="tsz-p-f">{t('look.text.previewFoot')}</div>
        </div>
        <div className="sect-b mb-3" role="radiogroup" aria-label={t('look.textSize')}>
          {opts.map((o) => (
            <button key={o.value} type="button" role="radio" aria-checked={o.value === d.text} className="lrow tap" onClick={() => set({ text: o.value })}>
              <span className="lrow-m"><span className="lrow-t">{o.label}</span>{o.subtitle && <span className="lrow-s">{o.subtitle}</span>}</span>
              {o.value === d.text && <span className="text-acc-ink text-[1.125rem]"><Icon name="check" /></span>}
            </button>
          ))}
        </div>
        <button type="button" className="btn primary" onClick={() => setOpen(false)}>{t('common.done')}</button>
      </Sheet>
    </>
  )
}

// -------------------------------------------------------------------- today --

/** Settings, Look & Today, Today screen: show, hide and order the cards of Today. Saved with every tap. */
export function TodaySettingsPage() {
  const { t, user } = useApp()
  const patch = usePatchMe()
  const og = useApi<{ linked: boolean }>('/api/v1/integration/opengym')
  const [conf, setConf] = useState(user.settings.today ?? null)
  const order = todayOrder(conf)
  const hidden = todayHidden(conf)
  // the fasting card only exists while the timer is on (Settings, Drinks): no row for a card that cannot show
  const listed = order.filter((id) => id !== 'fasting' || !!user.settings.fasting?.enabled)
  const name = (id: TodayId) => t(`today.custom.card.${id}` as MessageKey)

  function save(next: { order: TodayCard[]; hidden: TodayId[] } | null) {
    setConf(next)
    return patch({ settings: { today: next } })
  }
  const move = (id: TodayCard, dir: -1 | 1) => void save({ order: moveCard(order, id, dir, listed), hidden: [...hidden] })
  const show = (id: TodayId, on: boolean) => void save({ order, hidden: on ? [...hidden].filter((x) => x !== id) : [...hidden, id] })

  return (
    <>
      <Section footer={t('today.custom.hint')}>
        {listed.map((id, i) => {
          const always = TODAY_ALWAYS.includes(id)
          return (
            <div key={id} className={'lrow td-row' + (hidden.has(id) ? ' off' : '')}>
              <span className="lrow-m"><span className="lrow-t">{name(id)}</span>{always && <span className="lrow-s">{t('today.custom.always')}</span>}</span>
              {/* one group, so on a narrow phone with large text the controls drop under the name together */}
              <span className="td-ctl">
                {!always && <Switch checked={!hidden.has(id)} onChange={(v) => show(id, v)} label={t('today.custom.show', { name: name(id) })} />}
                <button type="button" className="iconbtn up" disabled={i === 0} onClick={() => move(id, -1)} aria-label={t('today.custom.up', { name: name(id) })}><Icon name="chevronDown" /></button>
                <button type="button" className="iconbtn" disabled={i === listed.length - 1} onClick={() => move(id, 1)} aria-label={t('today.custom.down', { name: name(id) })}><Icon name="chevronDown" /></button>
              </span>
            </div>
          )
        })}
      </Section>

      <Section title={t('today.custom.also')}>
        <div className="lrow">
          <span className="lrow-i" style={{ '--tint': 'var(--rc-coral)' } as React.CSSProperties}><Icon name="drumstick" /></span>
          <span className="lrow-m"><span className="lrow-t">{name('pmeals')}</span><span className="lrow-s">{t('today.custom.pmealsHint')}</span></span>
          <Switch checked={!hidden.has('pmeals')} onChange={(v) => show('pmeals', v)} label={t('today.custom.show', { name: name('pmeals') })} />
        </div>
        {og.data?.linked && (
          <div className="lrow">
            <span className="lrow-i" style={{ '--tint': 'var(--grey)' } as React.CSSProperties}><Icon name="dumbbell" /></span>
            <span className="lrow-m"><span className="lrow-t">{name('training')}</span><span className="lrow-s">{t('today.custom.trainingHint')}</span></span>
            <Switch checked={!hidden.has('training')} onChange={(v) => show('training', v)} label={t('today.custom.show', { name: name('training') })} />
          </div>
        )}
      </Section>

      <OverviewSettings />

      <Section>
        <button type="button" className="lrow tap acc" disabled={isDefaultToday(conf)} onClick={() => void save(null).then(() => toast(t('today.custom.resetDone')))}>
          <span className="lrow-i"><Icon name="undo" /></span>
          <span className="lrow-t">{t('today.custom.reset')}</span>
        </button>
      </Section>
    </>
  )
}

// ----------------------------------------------------------------- overview --

/** groups of the add sheet, in registry order (energy is the big number, never in the list) */
const MORE_GROUPS: Exclude<NutrientGroup, 'energy'>[] = ['macro', 'carb', 'fat', 'mineral', 'vitamin', 'other']

/**
 * On the Today screen page: extra tiles in the overview grid (fibre and water next to energy and
 * protein) and the "More nutrients" list, picked and ordered (#100). Saved with every tap.
 */
function OverviewSettings() {
  const { t, user } = useApp()
  const patch = usePatchMe()
  const [conf, setConf] = useState<OverviewConf | null>(() => cleanOverview(user.settings.overview))
  const [adding, setAdding] = useState(false)
  const rings = userRings(user).map((r) => r.metric as string)
  const tiles = overviewTiles(conf)
  const shownTiles = overviewTiles(conf, rings)
  const more = moreNutrients(conf, user.settings.showMicronutrients)
  const nName = (c: NutrientCode) => t(`nutrient.${c}` as MessageKey)
  const tName = (id: OverviewTile) => (id === 'water' ? t('drinks.water') : id === 'supplements' ? t('tab.supplements') : nName(id))

  function save(next: OverviewConf | null) {
    const clean = cleanOverview(next)
    setConf(clean)
    return patch({ settings: { overview: clean } })
  }
  const setTile = (id: OverviewTile, on: boolean) => void save({ ...conf, tiles: on ? [...tiles, id] : tiles.filter((x) => x !== id), more: conf?.more })
  const setMore = (list: NutrientCode[]) => void save({ ...conf, tiles, more: list })
  const free = NUTRIENTS.filter((d) => isMoreCode(d.code) && !more.includes(d.code as NutrientCode))

  return (
    <>
      <Section title={t('ovs.layout')} footer={t('ovs.compactHint')}>
        <div className="lrow">
          <span className="lrow-m"><span className="lrow-t">{t('ovs.compact')}</span></span>
          <Switch checked={isCompact(conf)} onChange={(v) => void save({ ...conf, tiles, compact: v ? undefined : false })} label={t('ovs.compact')} />
        </div>
      </Section>
      <Section title={t('ovs.tiles')} footer={t('ovs.tilesHint', { n: MAX_TILES })}>
        {OVERVIEW_TILES.map((id) => {
          const ring = rings.includes(id)
          const on = ring || shownTiles.includes(id)
          return (
            <div key={id} className={'lrow td-row' + (on ? '' : ' off')}>
              <span className="lrow-i" style={{ '--tint': 'var(--grey)' } as React.CSSProperties}><Icon name={nutrientIcon(id)} /></span>
              <span className="lrow-m">
                <span className="lrow-t">{tName(id)}</span>
                {ring ? <span className="lrow-s">{t('ovs.inRings')}</span> : id === 'water' ? <span className="lrow-s">{t('ovs.waterHint')}</span> : null}
              </span>
              {!ring && <Switch checked={on} disabled={!on && tiles.length >= MAX_TILES} onChange={(v) => setTile(id, v)} label={t('today.custom.show', { name: tName(id) })} />}
            </div>
          )
        })}
      </Section>

      <Section title={t('ovs.more')} footer={more.length ? t('ovs.moreHint') : t('ovs.empty')}>
        {more.map((c, i) => (
          <div key={c} className="lrow td-row">
            <span className="lrow-m"><span className="lrow-t flex items-center gap-2"><Icon name={nutrientIcon(c)} className="dim" />{nName(c)}</span></span>
            <span className="td-ctl">
              <button type="button" className="iconbtn" onClick={() => setMore(more.filter((x) => x !== c))} aria-label={t('ovs.remove', { name: nName(c) })}><Icon name="xmark" /></button>
              <button type="button" className="iconbtn up" disabled={i === 0} onClick={() => setMore(moveItem(more, c, -1))} aria-label={t('today.custom.up', { name: nName(c) })}><Icon name="chevronDown" /></button>
              <button type="button" className="iconbtn" disabled={i === more.length - 1} onClick={() => setMore(moveItem(more, c, 1))} aria-label={t('today.custom.down', { name: nName(c) })}><Icon name="chevronDown" /></button>
            </span>
          </div>
        ))}
        <button type="button" className="lrow tap acc" disabled={more.length >= MAX_MORE || !free.length} onClick={() => setAdding(true)}>
          <span className="lrow-i"><Icon name="plus" /></span>
          <span className="lrow-t">{t('ovs.add')}</span>
        </button>
      </Section>

      <Section>
        <button type="button" className="lrow tap acc" disabled={isDefaultOverview(conf)} onClick={() => void save(null).then(() => toast(t('ovs.resetDone')))}>
          <span className="lrow-i"><Icon name="undo" /></span>
          <span className="lrow-t">{t('ovs.reset')}</span>
        </button>
      </Section>

      {/* the sheet stays open: add a few in a row, Done when finished */}
      <Sheet open={adding} onClose={() => setAdding(false)} title={t('ovs.add')}>
        {!free.length && <p className="small muted mb-3">{t('ovs.allAdded')}</p>}
        {MORE_GROUPS.map((g) => {
          const list = free.filter((d) => d.group === g)
          if (!list.length) return null
          return (
            <Section key={g} title={t(`ovs.group.${g}` as MessageKey)}>
              {list.map((d) => (
                <button key={d.code} type="button" className="lrow tap" disabled={more.length >= MAX_MORE} onClick={() => setMore([...more, d.code as NutrientCode])}>
                  <span className="lrow-m"><span className="lrow-t flex items-center gap-2"><Icon name={nutrientIcon(d.code)} className="dim" />{nName(d.code as NutrientCode)}</span></span>
                  <span className="text-acc-ink"><Icon name="plus" /></span>
                </button>
              ))}
            </Section>
          )
        })}
        <button type="button" className="btn primary" onClick={() => setAdding(false)}>{t('common.done')}</button>
      </Sheet>
    </>
  )
}

// -------------------------------------------------------------------- stats --

/** the existing heading of each Stats card, so the list says what the screen says */
const STATS_NAME: Record<StatsCard, MessageKey> = {
  tiles: 'stats.custom.card.tiles',
  links: 'stats.custom.card.links',
  heatmap: 'insights.heatmap',
  calories: 'insights.calories',
  macros: 'insights.macros',
  averages: 'insights.weekly',
  drinks: 'drinks.title',
  micros: 'insights.micros',
  supplements: 'insights.supplements',
  patterns: 'pattern.title',
  weight: 'insights.weight',
  measurements: 'measure.title',
}

/** Settings, Look & Today, Stats screen (#47): show, hide and order the cards of Stats. Saved with every tap. */
export function StatsSettingsPage() {
  const { t, user } = useApp()
  const patch = usePatchMe()
  const [conf, setConf] = useState(user.settings.stats ?? null)
  const order = statsOrder(conf)
  const hidden = statsHidden(conf)
  const name = (id: StatsCard) => t(STATS_NAME[id])

  function save(next: { order: StatsCard[]; hidden: StatsCard[] } | null) {
    setConf(next)
    return patch({ settings: { stats: next } })
  }
  const move = (id: StatsCard, dir: -1 | 1) => void save({ order: moveStatsCard(order, id, dir), hidden: [...hidden] })
  const show = (id: StatsCard, on: boolean) => void save({ order, hidden: on ? [...hidden].filter((x) => x !== id) : [...hidden, id] })

  return (
    <>
      <Section footer={t('stats.custom.hint')}>
        {order.map((id, i) => (
          <div key={id} className={'lrow td-row' + (hidden.has(id) ? ' off' : '')}>
            <span className="lrow-m"><span className="lrow-t">{name(id)}</span></span>
            <span className="td-ctl">
              <Switch checked={!hidden.has(id)} onChange={(v) => show(id, v)} label={t('today.custom.show', { name: name(id) })} />
              <button type="button" className="iconbtn up" disabled={i === 0} onClick={() => move(id, -1)} aria-label={t('today.custom.up', { name: name(id) })}><Icon name="chevronDown" /></button>
              <button type="button" className="iconbtn" disabled={i === order.length - 1} onClick={() => move(id, 1)} aria-label={t('today.custom.down', { name: name(id) })}><Icon name="chevronDown" /></button>
            </span>
          </div>
        ))}
      </Section>
      <Section>
        <button type="button" className="lrow tap acc" disabled={isDefaultStats(conf)} onClick={() => void save(null).then(() => toast(t('stats.custom.resetDone')))}>
          <span className="lrow-i"><Icon name="undo" /></span>
          <span className="lrow-t">{t('today.custom.reset')}</span>
        </button>
      </Section>
    </>
  )
}

// ------------------------------------------------------------ notifications --

type Settings = User['settings']

/** How many of the reminders with a switch are on (the row on the settings root says so). */
export function remindersOn(s: Settings): number {
  return [s.waterReminders?.enabled, s.supplementReminders, s.restockReminders, s.logReminder?.enabled, s.weighInReminder?.enabled, s.proteinNudge?.enabled, s.weeklySummary].filter(Boolean).length
}

const toMin = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5))
/** The same window as the server's inQuietHours (modules/push/service.ts), for the hint under a time. */
export function inQuiet(q: Settings['quietHours'], time: string): boolean {
  if (!q?.enabled) return false
  const a = toMin(q.from)
  const b = toMin(q.to)
  const m = toMin(time)
  if (a === b) return false
  return a < b ? m >= a && m < b : m >= a || m < b
}

type PushState = 'checking' | 'native' | 'ios' | 'unsupported' | 'denied' | 'off' | 'on'

/** What this device can do about push right now. */
function usePushState(native: boolean): [PushState, () => void] {
  const [state, setState] = useState<PushState>('checking')
  const check = useCallback(async () => {
    if (native) return setState('native')
    // an iPhone only gets web push once the app sits on the Home Screen: say that, not "cannot"
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent)
    const standalone = window.matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true
    if (ios && !standalone) return setState('ios')
    if (!pushSupported()) return setState('unsupported')
    if (Notification.permission === 'denied') return setState('denied')
    if (Notification.permission !== 'granted') return setState('off')
    try {
      const reg = await navigator.serviceWorker.getRegistration()
      setState((await reg?.pushManager.getSubscription()) ? 'on' : 'off')
    } catch {
      setState('off')
    }
  }, [native])
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the browser's permission is read after mount, never during render
    void check()
  }, [check])
  return [state, () => void check()]
}

/** Settings, Notifications: every push the app sends, each with its switch and time; quiet hours; a test. */
export function NotificationsPage() {
  const { t, user } = useApp()
  const patch = usePatchMe()
  const s = user.settings
  const native = useHasPlugin('LocalNotifications')
  const [state, recheck] = usePushState(native)
  const restock = useRestockReminder()
  const push = useApi<{ publicKey: string; devices: number }>('/api/v1/push')
  const targets = useApi<{ current: Targets | null; base?: Targets | null }>('/api/v1/me/targets')
  const [busy, setBusy] = useState(false)
  const water = s.waterReminders ?? { enabled: false, from: '09:00', to: '21:00', everyMin: 120 }
  const quiet = s.quietHours ?? { enabled: false, from: '22:00', to: '07:00' }

  async function enableHere() {
    setBusy(true)
    try {
      await ensurePush(t)
      invalidate('/api/v1/push')
    } catch (e) {
      toast(errorText(e, t), true)
    } finally {
      recheck()
      setBusy(false)
    }
  }

  /**
   * Switches a reminder. Turning one on also sets this device up for push when it can be (the
   * permission prompt); a device that cannot show them still saves the choice for the others.
   */
  async function toggle(on: boolean, settings: Partial<Settings>, after?: () => void) {
    if (!on) return patch({ settings })
    setBusy(true)
    try {
      if (state === 'off') {
        await ensurePush(t)
        invalidate('/api/v1/push')
      }
      await patch({ settings })
      after?.()
    } catch (e) {
      toast(errorText(e, t), true)
    } finally {
      recheck()
      setBusy(false)
    }
  }

  /** Dose reminders: the iPhone app schedules them on the phone itself, everything else gets a push. */
  async function supplements(on: boolean) {
    if (!native) return toggle(on, { supplementReminders: on }, () => toast(t('supp.remindOn')))
    setBusy(true)
    try {
      if (on && !(await allowNativeReminders())) throw new Error(t('iphone.notifyDenied'))
      await patch({ settings: { supplementReminders: on } })
      const stack = await api<{ items: StackItem[] }>(`/api/v1/stack?date=${localISO()}`)
      await syncNativeReminders(stack.items, t('tab.supplements'), on)
      if (on) toast(t('supp.remindOn'))
    } catch (e) {
      toast(errorText(e, t), true)
    } finally {
      setBusy(false)
    }
  }

  async function test() {
    try {
      await api('/api/v1/push/test', { method: 'POST' })
      toast(t('drinks.push.testSent'))
    } catch (e) {
      toast((e as { code?: string }).code === 'no_device' ? t('notif.testNone') : errorText(e, t), true)
    }
  }

  const STATE: Record<Exclude<PushState, 'checking'>, [MessageKey, MessageKey | null]> = {
    native: ['notif.device', 'iphone.remindersLocal'],
    ios: ['notif.state.ios', 'notif.state.iosSub'],
    unsupported: ['notif.state.unsupported', 'notif.state.unsupportedSub'],
    denied: ['notif.state.denied', 'notif.state.deniedSub'],
    off: ['notif.state.off', 'notif.state.offSub'],
    on: ['notif.state.on', null],
  }
  const timed = (key: 'logReminder' | 'weighInReminder' | 'proteinNudge', fallback: string, label: MessageKey) => {
    const r = s[key]
    if (!r?.enabled) return null
    return (
      <div className="lrow nt-sub">
        <span className="lrow-m"><span className="lrow-t">{t('push.log.time')}</span>{inQuiet(s.quietHours, r.time) && <span className="lrow-s nt-warn">{t('notif.quietInside')}</span>}</span>
        <input type="time" className="timef" value={r.time ?? fallback} onChange={(e) => e.target.value && patch({ settings: { [key]: { enabled: true, time: e.target.value } } })} aria-label={`${t(label)}: ${t('push.log.time')}`} />
      </div>
    )
  }

  return (
    <>
      {state !== 'checking' && (
        <div className={'callout' + (state === 'on' ? ' ok' : '')} role="status">
          <b>{t(STATE[state][0])}</b>
          <span>{state === 'on' ? t('notif.state.onSub', { n: push.data?.devices ?? 1 }) : t(STATE[state][1]!)}</span>
          {state === 'off' && (
            <button type="button" className="btn primary sm" disabled={busy} onClick={() => void enableHere()}><Icon name="bell" /> {t('notif.enable')}</button>
          )}
        </div>
      )}

      <Section title={t('notif.reminders')}>
        <div className="lrow">
          <span className="lrow-i" style={{ '--tint': 'var(--rc-sky)' } as React.CSSProperties}><Icon name="glass" /></span>
          <span className="lrow-m"><span className="lrow-t">{t('drinks.push.enable')}</span><span className="lrow-s">{t('drinks.push.enableHint')}</span></span>
          <Switch checked={water.enabled} onChange={(v) => void toggle(v, { waterReminders: { ...water, enabled: v } }, () => { if (!(targets.data?.base ?? targets.data?.current)?.water) toast(t('drinks.push.needGoal')) })} label={t('drinks.push.enable')} disabled={busy} />
        </div>
        {water.enabled && (
          <>
            <div className="lrow nt-sub">
              <span className="lrow-m"><span className="lrow-t">{t('drinks.push.from')}</span></span>
              <input type="time" className="timef" value={water.from} onChange={(e) => e.target.value && patch({ settings: { waterReminders: { ...water, from: e.target.value } } })} aria-label={`${t('drinks.push.enable')}: ${t('drinks.push.from')}`} />
            </div>
            <div className="lrow nt-sub">
              <span className="lrow-m"><span className="lrow-t">{t('drinks.push.to')}</span></span>
              <input type="time" className="timef" value={water.to} onChange={(e) => e.target.value && patch({ settings: { waterReminders: { ...water, to: e.target.value } } })} aria-label={`${t('drinks.push.enable')}: ${t('drinks.push.to')}`} />
            </div>
            <div className="lrow nt-sub !flex-wrap gap-y-2">
              <span className="lrow-m" style={{ minWidth: '7rem' }}><span className="lrow-t">{t('drinks.push.every')}</span></span>
              <span className="seg-fit">
                <Segmented label={t('drinks.push.every')} value={String(water.everyMin)} onChange={(v) => patch({ settings: { waterReminders: { ...water, everyMin: Number(v) } } })} options={['60', '90', '120', '180'].map((m) => ({ value: m, label: Number(m) % 60 === 0 ? `${Number(m) / 60} h` : `${m} min` }))} />
              </span>
            </div>
          </>
        )}
        <div className="lrow">
          <span className="lrow-i" style={{ '--tint': 'var(--green)' } as React.CSSProperties}><Icon name="pill" /></span>
          <span className="lrow-m"><span className="lrow-t">{t('supp.remind')}</span><span className="lrow-s">{t('supp.remindHint')}</span></span>
          <Switch checked={!!s.supplementReminders} onChange={(v) => void supplements(v)} label={t('supp.remind')} disabled={busy} />
        </div>
        <div className="lrow">
          <span className="lrow-i" style={{ '--tint': 'var(--indigo)' } as React.CSSProperties}><Icon name="bag" /></span>
          <span className="lrow-m"><span className="lrow-t">{t('supp.restock')}</span><span className="lrow-s">{t('supp.restockHint')}</span></span>
          <Switch checked={restock.on} onChange={(v) => void restock.set(v).then(recheck)} label={t('supp.restock')} disabled={busy || restock.busy} />
        </div>
        <div className="lrow">
          <span className="lrow-i" style={{ '--tint': 'var(--orange)' } as React.CSSProperties}><Icon name="bell" /></span>
          <span className="lrow-m"><span className="lrow-t">{t('push.log.setting')}</span><span className="lrow-s">{t('push.log.settingHint')}</span></span>
          <Switch checked={!!s.logReminder?.enabled} onChange={(v) => void toggle(v, { logReminder: { enabled: v, time: s.logReminder?.time ?? '20:00' } })} label={t('push.log.setting')} disabled={busy} />
        </div>
        {timed('logReminder', '20:00', 'push.log.setting')}
        <div className="lrow">
          <span className="lrow-i" style={{ '--tint': 'var(--teal)' } as React.CSSProperties}><Icon name="scale" /></span>
          <span className="lrow-m"><span className="lrow-t">{t('push.weigh.setting')}</span><span className="lrow-s">{t('push.weigh.settingHint')}</span></span>
          <Switch checked={!!s.weighInReminder?.enabled} onChange={(v) => void toggle(v, { weighInReminder: { enabled: v, time: s.weighInReminder?.time ?? '07:00' } })} label={t('push.weigh.setting')} disabled={busy} />
        </div>
        {timed('weighInReminder', '07:00', 'push.weigh.setting')}
        <div className="lrow">
          <span className="lrow-i" style={{ '--tint': 'var(--protein)' } as React.CSSProperties}><Icon name="drumstick" /></span>
          <span className="lrow-m"><span className="lrow-t">{t('push.protein.setting')}</span><span className="lrow-s">{t('push.protein.settingHint')}</span></span>
          <Switch checked={!!s.proteinNudge?.enabled} onChange={(v) => void toggle(v, { proteinNudge: { enabled: v, time: s.proteinNudge?.time ?? '19:00' } })} label={t('push.protein.setting')} disabled={busy} />
        </div>
        {timed('proteinNudge', '19:00', 'push.protein.setting')}
        <div className="lrow">
          <span className="lrow-i" style={{ '--tint': 'var(--indigo)' } as React.CSSProperties}><Icon name="calendar" /></span>
          <span className="lrow-m"><span className="lrow-t">{t('push.week.setting')}</span><span className="lrow-s">{t('push.week.settingHint')}</span></span>
          <Switch checked={!!s.weeklySummary} onChange={(v) => void toggle(v, { weeklySummary: v })} label={t('push.week.setting')} disabled={busy} />
        </div>
      </Section>

      <Section title={t('notif.auto')}>
        <Row icon="moon" tint="var(--purple)" title={t('notif.fast')} subtitle={t('notif.fastSub')} value={s.fasting?.enabled ? t('settings.on') : t('settings.off')} />
        <Row icon="camera" tint="var(--grey)" title={t('notif.photo')} subtitle={t('notif.photoSub')} />
      </Section>

      <Section footer={t('notif.quietHint')}>
        <div className="lrow">
          <span className="lrow-i" style={{ '--tint': 'var(--indigo)' } as React.CSSProperties}><Icon name="moon" /></span>
          <span className="lrow-m"><span className="lrow-t">{t('notif.quiet')}</span></span>
          <Switch checked={quiet.enabled} onChange={(v) => patch({ settings: { quietHours: { ...quiet, enabled: v } } })} label={t('notif.quiet')} />
        </div>
        {quiet.enabled && (
          <>
            <div className="lrow nt-sub">
              <span className="lrow-m"><span className="lrow-t">{t('drinks.push.from')}</span></span>
              <input type="time" className="timef" value={quiet.from} onChange={(e) => e.target.value && patch({ settings: { quietHours: { ...quiet, from: e.target.value } } })} aria-label={`${t('notif.quiet')}: ${t('drinks.push.from')}`} />
            </div>
            <div className="lrow nt-sub">
              <span className="lrow-m"><span className="lrow-t">{t('drinks.push.to')}</span></span>
              <input type="time" className="timef" value={quiet.to} onChange={(e) => e.target.value && patch({ settings: { quietHours: { ...quiet, to: e.target.value } } })} aria-label={`${t('notif.quiet')}: ${t('drinks.push.to')}`} />
            </div>
          </>
        )}
      </Section>

      {!native && (
        <Section footer={t('notif.testHint')}>
          <button type="button" className="lrow tap acc" onClick={() => void test()}>
            <span className="lrow-i"><Icon name="bell" /></span>
            <span className="lrow-t">{t('notif.test')}</span>
          </button>
        </Section>
      )}
    </>
  )
}
