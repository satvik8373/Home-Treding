import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { TradingSession } from '../shared/model.ts'
import type { InsightsReport, MarketRegime, MemoryDayEntry, StrategyMemory, SuggestionItem } from '../shared/insights.ts'
import { cycles, summarize } from '../shared/analytics.ts'
import { entryModeOf, settingsFor } from '../shared/settings.ts'
import { directionOf } from '../shared/strategy.ts'
import { sameDayLow } from './strategy.ts'
import type { BacktestRepository } from './backtest/service.ts'
import type { SessionHistory } from './sessionHistory.ts'

const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100
const MEMORY_FILE = 'strategy-memory.json'
const MAX_DAYS = 180

const REGIME_LABELS: Record<MarketRegime, string> = {
  trending_up: 'Trending Up (Call Bias)',
  trending_down: 'Trending Down (Put Bias)',
  range_bound: 'Range-Bound / Sideways',
  high_volatility: 'High Volatility',
  awaiting_data: 'Awaiting Market Data',
}

export function classifyRegime(entry: {
  ceRefClose?: number | null
  peRefClose?: number | null
  ceDecisionClose?: number | null
  peDecisionClose?: number | null
  ceDayLow?: number | null
  peDayLow?: number | null
  ceDayHigh?: number | null
  peDayHigh?: number | null
  spotRefClose?: number | null
  spotDecisionClose?: number | null
}): { regime: MarketRegime; detail: string } {
  const ceRef = entry.ceRefClose ?? null
  const peRef = entry.peRefClose ?? null
  if (!ceRef && !peRef && !entry.spotRefClose) {
    return { regime: 'awaiting_data', detail: 'No opening 09:20 reference captured yet for today.' }
  }
  const ceRangePct = ceRef && entry.ceDayHigh != null && entry.ceDayLow != null ? (entry.ceDayHigh - entry.ceDayLow) / ceRef * 100 : 0
  const peRangePct = peRef && entry.peDayHigh != null && entry.peDayLow != null ? (entry.peDayHigh - entry.peDayLow) / peRef * 100 : 0
  const maxRangePct = Math.max(ceRangePct, peRangePct)
  if (maxRangePct >= 35) {
    return { regime: 'high_volatility', detail: `Observed intraday option range reached ${maxRangePct.toFixed(1)}% of opening close.` }
  }
  if (entry.spotRefClose != null && entry.spotDecisionClose != null && entry.spotRefClose > 0) {
    const movePct = (entry.spotDecisionClose - entry.spotRefClose) / entry.spotRefClose * 100
    if (movePct >= 0.15) return { regime: 'trending_up', detail: `NIFTY spot moved +${movePct.toFixed(2)}% from 09:20 to decision candle.` }
    if (movePct <= -0.15) return { regime: 'trending_down', detail: `NIFTY spot moved ${movePct.toFixed(2)}% from 09:20 to decision candle.` }
  }
  const ceMove = ceRef && entry.ceDecisionClose != null ? (entry.ceDecisionClose - ceRef) / ceRef * 100 : null
  const peMove = peRef && entry.peDecisionClose != null ? (entry.peDecisionClose - peRef) / peRef * 100 : null
  if (ceMove != null && peMove != null) {
    if (ceMove >= 8 && ceMove > peMove + 5) return { regime: 'trending_up', detail: `CE gained +${ceMove.toFixed(1)}% vs PE ${peMove >= 0 ? '+' : ''}${peMove.toFixed(1)}% by decision time.` }
    if (peMove >= 8 && peMove > ceMove + 5) return { regime: 'trending_down', detail: `PE gained +${peMove.toFixed(1)}% vs CE ${ceMove >= 0 ? '+' : ''}${ceMove.toFixed(1)}% by decision time.` }
    if (Math.abs(ceMove) < 5 && Math.abs(peMove) < 5) return { regime: 'range_bound', detail: `Both CE (${ceMove.toFixed(1)}%) and PE (${peMove.toFixed(1)}%) stayed within ±5% of 09:20.` }
  }
  return { regime: 'range_bound', detail: 'No strong directional expansion observed yet relative to 09:20 levels.' }
}

