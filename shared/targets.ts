import { signFor, directionOf } from './strategy.ts'
import type { StrategySettings } from './settings.ts'

export type TargetRule = { kind: 'points' | 'percent' | 'price' | 'minutes'; value: number } | { kind: 'clock'; time: string }
export type TargetNumber = 1 | 2
export interface TargetContext {
  dayLow?: number | null
  manualOverride?: number | null
}
export interface ResolvedTarget {
  price: number | null
  source: 'manual' | 'auto' | 'rule' | 'disabled' | 'time' | 'skipped'
  skippedReason?: string
}

const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100

export function targetEnabled(settings: StrategySettings, target: TargetNumber): boolean {
  return settings[target === 1 ? 'target1Enabled' : 'target2Enabled'] !== false && (target === 2 || settings.target1Lots > 0)
}
export function targetRule(settings: StrategySettings, target: TargetNumber): TargetRule {
  return settings[target === 1 ? 'target1Rule' : 'target2Rule'] ?? { kind: 'points', value: target === 1 ? settings.target1Points : settings.target2Points }
}

export function resolveTarget(
  settings: StrategySettings,
  target: TargetNumber,
  entry: number,
  positionDirection?: 'buy' | 'sell',
  context?: TargetContext,
): ResolvedTarget {
  if (context?.manualOverride != null && Number.isFinite(context.manualOverride) && context.manualOverride > 0) {
    return { price: round2(context.manualOverride), source: 'manual' }
  }
  if (!targetEnabled(settings, target)) return { price: null, source: 'disabled' }
  const sign = signFor(settings, positionDirection)
  if (settings.autoTargetEnabled === true) {
    const dayLow = context?.dayLow
    const validLow = dayLow != null && Number.isFinite(dayLow) && dayLow > 0
    if (target === 1) {
      const mode = settings.autoTarget1Mode ?? 'entry_plus_points'
      const pts = settings.autoTarget1Points ?? 20
      const ratio = settings.autoTarget1Ratio ?? 0.5
      let raw: number | null = null
      if (mode === 'entry_plus_points') raw = entry + sign * pts
      else if (mode === 'low_plus_points') raw = validLow ? dayLow + sign * pts : null
      else if (mode === 'low_plus_ratio') raw = validLow ? entry + sign * Math.max(0, sign * (entry - dayLow)) * ratio : null
      if (raw == null || raw <= 0) {
        return { price: null, source: 'skipped', skippedReason: 'Same-day low is unavailable for Auto T1.' }
      }
      const rounded = round2(raw)
      if (sign * (rounded - entry) <= 0) {
        return { price: null, source: 'skipped', skippedReason: `Auto T1 (₹${rounded}) is not favorable relative to entry (₹${entry}).` }
      }
      return { price: rounded, source: 'auto' }
    }
    const mode = settings.autoTarget2Mode ?? 'low_plus_points'
    const pts = settings.autoTarget2Points ?? 90
    let raw: number | null = null
    if (mode === 'low_plus_points') raw = validLow ? dayLow + sign * pts : null
    else if (mode === 'entry_plus_diff') raw = validLow ? entry + sign * Math.max(0, sign * (entry - dayLow)) : null
    else raw = entry + sign * pts
    if (raw == null || raw <= 0) {
      return { price: null, source: 'skipped', skippedReason: 'Same-day low is unavailable for Auto T2.' }
    }
    const rounded = round2(raw)
    if (sign * (rounded - entry) <= 0) {
      return { price: null, source: 'skipped', skippedReason: `Auto T2 (₹${rounded}) is at/below entry (₹${entry}).` }
    }
    return { price: rounded, source: 'auto' }
  }
  const rule = targetRule(settings, target)
  if (rule.kind === 'minutes' || rule.kind === 'clock') return { price: null, source: 'time' }
  const value = rule.kind === 'price' ? rule.value : rule.kind === 'percent' ? entry * (1 + sign * rule.value / 100) : entry + sign * rule.value
  return { price: round2(value), source: 'rule' }
}

export function targetPrice(
  settings: StrategySettings,
  target: TargetNumber,
  entry: number,
  positionDirection?: 'buy' | 'sell',
  context?: TargetContext,
): number | null {
  return resolveTarget(settings, target, entry, positionDirection, context).price
}

export function targetDeadline(settings: StrategySettings, target: TargetNumber, entryAt: number | undefined, day: string): number | null {
  if (!targetEnabled(settings, target)) return null
  if (settings.autoTargetEnabled === true) return null
  const rule = targetRule(settings, target)
  if (rule.kind === 'clock') return Date.parse(`${day}T${rule.time}:00+05:30`)
  if (rule.kind === 'minutes' && entryAt != null && Number.isFinite(entryAt)) return entryAt + rule.value * 60_000
  return null
}

export function targetLabel(settings: StrategySettings, target: TargetNumber): string {
  if (!targetEnabled(settings, target)) return 'Disabled'
  if (settings.autoTargetEnabled === true) {
    if (target === 1) {
      const mode = settings.autoTarget1Mode ?? 'entry_plus_points'
      if (mode === 'low_plus_points') return `Auto: Low +₹${settings.autoTarget1Points ?? 20}`
      if (mode === 'low_plus_ratio') return `Auto: Entry +${settings.autoTarget1Ratio ?? 0.5}×(Entry−Low)`
      return `Auto: Entry +₹${settings.autoTarget1Points ?? 20}`
    }
    const mode = settings.autoTarget2Mode ?? 'low_plus_points'
    if (mode === 'entry_plus_diff') return 'Auto: Entry +(Entry−Low)'
    if (mode === 'entry_plus_points') return `Auto: Entry +₹${settings.autoTarget2Points ?? 90}`
    return `Auto: Low +₹${settings.autoTarget2Points ?? 90}`
  }
  const rule = targetRule(settings, target)
  const dir = directionOf(settings)
  const signStr = dir === 'sell' ? '−' : dir === 'both' ? '±' : '+'
  return rule.kind === 'clock' ? rule.time ? `${rule.time} IST` : 'Select IST time' : rule.kind === 'minutes' ? `${rule.value} min after entry` : rule.kind === 'price' ? `₹${rule.value} premium` : rule.kind === 'percent' ? `Entry ${signStr}${rule.value}%` : `Entry ${signStr}₹${rule.value}`
}
