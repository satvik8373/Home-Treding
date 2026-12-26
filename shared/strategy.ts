import type { Mark, Position, TradingSession } from './model.ts'
import { freshMark } from './market.ts'
import type { StrategySettings } from './settings.ts'
import { settingsFor, stopLossAnchorOf } from './settings.ts'
export type StrategyDirection = 'buy' | 'sell' | 'both'
export const directionOf = (settings?: Pick<StrategySettings, 'direction'> | null): StrategyDirection =>
  settings?.direction === 'sell' ? 'sell' : settings?.direction === 'both' ? 'both' : 'buy'

export const signFor = (settings?: Pick<StrategySettings, 'direction'> | null, positionDirection?: 'buy' | 'sell' | null) => {
  if (positionDirection) return positionDirection === 'sell' ? -1 : 1
  return directionOf(settings) === 'sell' ? -1 : 1
}

export function positionPnl(position: Position, premium: number, settings?: Pick<StrategySettings, 'direction'>): number {
  return signFor(settings, position.direction) * (premium - position.average) * position.quantity
}

export const strategyName = (_settings?: Pick<StrategySettings, 'direction' | 'entryMode'> | StrategyDirection | null) =>
  'NIFTY 009 · 09:40 Day-Low'

export const entryTransaction = (settings?: Pick<StrategySettings, 'direction'>, directionOverride?: 'buy' | 'sell') => {
  if (directionOverride) return directionOverride === 'sell' ? 'SELL' as const : 'BUY' as const
  return directionOf(settings) === 'sell' ? 'SELL' as const : 'BUY' as const
}

export const exitTransaction = (settings?: Pick<StrategySettings, 'direction'>, positionDirection?: 'buy' | 'sell' | null) => {
  if (positionDirection) return positionDirection === 'sell' ? 'BUY' as const : 'SELL' as const
  return directionOf(settings) === 'sell' ? 'BUY' as const : 'SELL' as const
}

export const referenceStop = (reference: number, settings: StrategySettings, positionDirection?: 'buy' | 'sell' | null) =>
  Math.round((reference - signFor(settings, positionDirection) * (settings.stopLossPoints ?? 0) + Number.EPSILON) * 100) / 100

/** Computes the active stop loss price supporting reference, entry, decision_close anchors and manual overrides. */
export function effectiveStopPrice(
  anchors: { referenceClose: number; entryPrice?: number | null; decisionClose?: number | null; manualStopLoss?: number | null },
  settings: StrategySettings,
  positionDirection?: 'buy' | 'sell' | null,
): number | null {
  if (anchors.manualStopLoss != null && Number.isFinite(anchors.manualStopLoss) && anchors.manualStopLoss > 0) {
    return Math.round((anchors.manualStopLoss + Number.EPSILON) * 100) / 100
  }
  if ((settings.stopLossPoints ?? 0) <= 0) return null
  const anchorMode = stopLossAnchorOf(settings)
  const base =
    anchorMode === 'entry' && anchors.entryPrice != null && anchors.entryPrice > 0
      ? anchors.entryPrice
      : anchorMode === 'decision_close' && anchors.decisionClose != null && anchors.decisionClose > 0
        ? anchors.decisionClose
        : anchors.referenceClose
  if (!Number.isFinite(base) || base <= 0) return null
  const value = Math.round((base - signFor(settings, positionDirection) * (settings.stopLossPoints ?? 0) + Number.EPSILON) * 100) / 100
  return value > 0 ? value : null
}

export const entryLevel = (leg: { upper: number; lower: number }, settings?: Pick<StrategySettings, 'direction'>) =>
  directionOf(settings) === 'sell' ? leg.lower : leg.upper

export const isBeyondEntry = (price: number, leg: { upper: number; lower: number }, settings?: Pick<StrategySettings, 'direction'>, inclusive = false) => {
  const dir = directionOf(settings)
  if (dir === 'both') {
    return inclusive ? (price >= leg.upper || price <= leg.lower) : (price > leg.upper || price < leg.lower)
  }
  const movement = signFor(settings) * (price - entryLevel(leg, settings))
  return inclusive ? movement >= 0 : movement > 0
}

export function sessionTotalPnlDiagnostic(
  session: Pick<TradingSession, 'legs' | 'pnlVerified' | 'settings'>,
  marks: Record<string, Mark>,
  now: number,
  maxAge = 5000,
): { total: number | null; reason: 'unverified' | 'stale_mark' | null; staleSides: ('CE' | 'PE')[] } {
  if (!session.pnlVerified) return { total: null, reason: 'unverified', staleSides: [] }
  const settings = settingsFor(session)
  let realized = 0
  let open = 0
  const staleSides: ('CE' | 'PE')[] = []
  for (const side of ['CE', 'PE'] as const) {
    const leg = session.legs[side]
    if (!leg) continue
    realized += leg.realized
    if (leg.position) {
      const mark = marks[leg.contract.token]
      if (!freshMark(mark, now, maxAge)) staleSides.push(side)
      else open += positionPnl(leg.position, mark!.price, settings)
    }
  }
  if (staleSides.length) return { total: null, reason: 'stale_mark', staleSides }
  return { total: Number((realized + open).toFixed(2)), reason: null, staleSides: [] }
}

export function sessionTotalPnl(
  session: Pick<TradingSession, 'legs' | 'pnlVerified' | 'settings'>,
  marks: Record<string, Mark>,
  now: number,
  maxAge = 5000,
): number | null {
  return sessionTotalPnlDiagnostic(session, marks, now, maxAge).total
}