export class StrategyInsights {
  readonly memoryPath: string
  constructor(
    private dataDir: string | null,
    private repository: BacktestRepository & { history?: SessionHistory },
    private currentSession: () => TradingSession | null,
    private now = Date.now,
  ) {
    this.memoryPath = dataDir ? join(dataDir, MEMORY_FILE) : MEMORY_FILE
  }

  loadMemory(): StrategyMemory {
    try {
      if (this.dataDir && existsSync(this.memoryPath)) {
        const parsed = JSON.parse(readFileSync(this.memoryPath, 'utf8')) as StrategyMemory
        if (parsed && parsed.version === 1 && Array.isArray(parsed.days)) return parsed
      }
      const fallback = this.repository.get<StrategyMemory>('insights:memory')
      if (fallback && fallback.version === 1 && Array.isArray(fallback.days)) return fallback
    } catch { /* corrupt memory resets safely without crashing the engine */ }
    return { version: 1, updatedAt: this.now(), days: [] }
  }

  private saveMemory(memory: StrategyMemory): void {
    const trimmed: StrategyMemory = {
      version: 1,
      updatedAt: this.now(),
      days: [...memory.days].sort((a, b) => a.date.localeCompare(b.date)).slice(-MAX_DAYS),
    }
    this.repository.put('insights:memory', trimmed)
    if (this.dataDir) {
      mkdirSync(dirname(this.memoryPath), { recursive: true })
      const tmp = `${this.memoryPath}.tmp`
      writeFileSync(tmp, JSON.stringify(trimmed, null, 2), { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, this.memoryPath)
    }
  }

  recordSession(session: TradingSession | null, manualNote?: string): MemoryDayEntry | null {
    if (!session) return null
    const memory = this.loadMemory()
    const existing = memory.days.find(d => d.date === session.date)
    const ce = session.legs.CE, pe = session.legs.PE
    const sessionCycles = session.pnlVerified ? cycles(session) : []
    const exitReasons: Record<string, number> = {}
    for (const trade of session.trades) {
      if (trade.reason !== 'BREAKOUT' && trade.reason !== 'MANUAL_ENTRY') {
        exitReasons[trade.reason] = (exitReasons[trade.reason] ?? 0) + 1
      }
    }
    const base = {
      date: session.date,
      updatedAt: this.now(),
      spotRefClose: session.morningDecision?.spotRefClose ?? existing?.spotRefClose ?? null,
      spotDecisionClose: session.morningDecision?.spotDecisionClose ?? existing?.spotDecisionClose ?? null,
      ceSymbol: ce?.contract.symbol ?? existing?.ceSymbol ?? null,
      peSymbol: pe?.contract.symbol ?? existing?.peSymbol ?? null,
      ceRefClose: ce?.reference.close ?? existing?.ceRefClose ?? null,
      peRefClose: pe?.reference.close ?? existing?.peRefClose ?? null,
      ceDecisionClose: ce?.decisionClose ?? existing?.ceDecisionClose ?? null,
      peDecisionClose: pe?.decisionClose ?? existing?.peDecisionClose ?? null,
      ceDayLow: ce ? (sameDayLow(ce, session.date) ?? existing?.ceDayLow ?? null) : (existing?.ceDayLow ?? null),
      peDayLow: pe ? (sameDayLow(pe, session.date) ?? existing?.peDayLow ?? null) : (existing?.peDayLow ?? null),
      ceDayHigh: ce?.dayLowDate === session.date ? (ce.dayHigh ?? existing?.ceDayHigh ?? null) : (existing?.ceDayHigh ?? null),
      peDayHigh: pe?.dayLowDate === session.date ? (pe.dayHigh ?? existing?.peDayHigh ?? null) : (existing?.peDayHigh ?? null),
      selectedSide: session.morningDecision?.selectedSide ?? existing?.selectedSide ?? null,
      entryMode: entryModeOf(settingsFor(session)),
      morningCloseRule: settingsFor(session).morningCloseRule ?? existing?.morningCloseRule,
      realizedPnl: session.pnlVerified ? round2(Object.values(session.legs).reduce((s, l) => s + (l?.realized ?? 0), 0)) : null,
      tradesCount: session.trades.length,
      wins: sessionCycles.filter(c => c.pnl > 0).length,
      losses: sessionCycles.filter(c => c.pnl < 0).length,
      exitReasons,
      notes: manualNote !== undefined ? manualNote.trim().slice(0, 500) : existing?.notes,
    }
    const { regime } = classifyRegime(base)
    const entry: MemoryDayEntry = { ...base, regime }
    const idx = memory.days.findIndex(d => d.date === session.date)
    if (idx >= 0) memory.days[idx] = entry
    else memory.days.push(entry)
    this.saveMemory(memory)
    return entry
  }

  saveNote(date: string, note: string, extra?: Partial<Pick<MemoryDayEntry, 'spotRefClose' | 'ceDayLow' | 'peDayLow'>>): MemoryDayEntry {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Choose a valid YYYY-MM-DD date.')
    const clean = note.trim().slice(0, 500)
    const memory = this.loadMemory()
    const idx = memory.days.findIndex(d => d.date === date)
    const current: MemoryDayEntry = idx >= 0 ? { ...memory.days[idx] } : {
      date,
      updatedAt: this.now(),
      regime: 'awaiting_data',
      tradesCount: 0,
      wins: 0,
      losses: 0,
      exitReasons: {},
    }
    current.notes = clean
    if (extra?.spotRefClose != null && Number.isFinite(extra.spotRefClose) && extra.spotRefClose > 0) current.spotRefClose = round2(extra.spotRefClose)
    if (extra?.ceDayLow != null && Number.isFinite(extra.ceDayLow) && extra.ceDayLow > 0) current.ceDayLow = round2(extra.ceDayLow)
    if (extra?.peDayLow != null && Number.isFinite(extra.peDayLow) && extra.peDayLow > 0) current.peDayLow = round2(extra.peDayLow)
    current.updatedAt = this.now()
    current.regime = classifyRegime(current).regime
    if (idx >= 0) memory.days[idx] = current
    else memory.days.push(current)
    this.saveMemory(memory)
    return current
  }

  private allSessions(): TradingSession[] {
    const map = new Map<string, TradingSession>()
    if (this.repository.history) {
      for (const s of this.repository.history.sessions(undefined, undefined, true)) map.set(s.id, s)
    } else {
      for (const key of this.repository.keys('session:history:')) {
        const s = this.repository.get<TradingSession>(key)
        if (s?.id) map.set(s.id, s)
      }
    }
    const cur = this.currentSession()
    if (cur) map.set(cur.id, cur)
    return [...map.values()].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
  }

  analyze(modeFilter?: 'paper' | 'live'): InsightsReport {
    const current = this.currentSession()
    if (current) this.recordSession(current)
    const freshMemory = this.loadMemory()
    const sessions = this.allSessions().filter(s => !modeFilter || s.mode === modeFilter)
    const closed = sessions.flatMap(s => summarize(s).realizedGross == null ? [] : cycles(s))
    const wins = closed.filter(c => c.pnl > 0)
    const losses = closed.filter(c => c.pnl < 0)
    const lossSum = Math.abs(losses.reduce((sum, c) => sum + c.pnl, 0))
    const winSum = wins.reduce((sum, c) => sum + c.pnl, 0)
    const allTrades = sessions.flatMap(s => s.trades)
    const countReason = (r: string) => allTrades.filter(t => t.reason === r).length
    const stopLossExits = countReason('STOP_LOSS')
    const lowerCloseExits = countReason('LOWER_CLOSE') + countReason('UPPER_CLOSE')
    const target1Exits = countReason('TARGET_1')
    const target2Exits = countReason('TARGET_2')
    const manualExits = countReason('MANUAL_EXIT') + countReason('MANUAL_SWITCH')
    const cePnl = round2(sessions.reduce((sum, s) => sum + (s.pnlVerified ? (s.legs.CE?.realized ?? 0) : 0), 0))
    const pePnl = round2(sessions.reduce((sum, s) => sum + (s.pnlVerified ? (s.legs.PE?.realized ?? 0) : 0), 0))
    const grossPnl = sessions.length ? round2(closed.reduce((sum, c) => sum + c.pnl, 0)) : null
    const winRate = closed.length ? round2(wins.length / closed.length * 100) : null
    const profitFactor = lossSum > 0 ? round2(winSum / lossSum) : null

    const todayEntry = current ? freshMemory.days.find(d => d.date === current.date) : freshMemory.days.at(-1)
    const regimeInfo = todayEntry ? classifyRegime(todayEntry) : { regime: 'awaiting_data' as MarketRegime, detail: 'No market data recorded yet. Start a Paper session or save a backtest to populate memory.' }

    const dailySuggestions: SuggestionItem[] = []
    if (regimeInfo.regime === 'awaiting_data') {
      dailySuggestions.push({
        id: 'daily-awaiting-data',
        severity: 'info',
        category: 'workflow',
        title: 'Capture today’s 09:20 levels first',
        detail: 'No opening option candles are recorded in memory yet. Start in Paper mode to lock 09:20 levels and same-day low tracking.',
      })
    } else if (regimeInfo.regime === 'high_volatility') {
      dailySuggestions.push({
        id: 'daily-high-vol',
        severity: 'warn',
        category: 'stoploss',
        title: 'Elevated intraday volatility detected',
        detail: 'Wide option swings increase whipsaws on tight stops. Compare SL 30 pts vs 25 pts and Auto T2 = Low + 100 in Paper/Backtest before taking Live risk.',
        evidence: regimeInfo.detail,
      })
    } else if (regimeInfo.regime === 'range_bound') {
      dailySuggestions.push({
        id: 'daily-range',
        severity: 'info',
        category: 'target',
        title: 'Range-bound session — check target realism',
        detail: 'On sideways days, Low + 90 pts may be ambitious if option range stays muted. Consider T1 at Entry + ₹20 and monitor Auto T2 = Low + 80 vs 90.',
        evidence: regimeInfo.detail,
      })
    } else {
      dailySuggestions.push({
        id: 'daily-trend',
        severity: 'info',
        category: 'entry',
        title: `${REGIME_LABELS[regimeInfo.regime]} bias observed`,
        detail: '09:40 single-side selection aligns with the stronger directional leg while avoiding counter-trend chop.',
        evidence: regimeInfo.detail,
      })
    }

    if (todayEntry?.ceDayLow != null && todayEntry.ceRefClose != null) {
      dailySuggestions.push({
        id: 'daily-memory-levels',
        severity: 'info',
        category: 'market',
        title: `Memory saved for ${todayEntry.date}`,
        detail: `CE ref ₹${todayEntry.ceRefClose} (same-day low ₹${todayEntry.ceDayLow}) · PE ref ₹${todayEntry.peRefClose ?? '—'} (same-day low ₹${todayEntry.peDayLow ?? '—'}).`,
      })
    }

    const historySuggestions: SuggestionItem[] = []
    if (!closed.length) {
      historySuggestions.push({
        id: 'hist-empty',
        severity: 'info',
        category: 'workflow',
        title: 'Insufficient trade history for parameter tuning',
        detail: 'No completed trades saved yet. Run Paper sessions or a Backtest first — suggestions are generated strictly from verified history.',
      })
    } else {
      if (stopLossExits >= 2 && stopLossExits > target1Exits + target2Exits) {
        historySuggestions.push({
          id: 'hist-high-sl',
          severity: 'action',
          category: 'stoploss',
          title: 'Stop-loss exits outnumber target hits',
          detail: `${stopLossExits} SL exits vs ${target1Exits + target2Exits} target exits across ${closed.length} closed trades. Backtest widening SL from 20→25 or 30 pts and compare 09:40 Day-Low vs Classic Breakout.`,
          evidence: `SL: ${stopLossExits}, T1: ${target1Exits}, T2: ${target2Exits}`,
        })
      }
      if (lowerCloseExits >= 2 && lowerCloseExits >= target1Exits) {
        historySuggestions.push({
          id: 'hist-candle-exit',
          severity: 'info',
          category: 'protection',
          title: 'Frequent candle-close exits observed',
          detail: `${lowerCloseExits} candle-close exits recorded. Test toggling "SL & Target only" (disableCandleExit) in Backtest to compare holding through minor pullbacks.`,
          evidence: `Candle exits: ${lowerCloseExits}`,
        })
      }
      if (target1Exits > 0 && target2Exits === 0) {
        historySuggestions.push({
          id: 'hist-t2-missed',
          severity: 'action',
          category: 'target',
          title: 'Target 1 hit without reaching Target 2',
          detail: `T1 triggered ${target1Exits} time(s) with 0 T2 completions. Compare Auto T2 = Low + 80 pts against Low + 90 or Low + 100 pts in Backtest.`,
          evidence: `T1: ${target1Exits}, T2: ${target2Exits}`,
        })
      }
      if (manualExits > 0) {
        historySuggestions.push({
          id: 'hist-manual',
          severity: 'warn',
          category: 'entry',
          title: 'Manual interventions recorded',
          detail: `${manualExits} manual exit/switch order(s) logged. Review those dates in Memory to check if the 09:40 close rule (option vs spot) matches your discretionary read.`,
        })
      }
      if (Math.abs(cePnl - pePnl) > 0 && closed.length >= 4) {
        const weaker = cePnl < pePnl ? 'CE' : 'PE'
        const stronger = cePnl < pePnl ? 'PE' : 'CE'
        historySuggestions.push({
          id: 'hist-side-skew',
          severity: 'info',
          category: 'entry',
          title: `${stronger} outperformed ${weaker} in recorded history`,
          detail: `CE gross P&L ₹${cePnl.toLocaleString('en-IN')} vs PE ₹${pePnl.toLocaleString('en-IN')}. Keep both sides enabled in Paper until sample size grows.`,
        })
      }
      if (winRate != null && profitFactor != null && profitFactor < 1) {
        historySuggestions.push({
          id: 'hist-pf-low',
          severity: 'warn',
          category: 'protection',
          title: 'Profit factor is below 1.0',
          detail: `Current gross profit factor is ${profitFactor} (win rate ${winRate}%). Keep strategy in Paper mode and test P&L Claim loss limits before Live execution.`,
        })
      }
    }

    const computeBreakdown = (dir: 'buy' | 'sell' | 'both') => {
      const subset = sessions.filter(s => directionOf(s.settings) === dir)
      const subClosed = subset.flatMap(s => summarize(s).realizedGross == null ? [] : cycles(s))
      const subWins = subClosed.filter(c => c.pnl > 0)
      const subLosses = subClosed.filter(c => c.pnl < 0)
      const subLossSum = Math.abs(subLosses.reduce((sum, c) => sum + c.pnl, 0))
      const subWinSum = subWins.reduce((sum, c) => sum + c.pnl, 0)
      const subTrades = subset.flatMap(s => s.trades)
      return {
        sessions: subset.length,
        closedCycles: subClosed.length,
        winRate: subClosed.length ? round2(subWins.length / subClosed.length * 100) : null,
        profitFactor: subLossSum > 0 ? round2(subWinSum / subLossSum) : null,
        grossPnl: subset.length ? round2(subClosed.reduce((sum, c) => sum + c.pnl, 0)) : null,
        targetExits: subTrades.filter(t => t.reason === 'TARGET_1' || t.reason === 'TARGET_2').length,
        stopLossExits: subTrades.filter(t => t.reason === 'STOP_LOSS').length,
      }
    }

    return {
      generatedAt: this.now(),
      memoryPath: this.memoryPath,
      regime: regimeInfo.regime,
      regimeLabel: REGIME_LABELS[regimeInfo.regime],
      regimeDetail: regimeInfo.detail,
      stats: {
        sessionsAnalyzed: sessions.length,
        closedCycles: closed.length,
        winRate,
        profitFactor,
        grossPnl,
        stopLossExits,
        lowerCloseExits,
        target1Exits,
        target2Exits,
        manualExits,
        cePnl,
        pePnl,
      },
      byStrategy: {
        buy: computeBreakdown('buy'),
        sell: computeBreakdown('sell'),
        both: computeBreakdown('both'),
      },
      dailySuggestions,
      historySuggestions,
      recentMemory: [...freshMemory.days].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 14),
    }
  }
}
