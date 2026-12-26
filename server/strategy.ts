import { effectiveStopPrice } from '../shared/strategy.ts'
import { targetPrice, targetDeadline, targetEnabled } from '../shared/targets.ts'
import { istDate } from './time.ts'
import type { Candle, Fill, Leg, OrderIntent, Reason, Side, TradingSession } from '../shared/model.ts'
import { RULES } from '../shared/model.ts'
import { FIVE_MINUTES, istTime } from './time.ts'
import { DEFAULT_SETTINGS, morningCloseRuleOf, settingsFor } from '../shared/settings.ts'
import type { StrategySettings } from '../shared/settings.ts'

export const money = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100
export const isEntryReason = (reason: Reason) => reason === 'BREAKOUT' || reason === 'MANUAL_ENTRY'

export function validCandle(c: Candle): boolean {
  return [c.open, c.high, c.low, c.close].every(x => Number.isFinite(x) && x > 0)
    && c.high >= Math.max(c.open, c.close, c.low) && c.low <= Math.min(c.open, c.close)
    && c.end - c.start === FIVE_MINUTES
}

/** Strict same-day low helper: never returns a value from a previous trading day. */
export function sameDayLow(leg: Pick<Leg, 'dayLow' | 'dayLowDate'>, day: string): number | null {
  return leg.dayLowDate === day && leg.dayLow != null && Number.isFinite(leg.dayLow) && leg.dayLow > 0 ? leg.dayLow : null
}

/** Updates a leg's intraday low/high strictly for the current trading day. */
export function recordSameDayPrice(leg: Leg, price: number, at: number, day: string): boolean {
  if (!Number.isFinite(price) || price <= 0) return false
  if (istDate(at) !== day) return false
  let changed = false
  if (leg.dayLowDate !== day) {
    leg.dayLowDate = day
    leg.dayLow = money(price)
    leg.dayLowAt = at
    leg.dayHigh = money(price)
    return true
  }
  if (leg.dayLow == null || price < leg.dayLow) {
    leg.dayLow = money(price)
    leg.dayLowAt = at
    changed = true
  }
  if (leg.dayHigh == null || price > leg.dayHigh) {
    leg.dayHigh = money(price)
  }
  return changed
}

/** Seeds same-day low/high strictly from completed candles on `day` starting at 09:15 IST. */
export function seedSameDayRange(leg: Leg, bars: Candle[], day: string): void {
  const startOfDay = istTime(day, RULES.referenceStart)
  const endOfDay = istTime(day, '15:30')
  let low: number | null = leg.dayLowDate === day && leg.dayLow != null && leg.dayLow > 0 ? leg.dayLow : null
  let lowAt: number | null = leg.dayLowDate === day ? (leg.dayLowAt ?? null) : null
  let high: number | null = leg.dayLowDate === day && leg.dayHigh != null && leg.dayHigh > 0 ? leg.dayHigh : null
  for (const bar of bars) {
    if (!validCandle(bar) || bar.start < startOfDay || bar.end > endOfDay || istDate(bar.start) !== day) continue
    if (low == null || bar.low < low) { low = money(bar.low); lowAt = bar.start }
    if (high == null || bar.high > high) { high = money(bar.high) }
  }
  if (low != null) {
    leg.dayLowDate = day
    leg.dayLow = low
    leg.dayLowAt = lowAt
    leg.dayHigh = high
  }
}

