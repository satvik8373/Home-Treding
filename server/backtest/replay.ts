import { signFor, referenceStop, isBeyondEntry, entryTransaction, exitTransaction, directionOf, versionOf, V11_BUY } from '../../shared/strategy.ts'
import { levels, buyCandleOk } from '../strategy.ts'
import { targetPrice, targetDeadline, targetEnabled } from '../../shared/targets.ts'
import type { BacktestCycle, BacktestDataset, BacktestDay, BacktestOptions, BacktestReport, EquityPoint } from '../../shared/backtest.ts'
import type { Reason, Side } from '../../shared/model.ts'
import { RULES } from '../../shared/model.ts'
import { istTime } from '../time.ts'
import { DEFAULT_SETTINGS, pnlClaimLimits } from '../../shared/settings.ts'

export const ENGINE = 'nifty-009-ohlc-v7'
const round = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100
const sides: Side[] = ['CE', 'PE']
export const ASSUMPTIONS = [
  'Buy enters on an upper breakout and exits on a lower close; Sell enters on a lower breakout and covers on an upper close; Both (Hybrid) takes bi-directional breakouts. Price targets and reference stops mirror direction. Closed-candle entry and close-exit signals execute at the next available candle open. Signal-candle highs never fill a new position.',
  'Time targets are sequential (T1 before T2), measured from the original entry or fixed IST clock. They execute at the first available five-minute candle open at/after the deadline, regardless of P&L; exact minute/tick execution is not modelled.',
  'Targets use observed opens for gaps and target-price proxies for intrabar touches, with adverse slippage. Intrabar timestamps are unknown and marked explicitly.',
  'The 15:10 square-off uses the 15:10 candle open. If that candle is unavailable, the session remains partial; no closing price is invented.',
  'CALL and PUT use independent positions, original session contracts and historical lot sizes. All simulated orders fill in full; liquidity, latency, margin and partial fills are not modelled.',
  'Costs are a fixed estimate per simulated order. Zero costs exclude brokerage and taxes. Drawdown uses synchronized candle-close marks, not the unknown intrabar path.',
  'Imported contracts are user-supplied. Missing option data is never replaced by NIFTY spot prices or current expiry contracts.',
  'References stay fixed all day. Buy re-entry needs a post-exit close below the original upper breakout, then a later close above it. Sell needs a post-exit close above the original lower breakout, then a later close below it. An intrabar-unknown exit cannot use that same bar as its reset.',
  'V1.1 (buy only): wider breakout (min +5 pts/+2%), strong-body candle, no chase beyond reference+40, no fresh entry after 14:30 IST, max 2 entries/leg, one long leg at a time, entry-20 hard stop, breakeven after T1, trailing stop 10 pts below peak after +20. V1.0 is unchanged.',
  'When enabled, the premium stop exits at the fixed 09:15–09:20 option reference close minus the configured points for Buy, plus those points for Sell. Gaps fill at the observed open with slippage. After open-price targets, ambiguous intrabar stop/target touches assume stop first; OHLC cannot establish tick order.',
]
type Position = { average: number; quantity: number; firstTarget: boolean; cycle: BacktestCycle; direction: 'buy' | 'sell'; peak: number; entryQuantity: number }

