import type { StrategyDirection } from './strategy.ts'
import { targetRule } from './targets.ts'
import type { TargetRule } from './targets.ts'
import type { Side } from './model.ts'

export type EntryMode = 'morning_940'
export type MorningCloseRule = 'option_above_920' | 'spot_above_920' | 'option_higher_close'
export type AutoTarget1Mode = 'entry_plus_points' | 'low_plus_points' | 'low_plus_ratio'
export type AutoTarget2Mode = 'low_plus_points' | 'entry_plus_diff' | 'entry_plus_points'
export type StopLossAnchor = 'reference' | 'entry' | 'decision_close'

export interface StrategySettings {
  product?: BrokerProduct;
  direction?: StrategyDirection;
  entryMode?: EntryMode;
  decisionTime?: string;
  morningCloseRule?: MorningCloseRule;
  autoTargetEnabled?: boolean;
  autoTarget1Mode?: AutoTarget1Mode;
  autoTarget1Points?: number;
  autoTarget1Ratio?: number;
  autoTarget2Mode?: AutoTarget2Mode;
  autoTarget2Points?: number;
  stopLossAnchor?: StopLossAnchor;
  disableCandleExit?: boolean;
  breakoutPercent: number; exitPercent: number; entryLots: number; target1Lots: number;
  target1Points: number; target2Points: number; cutoff: string; maxEntriesPerLeg: number;
  target1Rule?: TargetRule; target2Rule?: TargetRule;
  target1Enabled?: boolean; target2Enabled?: boolean;
  stopLossPoints?: number;
  pnlGuardEnabled?: boolean;
  profitClaimInr?: number;
  lossClaimInr?: number;
  enabledSides: Side[]; feePerOrderEstimate: number;
}
export type BrokerProduct = 'MIS' | 'NRML'
export const productFor = (settings?: Pick<StrategySettings, 'product'> | null): BrokerProduct => settings?.product ?? 'MIS'
export const entryModeOf = (_settings?: Pick<StrategySettings, 'entryMode'> | null): EntryMode => 'morning_940'
export const morningCloseRuleOf = (settings?: Pick<StrategySettings, 'morningCloseRule'> | null): MorningCloseRule =>
  settings?.morningCloseRule === 'spot_above_920' || settings?.morningCloseRule === 'option_higher_close'
    ? settings.morningCloseRule
    : 'option_above_920'
export const stopLossAnchorOf = (settings?: Pick<StrategySettings, 'stopLossAnchor'> | null): StopLossAnchor =>
  settings?.stopLossAnchor === 'entry' || settings?.stopLossAnchor === 'decision_close'
    ? settings.stopLossAnchor
    : 'reference'

export const DEFAULT_SETTINGS: StrategySettings = {
  entryMode: 'morning_940',
  decisionTime: '09:40',
  morningCloseRule: 'option_above_920',
  autoTargetEnabled: true,
  autoTarget1Mode: 'entry_plus_points',
  autoTarget1Points: 20,
  autoTarget1Ratio: 0.5,
  autoTarget2Mode: 'low_plus_points',
  autoTarget2Points: 90,
  stopLossAnchor: 'decision_close',
  disableCandleExit: true,
  product: 'MIS',
  breakoutPercent: 0.09,
  exitPercent: 0.09,
  entryLots: 4,
  target1Lots: 2,
  target1Points: 20,
  target2Points: 90,
  stopLossPoints: 25,
  cutoff: '15:10',
  maxEntriesPerLeg: 0,
  enabledSides: ['CE', 'PE'],
  feePerOrderEstimate: 0,
}
export const SELL_DEFAULT_SETTINGS: StrategySettings = { ...DEFAULT_SETTINGS, direction: 'sell' }
export const BOTH_DEFAULT_SETTINGS: StrategySettings = { ...DEFAULT_SETTINGS, direction: 'both' }
export const MORNING_940_PRESET: Partial<StrategySettings> = {
  entryMode: 'morning_940',
  decisionTime: '09:40',
  morningCloseRule: 'option_above_920',
  autoTargetEnabled: true,
  autoTarget1Mode: 'entry_plus_points',
  autoTarget1Points: 20,
  autoTarget1Ratio: 0.5,
  autoTarget2Mode: 'low_plus_points',
  autoTarget2Points: 90,
  stopLossAnchor: 'decision_close',
  stopLossPoints: 25,
  disableCandleExit: true,
  product: 'MIS',
  cutoff: '15:10',
}
// Sessions saved before rule snapshots existed used 3 lots and a 1+2 split.
export const LEGACY_SETTINGS: StrategySettings = { ...DEFAULT_SETTINGS, cutoff: '15:10', entryLots: 3, target1Lots: 1, stopLossPoints: 0 }

