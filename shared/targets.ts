import { signFor, directionOf } from './strategy.ts'
import type { StrategySettings } from './settings.ts'
import type { Side } from './model.ts'

export type TargetRule =
  | { kind: 'points' | 'percent' | 'price' | 'minutes' | 'nifty_points'; value: number }
  | { kind: 'clock'; time: string }
export type TargetNumber = 1 | 2

const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100

export function targetEnabled(settings: StrategySettings, target: TargetNumber): boolean {
  return settings[target === 1 ? 'target1Enabled' : 'target2Enabled'] !== false && (target === 2 || settings.target1Lots > 0)
}
export function targetRule(settings: StrategySettings, target: TargetNumber): TargetRule {
  return settings[target === 1 ? 'target1Rule' : 'target2Rule'] ?? { kind: 'points', value: target === 1 ? settings.target1Points : settings.target2Points }
}
export function isBullishLeg(side: Side, settings?: Pick<StrategySettings, 'direction'>, positionDirection?: 'buy' | 'sell'): boolean {
  const posDir = positionDirection ?? (directionOf(settings) === 'sell' ? 'sell' : 'buy')
  // Long Call (BUY CE) and Short Put (SELL PE) profit when NIFTY moves UP.
  return (side === 'CE' && posDir === 'buy') || (side === 'PE' && posDir === 'sell')
}
export function niftyLevels(spotRefClose: number, settings: Pick<StrategySettings, 'breakoutPercent'>): { upper: number; lower: number } {
  const pct = settings.breakoutPercent
  return {
    upper: round2(spotRefClose * (1 + pct / 100)),
    lower: round2(spotRefClose * (1 - pct / 100)),
  }
}
export function niftyTargetLevel(
  settings: StrategySettings,
  target: TargetNumber,
  side: Side,
  spotRefClose: number | null | undefined,
  positionDirection?: 'buy' | 'sell',
): { level: number; bullish: boolean; baseLevel: number; points: number } | null {
  if (!targetEnabled(settings, target)) return null
  const rule = targetRule(settings, target)
  if (rule.kind !== 'nifty_points') return null
  if (spotRefClose == null || !Number.isFinite(spotRefClose) || spotRefClose <= 0) return null
  const { upper, lower } = niftyLevels(spotRefClose, settings)
  const bullish = isBullishLeg(side, settings, positionDirection)
  const baseLevel = bullish ? upper : lower
  const level = round2(bullish ? baseLevel + rule.value : baseLevel - rule.value)
  return { level, bullish, baseLevel, points: rule.value }
}
export function targetPrice(settings: StrategySettings, target: TargetNumber, entry: number, positionDirection?: 'buy' | 'sell'): number | null {
  if (!targetEnabled(settings, target)) return null
  const rule = targetRule(settings, target)
  if (rule.kind === 'minutes' || rule.kind === 'clock' || rule.kind === 'nifty_points') return null
  const sign = signFor(settings, positionDirection)
  const value = rule.kind === 'price' ? rule.value : rule.kind === 'percent' ? entry * (1 + sign * rule.value / 100) : entry + sign * rule.value
  return round2(value)
}
export function targetDeadline(settings: StrategySettings, target: TargetNumber, entryAt: number | undefined, day: string): number | null {
  if (!targetEnabled(settings, target)) return null
  const rule = targetRule(settings, target)
  if (rule.kind === 'clock') return Date.parse(`${day}T${rule.time}:00+05:30`)
  if (rule.kind === 'minutes' && entryAt != null && Number.isFinite(entryAt)) return entryAt + rule.value * 60_000
  return null
}
export function targetLabel(settings: StrategySettings, target: TargetNumber): string {
  if (!targetEnabled(settings, target)) return 'Disabled'
  const rule = targetRule(settings, target)
  const dir = directionOf(settings)
  const signStr = dir === 'sell' ? '−' : '+'
  return rule.kind === 'nifty_points'
    ? `NIFTY breakout ±${rule.value} pts`
    : rule.kind === 'clock'
      ? rule.time ? `${rule.time} IST` : 'Select IST time'
      : rule.kind === 'minutes'
        ? `${rule.value} min after entry`
        : rule.kind === 'price'
          ? `₹${rule.value} premium`
          : rule.kind === 'percent'
            ? `Entry ${signStr}${rule.value}%`
            : `Entry ${signStr}₹${rule.value}`
}
