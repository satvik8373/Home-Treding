import type { Candle } from '../shared/model.ts'

const IST_OFFSET = 330 * 60_000
export const ONE_MINUTE = 60_000
export function istDate(now = Date.now()): string { return new Date(now + IST_OFFSET).toISOString().slice(0, 10) }
export function istTime(day: string, hhmm: string): number { return Date.parse(`${day}T${hhmm}:00+05:30`) }
export function weekday(now: number): number { return new Date(now + IST_OFFSET).getUTCDay() }
export function completedBoundary(now: number): number { return Math.floor(now / ONE_MINUTE) * ONE_MINUTE }
export function isTradingDay(now: number): boolean { return ![0, 6].includes(weekday(now)) }
export function parseBrokerTime(value: unknown): number {
  if (typeof value === 'number') return value < 1e12 ? value * 1000 : value
  if (typeof value !== 'string') throw new Error('Broker candle has no timestamp.')
  // mStock's documented samples truncate the IST offset to +05.
  const normalized = value.replace(/\+05$/, '+05:30')
  const zoned = /(?:Z|[+-]\d\d:\d\d)$/.test(normalized) ? normalized : `${normalized.replace(' ', 'T')}+05:30`
  const result = Date.parse(zoned)
  if (!Number.isFinite(result)) throw new Error('Broker returned an invalid candle timestamp.')
  return result
}

/** Aggregate the 5 completed 1-minute opening bars (09:15–09:20 IST) into the locked reference candle. */
export function aggregateReference(bars: Candle[], day: string): Candle | null {
  const start0 = istTime(day, '09:15')
  const byStart = new Map<number, Candle>()
  for (const bar of bars) {
    if (bar.start >= start0 && bar.start < start0 + 5 * ONE_MINUTE && bar.end - bar.start === ONE_MINUTE) {
      byStart.set(bar.start, bar)
    }
  }
  const opening: Candle[] = []
  for (let i = 0; i < 5; i++) {
    const bar = byStart.get(start0 + i * ONE_MINUTE)
    if (!bar) return null
    opening.push(bar)
  }
  return {
    start: start0,
    end: start0 + 5 * ONE_MINUTE,
    open: opening[0].open,
    high: Math.max(...opening.map(bar => bar.high)),
    low: Math.min(...opening.map(bar => bar.low)),
    close: opening[4].close,
  }
}