export function validateSettings(input: unknown): StrategySettings {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Strategy settings must be an object.')
  const body = input as Record<string, unknown>
  for (const key of ['target1Enabled', 'target2Enabled', 'pnlGuardEnabled', 'autoTargetEnabled', 'disableCandleExit']) {
    if (body[key] !== undefined && typeof body[key] !== 'boolean') throw new Error(`${key} must be enabled or disabled.`)
  }
  const bothTargets = body.target1Enabled !== false && body.target2Enabled !== false
  if (body.product !== undefined && body.product !== 'MIS' && body.product !== 'NRML') throw new Error('Choose Day Trade (MIS) or Carry Forward (NRML) for NIFTY options.')
  if (body.direction !== undefined && !['buy', 'sell', 'both'].includes(String(body.direction))) throw new Error('Choose the Buy, Sell, or Both strategy.')
  if (body.entryMode !== undefined && body.entryMode !== 'morning_940') throw new Error('Only 09:40 Day-Low entry mode is enabled.')
  if (body.morningCloseRule !== undefined && !['option_above_920', 'spot_above_920', 'option_higher_close'].includes(String(body.morningCloseRule))) {
    throw new Error('Choose a valid 09:40 close comparison rule.')
  }
  if (body.autoTarget1Mode !== undefined && !['entry_plus_points', 'low_plus_points', 'low_plus_ratio'].includes(String(body.autoTarget1Mode))) {
    throw new Error('Choose a valid Auto Target 1 formula.')
  }
  if (body.autoTarget2Mode !== undefined && !['low_plus_points', 'entry_plus_diff', 'entry_plus_points'].includes(String(body.autoTarget2Mode))) {
    throw new Error('Choose a valid Auto Target 2 formula.')
  }
  if (body.stopLossAnchor !== undefined && !['reference', 'entry', 'decision_close'].includes(String(body.stopLossAnchor))) {
    throw new Error('Choose reference close, entry price, or 09:40 close for stop loss anchor.')
  }
  const number = (key: keyof StrategySettings, min: number, max: number, integer = false) => {
    const value = body[key]
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || integer && !Number.isInteger(value)) throw new Error(`${key} must be ${integer ? 'an integer ' : ''}from ${min} to ${max}.`)
    return value
  }
  const entryLots = number('entryLots', 1, 20, true), target1Lots = number('target1Lots', 0, 19, true)
  if (target1Lots >= entryLots) throw new Error('First-target lots must be smaller than entry lots. Use 0 to skip the first target.')
  const target1Points = number('target1Points', 0.05, 1000), target2Points = number('target2Points', 0.1, 2000)
  if (bothTargets && body.autoTargetEnabled !== true && !body.target1Rule && !body.target2Rule && target2Points <= target1Points) {
    throw new Error('Target 2 points must exceed target 1 points.')
  }
  if (typeof body.cutoff !== 'string' || !/^\d{2}:\d{2}$/.test(body.cutoff)) throw new Error('Choose a valid cutoff time.')
  const [h, m] = body.cutoff.split(':').map(Number), minutes = h * 60 + m
  if (m >= 60 || minutes < 570 || minutes > 925 || m % 5 !== 0) throw new Error('Cutoff must be on a five-minute boundary from 09:30 to 15:25 IST.')
  let decisionTime: string | undefined
  if (body.decisionTime !== undefined) {
    if (typeof body.decisionTime !== 'string' || !/^\d{2}:\d{2}$/.test(body.decisionTime)) throw new Error('Choose a valid decision time (HH:MM).')
    const [dh, dm] = body.decisionTime.split(':').map(Number), dMinutes = dh * 60 + dm
    if (dm >= 60 || dm % 5 !== 0 || dMinutes < 565 || dMinutes >= minutes) {
      throw new Error('Decision time must be on a five-minute boundary from 09:25 IST and before cutoff.')
    }
    decisionTime = body.decisionTime
  }
  if (!Array.isArray(body.enabledSides) || !body.enabledSides.length || body.enabledSides.length > 2 || new Set(body.enabledSides).size !== body.enabledSides.length || body.enabledSides.some(side => !['CE', 'PE'].includes(String(side)))) throw new Error('Enable CALL, PUT, or both without duplicate legs.')
  const rule = (key: 'target1Rule' | 'target2Rule'): TargetRule | undefined => {
    if (body[key] === undefined || body[key === 'target1Rule' ? 'target1Enabled' : 'target2Enabled'] === false) return undefined
    const r = body[key] as Record<string, unknown>
    if (!r || typeof r !== 'object' || Array.isArray(r)) throw new Error(`${key}: select a valid target type.`)
    if (r.kind === 'clock') {
      if (typeof r.time !== 'string' || !/^\d{2}:\d{2}$/.test(r.time) || r.time < '09:20' || r.time >= String(body.cutoff) || Number(r.time.slice(3)) >= 60) throw new Error(`${key}: IST time must be from 09:20 and before square-off.`)
      return { kind: 'clock', time: r.time }
    }
    if (!['points', 'percent', 'price', 'minutes'].includes(String(r.kind))) throw new Error(`${key}: unsupported target type.`)
    const value = r.value, max = r.kind === 'minutes' ? 360 : r.kind === 'percent' ? 1000 : 100000
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > max || r.kind === 'minutes' && !Number.isInteger(value)) throw new Error(`${key}: enter a positive ${r.kind === 'minutes' ? 'whole minute' : 'price/percentage'} value up to ${max}.`)
    return { kind: r.kind as 'points' | 'percent' | 'price' | 'minutes', value }
  }
  const target1Rule = rule('target1Rule'), target2Rule = rule('target2Rule')
  const one = target1Rule ?? { kind: 'points', value: target1Points }, two = target2Rule ?? { kind: 'points', value: target2Points }
  if (bothTargets && body.autoTargetEnabled !== true && target1Lots > 0 && one.kind === two.kind && ('time' in one && 'time' in two ? two.time <= one.time : 'value' in one && 'value' in two && two.value <= one.value)) {
    throw new Error('For the same target type, target 2 must be above/later than target 1.')
  }
  const autoTarget1Points = body.autoTarget1Points === undefined ? undefined : number('autoTarget1Points', 0.5, 1000)
  const autoTarget1Ratio = body.autoTarget1Ratio === undefined ? undefined : number('autoTarget1Ratio', 0.1, 5)
  const autoTarget2Points = body.autoTarget2Points === undefined ? undefined : number('autoTarget2Points', 0.5, 2000)
  const pnlGuardEnabled = body.pnlGuardEnabled === undefined ? undefined : body.pnlGuardEnabled as boolean
  const profitClaimInr = body.profitClaimInr === undefined ? undefined : number('profitClaimInr', 0, 10_000_000)
  const lossClaimInr = body.lossClaimInr === undefined ? undefined : number('lossClaimInr', 0, 10_000_000)
  if (pnlGuardEnabled === true && !(profitClaimInr && profitClaimInr > 0) && !(lossClaimInr && lossClaimInr > 0)) {
    throw new Error('Enter a Profit Claim or Loss Claim amount above 0 when P&L Claim protection is enabled.')
  }
  return {
    ...(body.target1Enabled !== undefined ? { target1Enabled: body.target1Enabled as boolean } : {}),
    ...(body.target2Enabled !== undefined ? { target2Enabled: body.target2Enabled as boolean } : {}),
    ...(body.product !== undefined ? { product: body.product as BrokerProduct } : {}),
    ...(body.direction === 'sell' ? { direction: 'sell' as const } : body.direction === 'both' ? { direction: 'both' as const } : {}),
    entryMode: 'morning_940' as EntryMode,
    decisionTime: decisionTime ?? '09:40',
    morningCloseRule: (body.morningCloseRule as MorningCloseRule | undefined) ?? 'option_above_920',
    autoTargetEnabled: body.autoTargetEnabled !== false,
    autoTarget1Mode: (body.autoTarget1Mode as AutoTarget1Mode | undefined) ?? 'entry_plus_points',
    autoTarget1Points: autoTarget1Points ?? 20,
    autoTarget1Ratio: autoTarget1Ratio ?? 0.5,
    autoTarget2Mode: (body.autoTarget2Mode as AutoTarget2Mode | undefined) ?? 'low_plus_points',
    autoTarget2Points: autoTarget2Points ?? 90,
    stopLossAnchor: (body.stopLossAnchor as StopLossAnchor | undefined) ?? 'decision_close',
    disableCandleExit: body.disableCandleExit !== false,
    ...(target1Rule ? { target1Rule } : {}),
    ...(target2Rule ? { target2Rule } : {}),
    ...(pnlGuardEnabled !== undefined ? { pnlGuardEnabled } : {}),
    ...(profitClaimInr !== undefined ? { profitClaimInr } : {}),
    ...(lossClaimInr !== undefined ? { lossClaimInr } : {}),
    breakoutPercent: number('breakoutPercent', 0.01, 10),
    exitPercent: number('exitPercent', 0.01, 10),
    entryLots,
    target1Lots,
    target1Points,
    target2Points,
    stopLossPoints: body.stopLossPoints === undefined ? 0 : number('stopLossPoints', 0, 2000),
    cutoff: body.cutoff,
    maxEntriesPerLeg: number('maxEntriesPerLeg', 0, 100, true),
    enabledSides: [...body.enabledSides].sort() as Side[],
    feePerOrderEstimate: number('feePerOrderEstimate', 0, 1000),
  }
}

