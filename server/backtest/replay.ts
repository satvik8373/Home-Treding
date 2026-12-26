import { effectiveStopPrice } from '../../shared/strategy.ts'
import { levels, selectMorning940Side } from '../strategy.ts'
import { targetPrice, targetDeadline, targetEnabled } from '../../shared/targets.ts'
import type { BacktestCycle, BacktestDataset, BacktestDay, BacktestOptions, BacktestReport, EquityPoint } from '../../shared/backtest.ts'
import type { Reason, Side } from '../../shared/model.ts'
import { RULES } from '../../shared/model.ts'
import { istTime } from '../time.ts'
import { DEFAULT_SETTINGS, morningCloseRuleOf, pnlClaimLimits } from '../../shared/settings.ts'

export const ENGINE = 'nifty-009-daylow-v1'
const round = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100
const sides: Side[] = ['CE', 'PE']
export const ASSUMPTIONS = [
  '09:20 option closes are captured and locked for the day. Same-day intraday lows are tracked strictly from 09:15 IST onward (never previous day).',
  'At the configured decision candle (default 09:40 IST), a single side is selected using the configured close rule and bought (MIS) on the next available candle open.',
  'Auto targets compute from entry price and same-day low (default T1 = Entry + 20, T2 = Low + 90). Unfavorable auto targets at/below entry are safely skipped.',
  'Stop loss uses the configured anchor (default 09:40 decision close minus configured points). Candle-close exit is disabled by default (SL & Target only).',
  'Fixed daily square-off uses the configured cutoff candle open (default 15:10 IST). Without that candle the session remains partial; no carry-forward occurs.',
  'Ambiguous intrabar stop/target touches assume stop first. Costs are fixed estimates per simulated order.',
]
type Position = { average: number; quantity: number; firstTarget: boolean; cycle: BacktestCycle; direction: 'buy' | 'sell'; entryDayLow: number | null; entryDecisionClose: number | null }

