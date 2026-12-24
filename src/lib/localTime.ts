// The clock and the day in a person's own time zone. Pure, so the server and the phone share it.

export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

/**
 * Local date and minutes after midnight in a time zone. With a day start (settings.dayStartHour) the
 * date is the person's day: before that hour it is still the day before, the clock stays the clock.
 */
export function localNow(now: Date, tz: string, dayStartHour = 0): { date: string; minutes: number } {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  const read = (at: Date) => {
    const parts = fmt.formatToParts(at)
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '0'
    return { date: `${get('year')}-${get('month')}-${get('day')}`, minutes: Number(get('hour')) * 60 + Number(get('minute')) }
  }
  const clock = read(now)
  const h = dayStartHour > 0 && dayStartHour <= 6 ? Math.floor(dayStartHour) : 0
  return h ? { date: read(new Date(now.getTime() - h * 3_600_000)).date, minutes: clock.minutes } : clock
}

/** The person's time zone, or the default every reminder uses when none is known yet. */
export const zoneOf = (settings: { timezone?: string }): string => (settings.timezone && isTimeZone(settings.timezone) ? settings.timezone : 'Europe/Zurich')