export function selectMorning940Side(params: {
  settings: StrategySettings
  ceRefClose: number
  peRefClose: number
  ceClose: number
  peClose: number
  spotRefClose?: number | null
  spotClose?: number | null
}): { selectedSide: Side | null; explanation: string } {
  const rule = morningCloseRuleOf(params.settings)
  if (rule === 'spot_above_920') {
    if (params.spotRefClose == null || params.spotClose == null || !Number.isFinite(params.spotRefClose) || !Number.isFinite(params.spotClose)) {
      return { selectedSide: null, explanation: 'NIFTY spot 09:40 close is unavailable; no side selected.' }
    }
    const diff = money(params.spotClose - params.spotRefClose)
    if (diff > 0) return { selectedSide: 'CE', explanation: `NIFTY spot closed +${diff} pts above its 09:20 close (${params.spotRefClose} → ${params.spotClose}); selected CE.` }
    if (diff < 0) return { selectedSide: 'PE', explanation: `NIFTY spot closed ${diff} pts below its 09:20 close (${params.spotRefClose} → ${params.spotClose}); selected PE.` }
    return { selectedSide: null, explanation: `NIFTY spot closed flat at its 09:20 level (${params.spotClose}); no entry taken.` }
  }
  if (rule === 'option_higher_close') {
    if (params.ceClose > params.peClose) return { selectedSide: 'CE', explanation: `CE closed higher than PE at decision time (₹${params.ceClose} vs ₹${params.peClose}); selected CE.` }
    if (params.peClose > params.ceClose) return { selectedSide: 'PE', explanation: `PE closed higher than CE at decision time (₹${params.peClose} vs ₹${params.ceClose}); selected PE.` }
    return { selectedSide: null, explanation: `CE and PE closed equal (₹${params.ceClose}); no entry taken.` }
  }
  // Default: option_above_920
  const ceDiff = money(params.ceClose - params.ceRefClose)
  const peDiff = money(params.peClose - params.peRefClose)
  const cePct = params.ceRefClose > 0 ? ceDiff / params.ceRefClose : 0
  const pePct = params.peRefClose > 0 ? peDiff / params.peRefClose : 0
  const ceAbove = ceDiff > 0
  const peAbove = peDiff > 0
  if (ceAbove && !peAbove) {
    return { selectedSide: 'CE', explanation: `CE closed +₹${ceDiff} above its 09:20 close (${params.ceRefClose} → ${params.ceClose}); PE did not (${peDiff}). Selected CE.` }
  }
  if (peAbove && !ceAbove) {
    return { selectedSide: 'PE', explanation: `PE closed +₹${peDiff} above its 09:20 close (${params.peRefClose} → ${params.peClose}); CE did not (${ceDiff}). Selected PE.` }
  }
  if (ceAbove && peAbove) {
    const pick: Side = pePct > cePct || (pePct === cePct && peDiff > ceDiff) ? 'PE' : 'CE'
    return {
      selectedSide: pick,
      explanation: `Both closed above 09:20 (CE +${(cePct * 100).toFixed(2)}% / +₹${ceDiff}, PE +${(pePct * 100).toFixed(2)}% / +₹${peDiff}); selected stronger side ${pick}.`,
    }
  }
  return { selectedSide: null, explanation: `Neither CE (${ceDiff}) nor PE (${peDiff}) closed above its 09:20 close at decision time; no entry taken.` }
}