/** Standalone deterministic OHLC engine for the 09:40 Day-Low strategy. */
export function replay(data: BacktestDataset, config: BacktestOptions): BacktestDay {
  const settings = config.strategySettings ?? DEFAULT_SETTINGS
  const decisionEnd = istTime(data.date, settings.decisionTime ?? '09:40')
  const cutoff = istTime(data.date, settings.cutoff)
  const maps = { CE: new Map(data.candles.CE.map(bar => [bar.start, bar])), PE: new Map(data.candles.PE.map(bar => [bar.start, bar])) }
  const spotMap = new Map((data.spotCandles ?? []).map(bar => [bar.end, bar]))
  const complete = sides.every(side => maps[side].has(cutoff))
  const asOf = Math.min(cutoff, ...sides.map(side => data.candles[side].at(-1)!.end))
  const reference = Object.fromEntries(sides.map(side => {
    const close = data.candles[side][0].close
    return [side, { close, ...levels(close, settings) }]
  })) as BacktestDay['reference']
  // Track same-day lows strictly from 09:15 IST bar onward (never previous day).
  const dayLow: Record<Side, number | null> = {
    CE: data.candles.CE[0] ? round(data.candles.CE[0].low) : null,
    PE: data.candles.PE[0] ? round(data.candles.PE[0].low) : null,
  }
  const decisionClose: Partial<Record<Side, number>> = {}
  let morningEvaluated = false
  const result: BacktestDay = {
    date: data.date, source: data.source, contractSource: data.contractSource, status: complete ? 'complete' : 'partial', asOf,
    atm: data.contracts.CE.strike, expiry: data.contracts.CE.expiry, lotSize: data.contracts.CE.lotSize, reference,
    dayLow: { ...dayLow }, morningDecision: null,
    fills: [], cycles: [], equity: [{ at: istTime(data.date, RULES.referenceEnd), netPnl: 0 }], grossPnl: 0, fees: 0, netRealizedPnl: 0, openPnl: 0, markedNetPnl: 0, maxDrawdown: 0,
  }
  const positions: Partial<Record<Side, Position>> = {}, pending: Partial<Record<Side, 'BREAKOUT' | 'LOWER_CLOSE'>> = {}
  const claim = pnlClaimLimits(settings)
  let claimed: 'PROFIT_CLAIM' | 'LOSS_CLAIM' | null = null
  let peak = 0
  function activeStop(side: Side, entryPrice?: number | null, entryDecClose?: number | null): number | null {
    return effectiveStopPrice({
      referenceClose: reference[side].close,
      entryPrice: entryPrice ?? null,
      decisionClose: entryDecClose ?? decisionClose[side] ?? null,
    }, settings, 'buy')
  }
  function execute(side: Side, reason: Reason, market: number, at: number, timing: NonNullable<BacktestDay['fills'][number]['timing']>) {
    const entering = reason === 'BREAKOUT', contract = data.contracts[side], position = positions[side]
    const transaction: 'BUY' | 'SELL' = entering ? 'BUY' : 'SELL'
    if (entering && position || !entering && !position) throw new Error('Invalid backtest position transition.')
    const quantity = entering ? contract.lotSize * settings.entryLots : reason === 'TARGET_1' ? contract.lotSize * settings.target1Lots : position!.quantity
    const price = round(Math.max(0.01, market + (entering ? config.slippagePoints : -config.slippagePoints)))
    const id = `D940-${data.date}-${side}-${result.fills.length + 1}`
    let cycle = position?.cycle
    if (entering) {
      cycle = { id, date: data.date, side, symbol: contract.symbol, entryAt: at, entryPrice: price, exitAt: null, quantity, remaining: quantity, grossPnl: 0, fees: 0, netPnl: 0 }
      result.cycles.push(cycle)
      positions[side] = {
        average: price,
        quantity,
        firstTarget: !targetEnabled(settings, 1),
        cycle,
        direction: 'buy',
        entryDayLow: dayLow[side],
        entryDecisionClose: decisionClose[side] ?? null,
      }
    }
    const grossPnl = entering ? null : round((price - position!.average) * quantity)
    result.fills.push({ id, cycleId: cycle!.id, at, side, symbol: contract.symbol, transaction, quantity, price, reason, fee: config.feePerOrder, grossPnl, timing })
    cycle!.fees = round(cycle!.fees + config.feePerOrder); cycle!.grossPnl = round(cycle!.grossPnl + (grossPnl ?? 0)); cycle!.netPnl = round(cycle!.grossPnl - cycle!.fees)
    result.grossPnl = round(result.grossPnl + (grossPnl ?? 0)); result.fees = round(result.fees + config.feePerOrder)
    if (!entering) {
      position!.quantity -= quantity; position!.firstTarget = true; cycle!.remaining = position!.quantity
      if (!position!.quantity) { cycle!.exitAt = at; delete positions[side] }
    }
  }
  function triggerClaim(reason: 'PROFIT_CLAIM' | 'LOSS_CLAIM', at: number, prices: Record<Side, number>, timing: NonNullable<BacktestDay['fills'][number]['timing']>) {
    claimed = reason
    for (const s of sides) delete pending[s]
    for (const s of sides) if (positions[s]) execute(s, reason, prices[s], at, timing)
  }
  function checkSyncedClaim(at: number, prices: Record<Side, number>, timing: NonNullable<BacktestDay['fills'][number]['timing']>): boolean {
    if (!claim.enabled || claimed) return !!claimed
    const open = sides.reduce((sum, s) => {
      const p = positions[s]
      return sum + (p ? (prices[s] - p.average) * p.quantity : 0)
    }, 0)
    const total = round(result.grossPnl + open)
    if (claim.profitClaimInr > 0 && total >= claim.profitClaimInr) {
      triggerClaim('PROFIT_CLAIM', at, prices, timing)
      return true
    }
    if (claim.lossClaimInr > 0 && total <= -claim.lossClaimInr) {
      triggerClaim('LOSS_CLAIM', at, prices, timing)
      return true
    }
    return false
  }
  function mark(at: number, prices: Record<Side, number>) {
    result.openPnl = round(sides.reduce((sum, side) => { const p = positions[side]; return sum + (p ? (prices[side] - p.average) * p.quantity : 0) }, 0))
    result.netRealizedPnl = round(result.grossPnl - result.fees); result.markedNetPnl = round(result.netRealizedPnl + result.openPnl)
    peak = Math.max(peak, result.markedNetPnl); result.maxDrawdown = round(Math.max(result.maxDrawdown, peak - result.markedNetPnl))
    if (result.equity.at(-1)?.at === at) result.equity.pop()
    result.equity.push({ at, netPnl: result.markedNetPnl })
  }
  for (const ce of data.candles.CE) {
    if (ce.start < istTime(data.date, RULES.referenceEnd) || ce.start > cutoff) continue
    const pe = maps.PE.get(ce.start)
    if (!pe || ce.end > asOf && ce.start !== cutoff) break
    const bars = { CE: ce, PE: pe }
    if (ce.start === cutoff) {
      if (!complete) break
      if (!claimed) for (const side of sides) if (positions[side]) execute(side, 'SESSION_END', bars[side].open, cutoff, 'cutoff-open')
      mark(cutoff, { CE: ce.open, PE: pe.open }); break
    }
    if (!claimed) {
      for (const side of sides) {
        if (pending[side]) { execute(side, pending[side]!, bars[side].open, bars[side].start, 'next-open'); delete pending[side] }
      }
      checkSyncedClaim(ce.start, { CE: ce.open, PE: pe.open }, 'gap-open')
    }
    // Update same-day lows strictly from current session bars.
    for (const side of sides) {
      const b = bars[side]
      if (dayLow[side] == null || b.low < dayLow[side]!) dayLow[side] = round(b.low)
    }
    result.dayLow = { ...dayLow }
    if (!claimed) {
      for (const side of sides) {
        const bar = bars[side]
        const singleOpen = () => sides.every(s => s === side || !positions[s])
        const openingPosition = positions[side]
        const openStop = openingPosition ? activeStop(side, openingPosition.average, openingPosition.entryDecisionClose) : null
        if (openingPosition && openStop != null && bar.open <= openStop) execute(side, 'STOP_LOSS', bar.open, bar.start, 'gap-open')
        if (positions[side] && checkSyncedClaim(bar.start, { CE: ce.open, PE: pe.open }, 'gap-open')) break
        for (const target of ['TARGET_1', 'TARGET_2'] as const) {
          const p = positions[side]
          if (!p || target === 'TARGET_1' && p.firstTarget || target === 'TARGET_2' && !p.firstTarget) continue
          const level = targetPrice(settings, target === 'TARGET_1' ? 1 : 2, p.average, 'buy', { dayLow: p.entryDayLow })
          const deadline = targetDeadline(settings, target === 'TARGET_1' ? 1 : 2, p.cycle.entryAt, data.date)
          if (deadline != null && bar.start >= deadline) execute(side, target, bar.open, bar.start, 'scheduled-open')
          else if (level != null && bar.open >= level) execute(side, target, bar.open, bar.start, 'gap-open')
        }
        if (claim.enabled && checkSyncedClaim(bar.start, { CE: ce.open, PE: pe.open }, 'gap-open')) break
        const remaining = positions[side]
        if (remaining) {
          const stop = activeStop(side, remaining.average, remaining.entryDecisionClose)
          const lossLevel = claim.enabled && singleOpen() && claim.lossClaimInr > 0
            ? round(Math.max(0.01, remaining.average + (-claim.lossClaimInr - result.grossPnl) / remaining.quantity))
            : null
          const stopTouched = stop != null && bar.low <= stop
          const lossTouched = lossLevel != null && bar.low <= lossLevel
          if (lossTouched && (!stopTouched || lossLevel! > stop!)) {
            triggerClaim('LOSS_CLAIM', bar.end, { CE: side === 'CE' ? lossLevel! : ce.close, PE: side === 'PE' ? lossLevel! : pe.close }, 'intrabar-unknown')
            break
          }
          if (stopTouched) execute(side, 'STOP_LOSS', stop!, bar.end, 'intrabar-unknown')
        }
        for (const target of ['TARGET_1', 'TARGET_2'] as const) {
          const p = positions[side]
          if (!p || target === 'TARGET_1' && p.firstTarget || target === 'TARGET_2' && !p.firstTarget) continue
          const level = targetPrice(settings, target === 'TARGET_1' ? 1 : 2, p.average, 'buy', { dayLow: p.entryDayLow })
          const profitLevel = claim.enabled && singleOpen() && claim.profitClaimInr > 0
            ? round(Math.max(0.01, p.average + (claim.profitClaimInr - result.grossPnl) / p.quantity))
            : null
          const profitTouched = profitLevel != null && bar.high >= profitLevel
          if (profitTouched && (level == null || profitLevel! <= level)) {
            triggerClaim('PROFIT_CLAIM', bar.end, { CE: side === 'CE' ? profitLevel! : ce.close, PE: side === 'PE' ? profitLevel! : pe.close }, 'intrabar-unknown')
            break
          }
          if (level != null && bar.high >= level) execute(side, target, Math.max(bar.open, level), bar.open >= level ? bar.start : bar.end, bar.open >= level ? 'gap-open' : 'intrabar-unknown')
        }
        if (claimed) break
        const afterTargets = positions[side]
        if (afterTargets && claim.enabled && singleOpen() && claim.profitClaimInr > 0) {
          const profitLevel = round(Math.max(0.01, afterTargets.average + (claim.profitClaimInr - result.grossPnl) / afterTargets.quantity))
          if (bar.high >= profitLevel) {
            triggerClaim('PROFIT_CLAIM', bar.end, { CE: side === 'CE' ? profitLevel : ce.close, PE: side === 'PE' ? profitLevel : pe.close }, 'intrabar-unknown')
            break
          }
        }
      }
      if (!claimed && !checkSyncedClaim(ce.end, { CE: ce.close, PE: pe.close }, 'intrabar-unknown')) {
        if (!morningEvaluated && ce.end === decisionEnd && ce.end < cutoff) {
          morningEvaluated = true
          decisionClose.CE = ce.close
          decisionClose.PE = pe.close
          const spotClose = spotMap.get(ce.end)?.close ?? null
          const pick = selectMorning940Side({
            settings,
            ceRefClose: reference.CE.close,
            peRefClose: reference.PE.close,
            ceClose: ce.close,
            peClose: pe.close,
            spotRefClose: data.spotReferenceClose,
            spotClose,
          })
          result.morningDecision = { time: settings.decisionTime ?? '09:40', rule: morningCloseRuleOf(settings), selectedSide: pick.selectedSide, explanation: pick.explanation }
          if (pick.selectedSide && settings.enabledSides.includes(pick.selectedSide) && !positions[pick.selectedSide]) {
            pending[pick.selectedSide] = 'BREAKOUT'
          }
        }
        if (settings.disableCandleExit === false) {
          for (const side of sides) {
            const bar = bars[side]
            if (positions[side] && bar.end < cutoff && bar.close < reference[side].lower) {
              pending[side] = 'LOWER_CLOSE'
            }
          }
        }
      }
    }
    mark(ce.end, { CE: ce.close, PE: pe.close })
  }
  return result
}