export function pnlClaimLimits(settings?: Pick<StrategySettings, 'pnlGuardEnabled' | 'profitClaimInr' | 'lossClaimInr'> | null) {
  const enabled = settings?.pnlGuardEnabled === true
  const profitClaimInr = enabled && (settings?.profitClaimInr ?? 0) > 0 ? settings!.profitClaimInr! : 0
  const lossClaimInr = enabled && (settings?.lossClaimInr ?? 0) > 0 ? settings!.lossClaimInr! : 0
  return { enabled: enabled && (profitClaimInr > 0 || lossClaimInr > 0), profitClaimInr, lossClaimInr }
}
export function settingsFor(session?: { settings?: StrategySettings } | null): StrategySettings { return session ? session.settings ?? LEGACY_SETTINGS : DEFAULT_SETTINGS }
export function sameSettings(a: StrategySettings, b: StrategySettings) {
  const canonical = (s: StrategySettings) => {
    const v = validateSettings(s)
    const {
      product: _product,
      pnlGuardEnabled: _pg,
      profitClaimInr: _pc,
      lossClaimInr: _lc,
      entryMode: _em,
      decisionTime: _dt,
      morningCloseRule: _mcr,
      autoTargetEnabled: _ate,
      autoTarget1Mode: _at1m,
      autoTarget1Points: _at1p,
      autoTarget1Ratio: _at1r,
      autoTarget2Mode: _at2m,
      autoTarget2Points: _at2p,
      stopLossAnchor: _sla,
      disableCandleExit: _dce,
      ...rest
    } = v
    const claim = pnlClaimLimits(v)
    return {
      target1Enabled: true,
      target2Enabled: true,
      target1Rule: targetRule(v, 1),
      target2Rule: targetRule(v, 2),
      ...rest,
      product: productFor(v),
      target1Points: 0,
      target2Points: 0,
      entryMode: entryModeOf(v),
      decisionTime: v.decisionTime ?? '09:40',
      morningCloseRule: morningCloseRuleOf(v),
      autoTargetEnabled: v.autoTargetEnabled === true,
      autoTarget1Mode: v.autoTarget1Mode ?? 'entry_plus_points',
      autoTarget1Points: v.autoTarget1Points ?? 20,
      autoTarget1Ratio: v.autoTarget1Ratio ?? 0.5,
      autoTarget2Mode: v.autoTarget2Mode ?? 'low_plus_points',
      autoTarget2Points: v.autoTarget2Points ?? 90,
      stopLossAnchor: stopLossAnchorOf(v),
      disableCandleExit: v.disableCandleExit === true,
      pnlGuardEnabled: claim.enabled,
      profitClaimInr: claim.profitClaimInr,
      lossClaimInr: claim.lossClaimInr,
    }
  }
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))
}