export function levels(referenceClose: number, settings: StrategySettings = DEFAULT_SETTINGS): { upper: number; lower: number } {
  if (!Number.isFinite(referenceClose) || referenceClose <= 0) throw new Error('A valid reference close is required.')
  return {
    upper: money(referenceClose * (1 + settings.breakoutPercent / 100)),
    lower: money(referenceClose * (1 - settings.exitPercent / 100)),
  }
}
export function candleSignal(leg: Leg, candle: Candle, now: number, day: string, settings: StrategySettings = DEFAULT_SETTINGS): 'BREAKOUT' | 'LOWER_CLOSE' | 'UPPER_CLOSE' | null {
  if (!validCandle(candle) || candle.end <= leg.lastCandleEnd || candle.end > now
    || candle.start < istTime(day, RULES.referenceEnd) || candle.end >= istTime(day, settings.cutoff)) return null
  if (leg.position && settings.disableCandleExit === false) {
    if (candle.close < leg.lower) return 'LOWER_CLOSE'
  }
  return null
}
export function targetSignal(leg: Leg, price: number, settings: StrategySettings = DEFAULT_SETTINGS, now = Date.now()): 'TARGET_1' | 'TARGET_2' | null {
  if (!leg.position || !Number.isFinite(price) || price <= 0) return null
  const target: 1 | 2 = (targetEnabled(settings, 1) || leg.manualOverride?.target1 != null) && leg.position.target1Remaining > 0 ? 1 : 2
  const day = istDate(now)
  const dayLow = leg.position.entryDayLow ?? sameDayLow(leg, day)
  const manualOverride = target === 1 ? leg.manualOverride?.target1 : leg.manualOverride?.target2
  const level = targetPrice(settings, target, leg.position.average, 'buy', { dayLow, manualOverride })
  const deadline = manualOverride != null ? null : targetDeadline(settings, target, leg.position.entryAt, day)
  if (level != null ? price >= level : deadline != null && now >= deadline) return target === 1 ? 'TARGET_1' : 'TARGET_2'
  return null
}
export function stopLossSignal(leg: Leg, price: number, settings: StrategySettings = DEFAULT_SETTINGS): 'STOP_LOSS' | null {
  if (!leg.position || !Number.isFinite(price) || price <= 0) return null
  const stop = effectiveStopPrice({
    referenceClose: leg.reference.close,
    entryPrice: leg.position.average,
    decisionClose: leg.position.entryDecisionClose ?? leg.decisionClose,
    manualStopLoss: leg.manualOverride?.stopLoss,
  }, settings, 'buy')
  return stop != null && price <= stop ? 'STOP_LOSS' : null
}
export function priceExitSignal(leg: Leg, price: number, settings: StrategySettings = DEFAULT_SETTINGS, now = Date.now()): 'STOP_LOSS' | 'TARGET_1' | 'TARGET_2' | null {
  return stopLossSignal(leg, price, settings) ?? targetSignal(leg, price, settings, now)
}
export function orderQuantity(leg: Leg, reason: Reason, settings: StrategySettings = DEFAULT_SETTINGS): number {
  if (isEntryReason(reason)) return settings.entryLots * leg.contract.lotSize
  if (!leg.position) return 0
  return reason === 'TARGET_1' ? Math.min(leg.position.quantity, leg.position.target1Remaining) : leg.position.quantity
}
export function applyFill(session: TradingSession, intent: OrderIntent, fill: Fill, now: number): void {
  const leg = session.legs[intent.side]
  if (!leg) throw new Error('Pending order has no corresponding strategy leg.')
  if (!Number.isInteger(fill.quantity) || fill.quantity < 0 || fill.quantity > intent.quantity
    || fill.quantity > 0 && (!Number.isFinite(fill.average) || fill.average <= 0)) throw new Error('Invalid confirmed fill.')
  let pnl: number | null = null
  const settings = settingsFor(session), entering = isEntryReason(intent.reason)
  const expectedTx = entering ? 'BUY' : 'SELL'
  if (fill.quantity > 0 && intent.transaction !== expectedTx) throw new Error('Fill transaction does not match the saved strategy direction.')
  if (fill.quantity > 0 && entering) {
    if (leg.position) throw new Error('A confirmed entry would overlap an existing strategy position.')
    const entryDayLow = sameDayLow(leg, session.date)
    leg.position = {
      entryAt: now,
      quantity: fill.quantity,
      average: fill.average,
      entryQuantity: fill.quantity,
      target1Remaining: targetEnabled(settings, 1) ? Math.min(settings.target1Lots * leg.contract.lotSize, fill.quantity) : 0,
      direction: 'buy',
      entryDayLow,
      entryDecisionClose: leg.decisionClose ?? null,
    }
    leg.entries++
    leg.reentryReady = false
    leg.pendingDirection = null
  } else if (fill.quantity > 0) {
    if (!leg.position || fill.quantity > leg.position.quantity) throw new Error('Exit fill exceeds the tracked position quantity.')
    pnl = money((fill.average - leg.position.average) * fill.quantity)
    leg.realized = money(leg.realized + pnl)
    leg.position.quantity -= fill.quantity
    if (intent.reason === 'TARGET_1') leg.position.target1Remaining = Math.max(0, leg.position.target1Remaining - fill.quantity)
    if (leg.position.quantity === 0) {
      leg.position = null
      leg.exitReason = null
      leg.lastExitAt = now
      leg.reentryReady = false
      leg.pendingDirection = null
      leg.manualOverride = null
    }
  }
  if (fill.quantity > 0) session.trades.push({ id: intent.id, at: now, side: intent.side, symbol: intent.symbol,
    transaction: intent.transaction, quantity: fill.quantity, price: fill.average,
    reason: intent.reason, orderId: fill.orderId, mode: session.mode, pnl })
  // Only the fill commit clears the durable order intent.
  session.pending = null
}