export function report(days: BacktestDay[], skipped: BacktestReport['skipped'], config: BacktestOptions, startDate: string, endDate: string, now: number): BacktestReport {
  const ordered = [...days].sort((a, b) => a.date.localeCompare(b.date)), closed = ordered.flatMap(day => day.cycles).filter(cycle => cycle.remaining === 0)
  const wins = closed.filter(cycle => cycle.netPnl > 0), losses = closed.filter(cycle => cycle.netPnl < 0)
  const sum = (key: 'grossPnl' | 'fees' | 'netRealizedPnl' | 'openPnl' | 'markedNetPnl') => round(ordered.reduce((total, day) => total + day[key], 0))
  const equity: EquityPoint[] = []
  let offset = 0, peak = 0, maxDrawdown = 0
  for (const day of ordered) {
    for (const point of day.equity) {
      const netPnl = round(offset + point.netPnl)
      equity.push({ at: point.at, netPnl }); peak = Math.max(peak, netPnl); maxDrawdown = Math.max(maxDrawdown, peak - netPnl)
    }
    offset = round(offset + day.markedNetPnl)
  }
  const losing = Math.abs(losses.reduce((total, cycle) => total + cycle.netPnl, 0))
  return {
    engine: ENGINE, startDate, endDate, options: config, generatedAt: now, days: ordered, skipped, equity,
    assumptions: [...ASSUMPTIONS, `Square-off uses the ${(config.strategySettings ?? DEFAULT_SETTINGS).cutoff} candle open. Without that candle the session is partial.`],
    summary: {
      sessions: ordered.length, completeSessions: ordered.filter(day => day.status === 'complete').length, partialSessions: ordered.filter(day => day.status === 'partial').length,
      closedTrades: closed.length, openTrades: ordered.flatMap(day => day.cycles).length - closed.length, wins: wins.length, losses: losses.length,
      winRate: closed.length ? round(wins.length / closed.length * 100) : null, profitFactor: losing ? round(wins.reduce((total, cycle) => total + cycle.netPnl, 0) / losing) : null,
      orderCount: ordered.reduce((total, day) => total + day.fills.length, 0), grossPnl: sum('grossPnl'), fees: sum('fees'), netRealizedPnl: sum('netRealizedPnl'), openPnl: sum('openPnl'), markedNetPnl: sum('markedNetPnl'), maxDrawdown: round(maxDrawdown),
    },
  }
}