/** Standalone deterministic OHLC engine. No live strategy/session/broker objects. */
export function replay(data: BacktestDataset, config: BacktestOptions): BacktestDay {
  const settings = config.strategySettings ?? DEFAULT_SETTINGS, isBoth = directionOf(settings) === 'both'
  const cutoff = istTime(data.date, settings.cutoff)
  const maps = { CE: new Map(data.candles.CE.map(bar => [bar.start, bar])), PE: new Map(data.candles.PE.map(bar => [bar.start, bar])) }
  const complete = sides.every(side => maps[side].has(cutoff))
  const asOf = Math.min(cutoff, ...sides.map(side => data.candles[side].at(-1)!.end))
  const reference = Object.fromEntries(sides.map(side => {
    const close = data.candles[side][0].close
    return [side, { close, ...levels(close, settings) }]
  })) as BacktestDay['reference']
  const result: BacktestDay = { date: data.date, source: data.source, contractSource: data.contractSource, status: complete ? 'complete' : 'partial', asOf,
    atm: data.contracts.CE.strike, expiry: data.contracts.CE.expiry, lotSize: data.contracts.CE.lotSize, reference,
    fills: [], cycles: [], equity: [{ at: istTime(data.date, RULES.referenceEnd), netPnl: 0 }], grossPnl: 0, fees: 0, netRealizedPnl: 0, openPnl: 0, markedNetPnl: 0, maxDrawdown: 0 }
  const positions: Partial<Record<Side, Position>> = {}, pending: Partial<Record<Side, 'BREAKOUT' | 'BREAKOUT_SELL' | 'LOWER_CLOSE' | 'UPPER_CLOSE'>> = {}, entries: Record<Side, number> = { CE: 0, PE: 0 }
  const reentryReady: Record<Side, boolean> = { CE: false, PE: false }, lastExitAt: Partial<Record<Side, number>> = {}
  const claim = pnlClaimLimits(settings)
  let claimed: 'PROFIT_CLAIM' | 'LOSS_CLAIM' | null = null
  let peak = 0
  const v11 = versionOf(settings) === '1.1'
  const effStop = (side: Side, p: Position): number | null => {
    const ref = (settings.stopLossPoints ?? 0) > 0 ? referenceStop(reference[side].close, settings, p.direction) : null
    if (!v11 || p.direction !== 'buy') return ref
    const stops = [p.average - V11_BUY.entryStopPoints]
    if (ref != null) stops.push(ref)
    if (p.firstTarget && p.quantity < p.entryQuantity) stops.push(p.average)
    if (p.peak >= p.average + V11_BUY.entryStopPoints) stops.push(p.peak - V11_BUY.trailPoints)
    return round(Math.max(...stops))
  }
  function execute(side: Side, reason: Reason | 'BREAKOUT_SELL', market: number, at: number, timing: NonNullable<BacktestDay['fills'][number]['timing']>) {
    const entering = reason === 'BREAKOUT' || reason === 'BREAKOUT_SELL', contract = data.contracts[side], position = positions[side]
    const actualReason: Reason = reason === 'BREAKOUT_SELL' ? 'BREAKOUT' : reason
    let transaction: 'BUY' | 'SELL'
    if (entering) {
      if (isBoth) transaction = reason === 'BREAKOUT_SELL' ? 'SELL' : 'BUY'
      else transaction = entryTransaction(settings)
    } else {
      if (isBoth) transaction = position?.direction === 'sell' ? 'BUY' : 'SELL'
      else transaction = exitTransaction(settings)
    }
    const buy = transaction === 'BUY'
    if (entering && position || !entering && !position) throw new Error('Invalid backtest position transition.')
    const quantity = entering ? contract.lotSize * settings.entryLots : actualReason === 'TARGET_1' ? contract.lotSize * settings.target1Lots : position!.quantity
    const price = round(Math.max(0.01, market + (buy ? config.slippagePoints : -config.slippagePoints)))
    const id = `V2-${data.date}-${side}-${result.fills.length + 1}`
    let cycle = position?.cycle
    const posDir = position?.direction ?? (transaction === 'BUY' ? 'buy' : 'sell')
    const posSign = posDir === 'sell' ? -1 : 1
    if (entering) {
      cycle = { id, date: data.date, side, symbol: contract.symbol, entryAt: at, entryPrice: price, exitAt: null, quantity, remaining: quantity, grossPnl: 0, fees: 0, netPnl: 0 }
      result.cycles.push(cycle); entries[side]++; positions[side] = { average: price, quantity, firstTarget: !targetEnabled(settings, 1), cycle, direction: posDir, peak: price, entryQuantity: quantity }
      reentryReady[side] = false
    }
    const grossPnl = entering ? null : round(posSign * (price - position!.average) * quantity)
    result.fills.push({ id, cycleId: cycle!.id, at, side, symbol: contract.symbol, transaction, quantity, price, reason: actualReason, fee: config.feePerOrder, grossPnl, timing })
    cycle!.fees = round(cycle!.fees + config.feePerOrder); cycle!.grossPnl = round(cycle!.grossPnl + (grossPnl ?? 0)); cycle!.netPnl = round(cycle!.grossPnl - cycle!.fees)
    result.grossPnl = round(result.grossPnl + (grossPnl ?? 0)); result.fees = round(result.fees + config.feePerOrder)
    if (!entering) {
      position!.quantity -= quantity; position!.firstTarget = true; cycle!.remaining = position!.quantity
      if (!position!.quantity) { cycle!.exitAt = at; delete positions[side]; lastExitAt[side] = at; reentryReady[side] = false }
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
      return sum + (p ? (p.direction === 'sell' ? -1 : 1) * (prices[s] - p.average) * p.quantity : 0)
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
    result.openPnl = round(sides.reduce((sum, side) => { const p = positions[side]; return sum + (p ? (p.direction === 'sell' ? -1 : 1) * (prices[side] - p.average) * p.quantity : 0) }, 0))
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
    if (!claimed) {
      for (const side of sides) {
        const bar = bars[side]
        const singleOpen = () => sides.every(s => s === side || !positions[s])
        const openingPosition = positions[side]
        const curDir = openingPosition?.direction ?? (directionOf(settings) === 'sell' ? 'sell' : 'buy')
        const curSign = curDir === 'sell' ? -1 : 1
        const openStop = openingPosition ? effStop(side, openingPosition) : null
        if (openingPosition && openStop != null && curSign * (bar.open - openStop) <= 0) execute(side, 'STOP_LOSS', bar.open, bar.start, 'gap-open')
        if (positions[side] && checkSyncedClaim(bar.start, { CE: ce.open, PE: pe.open }, 'gap-open')) break
        // Known open-price target fills precede unknown intrabar movement.
        for (const target of ['TARGET_1', 'TARGET_2'] as const) {
          const p = positions[side]
          if (!p || target === 'TARGET_1' && p.firstTarget || target === 'TARGET_2' && !p.firstTarget) continue
          const tDir = p.direction
          const tSign = tDir === 'sell' ? -1 : 1
          const level = targetPrice(settings, target === 'TARGET_1' ? 1 : 2, p.average, tDir)
          const deadline = targetDeadline(settings, target === 'TARGET_1' ? 1 : 2, p.cycle.entryAt, data.date)
          if (deadline != null && bar.start >= deadline) execute(side, target, bar.open, bar.start, 'scheduled-open')
          else if (level != null && tSign * (bar.open - level) >= 0) execute(side, target, bar.open, bar.start, 'gap-open')
        }
        if (claim.enabled && checkSyncedClaim(bar.start, { CE: ce.open, PE: pe.open }, 'gap-open')) break
        const remaining = positions[side]
        if (remaining) {
          const rDir = remaining.direction
          const rSign = rDir === 'sell' ? -1 : 1
          const stop = effStop(side, remaining)
          const lossLevel = claim.enabled && singleOpen() && claim.lossClaimInr > 0
            ? round(Math.max(0.01, remaining.average + rSign * ((-claim.lossClaimInr - result.grossPnl) / remaining.quantity)))
            : null
          const stopTouched = stop != null && rSign * ((rSign > 0 ? bar.low : bar.high) - stop) <= 0
          const lossTouched = lossLevel != null && rSign * ((rSign > 0 ? bar.low : bar.high) - lossLevel) <= 0
          if (lossTouched && (!stopTouched || rSign * (lossLevel! - stop!) > 0)) {
            triggerClaim('LOSS_CLAIM', bar.end, { CE: side === 'CE' ? lossLevel! : ce.close, PE: side === 'PE' ? lossLevel! : pe.close }, 'intrabar-unknown')
            break
          }
          if (stopTouched) execute(side, 'STOP_LOSS', stop!, bar.end, 'intrabar-unknown')
        }
        for (const target of ['TARGET_1', 'TARGET_2'] as const) {
          const p = positions[side]
          if (!p || target === 'TARGET_1' && p.firstTarget || target === 'TARGET_2' && !p.firstTarget) continue
          const tDir = p.direction
          const tSign = tDir === 'sell' ? -1 : 1
          const level = targetPrice(settings, target === 'TARGET_1' ? 1 : 2, p.average, tDir)
          const profitLevel = claim.enabled && singleOpen() && claim.profitClaimInr > 0
            ? round(Math.max(0.01, p.average + tSign * ((claim.profitClaimInr - result.grossPnl) / p.quantity)))
            : null
          const profitTouched = profitLevel != null && tSign * ((tSign > 0 ? bar.high : bar.low) - profitLevel) >= 0
          if (profitTouched && (level == null || tSign * (profitLevel! - level) <= 0)) {
            triggerClaim('PROFIT_CLAIM', bar.end, { CE: side === 'CE' ? profitLevel! : ce.close, PE: side === 'PE' ? profitLevel! : pe.close }, 'intrabar-unknown')
            break
          }
          if (level != null && tSign * ((tSign > 0 ? bar.high : bar.low) - level) >= 0) execute(side, target, (tSign > 0 ? Math.max(bar.open, level) : Math.min(bar.open, level)), tSign * (bar.open - level) >= 0 ? bar.start : bar.end, tSign * (bar.open - level) >= 0 ? 'gap-open' : 'intrabar-unknown')
        }
        if (claimed) break
        const afterTargets = positions[side]
        if (positions[side] && positions[side]!.direction === 'buy') positions[side]!.peak = Math.max(positions[side]!.peak, bar.high)
        if (afterTargets && claim.enabled && singleOpen() && claim.profitClaimInr > 0) {
          const tSign = afterTargets.direction === 'sell' ? -1 : 1
          const profitLevel = round(Math.max(0.01, afterTargets.average + tSign * ((claim.profitClaimInr - result.grossPnl) / afterTargets.quantity)))
          if (tSign * ((tSign > 0 ? bar.high : bar.low) - profitLevel) >= 0) {
            triggerClaim('PROFIT_CLAIM', bar.end, { CE: side === 'CE' ? profitLevel : ce.close, PE: side === 'PE' ? profitLevel : pe.close }, 'intrabar-unknown')
            break
          }
        }
      }
      if (!claimed && !checkSyncedClaim(ce.end, { CE: ce.close, PE: pe.close }, 'intrabar-unknown')) {
        for (const side of sides) {
          const bar = bars[side]
          if (bar.end < cutoff && bar.end >= istTime(data.date, RULES.firstSignal)) {
            if (!positions[side] && entries[side] > 0 && lastExitAt[side] != null && bar.end > lastExitAt[side]!) {
              if (isBoth) {
                if (bar.close < reference[side].upper && bar.close > reference[side].lower) reentryReady[side] = true
              } else {
                const s = signFor(settings)
                if (s * (bar.close - (s > 0 ? reference[side].upper : reference[side].lower)) < 0) reentryReady[side] = true
              }
            }
            if (positions[side]) {
              const pDir = positions[side]!.direction
              if (pDir === 'sell' ? bar.close > reference[side].upper : bar.close < reference[side].lower) {
                pending[side] = pDir === 'sell' ? 'UPPER_CLOSE' : 'LOWER_CLOSE'
              }
            } else if (settings.enabledSides.includes(side) && (!(v11 && directionOf(settings) !== 'sell' ? Math.min(settings.maxEntriesPerLeg || V11_BUY.maxEntriesPerLeg, V11_BUY.maxEntriesPerLeg) : settings.maxEntriesPerLeg) || entries[side] < (v11 && directionOf(settings) !== 'sell' ? Math.min(settings.maxEntriesPerLeg || V11_BUY.maxEntriesPerLeg, V11_BUY.maxEntriesPerLeg) : settings.maxEntriesPerLeg))) {
              const ready = entries[side] === 0 || reentryReady[side]
              if (ready) {
                const otherBusy = sides.some(s => s !== side && (positions[s] || pending[s]))
                const buyOk = buyCandleOk({ reference: { close: reference[side].close } } as never, bar, settings, data.date) && !(v11 && otherBusy)
                if (isBoth) {
                  if (bar.close >= reference[side].upper && buyOk) pending[side] = 'BREAKOUT'
                  else if (bar.close <= reference[side].lower) pending[side] = 'BREAKOUT_SELL'
                } else {
                  if ((entries[side] === 0 ? isBeyondEntry(bar.close, reference[side], settings, true) : reentryReady[side] && isBeyondEntry(bar.close, reference[side], settings))
                    && (directionOf(settings) === 'sell' || buyOk)) {
                    pending[side] = 'BREAKOUT'
                  }
                }
              }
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
  return { engine: ENGINE, startDate, endDate, options: config, generatedAt: now, days: ordered, skipped, equity, assumptions: [...ASSUMPTIONS.filter(text => !text.startsWith('The 15:10')), `Square-off uses the ${(config.strategySettings ?? DEFAULT_SETTINGS).cutoff} candle open. Without that candle the session is partial.`],
    summary: { sessions: ordered.length, completeSessions: ordered.filter(day => day.status === 'complete').length, partialSessions: ordered.filter(day => day.status === 'partial').length,
      closedTrades: closed.length, openTrades: ordered.flatMap(day => day.cycles).length - closed.length, wins: wins.length, losses: losses.length,
      winRate: closed.length ? round(wins.length / closed.length * 100) : null, profitFactor: losing ? round(wins.reduce((total, cycle) => total + cycle.netPnl, 0) / losing) : null,
      orderCount: ordered.reduce((total, day) => total + day.fills.length, 0), grossPnl: sum('grossPnl'), fees: sum('fees'), netRealizedPnl: sum('netRealizedPnl'), openPnl: sum('openPnl'), markedNetPnl: sum('markedNetPnl'), maxDrawdown: round(maxDrawdown) } }
}
